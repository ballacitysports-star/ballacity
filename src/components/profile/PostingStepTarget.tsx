import { useEffect, useState, type ReactNode } from "react";
import { HashScrollTarget } from "@/components/game-detail/HashScrollTarget";

/** The fields "Complete my profile" can land on: the two things the posting check can find missing. */
export const POSTING_STEP = { name: "profile-name", sports: "profile-sports" } as const;
export type PostingStep = (typeof POSTING_STEP)[keyof typeof POSTING_STEP];

/**
 * A field the posting check can send a member to. "Complete my profile" opens Edit profile at
 * `#profile-name` or `#profile-sports`, and the field brings itself into view with a line saying why they are here,
 * instead of leaving them at the top of a long form to look for it. Anywhere else (setup, or Edit profile opened
 * from Me) the address has no such hash and this is a plain wrapper.
 *
 * It lives in the shared field components, not in the Edit profile page, so the page itself needs no change.
 */
export function PostingStepTarget({
  id,
  note,
  className,
  children,
}: {
  id: PostingStep;
  /** Said above the field when the member arrived for it. */
  note: string;
  /** The wrapper's own classes: it is what spaces the note from the field. */
  className?: string;
  children: ReactNode;
}) {
  // Read after mount: the address is not known while the page is rendered on the server.
  const [arrivedHere, setArrivedHere] = useState(false);
  useEffect(() => {
    setArrivedHere(window.location.hash === `#${id}`);
  }, [id]);

  return (
    // Held in place for a moment: the photos above it load late and would push it back down.
    <HashScrollTarget id={id} className={`scroll-mt-20 ${className ?? ""}`} settleMs={1500}>
      {arrivedHere && (
        <p
          role="status"
          className="rounded-xl border border-lime/40 bg-lime/10 px-3 py-2 text-sm font-semibold"
        >
          {note}
        </p>
      )}
      {children}
    </HashScrollTarget>
  );
}
