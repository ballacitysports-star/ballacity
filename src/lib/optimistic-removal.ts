/**
 * The host's optimistic removal of a player from the host request list on the game page, and its
 * undo when the removal fails. Kept apart from the page so the order of removals, taps, undos and
 * reads can be tested directly, as optimistic-review.ts does for approve and decline.
 *
 * The undo puts back only the rows the removal took out, not the whole list as it was at the
 * removal. Between the removal and the undo the list can change: a read sent after the removal can
 * land (it holds the server's rows, newer than the list at the removal), and the host can approve
 * or decline another row. Putting the whole old list back would wipe both. A removed row goes back
 * only while no row with its id is in the list: a read that landed since may already hold it, since
 * the server still has the row when the removal failed.
 *
 * One case is left to the page's re-read after the removal. When the removal threw but landed after
 * all, a read sent after it can land without the rows, and the undo then puts them back until that
 * re-read answers. The undo cannot tell that read apart from the list at the removal, and skipping
 * the undo whenever anything claimed the read order since would also skip it after an approve tap,
 * leaving the rows gone if the re-read fails too.
 */
import type { JoinRequest } from "@/lib/payments";

/** A row the removal took out, and where it stood in the list at the removal. */
export type RemovedRow = { row: JoinRequest; index: number };

/** The list without player `playerId`'s rows, and the rows taken out with their places. */
export function removePlayerRows(
  rows: JoinRequest[],
  playerId: string,
): { rows: JoinRequest[]; removed: RemovedRow[] } {
  const removed: RemovedRow[] = [];
  rows.forEach((row, index) => {
    if (row.player_id === playerId) removed.push({ row, index });
  });
  return { rows: rows.filter((r) => r.player_id !== playerId), removed };
}

/**
 * The list with the removed rows put back where they stood, each only if no row with its id is in
 * the list now. A place past the end of the list puts the row at the end.
 */
export function undoRemoval(rows: JoinRequest[], removed: RemovedRow[]): JoinRequest[] {
  const ids = new Set(rows.map((r) => r.id));
  const back = removed.filter(({ row }) => !ids.has(row.id));
  if (back.length === 0) return rows;
  const next = [...rows];
  for (const { row, index } of [...back].sort((a, b) => a.index - b.index)) {
    next.splice(Math.min(index, next.length), 0, row);
  }
  return next;
}
