/**
 * A row's action on a list that is also read from the server: cancel, approve, decline or withdraw on the Requests
 * tab of Me. The game page does the same for its own lists (optimistic-review.ts, optimistic-removal.ts).
 *
 * The outcome shows at once, as `to`. The change is the member's own and newer than every read already out, so it
 * first claims its place ahead of them (`claim`): those reads hold the row as it was before the tap, and would
 * otherwise answer after it and put the row back.
 *
 * If the action fails, that row alone goes back. A changed row goes back only while the list still shows this
 * tap's change: a read sent after the tap may have replaced it since, and that row is the server's. A row that
 * was taken out goes back to its place, unless such a read has brought it already.
 *
 * One case is left to the read after the action, as in optimistic-removal.ts. When taking a row out threw but was
 * saved after all, a read sent after the tap can land without the row, and the undo then puts it back until the
 * read after the action answers: the undo cannot tell that list from the list at the tap.
 *
 * Either way the list is then read again. A read the claim dropped may have carried other news (a new request,
 * say), and after a failed action nothing else would bring it.
 *
 * Rejects with the action's own error, after the row is back and the read is sent.
 */
export async function actOnRow<T extends { id: string }>({
  row,
  to,
  setRows,
  claim,
  act,
  reread,
}: {
  /** The row as it is shown when the member taps. */
  row: T;
  /** What the action makes of it: the row as it then reads (an object made for this tap), or null when it goes. */
  to: T | null;
  setRows: (update: (rows: T[]) => T[]) => void;
  /** Puts this change ahead of the reads already out, so that their rows are not taken when they answer. */
  claim: () => void;
  act: () => Promise<unknown>;
  /** Reads the list again, behind the scenes. */
  reread: () => void;
}): Promise<void> {
  // Claimed here and not in the updater, which may run later, or twice.
  claim();
  let place = -1;
  setRows((rows) => {
    place = rows.findIndex((x) => x.id === row.id);
    return to ? rows.map((x) => (x.id === row.id ? to : x)) : rows.filter((x) => x.id !== row.id);
  });
  try {
    await act();
  } catch (e) {
    setRows((rows) => {
      if (to) return rows.map((x) => (x === to ? row : x));
      if (place < 0 || rows.some((x) => x.id === row.id)) return rows;
      const next = [...rows];
      next.splice(Math.min(place, next.length), 0, row);
      return next;
    });
    throw e;
  } finally {
    reread();
  }
}
