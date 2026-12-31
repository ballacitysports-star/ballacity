import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import type { User } from "@supabase/supabase-js";
import { ME, type Sport } from "@/lib/sample-data";
import { earnedBadgeIds } from "@/lib/badges";
import { getDetectedDistanceUnit, type DistanceUnit } from "@/lib/measurement-system";
import { clampDistanceMi } from "@/lib/distance";
import { emailLocalPart } from "@/lib/managed-children";
import { onPersonGone } from "@/lib/per-user-state";

import { parseSportLevels, type SportLevel } from "@/lib/sport-levels";
import {
  reliabilityPercent,
  toBadgeStats,
  usePlayerActivityStats,
  EMPTY_PLAYER_STATS,
} from "@/lib/player-stats";

/** Engine-earned badges first, stored override extras appended (deduped). */
function mergeBadges(earned: string[], overrides?: string[]): string[] {
  return Array.from(new Set([...earned, ...(overrides ?? [])]));
}

import { useAuth } from "@/hooks/use-auth";
import { supabase } from "@/integrations/supabase/client";

// ---------- Profile overrides ----------
export type ProfileLinkType =
  "perfect_game" | "pbr" | "hudl" | "instagram" | "twitter" | "tiktok" | "youtube" | "website";

export type ProfileLink = {
  type: ProfileLinkType;
  url: string;
  label?: string;
};

export type ProfileOverrides = {
  name?: string;
  username?: string;
  avatar?: string; // initials
  avatarUrl?: string; // data URL or remote URL
  coverUrl?: string; // hero/cover image data URL or remote URL
  bio?: string;
  city?: string;
  birthday?: string; // ISO date (YYYY-MM-DD)
  graduatingClass?: number;
  /** Saved search radius in miles (location preference). */
  searchRadiusMi?: number;
  sports?: { name: Sport; positions?: string[]; level?: SportLevel | null }[];
  badges?: string[];
  links?: ProfileLink[];
};

export type MyProfile = {
  name: string;
  username: string;
  avatar: string;
  avatarUrl?: string;
  coverUrl?: string;
  bio: string;
  city: string;
  birthday?: string;
  graduatingClass?: number;
  /** Saved search radius in miles (location preference). */
  searchRadiusMi?: number;
  stats: typeof ME.stats;
  sports: { name: Sport; positions?: string[]; level?: SportLevel | null }[];
  badges: string[];
  links: ProfileLink[];
};

const PROFILE_KEY_PREFIX = "openrun.profile.v2.";
const PREFS_KEY = "openrun.feedPrefs.v1";

// ---------- Feed prefs ----------
/** Display-only toggles: which sections the feed renders. */
export type FeedSectionToggles = {
  showUrgent: boolean;
  showForYou: boolean;
};

export type FeedSortBy = "nearest" | "soonest";

export type DistanceUnitPref = "auto" | DistanceUnit;

/** Mutually exclusive price filter — replaces the old freeOnly/paidOnly pair. */
export type FeedMoneyFilter = "all" | "free" | "paid";
/** Mutually exclusive ownership filter — replaces hostedByMeOnly/joinedOnly. */
export type FeedMineFilter = "all" | "hosting" | "joined";

/** Everything that narrows or orders results — the part a saved view stores. */
export type FeedFilterSnapshot = {
  preferredSports: Sport[];
  maxDistanceMi: number | null;
  distanceUnit: DistanceUnitPref;
  sortBy: FeedSortBy;
  moneyFilter: FeedMoneyFilter;
  mineFilter: FeedMineFilter;
};

export type FeedView = {
  id: string;
  name: string;
  filters: FeedFilterSnapshot;
  createdAt: string;
};

export type FeedPrefs = FeedFilterSnapshot & {
  sections: FeedSectionToggles;
  savedViews: FeedView[];
  activeViewId: string | null;
  /**
   * The person picked `preferredSports` themselves (in the feed, its filters, a saved view or the profile editor;
   * "All sports" is a pick too), so the profile's sports never replace them, on any device. Absent while the feed still
   * follows the profile. It is optional, and not in DEFAULT_PREFS, so a copy stored without it stays readable.
   */
  sportsPicked?: true;
  /**
   * The person picked `sortBy` themselves (in the filters, with a saved view, by a link that asks for an order; "Clear
   * all" picks the default). A feed saved before there was this mark holds "nearest", the default of that time, whether
   * it was picked or not, so without the mark "nearest" reads as the default (`normalizeFeedPrefs`). Optional for the
   * same reason as `sportsPicked`.
   */
  sortPicked?: true;
};

export const DEFAULT_FILTERS: FeedFilterSnapshot = {
  preferredSports: [],
  maxDistanceMi: null,
  distanceUnit: "auto",
  sortBy: "soonest",
  moneyFilter: "all",
  mineFilter: "all",
};

export const DEFAULT_PREFS: FeedPrefs = {
  ...DEFAULT_FILTERS,
  sections: {
    showUrgent: true,
    showForYou: true,
  },
  savedViews: [],
  activeViewId: null,
};

/**
 * Normalizes any stored/remote prefs blob into the current shape, mapping the
 * legacy `sections.freeOnly / paidOnly / hostedByMeOnly / joinedOnly` booleans
 * forward so existing users keep their setup.
 */
export function normalizeFeedPrefs(raw: unknown): FeedPrefs {
  const parsed = (raw ?? {}) as Record<string, any>;
  const legacy = (parsed.sections ?? {}) as Record<string, any>;

  const sections: FeedSectionToggles = {
    showUrgent: legacy.showUrgent !== false,
    showForYou: legacy.showForYou !== false,
  };
  if (!sections.showForYou && !sections.showUrgent) sections.showForYou = true;

  let moneyFilter: FeedMoneyFilter =
    parsed.moneyFilter === "free" || parsed.moneyFilter === "paid" ? parsed.moneyFilter : "all";
  if (!parsed.moneyFilter) {
    if (legacy.freeOnly && !legacy.paidOnly) moneyFilter = "free";
    else if (legacy.paidOnly && !legacy.freeOnly) moneyFilter = "paid";
  }

  let mineFilter: FeedMineFilter =
    parsed.mineFilter === "hosting" || parsed.mineFilter === "joined" ? parsed.mineFilter : "all";
  if (!parsed.mineFilter) {
    if (legacy.hostedByMeOnly && !legacy.joinedOnly) mineFilter = "hosting";
    else if (legacy.joinedOnly && !legacy.hostedByMeOnly) mineFilter = "joined";
  }

  const savedViews: FeedView[] = Array.isArray(parsed.savedViews)
    ? parsed.savedViews
        .filter((v: any) => v && typeof v.id === "string" && typeof v.name === "string")
        .map((v: any) => ({
          id: v.id,
          name: String(v.name).slice(0, 40),
          filters: { ...DEFAULT_FILTERS, ...(v.filters ?? {}) },
          createdAt: typeof v.createdAt === "string" ? v.createdAt : new Date().toISOString(),
        }))
    : [];
  const activeViewId = typeof parsed.activeViewId === "string" ? parsed.activeViewId : null;

  // "Nearest" counts only as a pick. A saved view in use that holds it is one, also from before picks were marked.
  const sortPicked =
    parsed.sortPicked === true ||
    (parsed.sortBy === "nearest" &&
      savedViews.some((v) => v.id === activeViewId && v.filters.sortBy === "nearest"));

  return {
    preferredSports: Array.isArray(parsed.preferredSports) ? parsed.preferredSports : [],
    maxDistanceMi:
      typeof parsed.maxDistanceMi === "number" && parsed.maxDistanceMi > 0
        ? clampDistanceMi(parsed.maxDistanceMi)
        : null,
    distanceUnit:
      parsed.distanceUnit === "km" ? "km" : parsed.distanceUnit === "mi" ? "mi" : "auto",
    sortBy: parsed.sortBy === "nearest" && sortPicked ? "nearest" : "soonest",
    moneyFilter,
    mineFilter,
    sections,
    savedViews,
    activeViewId,
    ...(parsed.sportsPicked === true ? { sportsPicked: true as const } : {}),
    ...(sortPicked ? { sortPicked: true as const } : {}),
  };
}

// ---------- Generic JSON store ----------
/**
 * The field of a stored copy that names the account the copy was last synced for (null: never synced). It is stored in
 * the same value as the copy, so one write stores both, and a refused write leaves the stored copy and its owner as
 * they were, together. It is never part of the copy readers get, so it is never saved to an account.
 */
const OWNER_FIELD = "syncedFor";
/**
 * The field of a stored copy that holds its synced value: what the owner's saved row held when the copy and the row
 * last matched (the row as its first read answered, or the value of the owner's last save the server accepted). Only a
 * copy owned by an account has one. It is stored in the same value as the copy and its owner, so one write stores all
 * three, and a refused write leaves all three as they were. Like the owner, it is never part of the copy readers get,
 * so it is never saved to an account.
 */
const SYNCED_FIELD = "syncedValue";
/** Where an earlier build kept the owner, under its own key: read only for a stored copy without the owner field. */
const LEGACY_OWNER_KEY = "openrun.feedPrefs.owner.v1";
/** The owner of a copy whose owner cannot be read. No account has this id, so the copy counts as another account's. */
const UNKNOWN_OWNER = "unknown";

/** Whether an owner names an account: a copy never synced (null), or one whose owner cannot be read, has no synced value. */
function ownedByAccount(owner: string | null): owner is string {
  return owner !== null && owner !== UNKNOWN_OWNER;
}

/** The account a stored copy was last synced for, from its owner field, or from the earlier key for a copy without one. */
function storedOwner(field: unknown): string | null {
  if (field === null) return null;
  if (typeof field === "string" && field) return field;
  if (field !== undefined) return UNKNOWN_OWNER;
  try {
    return window.localStorage.getItem(LEGACY_OWNER_KEY) || null;
  } catch {
    return UNKNOWN_OWNER;
  }
}

/**
 * A copy kept in memory for the page and in this browser's storage, with the account it was last synced for and its
 * synced value (SYNCED_FIELD). The page's copy, its owner and its synced value are loaded together, change together,
 * and are stored together; nothing else changes them (a change another tab stores is not picked up), so the owner
 * always names the account of the copy this page holds, and the synced value is always that account's.
 */
function makeStore<T extends object>(key: string, fallback: T) {
  const listeners = new Set<() => void>();
  let cache: T = fallback;
  let owner: string | null = null;
  let synced: T | null = null;
  let loaded = false;
  let snap = JSON.stringify(fallback);

  /**
   * A stored synced value, for the owner loaded with it. None for a copy not owned by an account, for a copy stored
   * without one (by an earlier build), and for one that cannot be read: anything but an object with every field of
   * the fallback.
   */
  function storedSynced(field: unknown, forOwner: string | null): T | null {
    if (!ownedByAccount(forOwner)) return null;
    if (!field || typeof field !== "object" || Array.isArray(field)) return null;
    return Object.keys(fallback).every((name) => name in field) ? (field as T) : null;
  }

  function load() {
    if (loaded || typeof window === "undefined") return;
    loaded = true;
    try {
      const raw = window.localStorage.getItem(key);
      if (raw) {
        const {
          [OWNER_FIELD]: field,
          [SYNCED_FIELD]: syncedField,
          ...value
        } = JSON.parse(raw) as Record<string, unknown>;
        cache = { ...fallback, ...(value as Partial<T>) };
        snap = JSON.stringify(cache);
        owner = storedOwner(field);
        synced = storedSynced(syncedField, owner);
      }
    } catch {
      cache = fallback;
    }
  }
  /** Stores the page's copy with its owner and its synced value, in one write. Returns whether it was stored. */
  function store(): boolean {
    if (typeof window === "undefined") return false;
    try {
      const value: Record<string, unknown> = { ...cache, [OWNER_FIELD]: owner };
      if (synced !== null) value[SYNCED_FIELD] = synced;
      window.localStorage.setItem(key, JSON.stringify(value));
      return true;
    } catch {
      // The page keeps its copy, owner and synced value in memory.
      return false;
    }
  }
  function getSnapshot() {
    load();
    return snap;
  }
  function subscribe(cb: () => void) {
    listeners.add(cb);
    return () => listeners.delete(cb);
  }
  /**
   * Sets the copy, as the given account's (null: never synced), or, with no account given, still as the account the
   * copy it replaces was for. The synced value stays while the owner stays, and is cleared when the owner changes;
   * `nextSynced` sets it instead (for a copy owned by an account only). Returns whether the copy was stored: storage
   * can be full or unavailable, and then this page keeps it, its owner and its synced value in memory, while the stored
   * copy keeps its own.
   */
  function set(next: T, nextOwner?: string | null, nextSynced?: T): boolean {
    load();
    cache = next;
    snap = JSON.stringify(next);
    if (nextOwner !== undefined && nextOwner !== owner) {
      owner = nextOwner;
      synced = null;
    }
    if (nextSynced !== undefined) synced = nextSynced;
    if (!ownedByAccount(owner)) synced = null;
    const stored = store();
    // The change reaches every reader on this page, stored or not.
    listeners.forEach((l) => l());
    return stored;
  }
  /**
   * Sets the synced value while the copy's owner is the given account, and stores it with the copy and its owner. The
   * copy readers get does not change. Returns whether it was set: nothing is set for a copy owned by any other
   * account, never synced, or whose owner cannot be read.
   */
  function recordSynced(forOwner: string, value: T): boolean {
    load();
    if (!ownedByAccount(owner) || owner !== forOwner) return false;
    synced = value;
    store();
    return true;
  }
  function get(): T {
    load();
    return cache;
  }
  function getOwner(): string | null {
    load();
    return owner;
  }
  function getSynced(): T | null {
    load();
    return synced;
  }
  return { getSnapshot, subscribe, set, get, getOwner, recordSynced, getSynced };
}

const prefsStore = makeStore<FeedPrefs>(PREFS_KEY, DEFAULT_PREFS);

// ---------- This device's copy of the member's profile ----------
/**
 * The copy is what a page shows until the saved row is read. The row is the truth: each read refreshes the copy, and
 * so does each save the server accepted. The copy adds only what the row cannot hold (sportsFromRow, badges).
 */
type ProfileRow = {
  display_name?: string | null;
  username?: string | null;
  avatar_initials?: string | null;
  bio?: string | null;
  city?: string | null;
  avatar_url?: string | null;
  cover_url?: string | null;
  birthday?: string | null;
  graduating_class?: number | null;
  search_radius_mi?: number | null;
  links?: unknown;
  sport?: string | null;
  sport_levels?: unknown;
};

type ProfileNotes = {
  /** The newest read whose answer is in the copy. */
  read: number;
  /** When each field was last saved on this page: a read sent before that does not bring the older value back. */
  saved: Partial<Record<keyof ProfileOverrides, number>>;
  /** The copy itself, only while this browser refuses to store it. */
  unstored?: ProfileOverrides;
};
/** Numbers this page's profile reads (when sent) and saves (when accepted), in one order. */
let profileStep = 0;
const profileNotes = new Map<string, ProfileNotes>();
onPersonGone(() => profileNotes.clear());

function notesFor(userId: string): ProfileNotes {
  let notes = profileNotes.get(userId);
  if (!notes) profileNotes.set(userId, (notes = { read: 0, saved: {} }));
  return notes;
}

function profileKey(userId: string) {
  return PROFILE_KEY_PREFIX + userId;
}

function readOverrides(userId: string): ProfileOverrides {
  if (typeof window === "undefined") return {};
  const unstored = profileNotes.get(userId)?.unstored;
  if (unstored) return unstored;
  try {
    const raw = window.localStorage.getItem(profileKey(userId));
    return raw ? (JSON.parse(raw) as ProfileOverrides) : {};
  } catch {
    return {};
  }
}

/** The sports in this device's copy, if it has any stored. */
export function sportsInCopy(userId: string): ProfileOverrides["sports"] {
  return readOverrides(userId).sports;
}

const overrideListeners = new Set<() => void>();

function storeOverrides(userId: string, next: ProfileOverrides) {
  const notes = notesFor(userId);
  try {
    window.localStorage.setItem(profileKey(userId), JSON.stringify(next));
    notes.unstored = undefined;
  } catch {
    notes.unstored = next;
  }
  overrideListeners.forEach((l) => l());
}

/**
 * Puts what the server just accepted into this device's copy, so every mounted avatar and header shows it at once.
 * Pass only the fields that were saved: the others stay as they are, and a read already out still answers for them.
 */
export function setProfileOverrides(userId: string, saved: ProfileOverrides) {
  if (typeof window === "undefined") return;
  const notes = notesFor(userId);
  profileStep += 1;
  for (const field of Object.keys(saved)) {
    notes.saved[field as keyof ProfileOverrides] = profileStep;
  }
  storeOverrides(userId, { ...readOverrides(userId), ...saved });
}

const COLUMN_OF = {
  name: "display_name",
  username: "username",
  avatar: "avatar_initials",
  avatarUrl: "avatar_url",
  coverUrl: "cover_url",
  bio: "bio",
  city: "city",
  graduatingClass: "graduating_class",
  searchRadiusMi: "search_radius_mi",
  links: "links",
} as const;

/** The copy's fields for the given columns of a row, an empty column included. Sports are apart: sportsFromRow. */
export function profileFieldsFromRow(row: ProfileRow): ProfileOverrides {
  const fields: Record<string, unknown> = {};
  for (const [field, column] of Object.entries(COLUMN_OF)) {
    if (column in row) fields[field] = row[column] ?? undefined;
  }
  // An empty one is kept as such: without it, the copy would show the one made from the email.
  if ("username" in row) fields.username = row.username ? `@${row.username.replace(/^@/, "")}` : "";
  if ("links" in row) fields.links = Array.isArray(row.links) ? row.links : [];
  // Never emptied by a save: the server keeps a stored birthday.
  if (row.birthday) fields.birthday = row.birthday;
  return fields as ProfileOverrides;
}

/**
 * The row's sports: the primary one and those with a level. The copy adds the positions, and the sports without a
 * level, which the row has no place for. A sport with a level in the copy that the row holds no more was removed on
 * another device. A sport without a level that is first in the copy, so the primary one, goes only when the row has no
 * primary sport at all: when another sport is primary now, it may just have moved to second place.
 */
function sportsFromRow(row: ProfileRow, copy: ProfileOverrides["sports"] = []) {
  const levels = parseSportLevels(row.sport_levels);
  const primary = row.sport ? [row.sport] : [];
  const saved = new Set([...primary, ...Object.keys(levels)]);
  if (!saved.size) return [];
  const kept = copy.filter(
    (s, i) => saved.has(s.name) || (!s.level?.tier && (i > 0 || Boolean(row.sport))),
  );
  return [...new Set([...primary, ...kept.map((s) => s.name), ...saved])].map((name) => ({
    ...kept.find((s) => s.name === name),
    name: name as Sport,
    level: levels[name] ?? null,
  }));
}

/**
 * The member's sports and links as they are saved now, or null when there is no row. Rejects when that could not be
 * read.
 */
export async function readSavedLists(userId: string) {
  const { data, error } = await supabase
    .from("profiles")
    .select("sport, sport_levels, links")
    .eq("id", userId)
    .maybeSingle();
  if (error) throw error;
  if (!data) return null;
  return {
    sports: sportsFromRow(data, sportsInCopy(userId)),
    links: profileFieldsFromRow(data).links ?? [],
  };
}

/** Earlier versions kept what profile setup had saved, details included, under these keys. Nothing reads them now. */
function removeOldSetupKeys() {
  try {
    for (const key of Object.keys(window.localStorage)) {
      if (key.startsWith("openrun.onboarding_saved.")) window.localStorage.removeItem(key);
    }
  } catch {
    /* storage unavailable */
  }
}

/**
 * Reads the member's saved profile into this device's copy. Returns whether there is one; rejects when that could not
 * be read.
 */
async function readMyProfile(userId: string, stillWanted: () => boolean): Promise<boolean> {
  removeOldSetupKeys();
  const step = ++profileStep;
  const read = () =>
    supabase
      .from("profiles")
      .select(
        "display_name, username, avatar_initials, bio, city, avatar_url, avatar_visibility, cover_url, graduating_class, search_radius_mi, links, sport, sport_levels",
      )
      .eq("id", userId)
      .maybeSingle();
  let { data, error } = await read();
  if (!data && !error) {
    // A request that went out without the member's session (its renewal failed) gets the same empty answer, when the
    // profile is not public. So only a second one, sent while the client holds the session, says there is none.
    const { data: held } = await supabase.auth.getSession();
    if (held.session?.user?.id !== userId) throw new Error("profile read without its session");
    ({ data, error } = await read());
  }
  if (error) throw error;
  const found = Boolean(data);
  if (!stillWanted()) return found;

  const answer: ProfileOverrides = data ? profileFieldsFromRow(data) : {};
  const birthday = await settled((supabase.rpc as any)("get_my_birthday"));
  if (birthday) answer.birthday = (birthday.data as string | null) ?? undefined;
  // A photo not shown to everyone is kept out of the row's readable column; its owner gets it from here.
  if (data && !data.avatar_url && (data.avatar_visibility ?? "public") !== "public") {
    const photo = await settled((supabase.rpc as any)("visible_avatars", { _ids: [userId] }));
    if (photo) answer.avatarUrl = (photo.data as ProfileRow[] | null)?.[0]?.avatar_url ?? undefined;
    else delete answer.avatarUrl;
  }
  if (!stillWanted()) return found;

  const notes = notesFor(userId);
  if (step < notes.read) return found;
  notes.read = step;
  const copy = readOverrides(userId);
  if (data) answer.sports = sportsFromRow(data, copy.sports);
  for (const field of Object.keys(answer) as (keyof ProfileOverrides)[]) {
    if ((notes.saved[field] ?? 0) > step) delete answer[field];
  }
  const next = { ...copy, ...answer };
  if (JSON.stringify(next) !== JSON.stringify(copy)) storeOverrides(userId, next);
  return found;
}

/** The answer of a read the profile can do without, or null when it failed. */
async function settled(
  read: PromiseLike<{ data: unknown; error: unknown }>,
): Promise<{ data: unknown } | null> {
  try {
    const answer = await read;
    return answer.error ? null : answer;
  } catch {
    return null;
  }
}

// ---------- Defaults derived from auth user ----------
function initialsFrom(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "U";
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
}

/** The username suggested to a member who has none. */
export function suggestedUsername(user: User): string {
  return "@" + (emailLocalPart(user.email) || user.id.slice(0, 6));
}

function defaultsFromUser(user: User): MyProfile {
  const meta = (user.user_metadata ?? {}) as Record<string, unknown>;
  const name =
    (meta.display_name as string) ||
    (meta.full_name as string) ||
    (meta.name as string) ||
    (emailLocalPart(user.email) ?? "Player");

  return {
    name,
    username: suggestedUsername(user),
    avatar: initialsFrom(name),
    bio: "",
    city: "",
    stats: {
      played: 0,
      reliability: 100,
      sportsmanship: 5,
      friends: 0,
      hosted: 0,
      endorsements: 0,
    },
    sports: [],
    badges: [],
    links: [],
  };
}

// ---------- Hooks ----------

/** How long a screen waits for the saved profile before it says that it could not be loaded. */
const PROFILE_ANSWER_MS = 15_000;

/**
 * The signed-in member's profile, and whether the saved `profiles` row has been read.
 *
 * Forms must wait for `loaded` before seeding their fields: until then the profile is this device's copy, which can be
 * older than the row, over a fallback derived from the auth user (email local-part as name, no sports), and would
 * overwrite real saved data. `failed`: the row could not be read, or there is no answer yet after PROFILE_ANSWER_MS
 * (one that still comes counts). It is never `loaded` then, and `retry` reads again.
 *
 * `saved`: once loaded, what the server holds without any fallback. A field that is empty there is empty or missing,
 * and a member without a row has none.
 *
 * Two more answers are for whatever states a fact about the stored profile:
 * - `rowRead`: the saved row really was read, and the profile is that row from then on. It is not, yet, while the
 *   read is out, after one that failed, and for a member without a row. Until then an empty `profile.city` says
 *   nothing about the stored area.
 * - `ownName`: the member's name as it is saved, or null while that is not known. Once the row is read it is the
 *   row's name, the one other people see; before that, and after a read that failed, the name in this device's
 *   copy. `profile.name` is never null, but it is not always the saved name: with none saved it is a guess from the
 *   sign-in details, in the end the start of the email address, which nobody else sees; and a saved name that is
 *   blank is passed on as it is.
 */
export function useMyProfileState(currentUser?: User | null): {
  profile: MyProfile | null;
  saved: ProfileOverrides | null;
  loaded: boolean;
  failed: boolean;
  retry: () => void;
  rowRead: boolean;
  ownName: string | null;
} {
  const { user: authUser } = useAuth();
  const user = currentUser === undefined ? authUser : currentUser;
  const userId = user?.id;
  // Reputation numbers come from the database aggregate, never sample data.
  const activityQuery = usePlayerActivityStats(userId);
  const [, setTick] = useState(0);
  const [attempt, setAttempt] = useState(0);
  /** How this hook's read ended, and for whom. */
  const [read, setRead] = useState<{ userId: string; ok: boolean; found?: boolean } | null>(null);

  useEffect(() => {
    const cb = () => setTick((t) => t + 1);
    overrideListeners.add(cb);
    return () => {
      overrideListeners.delete(cb);
    };
  }, []);
  useEffect(() => {
    setRead(null);
    if (!userId) return;
    let cancelled = false;
    const end = (ok: boolean, found?: boolean) => {
      clearTimeout(noAnswer);
      if (!cancelled) setRead({ userId, ok, found });
    };
    const noAnswer = setTimeout(() => end(false), PROFILE_ANSWER_MS);
    readMyProfile(userId, () => !cancelled).then(
      (found) => end(true, found),
      () => end(false),
    );
    return () => {
      cancelled = true;
      clearTimeout(noAnswer);
    };
  }, [userId, attempt]);
  const retry = useCallback(() => setAttempt((n) => n + 1), []);
  if (!user) {
    return {
      profile: null,
      saved: null,
      loaded: false,
      failed: false,
      retry,
      rowRead: false,
      ownName: null,
    };
  }

  const answered = read?.userId === user.id ? read : null;
  const overrides = readOverrides(user.id);
  const activity = activityQuery.data ?? EMPTY_PLAYER_STATS;
  const base = defaultsFromUser(user);

  const profile: MyProfile = {
    name: overrides.name ?? base.name,
    username: overrides.username ?? base.username,
    avatar: overrides.avatar ?? base.avatar,
    avatarUrl: overrides.avatarUrl,
    coverUrl: overrides.coverUrl,
    bio: overrides.bio ?? base.bio,
    city: overrides.city ?? base.city,
    birthday: overrides.birthday,
    graduatingClass: overrides.graduatingClass,
    searchRadiusMi: clampDistanceMi(overrides.searchRadiusMi) ?? undefined,
    stats: {
      ...base.stats,
      played: activity.gamesAttended,
      hosted: activity.hostedCompleted,
      reliability: reliabilityPercent(activity),
      sportsmanship: activity.reviewAvg,
      endorsements: activity.reviewCount,
    },
    sports: overrides.sports ?? base.sports,
    // Earned badges come from the badge engine (reliability + sportsmanship);
    // stored overrides are merged on top as extras.
    badges: mergeBadges(earnedBadgeIds(toBadgeStats(activity)), overrides.badges),

    links: overrides.links ?? base.links,
  };
  const loaded = answered?.ok === true;
  const saved = loaded ? (answered.found ? overrides : {}) : null;
  // A read that worked has put the row into the copy, so the copy answers for the row from then on. Before that, and
  // after a read that failed, the copy's name is the one last saved or read on this device.
  const rowRead = loaded && answered.found === true;
  const ownName = (overrides.name ?? "").trim() || null;
  return {
    profile,
    saved,
    loaded,
    failed: answered?.ok === false,
    retry,
    rowRead,
    ownName,
  };
}

export function useMyProfile(currentUser?: User | null): MyProfile | null {
  return useMyProfileState(currentUser).profile;
}

export function useFeedPrefs(): FeedPrefs {
  const s = useSyncExternalStore(prefsStore.subscribe, prefsStore.getSnapshot, () =>
    JSON.stringify(DEFAULT_PREFS),
  );
  return normalizeFeedPrefs(JSON.parse(s));
}

/** Resolve an "auto" preference into a concrete unit using device locale. */
export function resolveDistanceUnit(pref: DistanceUnitPref): DistanceUnit {
  if (pref === "mi" || pref === "km") return pref;
  return getDetectedDistanceUnit();
}

/**
 * The unit the UI should render with. Returns the stored override when the
 * user pinned one; otherwise the region-detected unit (after hydration).
 */
export function useDistanceUnit(): DistanceUnit {
  const { distanceUnit } = useFeedPrefs();
  const [detected, setDetected] = useState<DistanceUnit>("mi");
  useEffect(() => {
    setDetected(getDetectedDistanceUnit());
  }, []);
  if (distanceUnit === "mi" || distanceUnit === "km") return distanceUnit;
  return detected;
}

/**
 * Sets the feed preferences, which stay the copy of the account they were last synced for (`getFeedPrefsOwner`), with
 * the synced value they had (`getFeedPrefsSyncedFor`): a change made here is not a change the account's row holds.
 * Returns whether this browser stored them, or only this page holds them.
 */
export function setFeedPrefs(next: FeedPrefs): boolean {
  return prefsStore.set(next);
}

/**
 * Sets the feed preferences as the copy last synced for the given account (null: a copy never synced). This page keeps
 * that owner with the copy whatever this browser's storage does, and stores it in the same write as the copy. When the
 * owner changes, the copy's synced value is cleared; with `synced` (what the account's row holds now), it is set to
 * that instead, in the same write. A copy never synced has none. Returns whether this browser stored them.
 */
export function setFeedPrefsFor(
  userId: string | null,
  next: FeedPrefs,
  synced?: FeedPrefs,
): boolean {
  return prefsStore.set(
    next,
    userId,
    synced === undefined ? undefined : normalizeFeedPrefs(synced),
  );
}

/**
 * What the account's saved row held when this copy and the row last matched (the copy's synced value), or null when
 * the copy is not this account's or has none. Each field of the copy that differs from it was changed on this device
 * since, and its save has not reached the account as far as this device knows. A copy has none when it was never
 * synced, when it is another account's or its owner cannot be read, when its owner changed since (`claimFeedPrefsCopy`,
 * `setFeedPrefsFor` with another account), when it was stored without one (by an earlier build), or when the one stored
 * cannot be read. It is never part of the copy readers get (`useFeedPrefs`, `getFeedPrefsSnapshot`), so it is never
 * saved to an account.
 */
export function getFeedPrefsSyncedFor(userId: string): FeedPrefs | null {
  if (prefsStore.getOwner() !== userId) return null;
  const synced = prefsStore.getSynced();
  return synced === null ? null : normalizeFeedPrefs(synced);
}

/**
 * Records `value` as the copy's synced value after the account's row was set to it (a save the server accepted), only
 * while the copy is still that account's: nothing is recorded for a copy that is another account's, never synced, or
 * whose owner cannot be read. The copy readers get and its owner do not change; all three are stored in one write.
 * Returns whether it was recorded.
 */
export function recordFeedPrefsSynced(userId: string, value: FeedPrefs): boolean {
  return prefsStore.recordSynced(userId, normalizeFeedPrefs(value));
}

/**
 * Claims the copy for an account before it changes the copy. The feed's sync claims it for the signed-in account when
 * that account's first read is sent; onboarding and profile edit claim it only through `setFeedPrefsWhileClientHolds`,
 * so only for the account the browser client holds. A copy never synced becomes the account's. A copy last synced for
 * another account is never relabelled as this account's: it becomes a copy whose owner cannot be read, so neither
 * account adopts it on a no-row first read sent after the claim. The account's own copy, and a copy whose owner cannot
 * be read, are left as they are. So what the account sets from then on is adopted by a no-row first read sent later
 * only when that read is the account's own and the copy was never synced or already the account's, even when the
 * account's first read never answers. A first read already out when the claim is made keeps the owner taken when it
 * was sent; the sync drops its answer when the browser client no longer holds that read's account. A first read sent
 * on another account's copy, or on one whose owner cannot be read, keeps nothing set on this device while it is out,
 * a screen's write included: the account gets its row exactly, or the defaults when it has none.
 * A claim that changes the owner clears the copy's synced value (`getFeedPrefsSyncedFor`), so nothing another account
 * left in the copy counts as changed here for this account. On the account's own copy the synced value stays, so a
 * screen's write counts as changed here, and the account's next first read keeps it and saves it.
 */
export function claimFeedPrefsCopy(userId: string): void {
  const owner = prefsStore.getOwner();
  if (owner === userId || owner === UNKNOWN_OWNER) return;
  prefsStore.set(prefsStore.get(), owner === null ? userId : UNKNOWN_OWNER);
}

/**
 * The step onboarding and profile edit end a save with, since they change the copy without the feed's sync: when the
 * browser client still holds the account the save was made for (`userId`), claims the copy for it
 * (`claimFeedPrefsCopy`) and sets it to `next(the copy)`, given the copy as it is after the check, so what changed in
 * the copy while the save was out stays. When the client holds another account or none, or the check fails, nothing is
 * claimed or set, so a save that resumes after a sign-out or an account switch leaves the copy and its owner as they
 * are. When `next` throws (a stored copy in a shape it cannot read), or returns a value that cannot be stored (one
 * JSON cannot write), nothing is claimed or set either. The step does not throw: each of these returns false. The
 * check is the last thing awaited: the new copy is worked out, then the claim and the write follow with nothing in
 * between. Returns whether the copy was set (stored, or kept in memory for the page when storage refuses it).
 */
export async function setFeedPrefsWhileClientHolds(
  userId: string,
  next: (current: FeedPrefs) => FeedPrefs,
): Promise<boolean> {
  try {
    const { data } = await supabase.auth.getSession();
    if (data.session?.user?.id !== userId) return false;
  } catch {
    return false;
  }
  let value: FeedPrefs;
  try {
    value = next(getFeedPrefsSnapshot());
    // Serialized as the store serializes it, so a value that cannot be stored (a BigInt, a cycle) returns false here,
    // before the claim, and never leaves the copy claimed but not set.
    JSON.stringify(value);
  } catch {
    return false;
  }
  claimFeedPrefsCopy(userId);
  setFeedPrefs(value);
  return true;
}

export function getFeedPrefsSnapshot(): FeedPrefs {
  try {
    return JSON.parse(prefsStore.getSnapshot()) as FeedPrefs;
  } catch {
    return DEFAULT_PREFS;
  }
}

/**
 * The account this page's feed preferences were last synced for, or null when they never were. It is kept with the copy
 * itself, so it always names the account of the copy this page holds, whatever this browser's storage refused and
 * whatever other tabs stored. A copy stored without the owner field has none unless the earlier key names one, which
 * counts as never synced. After a rollback, a write by the older build keeps the owner field when it spreads the stored
 * copy, and drops it when it stores normalized preferences (its sync's answer, most feed controls). So a copy can still
 * name an earlier account while it holds settings another account set under the older build, or have no owner (counted
 * as never synced) while it holds a synced account's settings and saved views. In either case, an account with no row
 * that the copy then counts as its own, or as never synced, adopts them. A copy whose recorded owner cannot be read
 * counts as another account's. When an account claims the copy (`claimFeedPrefsCopy`), a copy never synced becomes
 * that account's, and another account's copy becomes one whose owner cannot be read. The feed's sync takes the owner
 * when an account's first read is sent: when it is another account or cannot be read, nothing set on this device while
 * that read is out is kept, and the account gets its row exactly, or the defaults when it has none. When it is this
 * account, a field changed here keeps this device's value: one changed while the read was out, or since the copy last
 * matched the row, which the copy's synced value (`getFeedPrefsSyncedFor`) tells. The synced value is cleared whenever
 * the owner changes. After a rollback, an older build's write that spreads the stored copy keeps the synced value too,
 * so what it changed counts as changed on this device, for the account the copy names, on that account's next first
 * read here, and is saved to that account's row. That holds whichever account made the change: a build from before the
 * owner field never claims the copy, so another account signed in under it can change a copy that still names this
 * account, and this account then keeps that other account's values and saves them to its own row (before the synced
 * value, it got its row exactly). A build with the owner field claims another account's copy before writing it, so that
 * copy's owner can no longer be read and its synced value is dropped. An older build's saves are not recorded as the
 * synced value, so the fields it changed and saved also count as changed here, and win over a newer value another
 * device saved since.
 */
export function getFeedPrefsOwner(): string | null {
  return prefsStore.getOwner();
}
