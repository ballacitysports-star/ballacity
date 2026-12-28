import { supabase } from "@/integrations/supabase/client";
import { cleanProfileLinks } from "@/components/profile/ProfileLinksFields";
import type { ProfileBasicsValue } from "@/components/profile/ProfileBasicsFields";
import type { SportEntry } from "@/components/profile/ProfileSportsFields";
import { buildProfileRow, saveProfileChanges } from "@/lib/profile-payload";
import { serializeSportLevels } from "@/lib/sport-levels";
import {
  profileFieldsFromRow,
  setProfileOverrides,
  type ProfileLink,
} from "@/lib/user-prefs-store";

/** What Edit profile and profile setup let a member fill in. */
export type ProfileFormValues = ProfileBasicsValue & {
  searchRadiusMi: number | null;
  sports: SportEntry[];
  links: ProfileLink[];
};

type ProfileFormRow = ReturnType<typeof buildProfileRow>;

/** The year typed as graduating class, or undefined when it is not a likely one. */
export function graduatingYear(text: string): number | undefined {
  const year = text.trim() ? parseInt(text, 10) : NaN;
  return year >= 1950 && year <= new Date().getFullYear() + 15 ? year : undefined;
}

/** The whole `profiles` row a form's values make. */
export function profileRowFromForm(userId: string, form: ProfileFormValues): ProfileFormRow {
  const name = form.name.trim().slice(0, 60);
  return buildProfileRow({
    userId,
    name,
    username: form.username,
    avatarInitials: (form.avatar.trim() || name.slice(0, 2)).toUpperCase().slice(0, 3),
    bio: form.bio,
    city: form.city,
    avatarUrl: form.avatarUrl,
    coverUrl: form.coverUrl,
    birthday: /^\d{4}-\d{2}-\d{2}$/.test(form.birthday) ? form.birthday : undefined,
    graduatingClass: graduatingYear(form.graduatingClass),
    searchRadiusMi: form.searchRadiusMi,
    sports: form.sports,
    links: cleanProfileLinks(form.links),
  });
}

/**
 * What the server holds, as far as an open form knows: the row it was filled from, then as last saved. The sports are
 * apart: the row has no place for positions, or for a sport without a level that is not the primary one.
 */
export type SavedProfile = { row: Partial<ProfileFormRow>; sports: SportEntry[] };

/** What a save changed. Everything else a save touches gets only this. */
export type ProfileFormChanges = {
  /** The columns the server accepted. */
  columns: Partial<ProfileFormRow>;
  addedSports: SportEntry["name"][];
  removedSports: SportEntry["name"][];
  /** The sports whose level was set, changed or cleared. */
  changedLevels: SportEntry["name"][];
};

/**
 * Saves what differs between the form and `saved`, so what another device saved meanwhile stays, and puts it into this
 * device's copy. Then `saved` moves on. Rejects when the server did not accept it: nothing counts as saved then.
 */
export async function saveProfileForm(
  saved: SavedProfile,
  row: ProfileFormRow,
  sports: SportEntry[],
): Promise<ProfileFormChanges> {
  const before = saved.sports;
  const known = saved.row as Record<string, unknown>;
  const changed: Record<string, unknown> = {};
  for (const [column, value] of Object.entries(row)) {
    if (JSON.stringify(value) === JSON.stringify(known[column])) continue;
    changed[column] = value;
    // Not known again until this save is accepted: a save that failed may have been stored all the same, so the next
    // one sends the column again, even when it is back to what it was.
    delete known[column];
  }
  const columns = changed as Partial<ProfileFormRow>;
  const missingFrom = (list: SportEntry[], other: SportEntry[]) =>
    list.map((s) => s.name).filter((name) => !other.some((s) => s.name === name));
  const removedSports = missingFrom(before, sports);
  const levelOf = (s: SportEntry | undefined) => JSON.stringify(serializeSportLevels(s ? [s] : []));
  const changedLevels = sports
    .filter((s) => levelOf(s) !== levelOf(before.find((b) => b.name === s.name)))
    .map((s) => s.name);

  // A removed sport the row never held changes no column, but it does leave the member's open posts, so the save still
  // has to find the row: that fails once somebody else is signed in.
  if (Object.keys(columns).length > 0 || removedSports.length > 0) {
    await saveProfileChanges(supabase, row, columns);
  }
  saved.row = row;
  saved.sports = sports;

  const copy = {
    ...profileFieldsFromRow(columns),
    ...(JSON.stringify(sports) !== JSON.stringify(before) ? { sports } : {}),
  };
  if (Object.keys(copy).length > 0) setProfileOverrides(row.id, copy);
  return { columns, addedSports: missingFrom(sports, before), removedSports, changedLevels };
}
