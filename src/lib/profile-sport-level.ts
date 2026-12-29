/**
 * One sport and its level, read and saved for the "I'm available" sheet.
 *
 * Posting needs a sport with a level on the profile. The sheet asks for it where it is needed and saves it here, so
 * a member who skipped it in setup never has to leave for Edit profile. The save writes the one sport's level into
 * the stored map (`sport_levels`) and keeps every other sport as it is stored. It also names the sport as the
 * profile's main one (`sport`) when the profile has none, and writes no other column. The only tiers it ever takes
 * off are ones the same opening of the sheet sent a moment ago. It is not a profile save (`buildProfileRow` and
 * `saveProfileRow` write the whole row and would blank what this sheet does not know), and it changes no feed
 * preference and no existing post.
 */
import { useCallback, useEffect, useState } from "react";
import { supabase } from "@/integrations/supabase/client";
import type { Sport } from "@/lib/sample-data";
import {
  levelTiers,
  parseSportLevels,
  serializeSportLevels,
  type SportLevel,
} from "@/lib/sport-levels";
import { readOverrides, setProfileOverrides, type ProfileOverrides } from "@/lib/user-prefs-store";

/** A sport the member has, with its level if one is stored. */
export type KnownSport = { name: string; level: SportLevel | null };

type StoredRow = {
  sport: string | null;
  sport_levels: unknown;
  updated_at: string | null;
  city: string | null;
};

/** How long the sheet waits for the profile before it offers "Try again". */
export const STORED_SPORTS_ANSWER_MS = 10_000;

/** How many times a save is tried again when the profile changed between its read and its write. */
const GUARDED_ATTEMPTS = 2;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

async function readRow(userId: string): Promise<StoredRow> {
  const { data, error } = await supabase
    .from("profiles")
    .select("sport, sport_levels, updated_at, city")
    .eq("id", userId)
    .maybeSingle();
  if (error) throw error;
  if (!data) throw new Error("No profile row to read the sports from.");
  return data as StoredRow;
}

/** The sports a profile row holds, the primary one first, each with its stored level or none. */
export function sportsFromRow(row: { sport: string | null; sport_levels: unknown }): KnownSport[] {
  const levels = parseSportLevels(row.sport_levels);
  const names = [row.sport, ...Object.keys(levels)].filter(
    (name): name is string => typeof name === "string" && name.trim().length > 0,
  );
  return Array.from(new Set(names)).map((name) => ({ name, level: levels[name] ?? null }));
}

/**
 * What the sheet knows: this browser's sports in their own order, then the stored ones it does not list. A level this
 * browser holds wins; a sport it lists without one takes the stored level.
 */
export function mergeKnownSports(
  local: { name: string; level?: SportLevel | null }[],
  stored: KnownSport[] | null,
): KnownSport[] {
  const storedLevel = new Map((stored ?? []).map((s) => [s.name, s.level]));
  const out: KnownSport[] = [];
  const seen = new Set<string>();
  for (const s of local) {
    if (!s.name || seen.has(s.name)) continue;
    seen.add(s.name);
    out.push({ name: s.name, level: s.level?.tier ? s.level : (storedLevel.get(s.name) ?? null) });
  }
  for (const s of stored ?? []) {
    if (seen.has(s.name)) continue;
    seen.add(s.name);
    out.push(s);
  }
  return out;
}

/** True when two levels name the same tiers. */
export function sameLevel(a: SportLevel | null | undefined, b: SportLevel | null | undefined) {
  const x = levelTiers(a);
  const y = levelTiers(b);
  return x.length === y.length && x.every((tier) => y.includes(tier));
}

export type StoredSportLevels =
  | { status: "idle" | "loading" | "failed"; sports: null }
  | { status: "ok"; sports: KnownSport[]; city: string | null };

/**
 * The sheet's own look at the stored sports and levels, made each time it is turned on. It answers "ok" only after a
 * read that worked, and "failed" after one that did not or took too long: a profile that could not be read is never
 * mistaken for a profile with no sport. Turning it off keeps the last answer.
 *
 * The answer carries the stored area as well, for a sheet whose profile could not be read any other way.
 */
export function useStoredSportLevels(
  userId: string | null | undefined,
  enabled: boolean,
): StoredSportLevels & { retry: () => void } {
  const [state, setState] = useState<StoredSportLevels>({ status: "idle", sports: null });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!userId || !enabled) return;
    let live = true;
    const settle = (next: StoredSportLevels) => {
      if (!live) return;
      live = false;
      clearTimeout(timer);
      setState(next);
    };
    setState({ status: "loading", sports: null });
    const timer = setTimeout(
      () => settle({ status: "failed", sports: null }),
      STORED_SPORTS_ANSWER_MS,
    );
    readRow(userId).then(
      (row) => settle({ status: "ok", sports: sportsFromRow(row), city: row.city ?? null }),
      () => settle({ status: "failed", sports: null }),
    );
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [userId, enabled, attempt]);

  const retry = useCallback(() => setAttempt((n) => n + 1), []);
  return { ...state, retry };
}

/** This browser's copy of the sports after the save: its own entries kept whole, then what else the sheet knew. */
export function sportsForLocalCopy(
  current: ProfileOverrides["sports"],
  known: KnownSport[],
  sport: string,
  level: SportLevel,
): NonNullable<ProfileOverrides["sports"]> {
  const list = (current ?? []).map((entry) => ({ ...entry }));
  for (const s of known) {
    if (list.some((entry) => entry.name === s.name)) continue;
    list.push({ name: s.name as Sport, level: s.level });
  }
  const mine = list.find((entry) => entry.name === sport);
  if (mine) mine.level = level;
  else list.push({ name: sport as Sport, level });
  return list;
}

/**
 * Saves one sport's level to the signed-in member's profile and returns the level as stored.
 *
 * It reads the row afresh first and throws if that read fails, so a profile it could not see is never written over.
 * Tiers already stored for the sport are kept beside the ones picked, except those this same opening of the sheet
 * sent a moment ago or showed as picked (`replaces`), which the member may have taken off again. The write names
 * `updated_at` as it was read: if the profile was saved from somewhere else in between, nothing is written and the
 * save starts over.
 *
 * This browser's copy of the sports is then brought up to the row as it was just read. A sport saved from another
 * device in the meantime shows here too: a copy that listed fewer sports than the row would hide the others in this
 * browser, and the next whole-profile save from it would take them off the profile. What the sheet had read earlier
 * gives the order and nothing else. A sport it knew and the row no longer holds was taken off somewhere else and is
 * not brought back, and a level it knew gives way to the row's: the same whole-profile save would write the old
 * sport or level over the newer profile. This browser's own entries are kept whole either way.
 */
export async function saveSportLevelToProfile(input: {
  userId: string;
  sport: string;
  level: SportLevel;
  /** The sports the sheet knew, in its order, for this browser's copy. */
  known: KnownSport[];
  /**
   * The tiers this opening may have left on the profile for the sport: those an earlier save of it stored (the
   * member saw each as picked), and those it sent since without an answer, because a save can reach the profile and
   * lose its answer on the way.
   */
  replaces?: readonly string[];
}): Promise<SportLevel> {
  const { userId, sport, level, known, replaces = [] } = input;
  const { data: auth } = await supabase.auth.getSession();
  if (auth.session?.user.id !== userId) throw new Error("Sign in to save your level.");

  let stored: SportLevel | null = null;
  // The row as the save that worked left it: what this browser's copy is brought up to.
  let written: Pick<StoredRow, "sport" | "sport_levels"> | null = null;
  for (let attempt = 0; attempt <= GUARDED_ATTEMPTS && !stored; attempt += 1) {
    const row = await readRow(userId);
    const raw = isPlainObject(row.sport_levels) ? row.sport_levels : {};
    const before = parseSportLevels(raw)[sport] ?? null;
    const kept = levelTiers(before).filter((tier) => !replaces.includes(tier));
    const tiers = Array.from(new Set([...levelTiers(level), ...kept]));
    const next = serializeSportLevels([
      { name: sport as Sport, level: { system: level.system, tier: level.tier, tiers } },
    ])[sport];
    if (!next) throw new Error("No level to save.");

    const patch: { sport_levels: Record<string, unknown>; sport?: string } = {
      sport_levels: { ...raw, [sport]: next },
    };
    if (!row.sport?.trim()) patch.sport = sport;

    // The last try names the row alone, so a clock that never matches cannot lock a member out of posting.
    const guarded = attempt < GUARDED_ATTEMPTS && !!row.updated_at;
    let write = supabase
      .from("profiles")
      .update(patch as never)
      .eq("id", userId);
    if (guarded) write = write.eq("updated_at", row.updated_at as string);
    const { data, error } = await write.select("id");
    if (error) throw error;
    if (data?.length) {
      stored = next;
      written = { sport: patch.sport ?? row.sport, sport_levels: patch.sport_levels };
    } else if (!guarded) throw new Error("The level was not saved.");
  }
  if (!stored) throw new Error("The level was not saved.");

  // The row is saved. What follows only helps this browser show it sooner, so it may never fail the save: storage
  // can be full or switched off, and the next read of the row brings the level anyway.
  try {
    const current = readOverrides(userId);
    const inRow = written ? sportsFromRow(written) : null;
    // The sheet's order, for the sports the row still holds; their levels are the row's.
    const order = inRow
      ? known.filter((s) => inRow.some((r) => r.name === s.name)).map((s) => ({ name: s.name }))
      : known;
    const everySport = mergeKnownSports(order, inRow);
    setProfileOverrides(userId, {
      ...current,
      sports: sportsForLocalCopy(current.sports, everySport, sport, stored),
    });
  } catch {
    /* this browser catches up when it next reads the row */
  }
  try {
    // Setup skips its own save when nothing changed since its last one; the profile has changed now.
    const { onboardingSaveKey } = await import("@/lib/profile-payload");
    window.localStorage.removeItem(onboardingSaveKey(userId));
  } catch {
    /* ignore */
  }
  return stored;
}
