/**
 * Retry timing for a read a page cannot do without (for example the game page's join policy and its game lookup, and
 * the payment pages' reads).
 *
 * A failed read is never taken as an answer ("Request Spot", "Game not found"): one dropped connection or busy
 * database used to leave the page on the wrong answer until a reload. Instead it is tried until it answers, for as long
 * as the page is open, and soon after a short outage ends:
 * - a try that fails is tried again after a pause that starts at READ_RETRY_FIRST_MS and doubles after each failure, up
 *   to READ_RETRY_MAX_MS;
 * - a try that has not answered by its deadline is not given up: another try starts alongside it, and whichever answers
 *   first is used. The deadline starts at READ_TRY_FIRST_DEADLINE_MS and doubles each time a try runs out of time, up to
 *   READ_TRY_MAX_DEADLINE_MS; a try that fails leaves it as it is, so a request lost after a run of quick failures is
 *   noticed by the same deadline;
 * - at most READ_TRIES_IN_FLIGHT (3) tries are out at once. Until an answer or a stop, a try is let go (cancelled) only
 *   when a new try needs its slot:
 *   - the oldest try still out is never let go. So an answer is never later than a single request left to wait would
 *     have had it, however long it takes;
 *   - the second keeps its slot until it has been out READ_TRY_LOST_MS (60 s). The first new try after that lets it go,
 *     and the third moves up to its slot;
 *   - otherwise the third is let go: the third slot rotates at each new try.
 *   While every request is lost or slow, tries start at 0, 8 and 24 s, then every 16 s. A try in the third slot is
 *   then let go after 16 s, and one in the second after 64 s. The tries that reach the second slot are those sent at 8,
 *   56 and 104 s, and so on every 48 s. So:
 *   - one lost request does not hold the page. Lost at 0 s, the try sent at 8 s keeps its slot until 72 s, so an answer
 *     that takes up to 64 s arrives at 8 s plus that time;
 *   - two lost requests hold it about a minute. Lost at 0 and 8 s, each try in the third slot is let go at its 16 s
 *     deadline until the second is let go, at 72 s. The try sent at 56 s keeps its slot, so an answer that takes from
 *     16 s to 64 s arrives at 56 s plus that time (one under 16 s, from the try sent at 24 s);
 *   - the limit: while the oldest is a request lost for good and the newer ones are lost or slow too, an answer that
 *     takes longer than 64 s never arrives. A try in the second slot is not let go before it has been out 60 s (unless
 *     the clock steps), so once requests stop being lost, an answer under 60 s does arrive;
 *   - ages are read from Date.now(), the wall clock, which counts time the device was asleep. A clock step changes only
 *     which of the two newer tries is let go: never the oldest, and never when a try starts. A try in the second slot
 *     whose age reads below zero (the clock stepped back) counts as out 60 s, so it does not keep that slot until the
 *     clock catches up;
 * - a try waiting out its pause starts at once when the browser comes back online or the tab is shown again.
 *
 * So in a long outage one read starts a new try at most once per READ_RETRY_MAX_MS, about 7.5 a minute (tries that fail
 * at once: 0, 1, 3, 7 and 15 s, then every 8 s; lost ones: 0, 8 and 24 s, then every 16 s). The exceptions are the
 * shorter pauses after its first three failures and a try at an online or shown-again event. At most
 * READ_TRIES_IN_FLIGHT (3) are out at once, and once it has answered it sends none.
 * "Out" counts the tries read-retry tracks. A cancelled try's request ends only if its read passes the AbortSignal on to
 * the request: a read that ignored the signal would keep its HTTP request open after the try is cancelled, until the
 * request answered or the connection dropped, so in an outage of lost requests it could leave one more request open
 * every 16 s. Every caller's read passes the signal on to its request. The session read a request may wait for first
 * (supabase.auth.getSession: in getCurrentUserId, use-feed-prefs-sync's token check and supabase-js's own read of the
 * access token) takes none.
 */
export const READ_RETRY_FIRST_MS = 1_000;
export const READ_RETRY_MAX_MS = 8_000;
export const READ_TRY_FIRST_DEADLINE_MS = 8_000;
export const READ_TRY_MAX_DEADLINE_MS = 16_000;
export const READ_TRIES_IN_FLIGHT = 3;
export const READ_TRY_LOST_MS = 60_000;

/** The pause after the one that just ran out. */
export function nextReadRetryPause(pause: number): number {
  return Math.min(pause * 2, READ_RETRY_MAX_MS);
}

/** The deadline for the tries after one that ran out of time. */
export function nextReadTryDeadline(deadline: number): number {
  return Math.min(deadline * 2, READ_TRY_MAX_DEADLINE_MS);
}

/**
 * Run `read` until it answers. Each try gets an AbortSignal, aborted only when the try is no longer wanted: another try
 * answered, a new try needed its slot (more than READ_TRIES_IN_FLIGHT out: the oldest try still out keeps its slot, the
 * second keeps its slot until it has been out READ_TRY_LOST_MS, and otherwise the third is let go), or the returned
 * stop function was called.
 * `onAnswer` runs once, with the first answer of any try still out, after every try has been aborted and every timer
 * cleared. `onFailure` runs when a try still out fails, or reaches its deadline without an answer (for a "still trying"
 * state). A try that was let go is never heard from again: neither its answer nor its failure is used. Returns a
 * function that stops everything: no further tries, no callbacks, the tries in flight are aborted, and the online and
 * visibility listeners are removed.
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
  type Try = {
    controller: AbortController;
    startedAt: number;
    deadline?: ReturnType<typeof setTimeout>;
  };
  const out: Try[] = [];
  // Back online, or the tab shown again: a try waiting out its pause starts now. Nothing starts while a try is out
  // within its deadline, so this never puts more tries out than the pause would have.
  const wake = () => {
    if (over || retryTimer === undefined) return;
    clearTimeout(retryTimer);
    retryTimer = undefined;
    tryOnce();
  };
  const onVisibility = () => {
    if (document.visibilityState === "visible") wake();
  };
  const listens = typeof window !== "undefined" && typeof document !== "undefined";
  const drop = (t: Try) => {
    clearTimeout(t.deadline);
    const i = out.indexOf(t);
    if (i >= 0) out.splice(i, 1);
  };
  const stop = () => {
    over = true;
    clearTimeout(retryTimer);
    if (listens) {
      window.removeEventListener("online", wake);
      document.removeEventListener("visibilitychange", onVisibility);
    }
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
    const t: Try = { controller: new AbortController(), startedAt: Date.now() };
    out.push(t);
    // Over the limit: let one of the older tries go. Never out[0], the oldest still out, so an answer is never later
    // than a single request left to wait would have had it. out[1] keeps its slot until it has been out
    // READ_TRY_LOST_MS: the try beside one lost request has that long to answer, and two lost requests do not hold both
    // kept slots for good. Otherwise the newest of the older tries goes, so the third slot rotates. Neither one has a
    // deadline pending here: a pause or a wake starts a try only while no deadline is pending, and otherwise a new try
    // starts at the newest one's deadline, which has just fired.
    while (out.length > READ_TRIES_IN_FLIGHT) {
      // An age below zero means the clock stepped back: count it as lost rather than keep the slot until the clock
      // catches up.
      const age = Date.now() - out[1]!.startedAt;
      const lost = age < 0 || age >= READ_TRY_LOST_MS;
      const [cancelled] = out.splice(lost ? 1 : out.length - 2, 1);
      clearTimeout(cancelled!.deadline);
      cancelled!.controller.abort();
    }
    t.deadline = setTimeout(() => {
      // Slow, not failed: keep it, and start another alongside, with a longer deadline.
      t.deadline = undefined;
      if (over || !out.includes(t)) return;
      deadlineMs = nextReadTryDeadline(deadlineMs);
      onFailure?.();
      tryOnce();
    }, deadlineMs);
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
  if (listens) {
    window.addEventListener("online", wake);
    document.addEventListener("visibilitychange", onVisibility);
  }
  tryOnce();
  return stop;
}
