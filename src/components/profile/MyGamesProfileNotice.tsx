import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useNavigate } from "@tanstack/react-router";
import { toast } from "sonner";
import { useAuth } from "@/hooks/use-auth";
import { useMyProfiles, useSwitchProfile } from "@/lib/account-profiles";
import { MY_GAMES_HASH } from "@/lib/my-games-link";
import { userErrorMessage } from "@/lib/user-error";

function openedAtMyGames(): boolean {
  return typeof window !== "undefined" && window.location.hash === `#${MY_GAMES_HASH}`;
}

/** Me is the page on screen (its tab is /profile, whichever profile it shows). */
function meIsOnScreen(): boolean {
  return (
    typeof window !== "undefined" && window.location.pathname.replace(/\/+$/, "") === "/profile"
  );
}

/**
 * A switch started from this notice has just failed with Me still on screen: who started it, and when it failed.
 *
 * The switch shows the player profile at once, which takes this notice off the page and lets the list there remove
 * the hash. When the switch then fails, Me comes back to the team profile with no hash to go by: this is what brings
 * the notice, and its button, back that one time. It is set only by that failure, belongs to the member who tapped,
 * is used up by the notice it brings back and lapses after a few seconds, so it never reaches a later visit to Me,
 * another account, or a member who had already left Me (they get the toast alone). The same failure puts the hash
 * back, so the next try opens Me at the list as the first would have. By then the page has been scrolled down to
 * that list, and the notice sits at the top: a notice brought back this way is put in view.
 */
type FailedSwitch = { userId: string; at: number };
const FAILED_SWITCH_LASTS_MS = 10_000;
let failedSwitch: FailedSwitch | null = null;
const listeners = new Set<() => void>();
function setFailedSwitch(next: FailedSwitch | null) {
  failedSwitch = next;
  listeners.forEach((listener) => listener());
}
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
const currentFailedSwitch = () => failedSwitch;
const noFailedSwitch = () => null;
function isOwedTo(failed: FailedSwitch | null, userId: string | undefined): boolean {
  return !!failed && failed.userId === userId && Date.now() - failed.at < FAILED_SWITCH_LASTS_MS;
}

/**
 * Home's "My games" opens the member's own games on Me. While they act as a team, a trainer or a gym, Me shows that
 * profile instead, so the tap would land on a page with none of their games and no word why. This says where the
 * games are and offers the switch; once switched, Me shows the player profile and opens at the list. Nothing shows
 * on any other visit to Me.
 */
export function MyGamesProfileNotice({ activeName }: { activeName: string }) {
  const { user } = useAuth();
  const userId = user?.id;
  // Read from a store, not once on mount: the failure can be reported just before or just after Me is back on this
  // profile, and either way the notice must return.
  const failed = useSyncExternalStore(subscribe, currentFailedSwitch, noFailedSwitch);
  const owed = isOwedTo(failed, userId);
  // Once asked for, it stays for this visit: the page removes the hash, and the failed switch is used up below.
  const [asked, setAsked] = useState(openedAtMyGames);
  const [broughtBack, setBroughtBack] = useState(false);
  useEffect(() => {
    if (!owed) return;
    setAsked(true);
    setBroughtBack(true);
    setFailedSwitch(null);
  }, [owed]);
  return asked || owed ? (
    <Notice activeName={activeName} userId={userId} intoView={owed || broughtBack} />
  ) : null;
}

function Notice({
  activeName,
  userId,
  intoView,
}: {
  activeName: string;
  userId: string | undefined;
  /** A failed switch brought it back: the page is scrolled down by now, so the notice is put in view. */
  intoView: boolean;
}) {
  const { profiles } = useMyProfiles();
  const switcher = useSwitchProfile();
  const navigate = useNavigate();
  const ref = useRef<HTMLDivElement>(null);
  const player = profiles.find((p) => p.kind === "player");
  const shown = !!player;
  useEffect(() => {
    // The player profile had scrolled Me down to its list, and this profile's page keeps that place: without
    // this the words "Couldn't switch profiles" would show with the button to try again out of sight above.
    // Not on an ordinary arrival: the page opens at its top then, and coming Back to it keeps its own place.
    if (intoView && shown) ref.current?.scrollIntoView?.({ block: "nearest" });
  }, [intoView, shown]);
  if (!player) return null;
  return (
    <div
      ref={ref}
      role="status"
      className="mx-4 mt-3 scroll-mt-20 rounded-2xl border border-border bg-surface p-4 text-sm"
    >
      <p className="font-semibold">Your games are on your player profile</p>
      <p className="mt-1 text-muted-foreground">
        You're using {activeName} right now. Switch back to see the games you host, joined or asked
        to join.
      </p>
      <button
        type="button"
        disabled={switcher.isPending}
        onClick={() => {
          // The promise, not callbacks handed to mutate(): those are dropped once this button is off the page,
          // which the switch does at once, so a failure would go unsaid.
          switcher.mutateAsync(player).catch((e: unknown) => {
            toast.error(userErrorMessage(e, "Couldn't switch profiles. Please try again."));
            // Me is back on this profile: bring the notice back too. Not for a member who has left Me since.
            if (!userId || !meIsOnScreen()) return;
            setFailedSwitch({ userId, at: Date.now() });
            // The player profile was on screen for a moment, and its list may have taken the hash out of the
            // address once in place. Without it the next try would open Me at the top, not at the list.
            if (!openedAtMyGames()) {
              void navigate({
                to: "/profile",
                search: true,
                hash: MY_GAMES_HASH,
                replace: true,
                resetScroll: false,
              });
            }
          });
        }}
        className="mt-3 inline-flex min-h-11 items-center rounded-full bg-lime-gradient px-4 py-2 text-sm font-bold text-primary-foreground disabled:opacity-50"
      >
        Switch to my player profile
      </button>
    </div>
  );
}
