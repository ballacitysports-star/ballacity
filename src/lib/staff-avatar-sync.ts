/**
 * Staff avatars after a save. updateTeam cleans every staff photo again before storing it (cleanStaffAvatars in
 * inline-image-metadata.ts) and replaces one it cannot clean with the member's initials, so the row can hold
 * something other than what the edit screen sent. The edit screen keeps its own staff list, and these helpers bring
 * that list in line with the stored one, so it stops showing and re-sending a photo the server dropped. Until React
 * has committed that list, the screen applies the stored avatars to each save it starts as well (see persistOrg in
 * EditOrgScreen.tsx).
 */

type StaffMember = { name: string; role: string; avatar: string };

const isInlinePhoto = (avatar: string) => /^data:/i.test(avatar);

const memberKey = (m: StaffMember) => `${m.name}\u0000${m.role}\u0000${m.avatar}`;

/**
 * The pairs of (sent, stored) members from one save, or null when the stored list does not line up with the sent
 * one (another length, or a member's name or role differs at the same place), since we cannot then tell who is who.
 */
function pairs<T extends StaffMember>(sent: T[], saved: T[]): [T, T][] | null {
  if (sent.length !== saved.length) return null;
  const out: [T, T][] = [];
  for (let i = 0; i < sent.length; i++) {
    const a = sent[i]!;
    const b = saved[i]!;
    if (a.name !== b.name || a.role !== b.role) return null;
    out.push([a, b]);
  }
  return out;
}

/** How many photos the server replaced with initials in this save. */
export function staffPhotosReplacedByInitials(sent: StaffMember[], saved: StaffMember[]): number {
  const matched = pairs(sent, saved);
  if (!matched) return 0;
  return matched.filter(([a, b]) => isInlinePhoto(a.avatar) && !isInlinePhoto(b.avatar)).length;
}

/**
 * The avatars one save stored in place of what it sent, keyed by the member as sent. Empty when the server stored
 * what was sent, or when the stored list does not line up with the sent one.
 */
export function storedStaffAvatars(sent: StaffMember[], saved: StaffMember[]): Map<string, string> {
  const stored = new Map<string, string>();
  for (const [a, b] of pairs(sent, saved) ?? []) {
    if (a.avatar !== b.avatar) stored.set(memberKey(a), b.avatar);
  }
  return stored;
}

/**
 * The screen's current staff list with the stored avatars from one save taken in. Only members still exactly as
 * they were sent are changed, so staff added, moved, removed or given a new photo while the save was in flight are
 * kept as the owner left them. Returns `current` itself when nothing changes, so an unchanged list does not start
 * another save.
 */
export function adoptSavedStaffAvatars<T extends StaffMember>(
  current: T[],
  sent: T[],
  saved: T[],
): T[] {
  return withStoredStaffAvatars(current, storedStaffAvatars(sent, saved));
}

/** `current` with stored avatars (from storedStaffAvatars) taken in, as adoptSavedStaffAvatars describes. */
export function withStoredStaffAvatars<T extends StaffMember>(
  current: T[],
  stored: ReadonlyMap<string, string>,
): T[] {
  if (stored.size === 0) return current;
  let changed = false;
  const next = current.map((m) => {
    const avatar = stored.get(memberKey(m));
    if (avatar === undefined) return m;
    changed = true;
    return { ...m, avatar };
  });
  return changed ? next : current;
}

/** The toast id, so the owner sees one notice even when two saves report it close together. */
export const STAFF_PHOTO_REPLACED_TOAST_ID = "staff-photo-replaced";

/** What the owner is told when a save replaced staff photos with initials. */
export function staffPhotoReplacedMessage(count: number): string {
  return count === 1
    ? "A staff photo's location details could not be removed, so it was replaced with initials. Add it again as a JPG, PNG or WEBP."
    : `The location details of ${count} staff photos could not be removed, so they were replaced with initials. Add them again as JPG, PNG or WEBP.`;
}
