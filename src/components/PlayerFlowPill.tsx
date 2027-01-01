import { Check, Clock, CreditCard, Hourglass, ShieldCheck, X } from "lucide-react";
import { flowMeta, type FlowTone, type PlayerFlowStatus } from "@/lib/game-flow-status";

const TONE_CLASS: Record<FlowTone, string> = {
  muted: "border-border bg-surface text-muted-foreground",
  info: "border-lime/40 bg-lime/10 text-lime",
  warning: "border-coral/50 bg-coral/10 text-coral",
  success: "border-lime/50 bg-lime/15 text-lime",
  destructive: "border-destructive/50 bg-destructive/10 text-destructive",
};

const SIZE_CLASS = {
  xs: "text-[10px] px-1.5 py-0.5 gap-1",
  sm: "text-xs px-2 py-0.5 gap-1",
  md: "text-[13px] px-2.5 py-0.5 gap-1.5",
};

const ICONS: Record<PlayerFlowStatus, React.ReactNode> = {
  none: null,
  requested: <Hourglass className="h-3 w-3" />,
  approved: <Check className="h-3 w-3" />,
  payment_pending: <CreditCard className="h-3 w-3" />,
  payment_submitted: <Clock className="h-3 w-3" />,
  payment_rejected: <X className="h-3 w-3" />,
  payment_verified: <ShieldCheck className="h-3 w-3" />,
  confirmed: <Check className="h-3 w-3" />,
  rejected: <X className="h-3 w-3" />,
};

export function PlayerFlowPill({
  status,
  onRoster,
  size = "sm",
  short = false,
  className = "",
}: {
  status: PlayerFlowStatus;
  /**
   * Whether the answer that gave `status` found the viewer on the roster (useMyFlowStatus's `onRoster`). A verified
   * payment reads "You're In!" only when this is true; left out or null, the pill claims neither.
   */
  onRoster?: boolean | null;
  size?: "xs" | "sm" | "md";
  short?: boolean;
  className?: string;
}) {
  if (status === "none") return null;
  const meta = flowMeta(status, onRoster);
  const sizeClass = SIZE_CLASS[size];
  return (
    <span
      className={`inline-flex items-center rounded-full border font-semibold whitespace-nowrap ${sizeClass} ${TONE_CLASS[meta.tone]} ${className}`}
      data-flow-status={status}
      title={meta.description}
      aria-label={meta.label}
    >
      {ICONS[status]}
      {short ? meta.short : meta.label}
    </span>
  );
}
