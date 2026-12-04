import { useEffect, useState } from "react";

/**
 * Whether a wait has run out: true once `waiting` has stayed true for `ms` under the same `waitKey`, and from then on
 * for as long as that wait lasts. A new key (another game, viewer or request, or a Retry) is a new wait with its own
 * deadline, and so is a wait that starts again after one ended (an answer, an error), whether or not the earlier one
 * had run out: a count that came late and is lost later is waited for again, from then.
 *
 * It only says the wait ran out; what the caller waited for still counts when it comes (a late answer is used).
 */
export function useWaitDeadline(waiting: boolean, waitKey: string, ms: number): boolean {
  const [expiredKey, setExpiredKey] = useState<string | null>(null);
  // A wait that ended forgets that it ran out (set while rendering, so the next wait never starts out expired).
  if (!waiting && expiredKey !== null) setExpiredKey(null);
  useEffect(() => {
    if (!waiting) return;
    const timer = setTimeout(() => setExpiredKey(waitKey), ms);
    return () => clearTimeout(timer);
  }, [waiting, waitKey, ms]);
  return waiting && expiredKey === waitKey;
}

/**
 * Whether a window has closed: true from `ms` after `open` first turned true under `windowKey`, or from when `open`
 * turned false again, whichever comes first, and for good under that key while the component is mounted. A window
 * is one stretch: unlike useWaitDeadline, the clock never starts again under a key it has run for, so a window that
 * ends, or is left for another key and come back to, gets no more time.
 */
export function useWindowClosed(open: boolean, windowKey: string, ms: number): boolean {
  const [windows, setWindows] = useState<ReadonlyMap<string, { at: number; ended: boolean }>>(
    () => new Map(),
  );
  const [, setTick] = useState(0);
  const current = windows.get(windowKey);
  const opens = open && current === undefined;
  const ends = !open && current !== undefined && !current.ended;
  useEffect(() => {
    if (!opens && !ends) return;
    const now = Date.now();
    setWindows((m) => {
      const w = m.get(windowKey);
      if (opens ? w !== undefined : w === undefined || w.ended) return m;
      return new Map(m).set(windowKey, opens ? { at: now, ended: false } : { ...w!, ended: true });
    });
  }, [opens, ends, windowKey]);
  const closed = current !== undefined && (current.ended || Date.now() - current.at >= ms);
  const closesAt = current && !closed ? current.at + ms : null;
  useEffect(() => {
    if (closesAt === null) return;
    // Only to draw again when the window closes: `closed` is read from the clock.
    const timer = setTimeout(() => setTick((n) => n + 1), closesAt - Date.now());
    return () => clearTimeout(timer);
  }, [closesAt]);
  return closed;
}
