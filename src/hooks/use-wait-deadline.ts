import { useEffect, useState } from "react";

/**
 * Whether a wait has run out: true once `waiting` has stayed true for `ms` under the same `waitKey`, and from then on
 * whenever `waiting` is true under that key. A new key (another game, viewer or request, or a Retry) is a new wait with
 * its own deadline. A wait that ends before its deadline (an answer, an error) and starts again under the same key
 * starts the clock again.
 *
 * It only says the wait ran out; what the caller waited for still counts when it comes (a late answer is used).
 */
export function useWaitDeadline(waiting: boolean, waitKey: string, ms: number): boolean {
  const [expiredKey, setExpiredKey] = useState<string | null>(null);
  useEffect(() => {
    if (!waiting) return;
    const timer = setTimeout(() => setExpiredKey(waitKey), ms);
    return () => clearTimeout(timer);
  }, [waiting, waitKey, ms]);
  return waiting && expiredKey === waitKey;
}
