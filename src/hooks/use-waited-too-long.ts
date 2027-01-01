import { useEffect, useState } from "react";

/**
 * True once `waiting` has been true for `ms` without a break. For a page that shows placeholders while a read with
 * no time limit of its own is out: after the wait it can say the read is not coming and offer Try again, instead
 * of leaving the placeholders up with no way out.
 *
 * False again as soon as the wait ends. `again` restarts the count while still waiting: change it when the read is
 * sent once more.
 */
export function useWaitedTooLong(waiting: boolean, ms: number, again: unknown = 0): boolean {
  const [over, setOver] = useState(false);
  useEffect(() => {
    if (!waiting) return;
    const timer = setTimeout(() => setOver(true), ms);
    return () => {
      clearTimeout(timer);
      setOver(false);
    };
  }, [waiting, ms, again]);
  return waiting && over;
}
