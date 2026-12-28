import { supabase } from "@/integrations/supabase/client";
import { cleanProfileLinks } from "@/components/profile/ProfileLinksFields";
import type { ProfileBasicsValue } from "@/components/profile/ProfileBasicsFields";
import type { SportEntry } from "@/components/profile/ProfileSportsFields";
import { buildProfileRow, saveProfileChanges } from "@/lib/profile-payload";
import { mergeLists } from "@/lib/merge-lists";
import { makePrimarySport } from "@/lib/sport-hubs";
import { serializeSportLevels } from "@/lib/sport-levels";
import {
  profileFieldsFromRow,
  readSavedLists,
  setProfileOverrides,
  sportsInCopy,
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

type FormLists = { sports: SportEntry[]; links: ProfileLink[] };

/** What the server holds, as far as an open form knows: as it was filled, then as last saved. */
export type SavedProfile = {
  row: Partial<ProfileFormRow>;
  /**
   * The sports and links apart: the row has no place for positions, or for a sport without a level that is not the
   * primary one. First as filled or last saved, then those of each save since that was not accepted.
   */
  sent: FormLists[];
  /** The member had no row yet when the form was filled. */
  isNew: boolean;
};

export function savedProfileFrom(
  row: ProfileFormRow,
  sports: SportEntry[],
  isNew: boolean,
): SavedProfile {
  return { row, sent: [{ sports, links: linksOf(row) }], isNew };
}

const linksOf = (row: ProfileFormRow) => (row.links ?? []) as ProfileLink[];

/** What a save changed. Everything else a save touches gets only this. */
export type ProfileFormChanges = {
  /** The columns the server accepted. */
  columns: Partial<ProfileFormRow>;
  /** The member's sports after the save, also those this form does not show. */
  sports: SportEntry[];
  addedSports: SportEntry["name"][];
  removedSports: SportEntry["name"][];
  /** The sports whose level was set, changed or cleared. */
  changedLevels: SportEntry["name"][];
};

/**
 * The sports with what this form changed, the primary one first: this form's when it was changed here. Picking a sport
 * as primary is no change to that sport: one with a level that was removed on another device does not come back by it.
 * One without a level stays on this device (sportsFromRow), so it can still be picked.
 */
function mergeSports(sent: SportEntry[][], sports: SportEntry[], theirs: SportEntry[]) {
  // The levels as they are saved, so that one level written in two ways is no change.
  const asSaved = (list: SportEntry[]) =>
    list.map((s) => ({ ...s, level: serializeSportLevels([s])[s.name] }));
  const primaryChanged = sent.some((list) => list[0]?.name !== sports[0]?.name);
  return makePrimarySport<SportEntry>(
    mergeLists(sent.map(asSaved), asSaved(sports), theirs, (s) => s.name),
    (primaryChanged ? sports : theirs)[0]?.name ?? "",
  );
}

/**
 * Saves what differs between the form and `saved`, so what another device saved meanwhile stays, and puts it into this
 * device's copy. Then `saved` moves on. Rejects when the server did not accept it: nothing counts as saved then.
 */
export async function saveProfileForm(
  saved: SavedProfile,
  row: ProfileFormRow,
  sports: SportEntry[],
): Promise<ProfileFormChanges> {
  const before = saved.sent[0]!.sports;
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
  // A removed sport changes the levels, also when this form knew no level for it: another device may have given it one
  // since, or made it the primary sport. The row never held it otherwise, and then the save still has to find the row,
  // because the sport leaves the member's open posts: that fails once somebody else is signed in.
  if (removedSports.length > 0) columns.sport_levels = row.sport_levels;
  const levelOf = (s: SportEntry | undefined) => JSON.stringify(serializeSportLevels(s ? [s] : []));
  const changedLevels = sports
    .filter((s) => levelOf(s) !== levelOf(before.find((b) => b.name === s.name)))
    .map((s) => s.name);

  // A list is one column, and this form may not know what another device added to it since: it goes into the list as
  // the server has it now. A member without a row gets the form's own.
  const mine: FormLists = { sports, links: linksOf(row) };
  const sportsSaved = "sport" in columns || "sport_levels" in columns;
  const listSaved = sportsSaved || "links" in columns;
  const theirs = listSaved
    ? await readSavedLists(row.id)
    : { sports: sportsInCopy(row.id) ?? sports, links: [] };
  if (!theirs && !saved.isNew) throw new Error("the saved profile is gone");
  const merged = theirs
    ? mergeSports(
        saved.sent.map((s) => s.sports),
        sports,
        theirs.sports,
      )
    : sports;
  if (sportsSaved) columns.sport = merged[0]?.name ?? null;
  if ("sport_levels" in columns) columns.sport_levels = serializeSportLevels(merged);
  if (theirs && "links" in columns) {
    const sent = saved.sent.map((s) => s.links);
    columns.links = mergeLists(sent, mine.links, cleanProfileLinks(theirs.links), (l) => l.url);
  }

  if (Object.keys(columns).length > 0) {
    if (listSaved) saved.sent.push(mine);
    await saveProfileChanges(supabase, row, columns);
  }
  saved.row = row;
  saved.sent = [mine];
  saved.isNew = false;

  const copy = {
    ...profileFieldsFromRow(columns),
    ...(sportsSaved || JSON.stringify(sports) !== JSON.stringify(before) ? { sports: merged } : {}),
  };
  if (Object.keys(copy).length > 0) setProfileOverrides(row.id, copy);
  return {
    columns,
    sports: merged,
    addedSports: missingFrom(sports, before),
    removedSports,
    changedLevels,
  };
}
