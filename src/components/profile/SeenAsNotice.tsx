import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { Link } from "@tanstack/react-router";
import { useAuth } from "@/hooks/use-auth";
import { useMyChildStatus } from "@/lib/child-safety";
import { isManagedUser } from "@/lib/managed-children";
import { useStoredVisibility } from "@/lib/privacy";
import {
  forgetVisibilityPick,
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
 *
 * "Stay hidden" is an answer, not a setting: the profile is hidden already, so it saves nothing. With one exception.
 * While what is stored is in doubt (a Show that got no answer may have been stored, and the read that will tell has
 * not answered), staying hidden is also saved, as "Only me". For who can see the profile, that can only hide. Like
 * any privacy save a member makes, the quick Hide on Me included, it also ends the hold on an account that has just
 * turned 18, which opens that member's team listing (docs/age-cohort-at-18.md).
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

/** The two answers the notice offers. */
type Answer = "show" | "stay";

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
  const { prefs, saving, update, visibility, refetch, unconfirmed } = useStoredVisibility();
  // A save of this notice's own is on its way, and which: that button says so.
  const [sending, setSending] = useState<Answer | null>(null);
  const stay = useStayHidden(userId);
  // What this notice did in this visit: showed the profile, or was told to leave it hidden.
  const [shown, setShown] = useState<ShownVisibility | null>(null);
  const [stayedHere, setStayedHere] = useState(false);
  // "Change" was tapped: the choice is open again.
  const [reconsidering, setReconsidering] = useState(false);
  // The answer whose save ended with nothing known to be stored, while nothing read since has settled it.
  const [failed, setFailed] = useState<Answer | null>(null);
  // After an answer that takes the tapped button away, the keyboard and a screen reader go to what replaced it.
  // While a save is on its way, and after one that failed, the buttons stay where they are, so the keyboard does
  // too. Nothing scrolls for it: what replaces the buttons is no taller than they were, and a member who scrolled
  // on while a slow save was out (a phone does not put the keyboard on a tapped button, so it is still "here") is
  // not pulled back. "Change", and "Try again" where it brings the choice back, are the other way round, and do
  // scroll: see `opened`.
  const rootRef = useRef<HTMLDivElement>(null);
  const [moveFocus, setMoveFocus] = useState(0);
  useEffect(() => {
    if (moveFocus) rootRef.current?.focus({ preventScroll: true });
  }, [moveFocus]);
  // A save can take a while, and with no connection it waits for as long as there is none. When it answers, the
  // keyboard follows what replaced the buttons only if it is still here: in the notice, or on what holds the
  // notice. That is a sheet's frame, where a tap that does not put the keyboard on the button leaves it, and the
  // page itself, which is where the keyboard is when it is nowhere. A member who has gone on meanwhile, to type
  // their message for one, is left where they are.
  const keyboardStillHere = () => {
    const at = document.activeElement;
    const root = rootRef.current;
    return !at || !root || root.contains(at) || at.contains(root);
  };
  const followWithKeyboard = () => {
    if (keyboardStillHere()) setMoveFocus((n) => n + 1);
  };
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
  // The read is being tried again from "Couldn't check…" below; and how often that failed again.
  const [rechecking, setRechecking] = useState(false);
  const [recheckFailures, setRecheckFailures] = useState(0);
  // A Show that got no answer and was stored after all: the settings, read again, say so. It then counts as the
  // Show it was, by the member's own tap. Stored as anything else that is not hidden (Everyone, picked somewhere
  // else meanwhile), it is not this notice's doing and nothing is written down; but the failure has nothing left to
  // say, and must not be there waiting if the profile is hidden again later.
  useEffect(() => {
    if (!failed || !visibility || isProfileHidden(visibility)) return;
    setFailed(null);
    if (visibility !== "members") return;
    recordVisibilityChoice(userId, "members");
    setShown("members");
  }, [failed, visibility, userId]);
  // A "Stay hidden" that could not be saved, and the settings read since say the profile is hidden: the member has
  // what they asked for. It is finished as the answer it was, with no second tap.
  const stayedAfterAll =
    failed === "stay" && !unconfirmed && !saving && !!visibility && isProfileHidden(visibility);
  useEffect(() => {
    if (!stayedAfterAll) return;
    rememberStayHidden(userId);
    setStayedHere(true);
    setReconsidering(false);
    setFailed(null);
  }, [stayedAfterAll, userId]);
  // "Change" was tapped in the one line this notice shrinks to. The choice opens in its place and is taller: in a
  // sheet that line is the last thing above the posting button, so the buttons would open out of sight. The same
  // after "Try again" in the "Couldn't check…" box, which is as short, when the profile turns out to be hidden.
  const [opened, setOpened] = useState(0);
  // Asked for from outside (the line beside the posting button), or opened again in here: come into view, and take
  // the keyboard.
  useEffect(() => {
    const root = rootRef.current;
    if (!(attention || opened) || !root) return;
    const calm = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    root.focus({ preventScroll: true });
    root.scrollIntoView?.({ block: "nearest", behavior: calm ? "auto" : "smooth" });
  }, [attention, opened]);
  const leadId = useId();

  const focusable = "rounded-lg outline-none focus-visible:ring-2 focus-visible:ring-ring";

  if (!prefs || !visibility) {
    // No answer yet, or a failed read: nothing. The notice is advice; the Me row and the Privacy page say when the
    // setting could not be loaded, with their own "Try again".
    if (!failed && !shown && !stayedHere) return null;
    // Unless the member has just used this notice: a save of theirs that got no answer, or one that was stored,
    // and then a read that failed. It does not vanish with what it was saying. Whether the name is shown is not
    // known, so it says that, and offers the read again.
    const recheck = async () => {
      if (rechecking) return;
      setRechecking(true);
      try {
        // Never rejects: a read that fails again says so in what it returns.
        const again = await refetch();
        if (again.isError) setRecheckFailures((n) => n + 1);
        // Hidden after all: what replaces this box is the choice again, or the one line. It comes into view as
        // after "Change", unless the member has gone on to type elsewhere while the read was out.
        else if (
          again.data &&
          isProfileHidden(again.data.prefs.profile_visibility) &&
          keyboardStillHere()
        ) {
          setOpened((n) => n + 1);
        }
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
        {/* Drawn anew for each read that fails again, so that it is said again: the words are the same, and a
            screen reader says nothing about an alert that did not change. */}
        <p key={recheckFailures} id={leadId} role="alert" className="font-semibold">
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

  // What this notice's Show came to: stored on its own answer, or, for one that got no answer, found stored by the
  // settings read since (the effect above then writes it down). Told in this same draw and not one later. The box
  // with the button that holds the keyboard is replaced in one step, and the keyboard goes to what replaced it; a
  // draw in between, without the box, would leave it nowhere.
  const said: ShownVisibility | null =
    shown ?? (failed && visibility === "members" ? "members" : null);
  // Said only while the stored setting agrees: after the save the settings are read again, and what the database
  // stored is what counts.
  if (said && visibility === said) {
    return (
      <div
        {...noticeRoot}
        className={`text-sm ${centred ? "text-center" : ""} ${focusable} ${className}`}
      >
        <p>{nowVisibleMessage(said, gamesShown)}</p>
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
  const choiceOpen = !stayedAfterAll && (reconsidering || (asking && !stay));

  if (!choiceOpen) {
    // Already answered "Stay hidden": said once more in passing where they are about to be seen, and no longer on
    // what is already up. An answer given in this very notice stays in view, so the tap is seen to have landed.
    if (stay && !asking && !stayedHere && !stayedAfterAll) return null;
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
            setOpened((n) => n + 1);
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
  const busy = saving || !!sending;
  const show = async () => {
    if (busy) return;
    setFailed(null);
    setSending("show");
    // A pick of signed-in members takes back an earlier pick of Everyone at the tap, whatever the save then does.
    // It may be stored with no answer, and this notice gone before the settings are read again: Show on Me must
    // not go back to Everyone after it. Only a note is taken away.
    forgetVisibilityPick(userId);
    try {
      await update({ profile_visibility: "members" });
      recordVisibilityChoice(userId, "members");
      setShown("members");
      followWithKeyboard();
    } catch {
      // The buttons never left, so the keyboard is still on the one pressed, ready for another try; the message
      // below is an alert and is read out by itself.
      setFailed("show");
    } finally {
      setSending(null);
    }
  };
  const stayHidden = async () => {
    if (busy) return;
    setFailed(null);
    // What is stored is in doubt: a save may have changed it (a Show that got no answer, from this notice or
    // another), and the read that will tell has not answered. The member's answer is then saved as well, so that
    // it holds whatever became of that Show. Otherwise the profile is known to be hidden, and nothing is saved.
    if (unconfirmed) {
      setSending("stay");
      try {
        await update({ profile_visibility: "private" });
      } catch {
        // Nothing is written down: whether the profile is hidden is still not known. The buttons never left,
        // and the message below is an alert. The settings are being read again, and what they say is told.
        setFailed("stay");
        return;
      } finally {
        setSending(null);
      }
    }
    rememberStayHidden(userId);
    setStayedHere(true);
    setReconsidering(false);
    followWithKeyboard();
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
          {failed === "stay"
            ? "Couldn't make sure your profile is still hidden. Try again."
            : "Couldn't change your profile visibility. Try again."}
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
          {sending === "show" ? "Saving…" : "Show my name to signed-in members"}
        </button>
        <button
          type="button"
          onClick={() => void stayHidden()}
          aria-disabled={busy || undefined}
          className="min-h-11 w-full rounded-full border border-border bg-background px-4 py-2 text-sm font-semibold aria-disabled:opacity-60"
        >
          {sending === "stay" ? "Saving…" : "Stay hidden"}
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
