import { Link } from "@tanstack/react-router";
import { Eye, EyeOff } from "lucide-react";
import { toast } from "sonner";
import { ErrorState } from "@/components/ui/error-state";
import { useAuth } from "@/hooks/use-auth";
import { useMyChildStatus } from "@/lib/child-safety";
import { isManagedUser } from "@/lib/managed-children";
import { useStoredVisibility } from "@/lib/privacy";
import {
  isProfileHidden,
  nowVisibleMessage,
  readRememberedVisibility,
  recordVisibilityChoice,
  showProfileLabel,
  visibilityAfterShow,
} from "@/lib/profile-visibility";

/**
 * A link inside a sentence is only as tall as its line of small text. Padding above and below gives a thumb 44 px to
 * hit without moving a line: an inline box's vertical padding takes taps but no room.
 */
const TAP_ROOM = "py-3.5";

/**
 * Quick Hide / Show for your own player profile. It flips the same
 * "Profile visibility" setting as Account → Privacy, which the database
 * enforces, so a hidden profile is hidden for real and not just in the UI.
 *
 * The button says what it does. Show sets "signed-in members", and "everyone" only for a member who picked Everyone
 * themselves, in this browser; it used to make every profile public, under a label that only said "Show profile".
 * After the tap, the member is told exactly who can see the profile now. A hidden profile also says what hiding
 * means for the member's availability posts.
 *
 * The row says what is stored. A save shows in the settings at once, before it is stored, and can fail, or wait for
 * a connection for as long as there is none: until it has answered the row keeps what it said, with "Saving…" on its
 * button. "Your profile is hidden" is a promise, and is made only once it is true.
 *
 * Adults only: a younger member's visibility is governed by their guardian's
 * controls, so no one-tap show is offered to them, nor to an account a guardian manages.
 */
export function ProfileVisibilityRow() {
  const { user } = useAuth();
  const { status } = useMyChildStatus();
  const { prefs, isError, refetch, saving, update, visibility } = useStoredVisibility();

  if (!user || isManagedUser(user) || status?.cohort !== "adult") return null;

  // No answer yet, or a failed read: no button, so the defaults are never shown or saved. Nor in a row that first
  // shows while a save is on its way: what is stored is not known until that save has answered.
  if (!prefs || !visibility) {
    return (
      <div className="px-4 pt-3">
        {!prefs && isError ? (
          <ErrorState
            className="rounded-2xl px-4 py-5"
            title="Couldn't load your profile visibility."
            description="It's usually temporary — try again in a moment."
            onRetry={() => void refetch()}
          />
        ) : (
          <p className="rounded-2xl border border-border bg-surface p-3 text-sm text-muted-foreground">
            Loading…
          </p>
        )}
      </div>
    );
  }

  const hidden = isProfileHidden(visibility);
  const visibleTo = visibility === "members" ? "Signed-in members" : "Everyone";
  // One answer for the label and for the save: the button never says one thing and sets another.
  const showTo = visibilityAfterShow(readRememberedVisibility(user.id));
  const gamesShown = prefs.show_games_played;

  const toggle = async () => {
    // One save at a time, this row's or another's.
    if (saving) return;
    const after = hidden ? showTo : "private";
    try {
      await update({ profile_visibility: after });
      recordVisibilityChoice(user.id, after);
      toast.success(
        after === "private"
          ? "Your profile is hidden. Your availability posts show you as \u201cPlayer\u201d."
          : nowVisibleMessage(after, gamesShown),
      );
    } catch {
      toast.error("Couldn't change your profile visibility. Try again.");
    }
  };

  return (
    <div className="px-4 pt-3">
      {/* Wraps: the button drops under the text on a narrow phone instead of squeezing it. The text keeps 12rem
          to itself only where the card has that much: with a larger text size on a narrow phone it does not, and
          the text then takes the card's width, not more. */}
      <div className="flex flex-wrap items-center gap-3 rounded-2xl border border-border bg-surface p-3">
        {hidden ? (
          <EyeOff className="h-5 w-5 shrink-0 text-muted-foreground" aria-hidden />
        ) : (
          <Eye className="h-5 w-5 shrink-0 text-muted-foreground" aria-hidden />
        )}
        <div className="min-w-[min(12rem,100%)] flex-1" aria-live="polite">
          <p className="text-sm font-semibold">
            {hidden ? "Your profile is hidden" : `Visible to ${visibleTo.toLowerCase()}`}
          </p>
          <p className="text-xs text-muted-foreground">
            {hidden ? (
              <>
                Only you can open it, and your availability posts show you as “Player”. Hosts of
                games you join still see your name.{" "}
                <Link
                  to="/account/privacy"
                  className={`font-semibold text-foreground underline underline-offset-2 ${TAP_ROOM}`}
                >
                  Change who can see it
                </Link>
              </>
            ) : (
              <>
                <Link to="/account/privacy" className={`underline underline-offset-2 ${TAP_ROOM}`}>
                  Privacy settings
                </Link>{" "}
                for finer control.
              </>
            )}
          </p>
        </div>
        {/* While a save is on its way the button does nothing. It is not switched off the way a `disabled` button
            is, which would drop the keyboard from it. */}
        <button
          type="button"
          onClick={toggle}
          aria-disabled={saving || undefined}
          className={`inline-flex min-h-11 shrink-0 items-center justify-center rounded-full px-4 text-sm font-medium transition-colors aria-disabled:opacity-60 ${
            hidden
              ? "bg-primary text-primary-foreground hover:opacity-90"
              : "bg-surface-2 text-foreground hover:bg-background"
          }`}
        >
          {saving ? "Saving…" : hidden ? showProfileLabel(showTo) : "Hide profile"}
        </button>
      </div>
    </div>
  );
}
