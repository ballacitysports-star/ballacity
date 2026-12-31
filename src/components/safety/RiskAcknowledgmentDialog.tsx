import { type ReactNode } from "react";
import { ShieldAlert } from "lucide-react";
import { RISK_ACKNOWLEDGMENT } from "@/lib/safety";
import { JoinDialogShell, type JoinDialogProps } from "./JoinDialogShell";

/**
 * Shown before a player asks for a spot, asks a parent or pays (the pay page). A free game that can be joined at once
 * has its own dialog with the same acknowledgment (JoinGameDialog). The checkbox is never
 * pre-checked, and confirming records the acknowledgment version.
 */
export function RiskAcknowledgmentDialog({
  children,
  ...props
}: JoinDialogProps & {
  /** Shown under the acknowledgment, above the buttons: something the player should know before agreeing. */
  children?: ReactNode;
}) {
  return (
    <JoinDialogShell
      {...props}
      needsAck
      title={
        <span className="flex items-center gap-2">
          <ShieldAlert className="h-5 w-5 text-lime" aria-hidden />
          {RISK_ACKNOWLEDGMENT.title}
        </span>
      }
      footnote={children}
    />
  );
}
