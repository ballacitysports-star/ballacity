import type { ReactNode } from "react";
import { ShieldAlert } from "lucide-react";
import { JoinDialogShell, type JoinDialogProps } from "@/components/safety/JoinDialogShell";
import { JOIN_DIALOG_TITLE } from "@/lib/join-dialog";
import { RISK_ACKNOWLEDGMENT } from "@/lib/safety";

/**
 * One dialog for joining a free game: when, where and for how much, the roster
 * and cancellation line, and, when this player has not acknowledged the
 * current version for this game, the "Before you join" risk acknowledgment
 * with the same unchecked checkbox, wording and legal-review tag as the
 * standalone RiskAcknowledgmentDialog. A player whose acknowledgment is already
 * on file sees no checkbox. Reminders are set on the game page once they are in.
 *
 * The caller decides `needsAck` before opening (planRiskAckTap /
 * settleRiskAckTap), records the acknowledgment in `onConfirm` before it joins,
 * and keeps refusals ahead of the dialog (joinTapStep).
 */
export function JoinGameDialog({
  rosterNote,
  needsAck,
  children,
  ...props
}: JoinDialogProps & {
  /** "You'll be added to the roster." plus the cancellation note. */
  rosterNote: string;
  needsAck: boolean;
  /** Above the buttons, as in RiskAcknowledgmentDialog: the game may turn into one to ask for while this is open. */
  children?: ReactNode;
}) {
  return (
    <JoinDialogShell
      {...props}
      title={JOIN_DIALOG_TITLE[props.outcome]}
      footnote={children}
      needsAck={needsAck}
      ackHeading={
        <h3
          id="join-risk-ack-heading"
          className="mb-3 flex items-center gap-2 font-display text-base font-bold"
        >
          <ShieldAlert className="h-5 w-5 text-lime" aria-hidden />
          {RISK_ACKNOWLEDGMENT.title}
        </h3>
      }
    >
      {/* True only of a place taken at once. The host can turn approval on while this is open. */}
      {props.outcome === "join" && <p className="text-sm text-muted-foreground">{rosterNote}</p>}
    </JoinDialogShell>
  );
}
