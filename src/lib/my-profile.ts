import { hashKey, useQuery } from "@tanstack/react-query";
import type { SportEntry } from "@/components/profile/ProfileSportsFields";
import { supabase } from "@/integrations/supabase/client";
import type { Tables } from "@/integrations/supabase/types";
import type { Sport } from "@/lib/sample-data";
import { readWithin } from "@/lib/read-within";
import { parseSportLevels, serializeSportLevels } from "@/lib/sport-levels";
import type { ProfileLink } from "@/lib/user-prefs-store";
import { waitForWrites } from "@/lib/writes-under-way";

/** A member's own profile as it is stored. A detail that was never filled in is missing. */
export type StoredProfile = {
  name?: string;
  /** With the @. */
  username?: string;
  /** The initials that stand in for a photo. */
  avatar?: string;
  avatarUrl?: string;
  coverUrl?: string;
  bio?: string;
  city?: string;
  /** YYYY-MM-DD */
  birthday?: string;
  graduatingClass?: number;
  searchRadiusMi?: number;
  sports?: SportEntry[];
  links?: ProfileLink[];
};

/** Whether two values are stored as the same JSON. The database gives an object's keys back in an order of its own. */
export const sameValue = (a: unknown, b: unknown) => hashKey([a]) === hashKey([b]);

// ---------- This browser's copy ----------
/**
 * What the profile held when this browser last saved it. It is shown until the stored profile is read, and when that
 * fails. Only the sports in it say more than what is stored (`sportsOf`).
 */
const copyKey = (userId: string) => `openrun.profile.v2.${userId}`;

export function readProfileCopy(userId: string): StoredProfile | null {
  if (typeof window === "undefined") return null;
  try {
    return JSON.parse(window.localStorage.getItem(copyKey(userId)) ?? "null") as StoredProfile;
  } catch {
    return null;
  }
}

export function writeProfileCopy(userId: string, profile: StoredProfile) {
  try {
    window.localStorage.setItem(copyKey(userId), JSON.stringify(profile));
  } catch {
    // Full or switched off: the profile is stored all the same.
  }
}

// ---------- The stored profile ----------
export const PROFILE_COLUMNS =
  "display_name,username,avatar_initials,avatar_url,avatar_visibility,cover_url,bio,city,graduating_class,search_radius_mi,sport,sport_levels,links";

type ProfileColumns = Pick<
  Tables<"profiles">,
  | "display_name"
  | "username"
  | "avatar_initials"
  | "avatar_url"
  | "avatar_visibility"
  | "cover_url"
  | "bio"
  | "city"
  | "graduating_class"
  | "search_radius_mi"
  | "sport"
  | "sport_levels"
  | "links"
>;

/**
 * The stored sports. Positions, the order, and sports without a level (except the first) are not stored: only the
 * browser they were picked in has them. So its own list counts while it is the one that was stored last.
 */
function sportsOf(row: ProfileColumns, own: SportEntry[]): SportEntry[] {
  const levels = parseSportLevels(row.sport_levels);
  const names = new Set([row.sport, ...Object.keys(levels)].filter(Boolean)) as Set<Sport>;
  const stored = [...names].map((name) => ({
    name,
    level: levels[name] ?? null,
    positions: own.find((s) => s.name === name)?.positions,
  }));
  const ownIsStored =
    own[0]?.name === stored[0]?.name &&
    sameValue(serializeSportLevels(own), serializeSportLevels(stored));
  return ownIsStored ? own : stored;
}

/** The profile a stored row holds, with `own`, the sports as this browser has them. */
export function profileFromRow(row: ProfileColumns, own: SportEntry[] = []): StoredProfile {
  return {
    name: row.display_name,
    username: row.username ? `@${row.username.replace(/^@/, "")}` : undefined,
    avatar: row.avatar_initials ?? undefined,
    avatarUrl: row.avatar_url || undefined,
    coverUrl: row.cover_url || undefined,
    bio: row.bio ?? undefined,
    city: row.city ?? undefined,
    graduatingClass: row.graduating_class ?? undefined,
    searchRadiusMi: row.search_radius_mi ?? undefined,
    sports: sportsOf(row, own),
    links: Array.isArray(row.links) ? (row.links as ProfileLink[]) : [],
  };
}

/**
 * Reads the member's own profile. Without a row, nothing is filled in yet. When only the date of birth or a photo that
 * not everyone may see can't be read, it is left out, and `unread` is the error.
 */
async function readMyProfile(userId: string, signal: AbortSignal) {
  const [row, birthday] = await Promise.all([
    supabase
      .from("profiles")
      .select(PROFILE_COLUMNS)
      .eq("id", userId)
      .abortSignal(signal)
      .maybeSingle(),
    // Sent as a GET: the database client repeats those itself when they get lost.
    supabase.rpc("get_my_birthday", undefined, { get: true }).abortSignal(signal),
  ]);
  if (row.error) throw row.error;
  const profile: StoredProfile = row.data
    ? profileFromRow(row.data, readProfileCopy(userId)?.sports)
    : {};
  profile.birthday = birthday.data ?? undefined;
  let unread = birthday.error;
  if (row.data && row.data.avatar_visibility !== "public") {
    // The row leaves out a photo that not everyone may see. This one gives it to its owner.
    const photo = await supabase
      .rpc("visible_avatars", { _ids: [userId] }, { get: true })
      .abortSignal(signal);
    profile.avatarUrl = photo.data?.[0]?.avatar_url || undefined;
    unread ??= photo.error;
  }
  return { profile, unread };
}

/** How long to wait for the profile: a lost answer never comes. */
const READ_WAIT_MS = 30_000;

export const myProfileKey = (userId: string | undefined) => ["my-profile", userId] as const;

/** The stored profile for the screens that show it. They share one answer, which `saveProfileRow` replaces. */
export function useStoredProfile(userId: string | undefined) {
  return useQuery({
    queryKey: myProfileKey(userId),
    enabled: !!userId,
    queryFn: async ({ signal }) => {
      const { profile, unread } = await readWithin(
        (own) => readMyProfile(userId!, own),
        signal,
        READ_WAIT_MS,
      );
      // Kept up to date where there is one. Looking at the app leaves no copy behind on a shared device.
      if (!unread && readProfileCopy(userId!)) writeProfileCopy(userId!, profile);
      return profile;
    },
    // This browser's copy is shown instead, and the next screen reads again.
    retry: false,
  });
}

/**
 * The stored profile for a screen that edits it (`screen` tells them apart). Its form starts from this. So it is read
 * when the screen opens, once the saves from the last time are stored, and no copy is kept for the next time: an older
 * one would show details that were replaced since. Without a connection it is `isPaused`, and goes on by itself later.
 */
export function useProfileToEdit(screen: string, userId: string | undefined) {
  return useQuery({
    queryKey: ["my-profile-edit", screen, userId],
    enabled: !!userId,
    queryFn: async ({ signal }) => {
      await waitForWrites(userId!);
      const { profile, unread } = await readWithin(
        (own) => readMyProfile(userId!, own),
        signal,
        READ_WAIT_MS,
      );
      if (unread) throw unread;
      return profile;
    },
    gcTime: 0,
    staleTime: Infinity,
    // The database client repeats a request that got lost itself. After any other failure the screen offers to.
    retry: false,
  });
}
