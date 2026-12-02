/**
 * Retry timing for a read a page cannot do without (the game page's join policy and its game lookup).
 *
 * A failed read is never taken as an answer ("Request Spot", "Game not found"): one dropped connection or busy
 * database used to leave the page on the wrong answer until a reload. Instead it is tried again, for as long as the
 * page is open:
 * - after a pause that starts at READ_RETRY_FIRST_MS and doubles after each failure, up to READ_RETRY_MAX_MS;
 * - each try is given up after a deadline that starts at READ_TRY_FIRST_DEADLINE_MS and doubles after each failure,
 *   up to READ_TRY_MAX_DEADLINE_MS, so a hung request is tried again, and a slow one is still waited for in the end.
 */
export const READ_RETRY_FIRST_MS = 1_000;
export const READ_RETRY_MAX_MS = 30_000;
export const READ_TRY_FIRST_DEADLINE_MS = 8_000;
export const READ_TRY_MAX_DEADLINE_MS = 60_000;

/** The pause after the one that just ran out. */
export function nextReadRetryPause(pause: number): number {
  return Math.min(pause * 2, READ_RETRY_MAX_MS);
}

/** The deadline for the next try, after a try that failed or ran out of time. */
export function nextReadTryDeadline(deadline: number): number {
  return Math.min(deadline * 2, READ_TRY_MAX_DEADLINE_MS);
}

/**
 * Run `read` until it answers. Each try gets an AbortSignal that is aborted at its deadline (and when the returned stop
 * function is called); a try that fails, or has not answered by its deadline, is tried again after the pause. A try's
 * answer is used only if it is the latest try and it answered before its deadline. `onAnswer` runs once, with the
 * first answer; `onFailure` runs after each failed try (for a "still trying" state). Returns a function that stops
 * everything: no further tries, no callbacks, and the try in flight is aborted.
 */
export function readUntilAnswered<T>(
  read: (signal: AbortSignal) => Promise<T>,
  onAnswer: (value: T) => void,
  onFailure?: () => void,
): () => void {
  let stopped = false;
  let pause = READ_RETRY_FIRST_MS;
  let deadlineMs = READ_TRY_FIRST_DEADLINE_MS;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let current: AbortController | undefined;
  const tryOnce = () => {
    const controller = new AbortController();
    current = controller;
    let settled = false;
    const fail = () => {
      if (settled || stopped) return;
      settled = true;
      clearTimeout(deadline);
      controller.abort();
      onFailure?.();
      retryTimer = setTimeout(tryOnce, pause);
      pause = nextReadRetryPause(pause);
      deadlineMs = nextReadTryDeadline(deadlineMs);
    };
    const deadline = setTimeout(fail, deadlineMs);
    let pending: Promise<T>;
    try {
      pending = read(controller.signal);
    } catch {
      fail();
      return;
    }
    pending.then((value) => {
      if (settled || stopped) return;
      settled = true;
      clearTimeout(deadline);
      onAnswer(value);
    }, fail);
  };
  tryOnce();
  return () => {
    stopped = true;
    clearTimeout(retryTimer);
    current?.abort();
  };
}
