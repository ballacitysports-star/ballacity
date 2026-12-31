/**
 * Waits for `read`, calling `onPastDeadline` once if it is still out after `deadlineMs`. The read is not given up: the
 * promise returned settles with the read's own answer or failure, however late. Aborting `signal` clears the timer
 * (the promise takes no signal, so the work runs on; the caller ignores its answer).
 *
 * A module of its own (no imports) so a page can use it without pulling in the pay page's helpers.
 */
export function noticePastDeadline<T>(
  read: Promise<T>,
  deadlineMs: number,
  onPastDeadline: () => void,
  signal?: AbortSignal,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const clear = () => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    signal?.removeEventListener("abort", clear);
  };
  if (!signal?.aborted) {
    timer = setTimeout(() => {
      timer = undefined;
      signal?.removeEventListener("abort", clear);
      onPastDeadline();
    }, deadlineMs);
    signal?.addEventListener("abort", clear);
  }
  return read.finally(clear);
}
