import { checkChildUsername, cohortFromBirthday } from "@/lib/child-policy";
import type { SportEntry } from "@/components/profile/ProfileSportsFields";
import { serializeSportLevels } from "@/lib/sport-levels";
import { clampDistanceMi } from "@/lib/distance";
import { FEATURE_ERROR_MESSAGES } from "@/lib/user-error";

export type ProfileLink = { url: string; label?: string; [k: string]: unknown };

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
  links?: ProfileLink[];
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
    search_radius_mi: clampDistanceMi(input.searchRadiusMi ?? null),
    sport: primary ?? null,
    sport_levels: serializeSportLevels(input.sports),

    ...(input.links ? { links: input.links } : {}),
  };
}

/**
 * Persists a canonical profile row.
 *
 * Birthdays are never stored on `profiles` — that column no longer exists, so
 * no profile read can leak an exact birthdate. Direct writes to the private
 * `profile_birthdays` table are revoked as well: the date of birth goes
 * through the `set_my_birthday` routine, which validates it, derives the age
 * cohort server-side, and flags an age change for review when needed.
 */
export async function saveProfileRow(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  client: any,
  row: Record<string, unknown>,
): Promise<void> {
  const { birthday, ...rest } = row as { birthday?: unknown };
  const { error } = await client.from("profiles").upsert(rest, { onConflict: "id" });
  if (error) throw refusal(error);
  await saveBirthday(client, birthday);
}

/**
 * Saves only the columns in `changes` to the member's row, so what another device saved in the others stays. `row` is
 * the whole row, for a member who has none yet.
 */
export async function saveProfileChanges(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  client: any,
  row: Record<string, unknown> & { id: string },
  changes: Record<string, unknown>,
): Promise<void> {
  const { birthday, ...columns } = changes;
  const update = (patch: Record<string, unknown>) =>
    client.from("profiles").update(patch).eq("id", row.id).select("avatar_visibility");
  // Without a column to save, the update changes nothing. It still has to find the member's row: what follows (the
  // birthday routine, the open posts) goes to whoever is signed in by then, somebody else after an account switch.
  const { data, error } = await update(Object.keys(columns).length > 0 ? columns : { id: row.id });
  if (error) throw refusal(error);
  // An update that finds no row is not an error: nothing was saved.
  if (!data?.length) return saveProfileRow(client, row);
  // The database keeps a photo that is not shown to everyone when the column is emptied; "" removes it.
  if (columns.avatar_url === null && (data[0].avatar_visibility ?? "public") !== "public") {
    const { error: photoError } = await update({ avatar_url: "" });
    if (photoError) throw photoError;
  }
  await saveBirthday(client, birthday);
}

/**
 * Why a write of the row was refused. The database only says that a rule was broken; when it is the one that keeps
 * usernames apart, the member is told that, in words every screen shows as they are.
 */
function refusal(error: { message?: unknown }): unknown {
  return String(error.message ?? "").includes("profiles_username_key")
    ? new Error(FEATURE_ERROR_MESSAGES.usernameTaken)
    : error;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function saveBirthday(client: any, birthday: unknown): Promise<void> {
  if (typeof birthday === "string" && /^\d{4}-\d{2}-\d{2}$/.test(birthday)) {
    const { error: bErr } = await client.rpc("set_my_birthday", { _dob: birthday });
    // A locked birthday is expected on every later save: the UI shows it
    // read-only and corrections go through support review instead.
    if (bErr && !String(bErr.message ?? "").includes("BIRTHDAY_LOCKED")) throw bErr;
  }
}
