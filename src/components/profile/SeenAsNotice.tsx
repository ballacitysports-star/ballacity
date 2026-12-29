import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { Link } from "@tanstack/react-router";
import { useAuth } from "@/hooks/use-auth";
import { useMyChildStatus } from "@/lib/child-safety";
import { isManagedUser } from "@/lib/managed-children";
import { useStoredVisibility } from "@/lib/privacy";
import {
  isProfileHidden,
  nowVisibleMessage,
  recordVisibilityChoice,
  rememberStayHidden,
  useStayHidden,
  whatShowingOpens,
  type ShownVisibility,
} from "@/lib/profile-visibility";
import { useMyProfileState } from "@/lib/user-prefs-store";

/**
 * How others see a member, said where it matters: when they post that they're free, on what they posted, and before
 * a first message.
 *
 * Every new account starts with a hidden profile, and a hidden member's posts and chats show "Player" instead of
 * their name. Nothing told them. A host deciding who to invite saw "Player", and the member never learned why
 * nobody answered. This says it, and lets them choose: "Show my name to signed-in members", or "Stay hidden".
 *
 * It changes no rule. The default stays hidden, a hidden profile still reads "Player" to everyone who could not see
 * it before, and Show saves the same "Profile visibility" setting as the Privacy page, which the database enforces.
 *
 * Confirmed adults only, and never an account a guardian manages: a younger member's visibility is governed by their
 * guardian's controls, so they are offered no way to widen it here. Nothing is shown until the stored setting has
 * been read, so the defaults are never shown or saved.
 */
export type SeenAsContext =
  /** About to post availability: the choice, or one quiet line. */
  | "post"
  /** One post already up (Home's card). */
  | "posted"
  /** The list of posts already up (My availability). */
  | "posts"
  /** About to send a first message. */
  | "message";

/** The id of the account that may be offered the choice, or null. */
function useChoiceAccount(): string | null {
  const { user } = useAuth();
  const { status } = useMyChildStatus();
  return user && !isManagedUser(user) && status?.cohort === "adult" ? user.id : null;
}

export function SeenAsNotice({
  context,
  name,
  className = "",
  attention = 0,
}: {
  context: SeenAsContext;
  /**
   * The member's display name, when the caller already has it. `null`: not known, say "your name". Left out: the
   * notice reads it itself.
   */
  name?: string | null;
  className?: string;
  /**
   * Raised by the caller to bring the notice into view and put the keyboard on it (see SeenAsPointer). 0: never.
   */
  attention?: number;
}) {
  const userId = useChoiceAccount();
  if (!userId) return null;
  return name === undefined ? (
    <WithOwnName userId={userId} context={context} className={className} attention={attention} />
  ) : (
    <SeenAs
      userId={userId}
      context={context}
      name={name}
      className={className}
      attention={attention}
    />
  );
}

function WithOwnName(props: {
  userId: string;
  context: SeenAsContext;
  className: string;
  attention: number;
}) {
  // The name as saved, never a guess from the sign-in details: null until it is known.
  const { ownName } = useMyProfileState();
  return <SeenAs {...props} name={ownName} />;
}

const PLAYER = "\u201cPlayer\u201d";

/** What others see now, for a hidden member. */
function hiddenLine(context: SeenAsContext): string {
  switch (context) {
    case "message":
      return `This chat shows you as ${PLAYER}, but message alerts show your name.`;
    case "posts":
      return `Others see your posts as ${PLAYER}.`;
    default:
      return `Others see this post as ${PLAYER}.`;
  }
}

function SeenAs({
  userId,
  context,
  name,
  className,
  attention,
}: {
  userId: string;
  context: SeenAsContext;
  name: string | null;
  className: string;
  attention: number;
}) {
  // What these notices say about who sees the member follows what is stored (`visibility`), never a save that is
  // still on its way.
  const { prefs, saving, update, visibility, refetch } = useStoredVisibility();
  // This notice's own "Show" is on its way: its button says so.
  const [showing, setShowing] = useState(false);
  const stay = useStayHidden(userId);
  // What this notice did in this visit: showed the profile, or was told to leave it hidden.
  const [shown, setShown] = useState<ShownVisibility | null>(null);
  const [stayedHere, setStayedHere] = useState(false);
  // "Change" was tapped: the choice is open again.
  const [reconsidering, setReconsidering] = useState(false);
  const [failed, setFailed] = useState(false);
  // After a tap that takes the tapped button away, the keyboard and a screen reader go to what replaced it. While a
  // Show is being saved, and after one that failed, the buttons stay where they are, so the keyboard does too.
  const rootRef = useRef<HTMLDivElement>(null);
  const [moveFocus, setMoveFocus] = useState(0);
  useEffect(() => {
    if (moveFocus) rootRef.current?.focus();
  }, [moveFocus]);
  // What the keyboard is on can also go with no tap: seconds after a save that got no answer, when the read that
  // follows it answers or fails. A control taken off the page leaves the keyboard nowhere, and no event says so. If
  // it was inside this notice, it goes to the notice itself. A member who has moved on by then, to type a message
  // for one, is left where they are; so is the page's scroll.
  // This runs as the change is drawn, ahead of anything else that watches the page: a sheet around the notice
  // would otherwise send a keyboard left nowhere to its own frame first.
  const keyboardInside = useRef(false);
  const noticeRoot = {
    ref: rootRef,
    tabIndex: -1,
    onFocus: () => {
      keyboardInside.current = true;
    },
    // From one control in here to another, onFocus follows at once and notes it again.
    onBlur: () => {
      keyboardInside.current = false;
    },
  };
  useLayoutEffect(() => {
    const root = rootRef.current;
    const active = document.activeElement;
    if (!root) {
      keyboardInside.current = false;
    } else if (active && active !== document.body) {
      // The keyboard is somewhere. Whether that is in here is noted afresh: it can also move with no event that
      // reaches this notice, and a note left standing would bring it back here later.
      keyboardInside.current = root.contains(active);
    } else if (keyboardInside.current) {
      root.focus({ preventScroll: true });
    }
  });
  // The read is being tried again from "Couldn't check…" below.
  const [rechecking, setRechecking] = useState(false);
  // A Show that got no answer and was stored after all: the settings, read again, say so. It then counts as the
  // Show it was, by the member's own tap. Stored as anything else that is not hidden (Everyone, picked somewhere
  // else meanwhile), it is not this notice's doing and nothing is written down; but the failure has nothing left to
  // say, and must not be there waiting if the profile is hidden again later.
  useEffect(() => {
    if (!failed || !visibility || isProfileHidden(visibility)) return;
    setFailed(false);
    if (visibility !== "members") return;
    recordVisibilityChoice(userId, "members");
    setShown("members");
  }, [failed, visibility, userId]);
  // Asked for from outside (the line beside the posting button): come into view, and take the keyboard.
  useEffect(() => {
    const root = rootRef.current;
    if (!attention || !root) return;
    const calm = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    root.focus({ preventScroll: true });
    root.scrollIntoView?.({ block: "nearest", behavior: calm ? "auto" : "smooth" });
  }, [attention]);
  const leadId = useId();

  const focusable = "rounded-lg outline-none focus-visible:ring-2 focus-visible:ring-ring";

  if (!prefs || !visibility) {
    // No answer yet, or a failed read: nothing. The notice is advice; the Me row and the Privacy page say when the
    // setting could not be loaded, with their own "Try again".
    if (!failed && !shown) return null;
    // Unless the member has just used this notice: a Show that got no answer, or one that was stored, and then a
    // read that failed. It does not vanish with what it was saying. Whether the name is shown is not known, so it
    // says that, and offers the read again.
    const recheck = async () => {
      if (rechecking) return;
      setRechecking(true);
      try {
        await refetch();
      } finally {
        setRechecking(false);
      }
    };
    return (
      <div
        {...noticeRoot}
        role="group"
        aria-labelledby={leadId}
        className={`rounded-2xl border border-border bg-surface px-4 py-3 text-left text-sm ${focusable} ${className}`}
      >
        <p id={leadId} role="alert" className="font-semibold">
          Couldn&apos;t check who can see your profile.
        </p>
        <button
          type="button"
          onClick={() => void recheck()}
          aria-disabled={rechecking || undefined}
          className="mt-3 min-h-11 w-full rounded-full border border-border bg-background px-4 py-2 text-sm font-semibold aria-disabled:opacity-60"
        >
          {rechecking ? "Checking…" : "Try again"}
        </button>
      </div>
    );
  }

  const gamesShown = prefs.show_games_played;
  const displayName = name?.trim() || null;
  // In a chat the lines sit under the centred "No messages yet".
  const centred = context === "message";
  const quiet = `text-xs text-muted-foreground ${centred ? "text-center" : ""} ${className}`;

  // Said only while the stored setting agrees: after the save the settings are read again, and what the database
  // stored is what counts.
  if (shown && visibility === shown) {
    return (
      <div
        {...noticeRoot}
        className={`text-sm ${centred ? "text-center" : ""} ${focusable} ${className}`}
      >
        <p>{nowVisibleMessage(shown, gamesShown)}</p>
        <Link
          to="/account/privacy"
          className="inline-flex min-h-11 items-center text-xs font-semibold underline underline-offset-2"
        >
          Change who can see it
        </Link>
      </div>
    );
  }

  if (!isProfileHidden(visibility)) {
    // Not hidden: one quiet line where the member is about to be seen, and nothing on what is already up.
    if (!displayName || (context !== "post" && context !== "message")) return null;
    return (
      <p className={quiet}>
        {context === "message"
          ? `This chat shows you as \u201c${displayName}\u201d.`
          : `Others see this post as \u201c${displayName}\u201d.`}
      </p>
    );
  }

  const asking = context === "post" || context === "message";
  const choiceOpen = reconsidering || (asking && !stay);

  if (!choiceOpen) {
    // Already answered "Stay hidden": said once more in passing where they are about to be seen, and no longer on
    // what is already up. An answer given in this very notice stays in view, so the tap is seen to have landed.
    if (stay && !asking && !stayedHere) return null;
    return (
      <div
        {...noticeRoot}
        className={`flex flex-wrap items-center gap-x-2 ${centred ? "justify-center" : ""} ${focusable} ${quiet}`}
      >
        <span>{hiddenLine(context)}</span>
        <button
          type="button"
          onClick={() => {
            setReconsidering(true);
            setMoveFocus((n) => n + 1);
          }}
          className="inline-flex min-h-11 items-center font-semibold text-foreground underline underline-offset-2"
        >
          Change
        </button>
      </div>
    );
  }

  // A save is on its way, this notice's or another's: neither button acts. They are not switched off the way a
  // `disabled` button is, which would drop the keyboard from the one just pressed.
  const busy = saving || showing;
  const show = async () => {
    if (busy) return;
    setFailed(false);
    setShowing(true);
    try {
      await update({ profile_visibility: "members" });
      recordVisibilityChoice(userId, "members");
      setShown("members");
      setMoveFocus((n) => n + 1);
    } catch {
      // The buttons never left, so the keyboard is still on the one pressed, ready for another try; the message
      // below is an alert and is read out by itself.
      setFailed(true);
    } finally {
      setShowing(false);
    }
  };
  const stayHidden = () => {
    if (busy) return;
    rememberStayHidden(userId);
    setStayedHere(true);
    setReconsidering(false);
    setFailed(false);
    setMoveFocus((n) => n + 1);
  };

  return (
    <div
      {...noticeRoot}
      role="group"
      aria-labelledby={leadId}
      className={`rounded-2xl border border-border bg-surface px-4 py-3 text-left text-sm ${focusable} ${className}`}
    >
      <p id={leadId} className="font-semibold">
        Your profile is hidden. {hiddenLine(context)}
      </p>
      <p className="mt-1 text-xs text-muted-foreground">
        {whatShowingOpens(displayName, gamesShown)}
      </p>
      {failed && (
        <p role="alert" className="mt-2 text-xs font-semibold text-destructive">
          Couldn&apos;t change your profile visibility. Try again.
        </p>
      )}
      {/* Stacked, each as wide as the box: two full-size targets that can wrap their words on a narrow phone. */}
      <div className="mt-3 flex flex-col gap-2">
        <button
          type="button"
          onClick={() => void show()}
          aria-disabled={busy || undefined}
          className="min-h-11 w-full rounded-full bg-primary px-4 py-2 text-sm font-semibold text-primary-foreground aria-disabled:opacity-60"
        >
          {showing ? "Saving…" : "Show my name to signed-in members"}
        </button>
        <button
          type="button"
          onClick={stayHidden}
          aria-disabled={busy || undefined}
          className="min-h-11 w-full rounded-full border border-border bg-background px-4 py-2 text-sm font-semibold aria-disabled:opacity-60"
        >
          Stay hidden
        </button>
      </div>
    </div>
  );
}

/**
 * One line for beside a posting button that stays in reach while the form above it scrolls.
 *
 * The notice sits at the end of the "I'm available" form, which is longer than a phone's screen: a member who
 * picked a time and pressed Post never came past it. So a hidden member who has not answered yet is also told here,
 * where the button is, and "Change" takes them to the choice. Once they have answered (either way) it is gone, and
 * the notice alone speaks.
 *
 * The same members as SeenAsNotice, and nothing before the stored setting has been read.
 */
export function SeenAsPointer({
  onChoose,
  className = "",
}: {
  /** Bring the notice into view: raise its `attention`. */
  onChoose: () => void;
  className?: string;
}) {
  const userId = useChoiceAccount();
  if (!userId) return null;
  return <Pointer userId={userId} onChoose={onChoose} className={className} />;
}

function Pointer({
  userId,
  onChoose,
  className,
}: {
  userId: string;
  onChoose: () => void;
  className: string;
}) {
  const { visibility } = useStoredVisibility();
  const stay = useStayHidden(userId);
  if (!visibility || !isProfileHidden(visibility) || stay) return null;
  return (
    <div
      className={`flex items-center justify-between gap-3 text-xs text-muted-foreground ${className}`}
    >
      <span>{hiddenLine("post")}</span>
      <button
        type="button"
        onClick={onChoose}
        className="inline-flex min-h-11 shrink-0 items-center font-semibold text-foreground underline underline-offset-2"
      >
        Change
      </button>
    </div>
  );
}

/**
 * For a hidden member about to ask a host for a spot: the host will see their name on the request. That is how
 * requests have always worked (a host decides knowing who is asking); a member who was told they are "Player"
 * everywhere should hear it before they ask, not find out after.
 *
 * The same members as SeenAsNotice, and only while the profile is hidden.
 */
export function HostSeesNameNotice({ className = "" }: { className?: string }) {
  const userId = useChoiceAccount();
  if (!userId) return null;
  return <HostSeesName className={className} />;
}

function HostSeesName({ className }: { className: string }) {
  const { visibility } = useStoredVisibility();
  if (!visibility || !isProfileHidden(visibility)) return null;
  return (
    <p role="note" className={`text-xs text-muted-foreground ${className}`}>
      Your profile is hidden. The host will see your name on this request, even if you stay hidden.
    </p>
  );
}
