/**
 * Merges a list that is saved as a whole, so that a save changes only the entries and fields this form changed.
 *
 * `sent` holds every list the server may have from this form: the one it was filled with or last saved, then those of
 * saves that were not accepted. What differs from one of them was added, removed or changed here, and wins. Everything
 * else is as in `theirs`. The form's order comes first; entries it never knew follow.
 */
export function mergeLists<T extends object>(
  sent: T[][],
  mine: T[],
  theirs: T[],
  keyOf: (entry: T) => string,
): T[] {
  const find = (list: T[], key: string) => list.find((entry) => keyOf(entry) === key);
  const merged = mine.flatMap((entry) => {
    const key = keyOf(entry);
    const before = sent.map((list) => find(list, key));
    const fields = [entry, ...before].flatMap((e) => Object.keys(e ?? {}) as (keyof T)[]);
    const changed: Partial<T> = {};
    for (const field of fields) {
      const value = JSON.stringify(entry[field]);
      if (before.some((e) => JSON.stringify(e?.[field]) !== value)) changed[field] = entry[field];
    }
    const theirEntry = find(theirs, key);
    // Unchanged here and gone there: removed on another device.
    if (!theirEntry && Object.keys(changed).length === 0) return [];
    return [{ ...(theirEntry ?? entry), ...changed }];
  });
  const known = new Set([mine, ...sent].flat().map(keyOf));
  return [...merged, ...theirs.filter((entry) => !known.has(keyOf(entry)))];
}
