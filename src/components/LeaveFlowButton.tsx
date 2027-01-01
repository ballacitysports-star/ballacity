import { useEffect, useState } from "react";
import { useNavigate } from "@tanstack/react-router";
import { LogOut, Loader2 } from "lucide-react";
import { toast } from "sonner";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { useMyFlowStatus, isGameId, type PlayerFlowStatus } from "@/lib/game-flow-status";
import { cancelMyJoinRequest, withdrawMyApprovedJoinRequest } from "@/lib/payments";
import { leaveGame } from "@/lib/games-store";
import { clearPendingSubmissions, notifyHostOfLeave } from "@/lib/leave-game";
import { supabase } from "@/integrations/supabase/client";
import { isLateCancel, lateCancelWarning } from "@/lib/cancel-window";
import { leaveWords } from "@/lib/game-summary";
import { userErrorMessage } from "@/lib/user-error";

export type LeaveFlowVariant = "link" | "danger";

type Action = "cancel" | "withdraw" | "leave";

function actionFor(status: PlayerFlowStatus): Action | null {
  switch (status) {
    case "requested":
      return "cancel";
    case "approved":
    case "payment_pending":
    case "payment_submitted":
    case "payment_rejected":
      return "withdraw";
    case "confirmed":
    case "payment_verified":
      return "leave";
    default:
      return null;
  }
}

const COPY: Record<
  Action,
  {
    button: string;
    title: string;
    /** `holdsSpot`: they are on the roster, or the host has approved them. Someone who has only paid holds none. */
    description: (t: string, holdsSpot: boolean) => string;
    confirm: string;
    /** The way out of the dialog. Someone who only asked for a spot has a request to keep, not a spot. */
    keep: string;
    success: string;
    error: string;
  }
> = {
  cancel: {
    button: "Cancel request",
    title: "Cancel your request?",
    description: (t) => `Cancel your request for a spot in ${t}? You can request again later.`,
    confirm: "Cancel request",
    keep: "Keep my request",
    success: "Request canceled.",
    error: "Could not cancel request.",
  },
  withdraw: {
    button: "Withdraw from game",
    title: "Withdraw from this game?",
    description: (t, holdsSpot) =>
      `Withdraw from ${t}? ${holdsSpot ? "Your spot will be released and any" : "Any"} pending payment submission will be cleared. If you already paid, contact the host about refunds.`,
    confirm: "Withdraw",
    keep: "Keep my spot",
    success: "You withdrew from the game.",
    error: "Could not withdraw.",
  },
  leave: {
    button: "Leave game",
    title: "Leave this game?",
    description: (t) =>
      `Leave ${t}? Your spot will be released. If you paid, contact the host about refunds.`,
    confirm: "Leave game",
    keep: "Keep my spot",
    success: "You left the game.",
    error: "Couldn't leave the game. You still have your spot. Please try again.",
  },
};

// The game page's own sentence for a leave whose roster-row delete has no answer: it may have gone through, so this
// does not say the spot is kept. Someone who had none reads it too.
const LEAVE_OUTCOME_UNKNOWN = "Couldn't leave this game. Please try again.";

/**
 * Whether a failed roster-row delete was refused by the database, whose answer carries a code: the row is still there.
 * Anything else (a throw, or a failure that never reached the database) leaves the outcome unknown. Signed out, no
 * delete goes and the message is the sign-in one either way.
 */
function deleteRefused(e: unknown): boolean {
  const code = e && typeof e === "object" ? (e as { code?: unknown }).code : undefined;
  return typeof code === "string" && code !== "";
}

export function LeaveFlowButton({
  gameId,
  gameTitle,
  variant = "link",
  navigateTo,
  onDone,
  className = "",
}: {
  gameId: string;
  gameTitle: string;
  variant?: LeaveFlowVariant;
  navigateTo?: string;
  onDone?: () => void;
  className?: string;
}) {
  const navigate = useNavigate();
  const { status, onRoster, approved } = useMyFlowStatus(isGameId(gameId) ? gameId : undefined);
  /** What a leave takes from them: a place on the roster, or the host's approval. */
  const holdsSpot = !!onRoster || !!approved;
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [timing, setTiming] = useState<{ date: string; cutoff: number; over: boolean } | null>(
    null,
  );

  // Start time and cutoff, read when the dialog opens so the late-cancel
  // warning is current without every caller passing game details in.
  useEffect(() => {
    if (!open || !isGameId(gameId)) return;
    let alive = true;
    void supabase
      .from("hosted_games")
      .select("date, cancel_cutoff_min, cancelled_at, completed_at")
      .eq("id", gameId)
      .maybeSingle()
      .then(({ data: g }) => {
        if (!alive || !g?.date) return;
        const over = !!g.cancelled_at || !!g.completed_at;
        setTiming({ date: g.date, cutoff: g.cancel_cutoff_min, over });
      });
    return () => {
      alive = false;
    };
  }, [open, gameId]);

  const action = actionFor(status);
  if (!action) return null;
  const copy = COPY[action];
  // Paid, or approved, and not on the roster all the same (the game was full, say): there is no spot to give up, and the
  // game page's own dialog says so in these words.
  const offRoster =
    action === "leave" && onRoster === false
      ? leaveWords(status === "confirmed" ? "approved_off_roster" : "paid_off_roster", !!approved)
      : null;
  // The database records a late cancellation when a place on the roster or an approval goes, on a game that is still on
  // (track_late_game_cancel; for the game page's own dialog: leaveIsLate).
  const recorded = action !== "cancel" && holdsSpot && timing && !timing.over;
  const lateWarning =
    recorded && isLateCancel(timing.date, timing.cutoff) ? lateCancelWarning(timing.cutoff) : null;

  const run = async () => {
    setBusy(true);
    // The approved request is released but the roster row's delete never answered: the leave may have gone through.
    let outcomeUnknown = false;
    try {
      if (action === "cancel") {
        await cancelMyJoinRequest(gameId);
      } else if (action === "withdraw") {
        await clearPendingSubmissions(gameId);
        await withdrawMyApprovedJoinRequest(gameId);
        // On an open game a request to the parent stays pending through payment; it goes too, as the game page's own
        // leave does, so a later join asks the parent again.
        await cancelMyJoinRequest(gameId).catch(() => {});
        // The roster row's delete has to be confirmed before the player or the host hears that the spot is free; a
        // refused or unreachable delete lands in the catch below.
        await leaveGame(gameId);
        void notifyHostOfLeave(gameId, gameTitle);
      } else {
        // The approved request goes before the roster row, and a failure stops the leave with the spot kept: left
        // behind with no roster row it would seat the player again on their next visit.
        await withdrawMyApprovedJoinRequest(gameId);
        await cancelMyJoinRequest(gameId).catch(() => {});
        await leaveGame(gameId).catch((e: unknown) => {
          outcomeUnknown = !deleteRefused(e);
          throw e;
        });
        void notifyHostOfLeave(gameId, gameTitle);
      }
      toast.success(copy.success);
      setOpen(false);
      onDone?.();
      if (navigateTo) {
        void navigate({ to: navigateTo });
      }
    } catch (e: any) {
      toast.error(
        userErrorMessage(e, outcomeUnknown || offRoster ? LEAVE_OUTCOME_UNKNOWN : copy.error),
      );
    } finally {
      setBusy(false);
    }
  };

  const trigger =
    variant === "danger" ? (
      <button
        type="button"
        onClick={() => setOpen(true)}
        className={`inline-flex w-full items-center justify-center gap-2 rounded-2xl border border-coral/40 bg-coral/10 py-3 text-sm font-bold text-coral transition-colors hover:bg-coral/20 ${className}`}
      >
        <LogOut className="h-4 w-4" /> {copy.button}
      </button>
    ) : (
      <button
        type="button"
        onClick={() => setOpen(true)}
        className={`inline-flex items-center gap-1 text-xs font-semibold text-coral underline-offset-2 hover:underline ${className}`}
      >
        <LogOut className="h-3.5 w-3.5" /> {copy.button}
      </button>
    );

  return (
    <>
      {trigger}
      <AlertDialog open={open} onOpenChange={(o) => !busy && setOpen(o)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{copy.title}</AlertDialogTitle>
            <AlertDialogDescription>
              {offRoster
                ? `Leave ${gameTitle}? ${offRoster.gives}`
                : copy.description(gameTitle, holdsSpot)}
            </AlertDialogDescription>
          </AlertDialogHeader>
          {lateWarning && (
            <p
              role="alert"
              className="rounded-xl border border-amber-500/40 bg-amber-500/10 p-3 text-[13px] font-medium text-amber-500"
            >
              {lateWarning}
            </p>
          )}
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy}>
              {offRoster?.stay ?? (action === "withdraw" && !holdsSpot ? "Go back" : copy.keep)}
            </AlertDialogCancel>
            <AlertDialogAction
              disabled={busy}
              onClick={(e) => {
                e.preventDefault();
                void run();
              }}
              className="bg-coral text-primary-foreground hover:bg-coral/90"
            >
              {busy && <Loader2 className="h-3.5 w-3.5 mr-1 animate-spin" />}
              {busy ? "Working…" : copy.confirm}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
