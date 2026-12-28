/**
 * Send order of several reads of the same rows. A page can have more than one read out at once
 * (the read on mount, a change event, a focus, the catch-up on every SUBSCRIBED of a live channel)
 * and they can answer in either order. When each answer replaces the rows wholesale, an answer
 * from a read sent earlier is older and must not replace one from a read sent later.
 *
 * Usage: take `const readNo = ++order.sent` just before sending the read, and apply its answer
 * only when `claimNewestRead(order, readNo)` returns true. A failed read claims nothing, so it
 * never blocks the answer of a read sent before it. A page that tells its reader when the rows
 * may be out of date records the failure with `noteFailedRead` and asks `failedReadOutstanding`.
 *
 * A local write of the same rows (an optimistic update, or rows a save just returned) is newer
 * than every read already out, so it takes its own number with `claimLocalWrite` before it sets
 * the rows. Reads sent before it then answer too late to replace it; reads sent after it still land.
 */
export type ReadOrder = { sent: number; newestApplied: number; newestFailed?: number };

export function newReadOrder(): ReadOrder {
  return { sent: 0, newestApplied: 0 };
}

/**
 * Whether read `readNo`'s answer may be applied, recording it as applied when it may. The same
 * number may be claimed twice, so one read can apply an early part of its answer and then the rest.
 */
export function claimNewestRead(order: ReadOrder, readNo: number): boolean {
  if (readNo < order.newestApplied) return false;
  order.newestApplied = readNo;
  return true;
}

/**
 * Record that read `readNo` failed. It claims nothing, since it carried no rows. What it does say
 * is that the rows on screen may be out of date: whatever prompted that read is not in them.
 * `newestFailed` only grows, so an older failure arriving late cannot hide a newer one.
 */
export function noteFailedRead(order: ReadOrder, readNo: number): void {
  if (readNo > (order.newestFailed ?? 0)) order.newestFailed = readNo;
}

/**
 * Whether a read sent after the one whose rows are shown has failed. True from that failure until
 * a read sent after it is applied, whatever order the answers arrive in: an earlier read that
 * answers late still brings its rows (it claims as usual), and the failure stays outstanding,
 * because those rows may predate what the failed read was sent for. A failure of a read sent
 * before the rows now shown changes nothing: those rows are newer.
 */
export function failedReadOutstanding(order: ReadOrder): boolean {
  return (order.newestFailed ?? 0) > order.newestApplied;
}

/**
 * Claim a fresh number for a local write of the rows and return it. The claim always succeeds,
 * since no read has a higher number yet, and from then on every read sent before the write is
 * dropped. The claim is never given back: `newestApplied` only grows, so undoing the write later
 * does not let those older reads land again.
 */
export function claimLocalWrite(order: ReadOrder): number {
  const writeNo = ++order.sent;
  claimNewestRead(order, writeNo);
  return writeNo;
}
