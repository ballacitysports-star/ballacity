import type { QueryClient } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import { checkChildUsername, cohortFromBirthday } from "@/lib/child-policy";
import type { SportEntry } from "@/components/profile/ProfileSportsFields";
import { serializeSportLevels } from "@/lib/sport-levels";
import { clampDistanceMi } from "@/lib/distance";
import {
  PROFILE_COLUMNS,
  myProfileKey,
  profileFromRow,
  sameValue,
  writeProfileCopy,
  type StoredProfile,
} from "@/lib/my-profile";
import { FEATURE_ERROR_MESSAGES } from "@/lib/user-error";
import type { ProfileLink } from "@/lib/user-prefs-store";

export type ProfilePayloadInput = {
  userId: string;
  name: string;
  username: string;
  avatarInitials: string;
  bio: string;
  city: string;
  avatarUrl?: string;
  coverUrl?: string;
  birthday?: string;
  graduatingClass?: number;
  /** Location preference: saved search radius in miles. */
  searchRadiusMi?: number | null;
  sports: SportEntry[];
  links: ProfileLink[];
};

/**
 * Canonical `profiles` row written by BOTH onboarding and Edit profile so the
 * two flows can never save a different schema.
 */
/**
 * Minor-safety validation shared by onboarding and Edit profile. Returns an
 * error message when the username carries identifying information for a minor,
 * mirroring the `minor_handle_unsafe` database trigger so the user sees the
 * problem before the write is refused.
 */
export function validateProfileSafety(input: {
  username: string;
  name?: string | null;
  birthday?: string | null;
}): string | null {
  const check = checkChildUsername(input.username ?? "", {
    cohort: cohortFromBirthday(input.birthday ?? null),
    fullName: input.name ?? null,
  });
  return check.ok ? null : (check.message ?? "Pick a different username");
}

export function buildProfileRow(input: ProfilePayloadInput) {
  const primary = input.sports[0]?.name;
  return {
    id: input.userId,
    display_name: input.name,
    username: input.username.trim().replace(/^@/, "").slice(0, 30) || null,
    avatar_initials: input.avatarInitials,
    bio: input.bio.trim().slice(0, 280) || null,
    city: input.city.trim().slice(0, 80) || null,
    avatar_url: input.avatarUrl ?? null,
    cover_url: input.coverUrl ?? null,
    birthday: input.birthday ?? null,
    graduating_class: input.graduatingClass ?? null,
    // The column holds whole miles. A distance picked in kilometers is a fraction, which it refuses.
    search_radius_mi:
      input.searchRadiusMi == null ? null : clampDistanceMi(Math.round(input.searchRadiusMi)),
    sport: primary ?? null,
    sport_levels: serializeSportLevels(input.sports),
    links: input.links,
  };
}

export type ProfileRow = ReturnType<typeof buildProfileRow>;

/** The row of the stored profile: what a form that starts from it knows to be stored (see `saveProfileRow`). */
export function storedProfileRow(userId: string, stored: StoredProfile): ProfileRow {
  return buildProfileRow({
    ...stored,
    userId,
    name: stored.name ?? "",
    username: stored.username ?? "",
    avatarInitials: stored.avatar ?? "",
    bio: stored.bio ?? "",
    city: stored.city ?? "",
    sports: stored.sports ?? [],
    links: stored.links ?? [],
  });
}

/**
 * Saves a profile form. Sends what differs in `row` from `known`, the details the form knows to be stored, and keeps
 * `known` up to date. Sending everything would put back what was changed on another device since the form was opened.
 * `sports` are the form's, with what the row leaves out. Returns the profile this save was answered with, and hands it to
 * every screen that shows it.
 *
 * Birthdays are never stored on `profiles`, so no profile read can leak an exact birthdate. Direct writes to the private
 * `profile_birthdays` table are revoked as well: the date of birth goes through the `set_my_birthday` routine, which
 * validates it, derives the age cohort server-side, and flags an age change for review when needed.
 */
export async function saveProfileRow(
  queryClient: QueryClient,
  known: Record<string, unknown>,
  row: ProfileRow,
  sports: SportEntry[],
): Promise<StoredProfile> {
  const changed = Object.fromEntries(
    Object.entries(row).filter(
      ([column, value]) => !(column in known) || !sameValue(value, known[column]),
    ),
  ) as Partial<ProfileRow>;
  // A save whose answer gets lost may be stored all the same: until it is answered, nobody knows what these hold.
  for (const column in changed) delete known[column];

  const { birthday, ...columns } = changed;
  const { data, error } = await supabase
    .from("profiles")
    .upsert({ ...columns, id: row.id }, { onConflict: "id" })
    .select(PROFILE_COLUMNS)
    .single();
  if (error?.message.includes("profiles_username_key")) {
    throw new Error(FEATURE_ERROR_MESSAGES.usernameTaken);
  }
  if (error) throw error;
  if (changed.avatar_url === null) {
    // That left a photo which not everyone may see as it is. An empty text removes it.
    const { error: stillThere } = await supabase
      .from("profiles")
      .update({ avatar_url: "" })
      .eq("id", row.id)
      .neq("avatar_visibility", "public");
    if (stillThere) throw stillThere;
  }
  if (birthday) {
    const { error: refused } = await supabase.rpc("set_my_birthday", { _dob: birthday });
    // Another one is on file already. It can't be changed here: corrections go through support review.
    if (refused && !refused.message.includes("BIRTHDAY_LOCKED")) throw refused;
  }
  Object.assign(known, changed);

  const stored: StoredProfile = {
    ...profileFromRow(data, sports),
    birthday: row.birthday ?? undefined,
  };
  // The row leaves out a photo that not everyone may see.
  if (data.avatar_visibility !== "public") stored.avatarUrl = row.avatar_url ?? undefined;
  // An answer to a read from before this save would bring the old details back.
  await queryClient.cancelQueries({ queryKey: myProfileKey(row.id) });
  queryClient.setQueryData(myProfileKey(row.id), stored);
  writeProfileCopy(row.id, stored);
  return stored;
}
