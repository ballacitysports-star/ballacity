import { useRef } from "react";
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
import { lateCancelWarning } from "@/lib/cancel-window";
import { leaveWords, type ViewerSpot } from "@/lib/game-summary";

/** "Leave this game?": what leaving gives up, and, close to the start, that it is recorded. */
export function LeaveGameDialog(props: {
  open: boolean;
  onClose: () => void;
  onLeave: () => void;
  spot: ViewerSpot | null;
  /** Their request is approved. */
  approved: boolean;
  /** Leaving now is recorded as a late cancellation (leaveIsLate). */
  late: boolean;
  cutoffMin: number | null | undefined;
  /** A join or a leave is on its way. */
  busy: boolean;
  /** Where the focus goes once the dialog is gone (useReturnFocus). */
  onCloseAutoFocus: (event: Event) => void;
}) {
  const { open, onClose, onLeave, busy, onCloseAutoFocus } = props;
  // The leave takes the player's place away at once, while the dialog is still on screen for its closing animation: it
  // keeps the words it had, or it would speak of another place than theirs as it fades.
  const lastOpen = useRef(props);
  if (open) lastOpen.current = props;
  const { spot, approved, late, cutoffMin } = lastOpen.current;
  const { gives, stay } = leaveWords(spot, approved);

  return (
    <AlertDialog
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <AlertDialogContent onCloseAutoFocus={onCloseAutoFocus}>
        <AlertDialogHeader>
          <AlertDialogTitle>Leave this game?</AlertDialogTitle>
          <AlertDialogDescription>{gives}</AlertDialogDescription>
        </AlertDialogHeader>
        {late && (
          <p
            role="alert"
            className="rounded-xl border border-amber-500/40 bg-amber-500/10 p-3 text-[13px] font-medium text-amber-500"
          >
            {lateCancelWarning(cutoffMin)}
          </p>
        )}
        <AlertDialogFooter>
          <AlertDialogCancel>{stay}</AlertDialogCancel>
          <AlertDialogAction
            disabled={busy}
            onClick={(e) => {
              e.preventDefault();
              if (!open) return;
              onClose();
              onLeave();
            }}
            className="bg-destructive-strong text-destructive-foreground hover:bg-destructive-strong/90"
          >
            {late ? "Leave anyway" : "Leave game"}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
