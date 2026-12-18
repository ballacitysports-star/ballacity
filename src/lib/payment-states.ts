/**
 * Canonical peer-to-peer payment lifecycle.
 *
 * BallaCity never touches money: players pay hosts directly inside Venmo / Zelle /
 * Cash App / PayPal / cash, and the host manually confirms. Every payment UI in
 * the app derives its wording from this module so there is exactly one vocabulary.
 */

export const PAYMENT_STATES = [
  "payment_required",
  "instructions_shown",
  "payment_sent",
  "host_confirmation_pending",
  "confirmed",
  "disputed",
  "cancelled",
] as const;

export type PaymentState = (typeof PAYMENT_STATES)[number];

/** Statuses stored on `payment_submissions.status`. */
export type PaymentSubmissionStatus =
  "pending" | "verified" | "rejected" | "disputed" | "cancelled";

export const CANCELLATION_REASONS = [
  "host_cancelled",
  "player_cancelled",
  "game_cancelled",
  "weather",
  "dispute",
  "other",
] as const;
export type CancellationReason = (typeof CANCELLATION_REASONS)[number];

export const CANCELLATION_REASON_LABELS: Record<CancellationReason, string> = {
  host_cancelled: "Host cancelled",
  player_cancelled: "Player cancelled",
  game_cancelled: "Game cancelled",
  weather: "Weather",
  dispute: "Payment dispute",
  other: "Other",
};

export function cancellationReasonLabel(reason: string | null | undefined): string {
  if (!reason) return "Cancelled";
  return CANCELLATION_REASON_LABELS[reason as CancellationReason] ?? "Cancelled";
}

type StateMeta = {
  /** Short label for badges. */
  label: string;
  /** One-line explanation shown to a player. */
  playerHint: string;
  /** One-line explanation shown to a host. */
  hostHint: string;
  tone: "neutral" | "progress" | "success" | "danger";
};

export const PAYMENT_STATE_META: Record<PaymentState, StateMeta> = {
  payment_required: {
    label: "Payment required",
    playerHint: "This game has a fee. Pay the host directly to lock your spot.",
    hostHint: "Player hasn't started paying yet.",
    tone: "neutral",
  },
  instructions_shown: {
    label: "Instructions shown",
    playerHint: "Follow the host's payment details, then come back and mark it sent.",
    hostHint: "Player has your payment details.",
    tone: "neutral",
  },
  payment_sent: {
    label: "Payment sent",
    playerHint: "You marked this paid and sent your proof to the host.",
    hostHint: "Player says they paid and attached proof.",
    tone: "progress",
  },
  host_confirmation_pending: {
    label: "Awaiting host confirmation",
    playerHint:
      "Only the host can confirm a payment — marking it sent does not confirm it. Give them a little time.",
    hostHint: "Check your payment app, then confirm or decline this claim.",
    tone: "progress",
  },
  confirmed: {
    label: "Confirmed by host",
    // About the payment only: a confirmed payment does not always come with a roster place (the pay page's flow pill
    // and indicator say where the player stands).
    playerHint: "The host confirmed your payment.",
    hostHint: "You confirmed you received this payment.",
    tone: "success",
  },
  disputed: {
    label: "Disputed",
    playerHint:
      "This payment is disputed. Sort it out with the host in your payment app — BallaCity can't move or refund money.",
    hostHint: "This payment is disputed. Resolve it directly with the player.",
    tone: "danger",
  },
  cancelled: {
    label: "Cancelled",
    playerHint: "This payment claim was cancelled. No money was moved by BallaCity.",
    hostHint: "This payment claim was cancelled.",
    tone: "danger",
  },
};

export function paymentStateLabel(state: PaymentState): string {
  return PAYMENT_STATE_META[state].label;
}

/**
 * Map a stored submission (or the absence of one) onto the canonical state.
 *
 * `instructionsShown` is a client-side signal: the player has seen (or opened)
 * the host's payment details but hasn't claimed payment yet.
 */
export function paymentStateFor(input: {
  feeRequired: boolean;
  submission?: {
    status: PaymentSubmissionStatus | string;
    reviewed_at?: string | null;
  } | null;
  instructionsShown?: boolean;
}): PaymentState {
  const s = input.submission;
  if (s) {
    switch (s.status) {
      case "verified":
        return "confirmed";
      case "disputed":
        return "disputed";
      case "cancelled":
        return "cancelled";
      case "rejected":
        // A declined claim puts the player back on the hook for the fee.
        return input.feeRequired ? "payment_required" : "cancelled";
      case "pending":
      default:
        return "host_confirmation_pending";
    }
  }
  if (!input.feeRequired) return "confirmed";
  return input.instructionsShown ? "instructions_shown" : "payment_required";
}

/* ------------------------------------------------------------------ */
/* Display statuses                                                    */
/* ------------------------------------------------------------------ */

/**
 * The short, plain-language status a player or host sees at a glance. The
 * seven internal states above stay the source of truth; this is only a view of
 * them, so nothing about the lifecycle changes when a label is reworded.
 */
export const PAYMENT_DISPLAY_STATUSES = [
  "unpaid",
  "marked_paid",
  "confirmed",
  "cancelled",
  "refunded",
] as const;
export type PaymentDisplayStatus = (typeof PAYMENT_DISPLAY_STATUSES)[number];

export const PAYMENT_DISPLAY_STATUS_LABELS: Record<PaymentDisplayStatus, string> = {
  unpaid: "Unpaid",
  marked_paid: "Marked paid",
  confirmed: "Confirmed",
  cancelled: "Cancelled",
  refunded: "Refunded",
};

export function displayStatusFor(
  state: PaymentState,
  opts?: { refunded?: boolean },
): PaymentDisplayStatus {
  if (opts?.refunded) return "refunded";
  switch (state) {
    case "confirmed":
      return "confirmed";
    case "payment_sent":
    case "host_confirmation_pending":
    case "disputed":
      return "marked_paid";
    case "cancelled":
      return "cancelled";
    default:
      return "unpaid";
  }
}

export function displayStatusLabel(state: PaymentState, opts?: { refunded?: boolean }): string {
  return PAYMENT_DISPLAY_STATUS_LABELS[displayStatusFor(state, opts)];
}

/** States a player may still act on (send proof, cancel, dispute). */
export function isOpenPaymentState(state: PaymentState): boolean {
  return state !== "confirmed" && state !== "cancelled";
}

export function canPlayerCancel(state: PaymentState): boolean {
  return state === "payment_sent" || state === "host_confirmation_pending";
}

export function canPlayerDispute(state: PaymentState): boolean {
  return state === "host_confirmation_pending" || state === "payment_sent";
}

export function canHostConfirm(state: PaymentState): boolean {
  return state === "payment_sent" || state === "host_confirmation_pending";
}

/** What a host is told when they try to mark a cancelled claim paid (or reopen it): the player sends a new one. */
export const CANCELLED_CLAIM_REVIEW_MESSAGE =
  "This payment claim was cancelled, so it can't be marked paid. The player can send their payment again.";
/** The same for a payment the host declined. */
export const DECLINED_CLAIM_REVIEW_MESSAGE =
  "This payment was declined, so it can't be marked paid. The player can send their payment again.";

/**
 * Why a host's review of the latest claim cannot go ahead, or null when it can. A cancelled or declined claim is final
 * for the host (DECISION_FINAL, 20261125100000): only the player reopens it, by sending a new claim or disputing. So
 * "Mark as paid" (or "Mark unpaid") on such a claim is refused here, in words, instead of by the database; declining
 * it stays allowed.
 */
export function settledClaimReviewRefusal(
  latest: PaymentSubmissionStatus | string,
  next: "verified" | "rejected" | "pending",
): string | null {
  if (next === "rejected") return null;
  if (latest === "cancelled") return CANCELLED_CLAIM_REVIEW_MESSAGE;
  if (latest === "rejected") return DECLINED_CLAIM_REVIEW_MESSAGE;
  return null;
}

/**
 * The latest claim as a host's roster row shows it: verified, pending, declined or cancelled each get their own
 * controls; anything else (disputed, or no claim) shows "Mark as paid". A cancelled claim is not "none": marking it
 * paid would be refused (settledClaimReviewRefusal).
 */
export function rosterRowClaimStatus(
  status: string | null | undefined,
): "verified" | "pending" | "rejected" | "cancelled" | null {
  return status === "verified" ||
    status === "pending" ||
    status === "rejected" ||
    status === "cancelled"
    ? status
    : null;
}

/* ------------------------------------------------------------------ */
/* Safety copy — single source of truth, reused by every payment view  */
/* ------------------------------------------------------------------ */

/** Shown wherever a player is about to send money. */
export const PAYMENT_DISCLAIMER =
  "BallaCity is not a payment processor. You pay the host directly in their app, and BallaCity cannot hold, move, refund, or reverse that money.";

export const PAYMENT_SAFETY_TIPS: string[] = [
  "Only send the exact game fee — never a deposit, gift card, or crypto transfer.",
  "Never share your card number, CVV, bank login, or one-time codes. No host or BallaCity staff will ever ask.",
  "Keep the payment inside your payment app so it has its own record. Screenshot the confirmation.",
  "If someone pressures you to pay fast, pay off-app, or pay more than the listed fee, stop and report it.",
];

/** Extra warning shown when a host asks for an unusually large amount. */
export const PAYMENT_PRESSURE_WARNING =
  "Pressure to pay immediately, outside the listed fee, or through an unusual channel is the most common scam pattern. Take your time — a real host will wait.";

/** Credential-shaped inputs are never allowed anywhere in the payment flow. */
export const FORBIDDEN_CREDENTIAL_HINT =
  "BallaCity only stores a host's public payment handle (like a Venmo username or a payment link). It never asks for card numbers, bank accounts, routing numbers, or login details.";
