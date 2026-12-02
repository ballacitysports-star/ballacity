/**
 * Retry timing for a read a page cannot do without (the game page's join policy and its game lookup).
 *
 * A failed read is never taken as an answer ("Request Spot", "Game not found"): one dropped connection or busy
 * database used to leave the page on the wrong answer until a reload. Instead it is tried until it answers, for as long
 * as the page is open:
 * - a try that fails is tried again after a pause that starts at READ_RETRY_FIRST_MS and doubles after each failure, up
 *   to READ_RETRY_MAX_MS;
 * - a try that has not answered by its deadline is not given up: another try starts alongside it, and whichever answers
 *   first is used, so a slow answer still counts and a lost request does not hold the page. The deadline starts at
 *   READ_TRY_FIRST_DEADLINE_MS and doubles with each new try, up to READ_TRY_MAX_DEADLINE_MS. At most
 *   READ_TRIES_IN_FLIGHT tries are out at once: a new one cancels the newer of the others and keeps the one that has
 *   waited longest, so an answer never comes later than a single try that waits would have had it.
 */
export const READ_RETRY_FIRST_MS = 1_000;
export const READ_RETRY_MAX_MS = 30_000;
export const READ_TRY_FIRST_DEADLINE_MS = 8_000;
export const READ_TRY_MAX_DEADLINE_MS = 60_000;
export const READ_TRIES_IN_FLIGHT = 2;

/** The pause after the one that just ran out. */
export function nextReadRetryPause(pause: number): number {
  return Math.min(pause * 2, READ_RETRY_MAX_MS);
}

/** The deadline for the next try. */
export function nextReadTryDeadline(deadline: number): number {
  return Math.min(deadline * 2, READ_TRY_MAX_DEADLINE_MS);
}

/**
 * Run `read` until it answers. Each try gets an AbortSignal, aborted only when the try is no longer wanted: another try
 * answered, a newer try took its slot (more than READ_TRIES_IN_FLIGHT out; the longest-waiting try keeps its slot), or
 * the returned stop function was called.
 * `onAnswer` runs once, with the first answer of any try still out. `onFailure` runs when a try fails, or reaches its
 * deadline without an answer (for a "still trying" state). Returns a function that stops everything: no further tries,
 * no callbacks, and the tries in flight are aborted.
 */
export function readUntilAnswered<T>(
  read: (signal: AbortSignal) => Promise<T>,
  onAnswer: (value: T) => void,
  onFailure?: () => void,
): () => void {
  let over = false;
  let pause = READ_RETRY_FIRST_MS;
  let deadlineMs = READ_TRY_FIRST_DEADLINE_MS;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  type Try = { controller: AbortController; deadline?: ReturnType<typeof setTimeout> };
  const out: Try[] = [];
  const drop = (t: Try) => {
    clearTimeout(t.deadline);
    const i = out.indexOf(t);
    if (i >= 0) out.splice(i, 1);
  };
  const stop = () => {
    over = true;
    clearTimeout(retryTimer);
    for (const t of out.splice(0)) {
      clearTimeout(t.deadline);
      t.controller.abort();
    }
  };
  const scheduleRetry = () => {
    if (over) return;
    // A try still out whose deadline has not passed will start the next one if it is slow; one already past its
    // deadline (still allowed to answer) is not counted on.
    if (retryTimer !== undefined || out.some((o) => o.deadline !== undefined)) return;
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      tryOnce();
    }, pause);
    pause = nextReadRetryPause(pause);
  };
  const tryOnce = () => {
    if (over) return;
    const t: Try = { controller: new AbortController() };
    out.push(t);
    // Over the limit: cancel the newer of the older tries, never the one that has waited longest, so a slow answer is
    // never later than a single try that waits would have had it; only the second slot rotates.
    while (out.length > READ_TRIES_IN_FLIGHT) {
      const [newerOld] = out.splice(out.length - 2, 1);
      clearTimeout(newerOld!.deadline);
      newerOld!.controller.abort();
    }
    const thisDeadline = deadlineMs;
    deadlineMs = nextReadTryDeadline(deadlineMs);
    t.deadline = setTimeout(() => {
      // Slow, not failed: keep it, and start another alongside.
      t.deadline = undefined;
      if (over || !out.includes(t)) return;
      onFailure?.();
      tryOnce();
    }, thisDeadline);
    let pending: Promise<T>;
    try {
      pending = read(t.controller.signal);
    } catch (e) {
      pending = Promise.reject(e);
    }
    pending.then(
      (value) => {
        if (over || !out.includes(t)) return;
        stop();
        onAnswer(value);
      },
      () => {
        if (over || !out.includes(t)) return;
        drop(t);
        onFailure?.();
        scheduleRetry();
      },
    );
  };
  tryOnce();
  return stop;
}
