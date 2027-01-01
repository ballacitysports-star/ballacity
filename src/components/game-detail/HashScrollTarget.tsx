import { useEffect, useRef, type ReactNode } from "react";

/** What a person does to take over the scrolling: the block stops being held in place. */
const TAKE_OVER = ["wheel", "touchstart", "pointerdown", "keydown"] as const;

/**
 * A block a link can open at with `#<id>` (WP 5.6: the host's attendance prompt opens the roster's Attendance block,
 * `/games/<id>?tab=overview#attendance`). The block appears only once the game page has loaded its roster, after the
 * browser's own jump to the hash has passed, so it scrolls itself into view when it first appears and the URL names it.
 *
 * With `settleMs`, for a block low on a page whose upper sections load late (Me's "Upcoming" list, under the header
 * and the reels): the block jumps to the top with no animation and is put back there each time the page above it
 * changes height, until the person touches the page or `settleMs` have passed. Then `onArrived` is called, so the
 * page can take the hash out of the URL: coming back to the page later returns to where the person was, not here.
 */
export function HashScrollTarget({
  id,
  className,
  children,
  settleMs,
  onArrived,
}: {
  id: string;
  className?: string;
  children: ReactNode;
  settleMs?: number;
  onArrived?: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const arrived = useRef(onArrived);
  arrived.current = onArrived;
  useEffect(() => {
    if (typeof window === "undefined" || window.location.hash !== `#${id}`) return;
    const el = ref.current;
    if (!el) return;
    if (!settleMs) {
      el.scrollIntoView({ behavior: "smooth", block: "start" });
      arrived.current?.();
      return;
    }
    const align = () => el.scrollIntoView({ behavior: "instant", block: "start" });
    const held = new AbortController();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(align);
    const release = () => {
      held.abort();
      observer?.disconnect();
      clearTimeout(timer);
    };
    const settle = () => {
      release();
      arrived.current?.();
    };
    const timer = setTimeout(settle, settleMs);
    align();
    observer?.observe(document.body);
    for (const event of TAKE_OVER) {
      window.addEventListener(event, settle, { passive: true, signal: held.signal });
    }
    // Leaving before it settled keeps the hash: the next visit opens here again.
    return release;
  }, [id, settleMs]);
  return (
    <div id={id} ref={ref} className={className}>
      {children}
    </div>
  );
}
