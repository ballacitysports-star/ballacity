import { Link } from "@tanstack/react-router";
import { UserCog, CalendarClock } from "lucide-react";
import { toast } from "sonner";
import { useMyProfiles, useSwitchProfile, type AccountProfile } from "@/lib/account-profiles";
import {
  availabilityGateMessage,
  type AvailabilityGateMissing,
  type AvailabilityGateReason,
} from "@/lib/availability-gate";
import { POSTING_STEP } from "@/components/profile/PostingStepTarget";
import { useAuthSearchHere } from "@/lib/auth-return";
import { userErrorMessage } from "@/lib/user-error";
import { AVAILABILITY_POST_RETURN } from "@/lib/profile-return";

/**
 * Inline explanation of why the viewer can't post availability yet, with the
 * one-tap fix (switch to the player profile, finish the profile, or sign in).
 * "Complete my profile" opens Edit profile at the field that is missing and brings the member back to posting
 * afterwards (`returnTo`, checked by /profile/edit).
 *
 * A missing sport and level alone no longer reaches this notice from "I'm available": that sheet asks for them
 * itself. It is still shown for a missing name, and in the full form when a post is edited after every level was
 * taken off the profile.
 */
export function AvailabilityRequiredNotice({
  reason,
  missing,
  onSwitching,
  returnTo = AVAILABILITY_POST_RETURN,
  className = "",
}: {
  reason: AvailabilityGateReason;
  /** What an incomplete profile lacks. Left out, the notice speaks of sport and level, as it always has. */
  missing?: AvailabilityGateMissing;
  /**
   * Called at the tap on "Switch to my player profile". The switch shows in the app at once, before it is saved, so
   * the posting check answers for the player profile from that moment: a page follows the check, and needs this only
   * to know that the member asked. There is no call when the save ends. It ends seconds later, once everything has
   * been read again, and by then the member has moved on; the notice itself says how it ended.
   */
  onSwitching?: () => void;
  /** Where "Complete my profile" returns to once the profile is saved (an internal path). */
  returnTo?: string;
  className?: string;
}) {
  const { profiles } = useMyProfiles();
  const switcher = useSwitchProfile();
  const authSearch = useAuthSearchHere();
  // The switch shows in the app at once, so `reason` moves on at the tap: to nothing, or to what the player profile
  // lacks. While the save is on its way the notice keeps what it said, with the wait shown on its button. A dialog
  // that closes at the tap fades out unchanged, and a page that keeps the notice shows the player profile's own
  // next step once the switch has been saved, not for a moment in between.
  const switching = switcher.isPending;
  const shown: AvailabilityGateReason = switching ? "wrong_profile" : reason;
  if (!shown) return null;

  const playerProfile: AccountProfile | undefined = profiles.find((p) => p.kind === "player");

  return (
    <div
      className={`rounded-2xl border border-dashed border-border bg-surface/60 p-4 text-sm ${className}`}
      role="status"
    >
      <div className="flex items-start gap-2">
        <CalendarClock className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
        <div className="min-w-0">
          <p className="font-semibold">{availabilityGateMessage(shown, missing)}</p>
          {shown === "wrong_profile" && (
            <p className="mt-1 text-muted-foreground">
              You're acting as another profile right now. Switch back to your player profile to post
              when you're free to play.
            </p>
          )}
          {shown === "incomplete_profile" && (
            <p className="mt-1 text-muted-foreground">
              {/* The why, never the instruction again: the line above already says what to add. */}
              {missing?.name && !missing.sportLevel
                ? "Hosts see your name when you ask to join a game."
                : missing?.name
                  ? "Hosts see your name when you ask to join a game, and match players on sport and level."
                  : "Hosts match players on sport and level."}
            </p>
          )}
          <div className="mt-3 flex flex-wrap gap-2">
            {shown === "signed_out" && (
              <Link
                to="/auth"
                search={authSearch}
                className="inline-flex min-h-11 items-center rounded-full bg-lime-gradient px-4 py-2 text-sm font-bold text-primary-foreground"
              >
                Sign in
              </Link>
            )}
            {shown === "wrong_profile" && playerProfile && (
              <button
                type="button"
                disabled={switching}
                onClick={() => {
                  onSwitching?.();
                  // A page may take this notice away the moment the switch shows. Callbacks given to mutate() are
                  // dropped with it; these are not, so the member is still told how it ended.
                  void switcher.mutateAsync(playerProfile).then(
                    () => toast.success(`Switched to ${playerProfile.name}`),
                    (e: unknown) =>
                      toast.error(
                        userErrorMessage(e, "Couldn't switch profiles. Please try again."),
                      ),
                  );
                }}
                className="inline-flex min-h-11 items-center gap-1.5 rounded-full bg-lime-gradient px-4 py-2 text-sm font-bold text-primary-foreground disabled:opacity-50"
              >
                <UserCog className="h-3.5 w-3.5" aria-hidden />
                {switching ? "Switching…" : "Switch to my player profile"}
              </button>
            )}
            {shown === "incomplete_profile" && (
              <Link
                to="/profile/edit"
                search={{ returnTo }}
                hash={missing?.name ? POSTING_STEP.name : POSTING_STEP.sports}
                className="inline-flex min-h-11 items-center rounded-full bg-lime-gradient px-4 py-2 text-sm font-bold text-primary-foreground"
              >
                Complete my profile
              </Link>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
