import { repeatOf } from "@/lib/game-series-api";
import { useSyncExternalStore } from "react";
import type { Game, Sport } from "@/lib/sample-data";
import { normalizeCutoff } from "@/lib/cancel-window";
import {
  gameIdTaken,
  GameUnconfirmedError,
  NEW_GAME_LOOKUP_DEADLINE_MS,
  NEW_GAME_WRITE_DEADLINE_MS,
  newHostedGameId,
  within,
} from "@/lib/game-publish";
import { imageFor, ME, resolveSportAsset, toStoredCover } from "@/lib/sample-data";
import type { RealtimeChannel } from "@supabase/supabase-js";
import { supabase } from "@/integrations/supabase/client";
import { readCurrentUserId } from "@/lib/current-user-id";
import { readWithin } from "@/lib/read-within";
import { trackIdentity, type SeenIdentity } from "@/lib/auth-identity";
import { onPerUserReset } from "@/lib/per-user-state";
import type { TablesInsert, TablesUpdate } from "@/integrations/supabase/types";

const STORAGE_KEY = "openrun.hostedGames.v1";
const listeners = new Set<() => void>();
// The subscribers that show the list (useHostedGames, through subscribeList), also in `listeners`. Only these count as
// a screen using the store for the retry after a failed load: its timer (scheduleRetry) and the `online` event send it
// only while one is subscribed.
const listSubscribers = new Set<() => void>();
let cache: Game[] = [];
let loaded = false;
let dbHydrated = false;
// True once a load from the database has finished. Unlike dbHydrated it stays true while a later re-load runs (after
// an auth event), so live counts do not drop back to each card's own copy for the length of that re-load.
let dbLoadedOnce = false;
// Games this page has read from the database by id (fetchHostedGame) before the first full load finished: their
// `joined` is the database's, not a copy restored from localStorage, so useHostedGameJoined can answer for them.
const dbReadIds = new Set<string>();
let dbHydratePromise: Promise<void> | null = null;
// Realtime changes, counted as they arrive, and the count at each game's latest one. A read from the database that was
// already out when a change arrived may have been answered from before it (a slow or busy backend), so it must not put
// back what it read for that game: the change is newer (keepLaterChanges). Later changes still arrive on the channel.
let changeCount = 0;
const lastChangeAt = new Map<string, number>();
function noteChange(id: string) {
  changeCount += 1;
  lastChangeAt.set(id, changeCount);
}
function changedSince(id: string, count: number): boolean {
  return (lastChangeAt.get(id) ?? 0) > count;
}
// Every read of hosted_games this store sends, a full read (fetchAll) or a read by id (readHostedGame), takes the next
// number of one counter when it is sent. Two reads are ordered by when they were sent, whichever answers first: the one
// sent later saw the database as it stood when it was sent or later, which the one sent earlier may not have. So an
// answer never replaces what a read sent after it has already put in the cache for that game (keepLaterChanges for a
// full read, readHostedGame for a read by id).
let readsSent = 0;
// For each game whose row in the cache came from a read by id, the send number of that read. A full read keeps that row
// only when the read by id was sent after it; a full read sent after the read by id replaces or removes the row,
// whichever of the two answers first.
const byIdRowSentAt = new Map<string, number>();
function byIdRowSentAfter(id: string, sentAt: number): boolean {
  return (byIdRowSentAt.get(id) ?? 0) > sentAt;
}
// Who the store's reads go out as, counted: one more on each change of identity (another user id, signed in to signed
// out or back, as the auth handler below sees it, and resetPerUserClientState). A read answers for the identity it was
// sent as, so a read sent before a change never applies after it (startNewIdentity). The realtime channel is joined as
// one identity too: a change or a status on a channel opened before a change never applies after it (rejoinChannel).
let identity = 0;
// While the store reads which session this tab holds for the identity it reads as now (after an auth event naming a
// user it may not hold: the auth handler below), that read's answer, failed or not; null otherwise. Every change of
// identity clears it (startNewIdentity). The identity's full read and its channel's token read wait for it.
let heldSessionRead: Promise<void> | null = null;

/** Where the first load from the database stands, so a screen can say so. */
export type HostedGamesLoad = "loading" | "ready" | "error";
let loadStatus: HostedGamesLoad = "loading";
function setLoadStatus(next: HostedGamesLoad) {
  if (loadStatus === next) return;
  loadStatus = next;
  listeners.forEach((l) => l());
}
/**
 * How long a page of the identity's load (ensureDbHydrated) may go unanswered before the store reports it failed, so the feed
 * shows Try again instead of waiting with no way out. The read is not cancelled: a late answer is used like any other
 * (fetchAll's order rules) and the store reports ready.
 */
export const HOSTED_GAMES_READ_DEADLINE_MS = 10_000;
// One more as each page after the first of the identity's load is sent (ensureDbHydrated): useHostedGamesPagesSent.
let pagesSent = 0;
/**
 * After the identity's load fails, the store sets up a retry, which sends the next load by itself in the cases below.
 * One at a time: a retry is set up only once the newest load has failed (not at its deadline, while it may still
 * answer), and while one is set up a read of the store sends nothing. Only a screen that shows the list
 * (useHostedGames, whose read of the store sends the load: subscribeList) counts as a screen using the store here. A
 * page that only reads live counts (useHostedGameJoined) or the status (useHostedGamesStatus) never keeps the full
 * reads going.
 *
 * A failure while the browser says it is online always arms the retry's timer, also with no screen showing the list.
 * The timer waits the pause: HOSTED_GAMES_RETRY_FIRST_MS the first time, then twice as long each time it is armed
 * again, up to HOSTED_GAMES_RETRY_MAX_MS. A screen that opens before the timer's time sends nothing. At that time,
 * while online, the retry goes if a screen shows the list.
 *
 * A failure while the browser says it is offline arms no timer, and the pause stays as it was: the retry waits for the
 * browser's `online` event, whatever screens there are. So does a retry whose time comes while the browser is offline.
 * A screen that opens while the retry waits for `online` sends nothing, and the `online` event sends the retry if a
 * screen shows the list. An `online` event sends nothing while the retry waits on its timer, a load is out, or no
 * retry is set up.
 *
 * With no screen showing the list, the retry's time while online, or the `online` event it waits for, sends nothing
 * and leaves no retry set up. Nothing then holds the next load back: the next screen to show the list sends it at once
 * when it reads the store, also if the browser has gone offline since, unless Try again, a change of identity or the
 * auth handler's reload comes first.
 *
 * The pauses go on from where they were through all of this: only success, Try again (retryHostedGames), a change of
 * identity (startNewIdentity) and the page going away (pagehide, unless the browser keeps the page in its back/forward
 * cache) start them over. Those four also drop a retry set up.
 */
export const HOSTED_GAMES_RETRY_FIRST_MS = 2_000;
export const HOSTED_GAMES_RETRY_MAX_MS = 60_000;
let readDeadline: ReturnType<typeof setTimeout> | undefined;
let retryTimer: ReturnType<typeof setTimeout> | undefined;
let retryPause = HOSTED_GAMES_RETRY_FIRST_MS;
let retryWhenOnline = false;
function browserOffline(): boolean {
  return typeof navigator !== "undefined" && navigator.onLine === false;
}
/** A retry is set up: on its pause, or waiting for the browser to be back online. */
function retryPending(): boolean {
  return retryTimer !== undefined || retryWhenOnline;
}
function clearRetry() {
  clearTimeout(retryTimer);
  retryTimer = undefined;
  retryWhenOnline = false;
  retryPause = HOSTED_GAMES_RETRY_FIRST_MS;
}
function clearReadDeadline() {
  clearTimeout(readDeadline);
  readDeadline = undefined;
}
/**
 * After the identity's load failed: online, arm the timer for the pause, whatever screens there are; offline, wait for
 * the browser to be back online (HOSTED_GAMES_RETRY_FIRST_MS).
 */
function scheduleRetry() {
  if (dbHydrated || dbHydratePromise || retryPending()) return;
  if (browserOffline()) {
    retryWhenOnline = true;
    return;
  }
  const armedFor = identity;
  const wait = retryPause;
  retryPause = Math.min(retryPause * 2, HOSTED_GAMES_RETRY_MAX_MS);
  retryTimer = setTimeout(() => {
    retryTimer = undefined;
    if (armedFor !== identity) return;
    // Offline: the retry waits for the browser's `online` event, also with no screen showing the list, so a screen
    // that opens while still offline sends nothing (as after a failure while offline: scheduleRetry).
    if (browserOffline()) {
      retryWhenOnline = true;
      return;
    }
    // Online, and no screen shows the list (subscribeList): nothing goes now, and none is set up. The next screen to
    // show it sends the load at once (getSnapshot), also if the browser has gone offline by then, unless Try again, a
    // change of identity or the auth handler's reload comes first. The pause stays as it has grown.
    if (listSubscribers.size === 0) return;
    ensureDbHydrated();
  }, wait);
}
let realtimeAttached = false;
// Catch-up loads after the hosted_games channel (re)joins: one at a time, with one more run if another join
// arrives meanwhile, and one right after the first load if the channel joined before that load finished. One sent as an
// identity the store has since left holds nothing back: startNewIdentity lets the next one go at once, and when it
// answers (fetchAll drops it) it leaves the new identity's catch-ups alone.
let resyncInFlight = false;
let resyncAgain = false;
let resyncAfterFirstLoad = false;
function resync() {
  if (!dbLoadedOnce) {
    resyncAfterFirstLoad = true;
    return;
  }
  if (resyncInFlight) {
    resyncAgain = true;
    return;
  }
  resyncInFlight = true;
  const sentUnder = identity;
  fetchAll()
    .catch(() => {
      /* keep the cache; the next join or auth event loads again */
    })
    .finally(() => {
      if (sentUnder !== identity) return;
      resyncInFlight = false;
      if (resyncAgain) {
        resyncAgain = false;
        resync();
      }
    });
}
const EMPTY = "[]";
let snapshotCache = EMPTY;

function recomputeSnapshot() {
  snapshotCache = cache.length === 0 ? EMPTY : JSON.stringify(cache);
}

function loadLocal() {
  if (loaded || typeof window === "undefined") return;
  loaded = true;
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    const arr = raw ? JSON.parse(raw) : [];
    if (Array.isArray(arr)) cache = arr;
  } catch {
    cache = [];
  }
  recomputeSnapshot();
}

function saveLocal() {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(cache));
  } catch {
    /* ignore quota errors */
  }
}

function emit() {
  recomputeSnapshot();
  saveLocal();
  listeners.forEach((l) => l());
}

function subscribe(cb: () => void) {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

/**
 * Subscribe a screen that shows the list (useHostedGames only): it is told of every change like any subscriber, and
 * while it is subscribed it counts as a screen using the store for the retry after a failed load
 * (HOSTED_GAMES_RETRY_FIRST_MS).
 */
function subscribeList(cb: () => void) {
  listeners.add(cb);
  listSubscribers.add(cb);
  return () => {
    listeners.delete(cb);
    listSubscribers.delete(cb);
  };
}

function getSnapshot() {
  loadLocal();
  ensureDbHydrated();
  ensureRealtime();
  return snapshotCache;
}

// ---------- DB row <-> Game mapping ----------

type DbRow = {
  id: string;
  host_id: string;
  hidden_at?: string | null;

  sport: string;
  title: string;
  date: string;
  duration: string;
  ends_at?: string | null;
  all_day?: boolean | null;
  timezone?: string | null;
  location: string;
  neighborhood: string;
  distance_mi: number | string | null;
  lat: number | string | null;
  lng: number | string | null;
  max_players: number;
  joined: number;
  skill: string;
  price: number | string;
  indoor: boolean;
  is_private: boolean;
  urgent: boolean | null;
  trending: boolean | null;
  image: string;
  description: string;
  equipment: string[] | null;
  status: string | null;
  cancelled_at?: string | null;
  cancellation_reason?: string | null;
  completed_at?: string | null;
  joins_closed: boolean;
  signup_cutoff_min?: number | null;
  cancel_cutoff_min?: number | null;
  min_age?: number | null;
  max_age?: number | null;
  host_snapshot: { name?: string; username?: string; avatar?: string; rating?: number } | null;
  positions_needed?: Record<string, number> | null;
  team_id?: string | null;
  org_id?: string | null;
  org_official?: boolean | null;
  series_id?: string | null;
  rrule?: unknown;
  min_players?: number | null;
  allow_waitlist?: boolean | null;
  cancellation_policy?: string | null;
  cancellation_notes?: string | null;
  game_rules?: string | null;
};

/**
 * Games are publicly readable, so only intentionally public host fields may be
 * denormalized onto the row. Never contact details or private profile fields.
 */
function publicHostSnapshot(host: unknown) {
  const h = (host ?? {}) as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
  const snap: { name?: string; username?: string; avatar?: string; rating?: number } = {};
  if (str(h.name)) snap.name = str(h.name);
  if (str(h.username)) snap.username = str(h.username);
  if (str(h.avatar)) snap.avatar = str(h.avatar);
  if (typeof h.rating === "number" && Number.isFinite(h.rating)) snap.rating = h.rating;
  return snap;
}

function rowToGame(r: DbRow): Game {
  const snap = r.host_snapshot ?? {};
  return {
    id: r.id,
    sport: r.sport as Sport,
    title: r.title,
    host: {
      name: snap.name ?? "Host",
      username: snap.username ?? "@host",
      avatar: snap.avatar ?? "H",
      rating: snap.rating ?? 5,
    },
    hostUserId: r.host_id,
    date: r.date,
    duration: r.duration,
    location: r.location,
    neighborhood: r.neighborhood,
    distanceMi: r.distance_mi == null ? null : Number(r.distance_mi),
    lat: r.lat == null ? null : Number(r.lat),
    lng: r.lng == null ? null : Number(r.lng),
    maxPlayers: r.max_players,
    joined: r.joined,
    skill: r.skill as Game["skill"],
    price: Number(r.price) || 0,
    indoor: !!r.indoor,
    isPrivate: !!r.is_private,
    hidden: !!r.hidden_at,
    urgent: r.urgent ?? undefined,
    trending: r.trending ?? undefined,
    image: resolveSportAsset(r.image) || imageFor(r.sport as Sport),
    description: r.description,
    equipment: r.equipment ?? [],
    status: (r.status as Game["status"]) ?? undefined,
    cancelledAt: r.cancelled_at ?? null,
    cancellationReason: r.cancellation_reason ?? null,
    completedAt: r.completed_at ?? null,
    joinsClosed: !!r.joins_closed,
    signupCutoffMin: Number(r.signup_cutoff_min ?? 0) || 0,
    cancelCutoffMin: normalizeCutoff(r.cancel_cutoff_min),
    minAge: r.min_age ?? null,
    maxAge: r.max_age ?? null,
    positionsNeeded: (r.positions_needed ?? {}) as Record<string, number>,
    teamId: r.team_id ?? undefined,
    orgId: r.org_id ?? undefined,
    orgOfficial: r.org_id ? !!r.org_official : undefined,
    seriesId: r.series_id ?? null,
    repeat: repeatOf(r.rrule),
    endsAt: r.ends_at ?? null,
    allDay: !!r.all_day,
    timezone: r.timezone ?? null,
    minPlayers: Number(r.min_players ?? 0) || 0,
    allowWaitlist: r.allow_waitlist ?? true,
    cancellationPolicy: r.cancellation_policy ?? "flexible",
    cancellationNotes: r.cancellation_notes ?? null,
    gameRules: r.game_rules ?? null,
  } as Game;
}

function gameToInsertRow(g: Game): TablesInsert<"hosted_games"> {
  return {
    id: g.id,
    host_id: g.hostUserId as string,
    sport: g.sport,
    title: g.title,
    date: g.date,
    duration: g.duration,
    location: g.location,
    neighborhood: g.neighborhood ?? "",
    distance_mi: g.distanceMi ?? null,
    lat: g.lat ?? null,
    lng: g.lng ?? null,
    max_players: g.maxPlayers,
    joined: g.joined ?? 0,
    skill: g.skill,
    price: g.price ?? 0,
    indoor: !!g.indoor,
    is_private: !!g.isPrivate,
    urgent: !!g.urgent,
    trending: !!g.trending,
    image:
      g.image && resolveSportAsset(g.image) !== imageFor(g.sport) ? toStoredCover(g.image) : "",
    description: g.description ?? "",
    equipment: g.equipment ?? [],
    status: g.status ?? null,
    joins_closed: !!(g as { joinsClosed?: boolean }).joinsClosed,
    signup_cutoff_min: Number((g as { signupCutoffMin?: number }).signupCutoffMin ?? 0) || 0,
    min_age: (g as { minAge?: number | null }).minAge ?? null,
    max_age: (g as { maxAge?: number | null }).maxAge ?? null,
    host_snapshot: publicHostSnapshot(g.host) as TablesInsert<"hosted_games">["host_snapshot"],
    positions_needed: (g.positionsNeeded ?? {}) as TablesInsert<"hosted_games">["positions_needed"],
    ...(g.teamId ? { team_id: g.teamId } : {}),
    ...(g.orgId ? { org_id: g.orgId } : {}),
    ...(g.seriesId ? { series_id: g.seriesId } : {}),
    ...(g.endsAt ? { ends_at: g.endsAt } : {}),
    all_day: !!g.allDay,
    ...(g.timezone ? { timezone: g.timezone } : {}),
    min_players: Number(g.minPlayers ?? 0) || 0,
    allow_waitlist: g.allowWaitlist ?? true,
    cancellation_policy: g.cancellationPolicy || "flexible",
    cancellation_notes: g.cancellationNotes ?? null,
    cancel_cutoff_min: normalizeCutoff(g.cancelCutoffMin),
    game_rules: g.gameRules ?? null,
  } as TablesInsert<"hosted_games">;
}

// ---------- DB hydration + realtime ----------

/**
 * The games a full read answered, with every game a realtime change touched after `since` (the change count when the
 * read went out) as that change left it: kept in its changed form, left out when the change deleted or hid it, and
 * added when the change brought it in after the read was answered. A game whose row in the cache came from a read by id
 * sent after this full read (`sentAt`, its send number) is kept as that read left it the same way, also when the full
 * read left it out. Every other game is as the read answered it, a row read by id before this full read was sent
 * included: that row is older, whichever answered first.
 */
function keepLaterChanges(read: Game[], since: number, sentAt: number): Game[] {
  const newer = (id: string) => changedSince(id, since) || byIdRowSentAfter(id, sentAt);
  const out: Game[] = [];
  const inRead = new Set<string>();
  for (const g of read) {
    inRead.add(g.id);
    if (!newer(g.id)) {
      out.push(g);
      continue;
    }
    const live = cache.find((x) => x.id === g.id);
    if (live) out.push(live);
  }
  for (const g of cache) {
    if (!inRead.has(g.id) && g.hostUserId && newer(g.id)) out.push(g);
  }
  return out;
}

// The send number (readsSent) of the newest full read whose answer was applied. Two full reads can be out at once (an
// auth change while the first load is out, a catch-up, a Retry while a load is out), and they can answer in either
// order: an answer from a full read sent earlier than one already applied is older, so it is dropped. A read by id sent
// before that full read is older than it too: its answer is not cached (readHostedGame), unless it is a row no full read
// can list (fullReadCanList), which that full read says nothing about.
let newestFullReadApplied = 0;

/**
 * Whether a full read (fetchAll) can list this row: its query's only filter, `hidden_at` is null. A full read never
 * lists any other row (a game its host or a moderator hid, which the database still shows its host, and its players
 * when only the host hid it, by id), so its leaving such a game out says nothing about it (readHostedGame). Change this
 * with fetchAll's filters.
 */
function fullReadCanList(r: DbRow): boolean {
  return r.hidden_at == null;
}

/**
 * Rows per page of a full read. The server cuts an answer at its own row limit (1,000 unless the project lowers it) and
 * does not say so, so a page with fewer rows than this is the last one. Never ask for more than that limit.
 */
const GAMES_PAGE_ROWS = 1000;

/**
 * Read every game and replace the cache with the answer (keepLaterChanges). False when the read was sent as an identity
 * the store has since left: nothing was applied, and its answer says nothing about the current identity's load.
 *
 * The read goes page by page in id order, each page from the last id of the one before, so a game added, moved to
 * another date or deleted meanwhile never shifts another one out of the read. It is still one read: it counts as sent
 * when its first page is, it applies once, when complete, and a page that fails fails all of it. `onNextPage` runs as
 * each page after the first is sent.
 */
async function fetchAll(onNextPage?: () => void): Promise<boolean> {
  const since = changeCount;
  const sentUnder = identity;
  const sentAt = ++readsSent;
  const rows: DbRow[] = [];
  for (;;) {
    let page = supabase
      .from("hosted_games")
      .select("*")
      // Moderator-hidden games must never surface in the feed or on the map. fullReadCanList states this filter for a
      // row read by id: change the two together.
      .is("hidden_at", null);
    const last: DbRow | undefined = rows[rows.length - 1];
    if (last) page = page.gt("id", last.id);
    const { data, error } = await page.order("id", { ascending: true }).limit(GAMES_PAGE_ROWS);
    if (error) throw error;
    if (sentUnder !== identity) return false;
    if (sentAt < newestFullReadApplied) return true;
    const got = (data as DbRow[] | null) ?? [];
    rows.push(...got);
    if (got.length < GAMES_PAGE_ROWS) break;
    onNextPage?.();
  }
  newestFullReadApplied = sentAt;
  // The list goes by date. The rows came in id order and the sort is stable, so games at the same time stay in id order.
  rows.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  const games = keepLaterChanges(rows.map(rowToGame), since, sentAt);
  // Keep the games only this device holds (no hostUserId, not in the database): this copy is the only one.
  const dbIds = new Set(games.map((g) => g.id));
  const deviceOnly = cache.filter((g) => !dbIds.has(g.id) && !g.hostUserId);
  cache = [...games, ...deviceOnly];
  emit();
  return true;
}

function ensureDbHydrated() {
  if (dbHydrated || typeof window === "undefined") return;
  if (dbHydratePromise) return;
  // After a failure the next load waits for its retry (scheduleRetry): every read of the store would otherwise send
  // one, and reporting the failure re-reads the store.
  if (retryPending()) return;
  // While the store reads which session this tab holds, the full read waits for it and then goes as that session
  // (startNewIdentity's `heldSession`).
  if (heldSessionRead) return;
  // An earlier load can still be out (an auth change, or retryHostedGames, sends another without waiting for it). Its
  // answer, if it comes, is used like any other; its failure says nothing about the newer load, so only the newest one
  // reports one, and not once an earlier one has loaded the store. A load sent as an identity the store has since left
  // applies nothing (fetchAll), so it does not count as loaded either: startNewIdentity has sent the new identity's.
  const startDeadline = () => {
    clearReadDeadline();
    readDeadline = setTimeout(() => {
      readDeadline = undefined;
      if (dbHydratePromise !== attempt || dbHydrated) return;
      // Not answered in time: say so (Try again), and keep waiting for it. No retry goes beside it.
      setLoadStatus("error");
    }, HOSTED_GAMES_READ_DEADLINE_MS);
  };
  // Each page has the whole deadline to itself. A load that is no longer the newest leaves the newer one's alone.
  const attempt: Promise<void> = fetchAll(() => {
    if (dbHydratePromise !== attempt) return;
    startDeadline();
    // A screen with a wait of its own for the games starts it over as well (useHostedGamesPagesSent).
    pagesSent += 1;
    listeners.forEach((l) => l());
  })
    .then((current) => {
      if (!current) return;
      dbHydrated = true;
      dbLoadedOnce = true;
      clearReadDeadline();
      clearRetry();
      setLoadStatus("ready");
      if (resyncAfterFirstLoad) {
        resyncAfterFirstLoad = false;
        resync();
      }
    })
    .catch(() => {
      if (dbHydratePromise !== attempt) return;
      dbHydratePromise = null;
      clearReadDeadline();
      if (dbHydrated) return;
      // Keep the local cache, set up the next try (before saying so: that re-reads the store), and say it failed.
      scheduleRetry();
      setLoadStatus("error");
    });
  dbHydratePromise = attempt;
  startDeadline();
}

/**
 * Try the first load again now (a Retry button). Called while a load is still out, it sends another: the first answer
 * to come is used, and the newer read's answer replaces it if it comes after (fetchAll drops an older answer that comes
 * after a newer one). It drops the retry the store set up after a failure (scheduleRetry), and the pauses start over.
 * The pay page's roster count reads the game by id instead (readHostedGame), and calls this only while the store
 * reports its load failed. That can still be beside a load out: a load past its deadline
 * (HOSTED_GAMES_READ_DEADLINE_MS) reports 'error' and is still waited for, and the status stays 'error' while the
 * store's own retry is out, so a Retry then sends a second full read beside it.
 */
export function retryHostedGames() {
  if (dbHydrated) return;
  clearRetry();
  dbHydratePromise = null;
  setLoadStatus("loading");
  ensureDbHydrated();
}

// The hosted_games channel the store listens on: null until the first read of the store opens one, and after the page
// unloads. Each one is joined as one identity, the one the store read as when it was opened (openChannel), and a change
// of identity replaces it (rejoinChannel).
let realtimeChannel: RealtimeChannel | null = null;
// How many hosted_games channels this tab has opened, for each one's topic (channelTopic).
let channelsOpened = 0;

/**
 * A topic no hosted_games channel in this tab has used yet: "hosted_games:all" for the first, "hosted_games:all:2" and
 * on for the ones rejoinChannel opens. supabase.channel() hands back the channel already in its list for a topic, and a
 * removed channel stays there until the server acknowledges its leave, so a rejoin under the same topic would get the
 * dropped channel back (as for the payments panel, freshPaymentsTopic in GamePaymentsPanel). The topic is not an access
 * control: Row Level Security decides which rows a channel receives, under the token it joined with.
 */
function channelTopic(): string {
  channelsOpened += 1;
  return channelsOpened === 1 ? "hosted_games:all" : `hosted_games:all:${channelsOpened}`;
}

/**
 * Open a hosted_games channel for the identity the store reads as now, bind its changes, and make it the store's
 * channel. Nothing arrives on it until the function it returns subscribes it. A change or a status that arrives on it
 * once the store's identity has changed is ignored: the server sent it under the token the channel joined with, which
 * was the previous identity's (rejoinChannel).
 */
function openChannel(): () => void {
  const joinedAs = identity;
  const channel = supabase
    // Hold SUBSCRIBED until the server is streaming changes, so the catch-up load below runs once they flow.
    .channel(channelTopic(), { config: { postgres_changes_options: { wait: true } } })
    .on("postgres_changes", { event: "*", schema: "public", table: "hosted_games" }, (payload) => {
      if (joinedAs !== identity) return;
      const newRow = payload.new as DbRow | null;
      const oldRow = payload.old as DbRow | null;
      const changedId = newRow?.id ?? oldRow?.id;
      if (changedId) noteChange(changedId);
      if (payload.eventType === "DELETE" && oldRow) {
        cache = cache.filter((g) => g.id !== oldRow.id);
        emit();
        return;
      }
      if (newRow?.hidden_at) {
        // Just hidden by a moderator: drop it from the live cache.
        cache = cache.filter((g) => g.id !== newRow.id);
        emit();
        return;
      }
      if (newRow) {
        const g = rowToGame(newRow);
        const idx = cache.findIndex((x) => x.id === g.id);
        if (idx >= 0) cache = cache.map((x) => (x.id === g.id ? g : x));
        else cache = [g, ...cache];
        emit();
      }
    });
  realtimeChannel = channel;
  return () => {
    channel.subscribe((status) => {
      if (joinedAs !== identity) return;
      // Every join, the first included: changes made before it (since the first load, or while a phone slept or a
      // laptop was closed) were never delivered, so catch up with a load.
      if (status === "SUBSCRIBED") resync();
    });
  };
}

/** Leave the store's channel and take it out of the client's list (removeChannel finishes once the server answers). */
function dropChannel() {
  const channel = realtimeChannel;
  realtimeChannel = null;
  if (!channel) return;
  try {
    void Promise.resolve(supabase.removeChannel(channel)).catch(() => undefined);
  } catch {
    /* ignore */
  }
}

function ensureRealtime() {
  if (realtimeAttached || typeof window === "undefined") return;
  realtimeAttached = true;
  window.addEventListener("beforeunload", dropChannel);
  // As the identity the page loaded with, the channel joins at once: supabase-js puts that session's token on the
  // client when it restores it. After a change of identity, it joins as the new session, as rejoinChannel's does.
  if (identity === 0) openChannel()();
  else joinAsCurrentSession();
}

/**
 * The token the realtime client is to carry for the session supabase-js holds now: the signed-in user's access token,
 * or the project's publishable key when signed out. It is what supabase-js's own token callback for realtime answers
 * (`accessToken`, which realtime-js also reads on its heartbeat); null when the client has no such callback, so the
 * token it holds is all there is. supabase-js 2.116 always sets one.
 */
async function realtimeTokenNow(): Promise<string | null> {
  const read = supabase.realtime?.accessToken;
  return read ? await read() : null;
}

// After a failed read of the session's token, the fresh channel tries again after this long, doubling on each failure
// up to TOKEN_RETRY_MAX_MS, for as long as it is still the store's channel (joinAsCurrentSession).
const TOKEN_RETRY_MS = 1_000;
const TOKEN_RETRY_MAX_MS = 30_000;

/**
 * On a change of identity (startNewIdentity), drop the channel joined as the previous identity and join a fresh one as
 * the new session (owner decision 2026-11-29, PR #494). Until then a channel stayed joined across identities and
 * supabase-js moved it to the new token on the auth event, so a change the server sent under the previous token, a
 * private game of the person who signed out included, could still land after the change. Now nothing that arrives on
 * the dropped channel applies, however late it arrives (openChannel). Nothing is opened before the first read of the
 * store: that read opens the store's first channel (ensureRealtime), as the session of the moment.
 */
function rejoinChannel() {
  if (!realtimeAttached) return;
  dropChannel();
  joinAsCurrentSession();
}

/**
 * Open the store's channel and join it once the realtime client carries the token of the session supabase-js holds
 * now, so the server sends it what that session may see. supabase-js puts a signed-in user's token on the client
 * before the store's auth handler runs, but after a sign-out only once its own read of the session answers, and
 * realtime-js applies only the newest of its reads (setAuth with no token): one that its heartbeat starts meanwhile
 * drops an older one's answer, and a join sent before the newer one answers carries the old token. So the store reads
 * the token itself and hands it to the client (setAuth with a token, applied at once), then joins. A read that answers
 * once a later change of identity, or the page unloading, has dropped the channel hands nothing over and joins nothing:
 * that change's own read does. The join's SUBSCRIBED catches up with a full read as the new identity (resync).
 *
 * It fails closed: when the read fails (or handing the token over throws), the channel does not join, since the client
 * may still hold the previous identity's token (realtime-js keeps the token it holds when its own read fails, and
 * supabase-js's read after a sign-out is the same read). It reads again after TOKEN_RETRY_MS, doubling up to
 * TOKEN_RETRY_MAX_MS, and joins once a read answers, for as long as the channel is still the store's.
 */
function joinAsCurrentSession() {
  const join = openChannel();
  const channel = realtimeChannel;
  let failures = 0;
  const attempt = async () => {
    // A later change of identity, or the page unloading, dropped this channel before it joined.
    if (realtimeChannel !== channel) return;
    // While the store reads which session this tab holds, the token is read once that read has answered, so the join
    // goes out as that session or a later one (startNewIdentity's `heldSession`).
    const heldSession = heldSessionRead;
    if (heldSession) {
      await heldSession;
      if (realtimeChannel !== channel) return;
    }
    try {
      const token = await realtimeTokenNow();
      if (realtimeChannel !== channel) return;
      if (token) void Promise.resolve(supabase.realtime.setAuth(token)).catch(() => undefined);
    } catch {
      const wait = Math.min(TOKEN_RETRY_MAX_MS, TOKEN_RETRY_MS * 2 ** failures);
      failures += 1;
      setTimeout(() => void attempt(), wait);
      return;
    }
    join();
  };
  void attempt();
}

/**
 * The store now reads as someone else (the auth handler below), or is told the signed-in person's state must go
 * (resetPerUserClientState, before a sign-out or after a switch of account). Every read still out was sent as the
 * previous identity, so none of them applies: a full read is dropped (fetchAll), a read by id answers no game and
 * caches nothing (readHostedGame), and a failed delete puts nothing back (deleteHostedGame). With `forgetGames` (the
 * previous identity was signed in) the games it read are dropped from the cache, the feed and this browser's saved copy
 * at once, and none counts as read by id any more (useHostedGameJoined); only the games no account holds stay, which
 * this device alone has, as a full read keeps them. Nothing else can then write that identity's games back into the
 * saved copy, also from another tab that a reset in this one cleared it for, nor leave them there if the new read
 * fails. With `forgetGames` the store reports loading until the new identity's full read answers, fails or passes its
 * deadline (HOSTED_GAMES_READ_DEADLINE_MS). That full read goes at once, or with `heldSession` once the read of the
 * session this tab holds has answered, and the wait for that held read has no deadline of its own. From signed out the
 * status is left as it was, and nothing is dropped: those reads only ever showed the games anyone may list. The send
 * numbers of rows read by id stay: every read sent from now on is newer than all of them. The realtime channel is
 * dropped and a fresh one joined as the new session (rejoinChannel): a change that arrives on the old one, also one the
 * server sent before the change, is ignored, from signed out too.
 *
 * With `heldSession` (an auth event named a user this tab may not hold: the auth handler below), the new identity's
 * full read and the fresh channel's token read wait until that read of the session this tab holds has answered or
 * failed, so both go out as the session it saw or a later one (whose own auth event the store then sees as a change).
 * The fresh channel is opened at once, so the page unloading or a later change still drops it before it joins.
 * Returns the new identity's number.
 */
function startNewIdentity(forgetGames: boolean, heldSession?: Promise<unknown>): number {
  identity += 1;
  const now = identity;
  heldSessionRead = null;
  if (heldSession) {
    const answered = heldSession.then(
      () => undefined,
      () => undefined,
    );
    heldSessionRead = answered;
    // A read that answers after a later change of identity lets nothing go: that change cleared it, or set its own.
    void answered.then(() => {
      if (identity !== now) return;
      heldSessionRead = null;
      ensureDbHydrated();
    });
  }
  // The previous identity's failed load says nothing about this one's: its retry and its deadline go.
  clearRetry();
  clearReadDeadline();
  dbHydrated = false;
  dbHydratePromise = null;
  // Nor does its catch-up still out: the new channel's catch-up goes when it joins, not once that one answers (resync).
  resyncInFlight = false;
  resyncAgain = false;
  if (forgetGames) {
    loadLocal();
    cache = cache.filter((g) => !g.hostUserId);
    dbReadIds.clear();
    loadStatus = "loading";
    emit();
  }
  rejoinChannel();
  ensureDbHydrated();
  return now;
}

/** The user whose session this tab holds now (auth-js reads it from storage), or null when it holds none. */
async function readHeldUser(): Promise<string | null> {
  const { data, error } = await supabase.auth.getSession();
  if (error) throw error;
  return data.session?.user?.id ?? null;
}

// What the auth handler below has seen while it does not know whose session this tab holds: after an event naming a
// user it may not hold, until its read of the session answers, and for good when that read fails. It is no user id
// (Supabase's are UUIDs) and not null (signed out), so the next event naming any user, or a sign-out, is a change from
// it (trackIdentity), and that change forgets the games read meanwhile.
const HELD_SESSION_UNKNOWN = "held-session-unknown";

let followingSignedInUser = false;

/**
 * Follow who is signed in, once per page load. A change re-hydrates, so newly signed-in users pull DB rows, and drops
 * the games the previous person could read (startNewIdentity), private ones included, from this browser's saved copy
 * too (STORAGE_KEY). A SIGNED_IN for the user already loaded (re-emitted whenever any tab opens or becomes visible)
 * changes nothing, so it does not reload.
 *
 * This file calls it when it loads. The root route calls it as well, so that every page loads this file and a sign-out
 * on a page that shows no games still empties the saved copy: not every sign-out goes through resetPerUserClientState.
 * A plain `import` of this file there would not do. package.json declares that no file here has side effects, so a
 * build may leave out an import that nothing is used from.
 */
export function followSignedInUser(): void {
  if (followingSignedInUser || typeof window === "undefined") return;
  followingSignedInUser = true;
  let seenIdentity: SeenIdentity = undefined;
  supabase.auth.onAuthStateChange((event, session) => {
    const before = seenIdentity;
    const step = trackIdentity(seenIdentity, event, session);
    // An event whose session names another user than the one seen is a change of identity here, whatever the event.
    // trackIdentity counts only SIGNED_IN, USER_UPDATED and SIGNED_OUT, but supabase-js moves the realtime client to
    // the token of a TOKEN_REFRESHED too (SupabaseClient._handleTokenChanged), and reads go out as the session it
    // holds: setSession with an expired token (a parked guardian session restored to revoke it, or to switch back)
    // emits only TOKEN_REFRESHED, and another tab's TOKEN_REFRESHED reaches this one also after it signed out. Without
    // this the channel would stay joined and carry that user's changes into this identity's cache (rejoinChannel).
    // Such an event, one trackIdentity counts (SIGNED_IN, USER_UPDATED) or not, does not say that this tab holds that
    // user's session: auth-js passes another tab's events on without storing them (that tab's SIGNED_IN on every page
    // load and every time it becomes visible again among them), so one that tab sent before this one signed out (or
    // switched) arrives naming a session this tab no longer holds. So the store does not take the event's user as the
    // one it reads as: it reads the session this tab holds first, and remembers that user (or signed out) once the
    // read answers. The new identity's full read and the fresh channel's join go out after that read
    // (startNewIdentity). Until then, and for good if it fails, it has seen no one (HELD_SESSION_UNKNOWN). Taking the
    // event's user instead made a later real change to that user no change: no reload and no rejoin on a sign-in, and
    // the games read meanwhile, another user's private ones included, kept in the cache, the feed and the saved copy.
    // A real sign-in, in this tab or in another one (the session in storage is the same for every tab), reads that
    // user, so it still reloads and rejoins, once.
    const named = session?.user?.id;
    if (before !== undefined && named !== undefined && named !== before) {
      seenIdentity = HELD_SESSION_UNKNOWN;
      let readFor = 0;
      const heldUser = readHeldUser().then((user) => {
        if (identity === readFor) seenIdentity = user;
      });
      readFor = startNewIdentity(before !== null, heldUser);
      return;
    }
    seenIdentity = step.seen;
    if (!step.changed) return;
    // Signed in (or not known) to signed out: an event naming another user took the path above. Not the first event
    // this listener sees (nothing seen yet): supabase-js holds every request until it has restored its session, so the
    // reads sent before that event went out as whoever it names. A USER_UPDATED for the same user reloads (once any
    // retry set up has gone: ensureDbHydrated), but the identity is the same.
    if (before !== undefined && step.seen !== before) {
      startNewIdentity(before !== null);
      return;
    }
    dbHydrated = false;
    dbHydratePromise = null;
    ensureDbHydrated();
  });
  onPerUserReset(() => startNewIdentity(true));
  // Back online: the retry that waited for the browser to be online goes now if a screen shows the list
  // (subscribeList), and the pauses go on from where they were. Nothing goes while the retry waits on its pause, a load
  // is out, or none is set up. With no screen showing the list, it only stops waiting and leaves no retry set up, as
  // the retry's time does with none (scheduleRetry's timer).
  window.addEventListener("online", () => {
    if (!retryWhenOnline) return;
    retryWhenOnline = false;
    if (listSubscribers.size === 0) return;
    ensureDbHydrated();
  });
  // The page going away: the store's teardown drops the retry and the deadline (on a real unload its timers end with
  // the page anyway). Not on beforeunload, which also fires when the page stays (a mailto: link, a cancelled
  // navigation). A page the browser keeps in its back/forward cache (persisted) keeps both: its timers go on when it
  // is shown again.
  window.addEventListener("pagehide", (event) => {
    if (event.persisted === true) return;
    clearRetry();
    clearReadDeadline();
  });
}
followSignedInUser();

// ---------- Public API ----------

export type HostedGameInput = {
  /** Set by a caller that may send this game again: every try of one game uses the same id. */
  id?: string;
  /** An earlier try under this id may be in the table: a refusal of this one doesn't say that it isn't. */
  sentBefore?: boolean;
  sport: Sport;
  title: string;
  date: string; // ISO
  duration?: string; // e.g. "90 min"
  location: string;
  skill: Game["skill"];
  maxPlayers: number;
  price: number;
  indoor: boolean;
  isPrivate: boolean;
  description: string;
  host?: { name: string; username: string; avatar: string; rating?: number };
  hostUserId?: string;
  image?: string; // optional custom cover URL
  positionsNeeded?: Record<string, number>;
  teamId?: string;
  orgId?: string;
  signupCutoffMin?: number;
  minAge?: number | null;
  maxAge?: number | null;
  /** Shared id linking sessions of one multi-day event so the feed shows one card. */
  seriesId?: string | null;
  /** Exact end instant; the source of truth for length and "finished" checks. */
  endsAt?: string | null;
  allDay?: boolean;
  /** IANA zone the host set the wall-clock times in. */
  timezone?: string | null;
  /** Real venue coordinates from the address autocomplete / geocoder. */
  lat?: number | null;
  lng?: number | null;
  /** Game policy: minimum turnout, waitlist, cancellation terms, house rules. */
  minPlayers?: number;
  allowWaitlist?: boolean;
  cancellationPolicy?: string | null;
  cancellationNotes?: string | null;
  /** Minutes before start that cancelling counts as late / the refund rule changes. */
  cancelCutoffMin?: number;
  gameRules?: string | null;
};

/**
 * The database or the API answered and refused the insert, so this try wrote nothing: a 4xx other than a timeout, or a
 * SQLSTATE or PostgREST code other than a connection lost mid-request. The same rule as a payment claim's
 * (claimNotWritten in payments.ts, which this file does not import: the main bundle holds this one).
 */
function insertRefused(error: { code?: string | null }, status: number | undefined): boolean {
  if (status === 0) return false;
  if (status && status >= 400 && status < 500 && status !== 408) return true;
  return /^(?!08|57P0[12]|PGRST001)(?:[0-9A-Z]{5}|PGRST\w+)$/.test(error.code ?? "");
}

/**
 * Publish a game. When the insert's answer is lost or late, or says this id is already in the table (an earlier try
 * landed), or refuses a try that isn't the first (`sentBefore`: some rules are checked before the id), the row is read
 * back: this host's game is a success, marked `alreadyPublished` because it may hold an earlier try's details. Throws a
 * GameUnconfirmedError when the outcome is not known, and otherwise the refusal. A copy in this browser's list proves
 * nothing: it may be the card of an earlier try that never landed.
 */
export async function addHostedGame(
  input: HostedGameInput,
): Promise<Game & { alreadyPublished?: boolean }> {
  loadLocal();
  const id = input.id ?? newHostedGameId();
  const host = input.host
    ? {
        name: input.host.name,
        username: input.host.username,
        avatar: input.host.avatar,
        rating: input.host.rating ?? 5,
      }
    : { name: ME.name, username: ME.username, avatar: ME.avatar, rating: ME.stats.sportsmanship };
  const game: Game = {
    id,
    sport: input.sport,
    title: input.title || `${input.sport} pickup`,
    host,
    hostUserId: input.hostUserId,
    date: input.date,
    duration: input.duration?.trim() || "90 min",
    location: input.location || "TBD",
    neighborhood: "",
    distanceMi: null,
    lat: input.lat ?? null,
    lng: input.lng ?? null,
    maxPlayers: input.maxPlayers,
    joined: 0,
    skill: input.skill,
    price: input.price,
    indoor: input.indoor,
    isPrivate: input.isPrivate,
    image: input.image?.trim() || imageFor(input.sport),
    description: input.description || "",
    equipment: [],
    positionsNeeded: input.positionsNeeded ?? {},
    teamId: input.teamId,
    orgId: input.orgId,
    signupCutoffMin: input.signupCutoffMin ?? 0,
    minAge: input.minAge ?? null,
    maxAge: input.maxAge ?? null,
    seriesId: input.seriesId ?? null,
    endsAt: input.endsAt ?? null,
    allDay: !!input.allDay,
    timezone: input.timezone ?? null,
    minPlayers: Math.max(0, Number(input.minPlayers ?? 0) || 0),
    allowWaitlist: input.allowWaitlist ?? true,
    cancellationPolicy: input.cancellationPolicy || "flexible",
    cancellationNotes: input.cancellationNotes ?? null,
    cancelCutoffMin: normalizeCutoff(input.cancelCutoffMin),
    gameRules: input.gameRules ?? null,
  };

  // Optimistic local insert. A second try may find its row here already (a realtime change, a late read): that one stays.
  if (!cache.some((g) => g.id === id)) {
    cache = [game, ...cache];
    emit();
  }

  // Persist to DB when signed in.
  if (input.hostUserId) {
    const row = gameToInsertRow(game);
    try {
      const lost = { error: {}, status: 0 };
      const cancel = new AbortController();
      const answer = await within(
        supabase
          .from("hosted_games")
          .insert(row)
          .abortSignal(cancel.signal)
          .then(
            (answered) => answered,
            () => lost,
          ),
        NEW_GAME_WRITE_DEADLINE_MS,
      );
      // Given up, so it must not land later from here, as it could once a stalled token refresh answers.
      if (!answer) cancel.abort();
      const { error, status } = answer ?? lost;
      if (error) {
        const taken = gameIdTaken(error);
        const refused = taken || insertRefused(error, status);
        if (refused && !taken && !input.sentBefore) throw error;
        // The row, null when the database shows no such game, undefined when that can't be told in time.
        const there = await within(
          readHostedGame(id).catch(() => undefined),
          NEW_GAME_LOOKUP_DEADLINE_MS,
        );
        if (there && there.hostUserId === input.hostUserId) {
          return { ...there, alreadyPublished: true };
        }
        // Refused, and no game of this host has this id (someone else's may).
        if (refused && there !== undefined) throw error;
        throw new GameUnconfirmedError();
      }
    } catch (err) {
      // Roll back the local insert on failure so UI reflects reality: only this try's own copy, never the row itself.
      cache = cache.filter((g) => g !== game);
      emit();
      throw err;
    }
  }

  return game;
}

/**
 * Public, non-cancelled games tied to a facility (`hosted_games.org_id`).
 * A direct query rather than the global store so the facility page does not
 * depend on the whole feed having hydrated.
 */
export async function fetchHostedGamesForOrg(orgId: string): Promise<Game[]> {
  const { data, error } = await supabase
    .from("hosted_games")
    .select("*")
    .eq("org_id", orgId)
    .eq("is_private", false)
    .is("hidden_at", null)
    .is("org_hidden_at", null)
    .is("cancelled_at", null)
    .order("date", { ascending: true })
    .limit(100);
  if (error) throw error;
  return ((data as DbRow[] | null) ?? []).map(rowToGame);
}

/**
 * Facility owners/admins hide (or restore) a game from their facility page.
 * The RPC re-checks admin rights; the game itself stays live for its host.
 */
export async function hideGameFromOrg(gameId: string, hidden: boolean): Promise<void> {
  const { error } = await supabase.rpc("set_game_hidden_from_org", {
    _game: gameId,
    _hidden: hidden,
  });
  if (error) throw error;
}

/**
 * Hidden games the signed-in person may still see: their own as host, and ones
 * they joined or asked to join when only the host hid them. The feed leaves
 * hidden games out, so this is how the profile keeps listing them. The database
 * decides which rows come back; nothing is filtered by owner here. Without a
 * known member it throws: never "none hidden".
 *
 * It has the time limit the games themselves have (HOSTED_GAMES_READ_DEADLINE_MS): with no answer by then it
 * throws and its request is dropped, so a read that stalls becomes a failed one that can be sent again, not
 * placeholders with no end. `outer` (React Query's signal for the read) drops the request sooner.
 */
export async function fetchMyHiddenGames(outer?: AbortSignal): Promise<Game[]> {
  return readWithin(
    async (signal) => {
      // Asked without a session, the database answers as it would a visitor, and a visitor sees no hidden game: an
      // empty list with no error. A session that cannot be read (a token that has expired and would not refresh)
      // is a failed read here, never "none hidden".
      if (!(await readCurrentUserId())) {
        throw new Error("Couldn't load your games. Please try again.");
      }
      const { data, error } = await supabase
        .from("hosted_games")
        .select("*")
        .not("hidden_at", "is", null)
        .order("date", { ascending: true })
        .limit(200)
        .abortSignal(signal);
      if (error) throw error;
      return ((data as DbRow[] | null) ?? []).map(rowToGame);
    },
    outer ?? new AbortController().signal,
    HOSTED_GAMES_READ_DEADLINE_MS,
  );
}

export function getHostedGame(id: string): Game | undefined {
  loadLocal();
  return cache.find((g) => g.id === id);
}

/** `signal` cancels the read (useHostedGameLookup's per-try deadline): a cancelled read throws like any failure. */
export async function fetchHostedGame(id: string, signal?: AbortSignal): Promise<Game | null> {
  loadLocal();
  const local = cache.find((g) => g.id === id);
  if (local) return local;
  return readHostedGame(id, signal);
}

/**
 * Read one game's row from the database by id, whatever this browser saved (fetchHostedGame answers from the saved copy
 * when it holds one), and keep it: from then on useHostedGameJoined answers for it with the database's count. The pay
 * page's roster count asks for it while the store's full read is out or left the game out (usePayRosterCount): one
 * row, not every game. The row is kept with this read's send number (readsSent): a full read sent before this read
 * keeps the row when it answers (keepLaterChanges), and a full read sent after it replaces or removes it.
 *
 * The row is not kept when the cache already holds something newer for this game: a realtime change that arrived while
 * the read was out, a row read by id by a read sent after this one, or a full read sent after this read whose answer is
 * already applied. It then answers what the cache holds for the game, and null when that is nothing: a realtime change
 * deleted or hid the game, or the newer read left out a game a full read can list (fullReadCanList). The game is gone
 * for this viewer, and this older row does not bring it back into the cache, the feed or this browser's saved copy.
 *
 * A full read never lists any other row, a hidden game its host or players open by id (the game page's lookup, the pay
 * page's lookup and roster count), so for such a row a newer full read says nothing, except through a copy of the game
 * it listed (one not hidden), which is answered. Without one the row is kept as when no newer full read was applied,
 * over a hidden copy that a read by id sent before this one left. When a read by id sent after this one brought the
 * game's row and a full read sent after that removed it, the game is answered and nothing is kept: that row's count is
 * newer than this one's. The realtime rule above holds for it as for any row. Null too when the database shows this
 * viewer no such game, and when the store's identity changed while the read was out (startNewIdentity): the row was
 * read as someone else, and nothing of it is kept. `signal` cancels the read (useHostedGameLookup's tries): a cancelled
 * read throws like any failure and keeps nothing; its send number is simply never used.
 */
export async function readHostedGame(id: string, signal?: AbortSignal): Promise<Game | null> {
  loadLocal();
  const since = changeCount;
  const sentUnder = identity;
  const sentAt = ++readsSent;
  const query = supabase.from("hosted_games").select("*").eq("id", id);
  // No `hidden_at` filter: the database already hides a hidden game from
  // everyone but its host (and, when only the host hid it, its players).
  const { data, error } = await (signal ? query.abortSignal(signal) : query).maybeSingle();
  if (error) throw error;
  if (sentUnder !== identity) return null;
  if (!data) return null;

  const row = data as DbRow;
  const game = rowToGame(row);
  const live = cache.find((g) => g.id === game.id);
  const changed = changedSince(game.id, since);
  const newerRowById = byIdRowSentAfter(game.id, sentAt);
  // A full read sent after this read is applied. For a row a full read can list, what it left (a copy, or no game) is
  // newer than this row. It never lists any other row, so for a hidden game it says nothing, except through a copy it
  // listed (one not hidden): a hidden copy came from a read by id, sent before this one when newerRowById is false.
  const newerFullRead =
    sentAt < newestFullReadApplied &&
    (fullReadCanList(row) || (live !== undefined && !live.hidden));
  if (changed || newerFullRead || newerRowById) {
    if (live) {
      // What the cache holds came from the database too, so useHostedGameJoined can follow this game from here on.
      if (!dbReadIds.has(game.id)) {
        dbReadIds.add(game.id);
        emit();
      }
      return live;
    }
    // No copy: a realtime change removed the game, or a newer read left out a game a full read can list.
    if (changed || fullReadCanList(row)) return null;
    // A hidden game whose newer row read by id a full read sent after that read removed (it cannot list the game): the
    // game is there, but this older row does not put an older count back. The next read by id keeps the game again.
    return game;
  }
  const exists = cache.some((g) => g.id === game.id);
  cache = exists ? cache.map((g) => (g.id === game.id ? game : g)) : [game, ...cache];
  dbReadIds.add(game.id);
  byIdRowSentAt.set(game.id, sentAt);
  emit();
  return game;
}

/**
 * After a failed write (updateHostedGame's `undoOnError`): each patched field that still holds what the patch gave it
 * goes back to what it was before. Nothing goes back after a change of identity, or once a realtime change or a read
 * applied since the patch has put this game's row from the database in the cache: that row is what the game has.
 */
function undoPatch(
  id: string,
  patch: Partial<Game>,
  before: Game,
  written: Game,
  sent: { since: number; identity: number; fullRead: number; byIdRow: number | undefined },
) {
  if (sent.identity !== identity) return;
  if (
    changedSince(id, sent.since) ||
    newestFullReadApplied !== sent.fullRead ||
    byIdRowSentAt.get(id) !== sent.byIdRow
  ) {
    return;
  }
  let undone = false;
  cache = cache.map((g) => {
    if (g.id !== id) return g;
    const back = { ...g } as Record<string, unknown>;
    for (const key of Object.keys(patch)) {
      if (!Object.is(back[key], (written as Record<string, unknown>)[key])) continue;
      back[key] = (before as Record<string, unknown>)[key];
      undone = true;
    }
    return undone ? (back as Game) : g;
  });
  if (undone) emit();
}

/**
 * Patch a hosted game locally, and mirror the change to the DB. With `undoOnError`, a failed write puts the patched
 * fields back here (undoPatch) before it throws; without it they keep the patch. A caller with `undoOnError` sends one
 * patch of a field at a time (useHostSettingSave): a patch sent while another is out takes that one's unsaved value as
 * what to go back to. With `requireRow`, a write that changed no row (RLS leaves out a row the caller may not change,
 * with no error) is a failed write too; without it, such a write resolves as before.
 */
export async function updateHostedGame(
  id: string,
  patch: Partial<Game>,
  opts: { undoOnError?: boolean; requireRow?: boolean } = {},
): Promise<Game | undefined> {
  loadLocal();
  let before: Game | undefined;
  let updated: Game | undefined;
  cache = cache.map((g) => {
    if (g.id !== id) return g;
    before = g;
    updated = { ...g, ...patch };
    return updated;
  });
  if (!updated || !before) return undefined;
  emit();
  // What the cache was built from when the patch went out (undoPatch).
  const sent = {
    since: changeCount,
    identity,
    fullRead: newestFullReadApplied,
    byIdRow: byIdRowSentAt.get(id),
  };

  // Best-effort DB mirror; RLS restricts to the host.
  const dbPatch: TablesUpdate<"hosted_games"> = {};
  if (patch.title !== undefined) dbPatch.title = patch.title;
  if (patch.location !== undefined) dbPatch.location = patch.location;
  if (patch.neighborhood !== undefined) dbPatch.neighborhood = patch.neighborhood;
  // Venue coordinates: real geo from the autocomplete/geocoder, or null when
  // the host cleared/changed the address to something we couldn't resolve.
  if (patch.lat !== undefined) dbPatch.lat = patch.lat ?? null;
  if (patch.lng !== undefined) dbPatch.lng = patch.lng ?? null;
  if (patch.date !== undefined) dbPatch.date = patch.date;
  if (patch.duration !== undefined) dbPatch.duration = patch.duration;
  if ((patch as { endsAt?: string | null }).endsAt !== undefined) {
    (dbPatch as TablesUpdate<"hosted_games"> & { ends_at?: string | null }).ends_at =
      (patch as { endsAt?: string | null }).endsAt ?? null;
  }
  if ((patch as { allDay?: boolean }).allDay !== undefined) {
    (dbPatch as TablesUpdate<"hosted_games"> & { all_day?: boolean }).all_day = !!(
      patch as { allDay?: boolean }
    ).allDay;
  }
  if (patch.maxPlayers !== undefined) dbPatch.max_players = patch.maxPlayers;
  if (patch.price !== undefined) dbPatch.price = patch.price;
  if (patch.description !== undefined) dbPatch.description = patch.description;
  if (patch.sport !== undefined) dbPatch.sport = patch.sport;
  if (patch.skill !== undefined) dbPatch.skill = patch.skill;
  if (patch.indoor !== undefined) dbPatch.indoor = patch.indoor;
  if (patch.isPrivate !== undefined) dbPatch.is_private = patch.isPrivate;
  if (patch.image !== undefined) {
    dbPatch.image =
      patch.image && resolveSportAsset(patch.image) !== imageFor(updated.sport)
        ? toStoredCover(patch.image)
        : "";
  }
  if (patch.equipment !== undefined) dbPatch.equipment = patch.equipment;
  if (patch.status !== undefined) dbPatch.status = patch.status;
  if ((patch as { joinsClosed?: boolean }).joinsClosed !== undefined) {
    dbPatch.joins_closed = (patch as { joinsClosed?: boolean }).joinsClosed;
  }
  if ((patch as { signupCutoffMin?: number }).signupCutoffMin !== undefined) {
    dbPatch.signup_cutoff_min =
      Number((patch as { signupCutoffMin?: number }).signupCutoffMin) || 0;
  }
  if ((patch as { cancelCutoffMin?: number }).cancelCutoffMin !== undefined) {
    (dbPatch as Record<string, unknown>).cancel_cutoff_min = normalizeCutoff(
      (patch as { cancelCutoffMin?: number }).cancelCutoffMin,
    );
  }
  if ((patch as { minAge?: number | null }).minAge !== undefined) {
    dbPatch.min_age = (patch as { minAge?: number | null }).minAge ?? null;
  }
  if ((patch as { maxAge?: number | null }).maxAge !== undefined) {
    dbPatch.max_age = (patch as { maxAge?: number | null }).maxAge ?? null;
  }
  if ((patch as { minPlayers?: number }).minPlayers !== undefined) {
    dbPatch.min_players = Math.max(0, Number((patch as { minPlayers?: number }).minPlayers) || 0);
  }
  if ((patch as { allowWaitlist?: boolean }).allowWaitlist !== undefined) {
    dbPatch.allow_waitlist = !!(patch as { allowWaitlist?: boolean }).allowWaitlist;
  }
  if ((patch as { cancellationPolicy?: string | null }).cancellationPolicy !== undefined) {
    dbPatch.cancellation_policy =
      (patch as { cancellationPolicy?: string | null }).cancellationPolicy || "flexible";
  }
  if ((patch as { cancellationNotes?: string | null }).cancellationNotes !== undefined) {
    dbPatch.cancellation_notes =
      (patch as { cancellationNotes?: string | null }).cancellationNotes ?? null;
  }
  if ((patch as { gameRules?: string | null }).gameRules !== undefined) {
    dbPatch.game_rules = (patch as { gameRules?: string | null }).gameRules ?? null;
  }
  if (patch.positionsNeeded !== undefined) {
    dbPatch.positions_needed =
      patch.positionsNeeded as TablesUpdate<"hosted_games">["positions_needed"];
  }
  if ((patch as { teamId?: string | null }).teamId !== undefined) {
    const v = (patch as { teamId?: string | null }).teamId;
    (dbPatch as TablesUpdate<"hosted_games"> & { team_id?: string | null }).team_id = v ?? null;
  }
  if ((patch as { orgId?: string | null }).orgId !== undefined) {
    const v = (patch as { orgId?: string | null }).orgId;
    (dbPatch as TablesUpdate<"hosted_games"> & { org_id?: string | null }).org_id = v ?? null;
  }
  if (Object.keys(dbPatch).length > 0) {
    try {
      const write = supabase.from("hosted_games").update(dbPatch).eq("id", id);
      if (opts.requireRow) {
        const { data, error } = await write.select("id");
        if (error) throw error;
        if (!Array.isArray(data) || data.length === 0) {
          throw new Error("Couldn't save that change.");
        }
      } else {
        const { error } = await write;
        if (error) throw error;
      }
    } catch (err) {
      if (opts.undoOnError) undoPatch(id, patch, before, updated, sent);
      throw err;
    }
  }
  return updated;
}

/** Delete a hosted game locally and in the DB. */
export async function deleteHostedGame(id: string): Promise<void> {
  loadLocal();
  const prev = cache;
  const sentUnder = identity;
  cache = cache.filter((g) => g.id !== id);
  emit();
  try {
    const { error } = await supabase.from("hosted_games").delete().eq("id", id);
    if (error) throw error;
  } catch (err) {
    // The cache as it was belongs to the identity that deleted: after a change of identity it would put that identity's
    // games back (startNewIdentity), so it is not restored then.
    if (sentUnder === identity) {
      cache = prev;
      emit();
    }
    throw err;
  }
}

/**
 * Where the store's load stands. Reading it never starts a load, and a page that only reads it (or live counts:
 * useHostedGameJoined) does not keep the retries after a failed load going: only a screen that shows the list does
 * (useHostedGames).
 */
export function useHostedGamesStatus(): HostedGamesLoad {
  return useSyncExternalStore(
    subscribe,
    () => loadStatus,
    () => "loading",
  );
}

/**
 * How many pages of the store's load have been sent after a first one, counted for as long as the tab lives. Each
 * page has the load's whole time limit to itself (HOSTED_GAMES_READ_DEADLINE_MS), so a screen that limits its own
 * wait for the games starts that wait over as each page goes (useWaitedTooLong's `again`): a long list that arrives
 * in time, page by page, is then never called late. Reading it never starts a load.
 */
export function useHostedGamesPagesSent(): number {
  return useSyncExternalStore(
    subscribe,
    () => pagesSent,
    () => 0,
  );
}

/**
 * Live player count of one hosted game: hosted_games.joined, which the
 * game_participants_sync_count trigger sets to the game's participant rows on
 * every join and leave, and which reaches this store through its hosted_games
 * realtime channel. Undefined until the store has loaded from the database (a
 * copy restored from localStorage may be stale), unless this game itself was
 * read from the database by id (fetchHostedGame), and for a game it does not
 * hold, so callers keep the count on the game object they already have.
 *
 * Reading it never starts a load or a channel; pages that list games already
 * keep this store live. Nor does a page that only reads it keep the retries
 * after a failed load going: only a screen that shows the list does
 * (useHostedGames, HOSTED_GAMES_RETRY_FIRST_MS).
 */
export function useHostedGameJoined(gameId: string | undefined): number | undefined {
  const joined = useSyncExternalStore(
    subscribe,
    () => {
      if (!gameId || (!dbLoadedOnce && !dbReadIds.has(gameId))) return -1;
      const game = cache.find((g) => g.id === gameId);
      return typeof game?.joined === "number" ? game.joined : -1;
    },
    () => -1,
  );
  return joined < 0 ? undefined : joined;
}

/**
 * The games the store holds. Reading them sends the load and opens the channel (getSnapshot), and a screen that shows
 * them is the only kind that keeps the retries after a failed load going (subscribeList).
 */
export function useHostedGames(): Game[] {
  const snap = useSyncExternalStore(subscribeList, getSnapshot, () => EMPTY);
  return snap === EMPTY ? [] : (JSON.parse(snap) as Game[]);
}
