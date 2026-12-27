import { useEffect, useSyncExternalStore } from "react";
import { splitTeamAvatar, teamAvatarDisplay, teamInitials, teamLogoUrl } from "@/lib/team-avatar";
import {
  ORGS,
  resolveSportAsset,
  toStoredCover,
  type Org,
  type OrgKind,
  type Sport,
} from "./sample-data";
import { supabase } from "@/integrations/supabase/client";
import { liveChannel, onLive } from "@/lib/realtime-channel";
import { trackIdentity, type SeenIdentity } from "@/lib/auth-identity";
import {
  createTeam,
  deleteTeam,
  listTeams,
  updateTeam,
  type TeamPatchField,
} from "./teams.functions";
import { normalizeCutoff } from "@/lib/cancel-window";
import { readWithin } from "@/lib/read-within";
import { FEATURE_ERROR_MESSAGES } from "@/lib/user-error";

type TeamRow = {
  id: string;
  owner_id: string | null;
  kind: string;
  name: string;
  handle: string;
  tagline: string;
  city: string;
  founded: number | null;
  sports: string[];
  bio: string;
  achievements: string[];
  accent: string;
  avatar: string;
  avatar_url?: string | null;
  cover: string;
  league: string | null;
  home_court: string | null;
  wins: number;
  losses: number;
  staff: unknown;
  credentials: string[];
  rate_per_hour: number | null;
  skill_min: number;
  skill_max: number;
  followers: number;
  verified: boolean;
  format: string | null;
  formats: unknown;
  venues: string[] | null;
  venue_addresses: unknown;
  venue_geo: unknown;
  primary_venue: string | null;
  cadence: string | null;
  cadences: unknown;
  positions_needed: unknown;
  rating_system: string | null;
  rating_min: string | null;
  rating_max: string | null;
  distances: string[] | null;
  session_types: string[] | null;
  age_groups?: string[] | null;
  availability_slots: unknown;
  availability_overrides: unknown;
  availability_rules: unknown;
  timezone: string | null;
  cancel_cutoff_min?: number | null;
  refund_rule?: string | null;
  late_refund_pct?: number | null;
  updated_at?: string;
};
/** Every column of a TeamRow. The editors store what they were given, so one left out here would be emptied. */
const TEAM_ROW_COLUMNS =
  "id,owner_id,kind,name,handle,tagline,city,founded,sports,bio,achievements,accent,avatar,avatar_url,cover,league,home_court,wins,losses,staff,credentials,rate_per_hour,skill_min,skill_max,followers,verified,format,formats,venues,venue_addresses,venue_geo,primary_venue,cadence,cadences,positions_needed,rating_system,rating_min,rating_max,distances,session_types,age_groups,availability_slots,availability_overrides,availability_rules,timezone,cancel_cutoff_min,refund_rule,late_refund_pct,updated_at";

const myOrgIds = new Set<string>();
const ownerByOrgId = new Map<string, string | null>();
const listeners = new Set<() => void>();
let version = 0;
let hydratePromise: Promise<void> | null = null;
let currentUserId: string | null = null;
let joinLiveTeams: ((token: string) => void) | null = null;
/** Each page's writes that still wait for an answer: its creation, its saves, its deletion. */
const writesUnderWay = new Map<string, Promise<void>>();
/**
 * How long an editor waits for the answer to a write, and then for the page itself: a lost answer never comes. The write
 * goes on after that, but a read that is given up starts over the next time. So it gets long enough to bring several
 * large photos over a slow connection.
 */
const WRITE_WAIT_MS = 30_000;
const READ_WAIT_MS = 300_000;
/**
 * The row each page here was made from. `updated_at` is only in it while the page is that stored row exactly. A page
 * that shows a save still under way has no row.
 */
const rowOf = new WeakMap<Org, TeamRow>();

function emit() {
  version++;
  listeners.forEach((l) => l());
}

function rowToOrg(row: TeamRow): Org {
  const kind: OrgKind = row.kind === "coach" ? "coach" : "team";
  const staff = Array.isArray(row.staff)
    ? (row.staff as { name: string; role: string; avatar: string }[])
    : [];
  const positionsNeeded =
    row.positions_needed && typeof row.positions_needed === "object"
      ? (row.positions_needed as Record<string, Record<string, number>>)
      : {};
  return {
    id: row.id,
    kind,
    name: row.name,
    handle: row.handle,
    tagline: row.tagline,
    city: row.city,
    founded: row.founded ?? new Date().getFullYear(),
    sports: (row.sports as Sport[]) ?? [],
    verified: row.verified,
    cover: resolveSportAsset(row.cover),
    avatar: teamAvatarDisplay(row),
    avatarUrl: teamLogoUrl(row) ?? undefined,
    avatarInitials: teamInitials(row),
    accent: row.accent,
    followers: row.followers,
    roster: kind === "team" ? staff.length : 0,
    bio: row.bio,
    achievements: row.achievements ?? [],
    credentials: kind === "coach" ? (row.credentials ?? []) : undefined,
    ratePerHour: kind === "coach" ? (row.rate_per_hour ?? undefined) : undefined,
    rating: undefined,
    reviews: undefined,
    league: kind === "team" ? (row.league ?? undefined) : undefined,
    record: kind === "team" ? { w: row.wins, l: row.losses } : undefined,
    homeCourt: kind === "team" ? (row.home_court ?? undefined) : undefined,
    staff: kind === "team" ? staff : undefined,
    skillRange: { min: row.skill_min, max: row.skill_max },
    format: row.format ?? undefined,
    formats: Array.isArray(row.formats)
      ? (row.formats as string[])
      : row.format
        ? [row.format]
        : [],
    venues: row.venues ?? [],
    venueAddresses: Array.isArray(row.venue_addresses) ? (row.venue_addresses as string[]) : [],
    venueGeo: Array.isArray(row.venue_geo)
      ? (row.venue_geo as { address: string; placeId: string; lat: number; lng: number }[])
      : [],
    primaryVenue: kind === "coach" ? (row.primary_venue ?? undefined) : undefined,
    cadence: row.cadence ?? undefined,
    cadences: Array.isArray(row.cadences)
      ? (row.cadences as string[])
      : row.cadence
        ? [row.cadence]
        : [],
    positionsNeeded,
    ratingSystem: (row.rating_system as Org["ratingSystem"]) ?? undefined,
    ratingMin: row.rating_min ?? undefined,
    ratingMax: row.rating_max ?? undefined,
    distances: row.distances ?? [],
    sessionTypes: row.session_types ?? [],
    ageGroups: row.age_groups ?? [],
    availabilitySlots:
      kind === "coach" && Array.isArray(row.availability_slots)
        ? (row.availability_slots as Org["availabilitySlots"])
        : [],
    availabilityOverrides:
      kind === "coach" && Array.isArray(row.availability_overrides)
        ? (row.availability_overrides as Org["availabilityOverrides"])
        : [],
    availabilityRules:
      kind === "coach" && Array.isArray(row.availability_rules)
        ? (row.availability_rules as Org["availabilityRules"])
        : [],
    timezone: kind === "coach" ? (row.timezone ?? undefined) : undefined,
    cancelCutoffMin: kind === "coach" ? normalizeCutoff(row.cancel_cutoff_min) : undefined,
    refundRule: kind === "coach" ? (row.refund_rule ?? "until_cutoff") : undefined,
    lateRefundPct: kind === "coach" ? Number(row.late_refund_pct ?? 0) || 0 : undefined,
    upcoming: [],
    posts: [],
  };
}

/** `avatar` (initials) and, only when there is one, `avatar_url` (logo) for a new team. */
function teamAvatarColumns(org: Org) {
  const cols = splitTeamAvatar({
    avatar: org.avatarInitials ?? org.avatar,
    avatarUrl: org.avatarUrl,
  });
  return {
    avatar: cols.avatar ?? "",
    // Only sent when set, so teams without a logo never depend on the column.
    ...(cols.avatar_url ? { avatar_url: cols.avatar_url } : {}),
  };
}

function orgToInsert(org: Org) {
  return {
    id: org.id,
    kind: org.kind,
    name: org.name,
    handle: org.handle,
    tagline: org.tagline,
    city: org.city,
    founded: org.founded,
    sports: org.sports,
    bio: org.bio,
    achievements: org.achievements,
    accent: org.accent,
    ...teamAvatarColumns(org),
    cover: toStoredCover(org.cover),
    league: org.league ?? null,
    home_court: org.homeCourt ?? null,
    wins: org.record?.w ?? 0,
    losses: org.record?.l ?? 0,
    staff: org.staff ?? [],
    credentials: org.credentials ?? [],
    rate_per_hour: org.ratePerHour ?? null,
    skill_min: org.skillRange?.min ?? 1,
    skill_max: org.skillRange?.max ?? 5,
    format: org.formats?.[0] ?? org.format ?? null,
    formats: org.formats ?? (org.format ? [org.format] : []),
    venues: org.venues ?? [],
    venue_addresses: org.venueAddresses ?? [],
    verified_venues: org.verifiedVenues ?? org.venueAddresses ?? [],
    venue_geo: org.venueGeo ?? [],
    primary_venue: org.kind === "coach" ? (org.primaryVenue ?? null) : null,
    cadence: org.cadences?.[0] ?? org.cadence ?? null,
    cadences: org.cadences ?? (org.cadence ? [org.cadence] : []),
    positions_needed: org.positionsNeeded ?? {},
    rating_system: org.ratingSystem ?? null,
    rating_min: org.ratingMin ?? null,
    rating_max: org.ratingMax ?? null,
    distances: org.distances ?? [],
    session_types: org.sessionTypes ?? [],
    // Only sent when set, so profiles that don't use it never depend on the column.
    ...(org.ageGroups?.length ? { age_groups: org.ageGroups } : {}),
    availability_slots: org.kind === "coach" ? (org.availabilitySlots ?? []) : [],
    availability_overrides: org.kind === "coach" ? (org.availabilityOverrides ?? []) : [],
    availability_rules: org.kind === "coach" ? (org.availabilityRules ?? []) : [],
    timezone: org.kind === "coach" ? (org.timezone ?? undefined) : undefined,
  };
}

function mergeRow(row: TeamRow) {
  const org = rowToOrg(row);
  ownerByOrgId.set(row.id, row.owner_id);
  if (currentUserId && row.owner_id === currentUserId) myOrgIds.add(row.id);
  const idx = ORGS.findIndex((o) => o.id === org.id);
  const page = idx === -1 ? org : { ...ORGS[idx], ...org };
  if (idx === -1) ORGS.unshift(page);
  else ORGS[idx] = page;
  rowOf.set(page, row);
}

/**
 * Who is signed in, from the session this browser holds (see current-user-id.ts: the id only
 * marks which teams are the viewer's own; every team write is checked by RLS). Returns that
 * session's access token for the team list call below.
 */
async function refreshCurrentUser(): Promise<string | null> {
  let token: string | null = null;
  try {
    const { data } = await supabase.auth.getSession();
    currentUserId = data.session?.user?.id ?? null;
    token = data.session?.access_token ?? null;
  } catch {
    currentUserId = null;
  }
  // Re-scan ownership map
  myOrgIds.clear();
  if (currentUserId) {
    for (const [id, owner] of ownerByOrgId) {
      if (owner === currentUserId) myOrgIds.add(id);
    }
  }
  return token;
}

// True once the first load has finished, whether or not it succeeded. Until then
// an empty list means "not here yet", not "there are none".
let settled = false;

// Team list calls, numbered as they are sent. A load after an identity change or after SUBSCRIBED
// can be out while an earlier one still is, and they can answer in either order: an answer from a
// call sent earlier must not merge its older rows over a later one's.
let teamLoadsSent = 0;
let newestTeamLoadApplied = 0;

export async function hydrateOrgs(): Promise<void> {
  if (hydratePromise) return hydratePromise;
  // Each check below runs after an await, once `attempt` is set.
  let attempt: Promise<void> | null = null;
  attempt = (async () => {
    try {
      const token = await refreshCurrentUser();
      // The full team list needs a session. A signed-out visitor (and the
      // server, which has no session) reads the public preview instead, and
      // we stay un-hydrated so the next call after sign-in loads it.
      if (!currentUserId || !token) {
        if (hydratePromise === attempt) hydratePromise = null;
        return;
      }
      joinLiveTeams?.(token);
      // Send the session's token with the call ourselves. This load can start while the app
      // is still booting (the auth client announces the stored session as SIGNED_IN at
      // startup), before TanStack Start has installed the global middleware that attaches it
      // (src/start.ts), and the call then reached the server with no token and failed.
      const loadNo = ++teamLoadsSent;
      const rows = (await listTeams({
        headers: { Authorization: `Bearer ${token}` },
      })) as TeamRow[];
      if (loadNo > newestTeamLoadApplied) {
        newestTeamLoadApplied = loadNo;
        for (const row of rows) mergeRow(row);
      }
      settled = true;
      emit();
    } catch (e) {
      console.error("[org-store] hydrate failed", e);
      // Let the next caller try again instead of reading this failure for the life of the page.
      if (hydratePromise === attempt) hydratePromise = null;
      settled = true;
      emit();
    }
  })();
  hydratePromise = attempt;
  return attempt;
}

// Re-hydrate on auth change so ownership flags flip immediately.
// A SIGNED_IN for the user already loaded (re-emitted whenever any tab opens
// or becomes visible) changes nothing, so it does not reload.
if (typeof window !== "undefined") {
  let seenIdentity: SeenIdentity = undefined;
  supabase.auth.onAuthStateChange((event, session) => {
    const step = trackIdentity(seenIdentity, event, session);
    seenIdentity = step.seen;
    if (step.changed) {
      hydratePromise = null;
      if (event === "SIGNED_OUT") {
        // Whole rows are for signed-in viewers; don't keep them in memory after sign-out.
        settled = false;
        ORGS.length = 0;
        myOrgIds.clear();
        ownerByOrgId.clear();
        emit();
      }
      void hydrateOrgs();
    }
  });

  // Realtime: reflect inserts/updates/deletes from any client instantly. teams is in the
  // supabase_realtime publication, so the join can wait until its changes are live.
  const channel = liveChannel("public:teams").on(
    "postgres_changes",
    { event: "*", schema: "public", table: "teams" },
    (payload) => {
      // A signed-out visitor only ever gets a few public columns, never a whole row.
      if (!currentUserId) return;
      if (payload.eventType === "DELETE") {
        const oldRow = payload.old as { id?: string } | null;
        const id = oldRow?.id;
        if (!id) return;
        const idx = ORGS.findIndex((o) => o.id === id);
        if (idx !== -1) ORGS.splice(idx, 1);
        myOrgIds.delete(id);
        ownerByOrgId.delete(id);
        emit();
        return;
      }
      let row = payload.new as TeamRow | null;
      if (!row?.id) return;
      // A change can come without some of its values. Supabase leaves every value over 64 bytes out of one larger than
      // 1 MB, which one staff photo can reach, and says so in `errors`. And a channel that rejoined with only a visitor's
      // rights gets only a visitor's columns, without `owner_id`. Keep the missing values as they are here. The page is
      // then not what is stored, so its row goes without `updated_at`. A change saved from here is left alone: the save's
      // answer brings the whole row.
      if (payload.errors?.length || !("owner_id" in row)) {
        const page = getOrgById(row.id);
        const held = page && rowOf.get(page);
        if (writesUnderWay.has(row.id) || held?.updated_at === row.updated_at) return;
        row = { ...held, ...row, updated_at: undefined };
      }
      mergeRow(row);
      emit();
    },
  );
  // The first load as a signed-in user joins the channel, with that session's token. Joined any earlier, it would get
  // a signed-out visitor's few columns for as long as the page is open, since realtime-js doesn't pass a new token to
  // a channel that is still joining, and the rest of each change would be missing here.
  joinLiveTeams = (token) => {
    joinLiveTeams = null;
    void supabase.realtime?.setAuth(token);
    // A team list answered before the changes were live, or a change made while the channel was
    // down, would otherwise be missed until the next identity change. So on every SUBSCRIBED,
    // the first included, read the list again: hydrateOrgs is memoized, so clear it first, as an
    // identity change does. This also covers a first load still in flight, since its call may
    // have been sent before the changes were live. Signed out there is nothing to re-read, and
    // signing in loads the list anyway.
    channel.subscribe(
      onLive(() => {
        if (!currentUserId) return;
        hydratePromise = null;
        void hydrateOrgs();
      }),
    );
  };
}

/** Lets the page's editor wait until `write` is answered. */
function registerWrite<T>(id: string, write: Promise<T>): Promise<T> {
  const answered: Promise<void> = Promise.allSettled([writesUnderWay.get(id), write]).then(() => {
    if (writesUnderWay.get(id) === answered) writesUnderWay.delete(id);
  });
  writesUnderWay.set(id, answered);
  return write;
}

export function addOrg(org: Org): Promise<Org> {
  return registerWrite(org.id, insertOrg(org));
}

async function insertOrg(org: Org): Promise<Org> {
  // Optimistic insert
  const optimistic: Org = { ...org };
  ORGS.unshift(optimistic);
  if (currentUserId) {
    myOrgIds.add(org.id);
    ownerByOrgId.set(org.id, currentUserId);
  }
  emit();
  try {
    const row = (await createTeam({ data: orgToInsert(org) })) as TeamRow;
    mergeRow(row);
    emit();
    return rowToOrg(row);
  } catch (e) {
    // Rollback
    const idx = ORGS.findIndex((o) => o.id === org.id);
    if (idx !== -1) ORGS.splice(idx, 1);
    myOrgIds.delete(org.id);
    ownerByOrgId.delete(org.id);
    emit();
    throw e;
  }
}

type OrgPatch = Partial<Omit<Org, "id" | "kind" | "upcoming" | "posts" | "primaryVenue">> & {
  primaryVenue?: string | null;
  verifiedVenues?: string[];
  venueGeo?: { address: string; placeId: string; lat: number; lng: number }[];
};

/**
 * Saves a patch and resolves to the profile as the server stored it, which can differ from what was sent: updateTeam
 * replaces a staff photo it cannot clean with the member's initials, for example.
 */
export function updateOrg(id: string, patch: OrgPatch): Promise<Org> {
  return registerWrite(id, sendPatch(id, patch));
}

async function sendPatch(id: string, patch: OrgPatch): Promise<Org> {
  // Snapshot for rollback + optimistic merge
  const idx = ORGS.findIndex((o) => o.id === id);
  const prev = idx === -1 ? null : ORGS[idx];
  if (idx !== -1 && prev) {
    const merged = { ...prev, ...patch } as Org;
    if (patch.primaryVenue === null) merged.primaryVenue = undefined;
    ORGS[idx] = merged;
    emit();
  }

  // Only send DB-mapped fields, and only ones TeamPatch lists: updateTeam drops any other without an error.
  const mapped: { [K in TeamPatchField]?: unknown } = { id };
  if (patch.name !== undefined) mapped.name = patch.name;
  if (patch.handle !== undefined) mapped.handle = patch.handle;
  if (patch.tagline !== undefined) mapped.tagline = patch.tagline;
  if (patch.city !== undefined) mapped.city = patch.city;
  if (patch.founded !== undefined) mapped.founded = patch.founded;
  if (patch.sports !== undefined) mapped.sports = patch.sports;
  if (patch.bio !== undefined) mapped.bio = patch.bio;
  if (patch.achievements !== undefined) mapped.achievements = patch.achievements;
  if (patch.accent !== undefined) mapped.accent = patch.accent;
  if (
    patch.avatar !== undefined ||
    patch.avatarUrl !== undefined ||
    patch.avatarInitials !== undefined
  ) {
    Object.assign(
      mapped,
      splitTeamAvatar({
        avatar: patch.avatarInitials ?? patch.avatar,
        avatarUrl: patch.avatarUrl,
      }),
    );
  }
  if (patch.cover !== undefined) mapped.cover = toStoredCover(patch.cover);
  if (patch.league !== undefined) mapped.league = patch.league ?? null;
  if (patch.homeCourt !== undefined) mapped.home_court = patch.homeCourt ?? null;
  if (patch.record !== undefined) {
    mapped.wins = patch.record?.w ?? 0;
    mapped.losses = patch.record?.l ?? 0;
  }
  if (patch.staff !== undefined) mapped.staff = patch.staff ?? [];
  if (patch.credentials !== undefined) mapped.credentials = patch.credentials ?? [];
  if (patch.ratePerHour !== undefined) mapped.rate_per_hour = patch.ratePerHour ?? null;
  if (patch.skillRange !== undefined) {
    mapped.skill_min = patch.skillRange?.min ?? 1;
    mapped.skill_max = patch.skillRange?.max ?? 5;
  }
  if (patch.format !== undefined) mapped.format = patch.format ?? null;
  if (patch.formats !== undefined) {
    mapped.formats = patch.formats ?? [];
    mapped.format = patch.formats?.[0] ?? null;
  }
  if (patch.venues !== undefined) mapped.venues = patch.venues ?? [];
  if (patch.venueAddresses !== undefined) mapped.venue_addresses = patch.venueAddresses ?? [];
  if (patch.verifiedVenues !== undefined) mapped.verified_venues = patch.verifiedVenues ?? [];
  if (patch.venueGeo !== undefined) mapped.venue_geo = patch.venueGeo ?? [];
  if (patch.primaryVenue !== undefined) mapped.primary_venue = patch.primaryVenue ?? null;
  if (patch.cadence !== undefined) mapped.cadence = patch.cadence ?? null;
  if (patch.cadences !== undefined) {
    mapped.cadences = patch.cadences ?? [];
    mapped.cadence = patch.cadences?.[0] ?? null;
  }
  if (patch.positionsNeeded !== undefined) mapped.positions_needed = patch.positionsNeeded ?? {};
  if (patch.ratingSystem !== undefined) mapped.rating_system = patch.ratingSystem ?? null;
  if (patch.ratingMin !== undefined) mapped.rating_min = patch.ratingMin ?? null;
  if (patch.ratingMax !== undefined) mapped.rating_max = patch.ratingMax ?? null;
  if (patch.distances !== undefined) mapped.distances = patch.distances ?? [];
  if (patch.sessionTypes !== undefined) mapped.session_types = patch.sessionTypes ?? [];
  if (patch.ageGroups !== undefined) mapped.age_groups = patch.ageGroups ?? [];
  if (patch.availabilitySlots !== undefined)
    mapped.availability_slots = patch.availabilitySlots ?? [];
  if (patch.availabilityOverrides !== undefined)
    mapped.availability_overrides = patch.availabilityOverrides ?? [];
  if (patch.availabilityRules !== undefined)
    mapped.availability_rules = patch.availabilityRules ?? [];
  if (patch.timezone !== undefined) mapped.timezone = patch.timezone ?? null;
  if (patch.cancelCutoffMin !== undefined)
    mapped.cancel_cutoff_min = normalizeCutoff(patch.cancelCutoffMin);
  if (patch.refundRule !== undefined) mapped.refund_rule = patch.refundRule;
  if (patch.lateRefundPct !== undefined) mapped.late_refund_pct = patch.lateRefundPct;

  try {
    const row = (await updateTeam({ data: mapped as never })) as TeamRow;
    mergeRow(row);
    emit();
    return rowToOrg(row);
  } catch (e) {
    // Rollback
    if (prev) {
      const cur = ORGS.findIndex((o) => o.id === id);
      if (cur !== -1) ORGS[cur] = prev;
      emit();
    }
    throw e;
  }
}

export function deleteOrg(id: string): Promise<void> {
  return registerWrite(id, removeOrg(id));
}

async function removeOrg(id: string): Promise<void> {
  // Snapshot + optimistic remove
  const idx = ORGS.findIndex((o) => o.id === id);
  const prev = idx === -1 ? null : ORGS[idx];
  const prevOwner = ownerByOrgId.get(id) ?? null;
  const prevMine = myOrgIds.has(id);
  if (idx !== -1) ORGS.splice(idx, 1);
  myOrgIds.delete(id);
  ownerByOrgId.delete(id);
  emit();
  try {
    await deleteTeam({ data: { id } });
  } catch (e) {
    // Rollback
    if (prev) {
      ORGS.splice(Math.min(idx, ORGS.length), 0, prev);
      if (prevOwner) ownerByOrgId.set(id, prevOwner);
      if (prevMine) myOrgIds.add(id);
      emit();
    }
    throw e;
  }
}

export function getOrgById(id: string): Org | undefined {
  return ORGS.find((o) => o.id === id);
}

/** Async lookup that falls back to a DB fetch if the id isn't in the local cache. */
export async function ensureOrgById(id: string): Promise<Org | undefined> {
  const local = getOrgById(id);
  if (local) return local;
  await hydrateOrgs();
  return getOrgById(id);
}

/**
 * The page as its editor starts from it: what is stored now. The copy here can be older, after an answer or a live
 * change that got lost for example, and the editor would store it again: every save sends nearly all fields.
 */
export async function ensureOrgForEditing(id: string): Promise<Org | undefined> {
  // Nothing cuts the waits below short: a page that was read is still good for the next visit.
  const { signal } = new AbortController();
  while (writesUnderWay.has(id)) {
    await readWithin(() => writesUnderWay.get(id)!, signal, WRITE_WAIT_MS).catch(() => {
      throw new Error(FEATURE_ERROR_MESSAGES.pageStillSaving);
    });
    // What was typed during that save goes out right after it. Look again once that save has started.
    await new Promise((resolve) => setTimeout(resolve));
  }
  const page = await ensureOrgById(id);
  // A signed-out visitor may not read whole rows.
  if (!currentUserId) return page;
  // Ask for the stored row even if the page isn't here: the list can fail to load. The answer is empty when the row is
  // still the one this page was made from. It is empty for a page that is gone, too, but no save can reach that one.
  const held = page && rowOf.get(page)?.updated_at;
  let stored = supabase.from("teams").select(TEAM_ROW_COLUMNS).eq("id", id);
  if (held) stored = stored.neq("updated_at", held);
  const { data: row, error } = await readWithin(
    (late) => stored.abortSignal(late).maybeSingle(),
    signal,
    READ_WAIT_MS,
  );
  if (error) throw new Error(error.message);
  if (!row) return held ? page : undefined;
  // Unless something else has changed or removed the copy here in the meantime.
  if (getOrgById(id) === page) {
    mergeRow(row);
    emit();
  }
  // Doesn't compile if TEAM_ROW_COLUMNS lacks a column.
  return rowToOrg(row satisfies Record<keyof TeamRow, unknown>);
}

/** Returns the auth.users id of the trainer/team owner, if known locally. */
export function getOrgOwnerId(id: string): string | null {
  return ownerByOrgId.get(id) ?? null;
}

/**
 * True only when the team is known locally AND has no owner — a listing a
 * moderator created that nobody has claimed yet. Distinct from getOrgOwnerId
 * returning null, which also covers "not loaded".
 */
export function isOrgUnclaimed(id: string): boolean {
  return ownerByOrgId.has(id) && ownerByOrgId.get(id) === null;
}

/** Async owner lookup: hydrates orgs from the DB when the id isn't cached. */
export async function ensureOrgOwnerId(id: string): Promise<string | null> {
  const cached = ownerByOrgId.get(id);
  if (cached) return cached;
  await hydrateOrgs();
  return ownerByOrgId.get(id) ?? null;
}

export function isMyOrg(id: string): boolean {
  return myOrgIds.has(id);
}

export function getMyOrgs(): Org[] {
  return ORGS.filter((o) => myOrgIds.has(o.id));
}

function subscribe(cb: () => void) {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}

export function useMyOrgs(): Org[] {
  useSyncExternalStore(
    subscribe,
    () => version,
    () => version,
  );
  useEffect(() => {
    void hydrateOrgs();
  }, []);
  return getMyOrgs();
}

/** False until the first team load has finished, so a list can show a skeleton, not "none". */
export function useOrgsSettled(): boolean {
  return useSyncExternalStore(
    subscribe,
    () => settled,
    () => false,
  );
}

export function useAllOrgs(): Org[] {
  useSyncExternalStore(
    subscribe,
    () => version,
    () => version,
  );
  useEffect(() => {
    void hydrateOrgs();
  }, []);
  return ORGS;
}
