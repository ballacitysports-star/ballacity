import { useRef, useState, type ReactNode } from "react";
import { Loader2 } from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { canConfirmJoin, joinActionLabel, TICK_THE_BOX, type JoinOutcome } from "@/lib/join-dialog";
import { RiskAcknowledgmentFields } from "./RiskAcknowledgmentFields";

/** What the page gives both join dialogs. */
export type JoinDialogProps = {
  open: boolean;
  onOpenChange: (v: boolean) => void;
  gameTitle: string;
  /** What the main button does (joinOutcome): it names the button, and the reminder to tick the box. */
  outcome: JoinOutcome;
  /** When, where and for how much, as on the page behind the dialog. */
  summary?: ReactNode;
  submitting?: boolean;
  onConfirm: () => void;
  /** Where the focus goes once the dialog is gone (useReturnFocus). */
  onCloseAutoFocus?: (event: Event) => void;
};

/**
 * The frame of the two dialogs a player confirms in before a game, "Join this game?" and "Before you join". The buttons
 * stay in view and the rest scrolls: on a small phone they used to lie below the fold of a dialog that did not look as if
 * it scrolled.
 *
 * The box is unticked every time the dialog opens. The main button is not disabled while it is: a tap then writes
 * nothing, goes to the box and says to tick it, where a grey button said nothing at all.
 */
export function JoinDialogShell(
  props: JoinDialogProps & {
    title: ReactNode;
    needsAck: boolean;
    /** Between the summary and the acknowledgment. */
    children?: ReactNode;
    /** Above the acknowledgment's own text. */
    ackHeading?: ReactNode;
    /** Under the acknowledgment. */
    footnote?: ReactNode;
  },
) {
  const { open, onOpenChange, submitting = false, onConfirm, onCloseAutoFocus } = props;
  // The page clears its state as it closes the dialog, but the content stays on screen for the close animation. It
  // keeps what it showed while open, so neither the acknowledgment nor the button's label changes during the fade.
  const lastOpen = useRef(props);
  if (open) lastOpen.current = props;
  const { title, gameTitle, summary, children, needsAck, ackHeading, footnote, outcome } =
    lastOpen.current;

  const [checked, setChecked] = useState(false);
  const [missed, setMissed] = useState(false);
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) {
      setChecked(false);
      setMissed(false);
    }
  }
  const box = useRef<HTMLButtonElement>(null);

  const confirm = () => {
    if (!open || submitting) return;
    if (!canConfirmJoin({ needsAck, checked, submitting })) {
      setMissed(true);
      box.current?.scrollIntoView?.({ block: "center" });
      box.current?.focus({ preventScroll: true });
      return;
    }
    onConfirm();
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="flex max-h-[90dvh] scroll-pb-24 flex-col pb-0 sm:max-w-md"
        // The dialog itself, so it is read from its title: the first control is the box, at the end of the risk text.
        onOpenAutoFocus={(e) => {
          e.preventDefault();
          (e.currentTarget as HTMLElement | null)?.focus({ preventScroll: true });
        }}
        onCloseAutoFocus={onCloseAutoFocus}
      >
        {/* min-w-0: a one-line title longer than the phone is cut with "…" instead of widening the whole dialog. */}
        <DialogHeader className="min-w-0">
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription className="truncate">{gameTitle}</DialogDescription>
        </DialogHeader>

        {summary}
        {children}

        {needsAck ? (
          <section aria-labelledby={ackHeading ? "join-risk-ack-heading" : undefined}>
            {ackHeading}
            <RiskAcknowledgmentFields
              checked={checked}
              onCheckedChange={setChecked}
              disabled={submitting}
              hint={missed && !checked ? TICK_THE_BOX[outcome] : null}
              boxRef={box}
            />
          </section>
        ) : null}

        {footnote}

        <div className="sticky bottom-0 z-10 -mx-6 mt-auto flex gap-2 border-t border-border bg-background px-6 py-3">
          <Button
            variant="ghost"
            className="min-h-11"
            onClick={() => onOpenChange(false)}
            disabled={submitting}
          >
            Cancel
          </Button>
          <Button
            className="h-auto min-h-11 flex-1 whitespace-normal"
            onClick={confirm}
            disabled={submitting}
          >
            {submitting ? <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden /> : null}
            {joinActionLabel(outcome, needsAck)}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
