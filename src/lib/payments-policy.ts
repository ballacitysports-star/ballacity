/**
 * Age gate for game payment coordination.
 *
 * Single source of truth stays `PERMISSION_MATRIX.game_payments` in
 * child-policy.ts — this module only adapts it for the two enforcement
 * points (UI and server function), the same way messaging/hosting are
 * enforced in both layers. The database trigger
 * `public.enforce_game_payment_cohort` is the final backstop.
 *
 * LEGAL REVIEW REQUIRED: which cohorts may coordinate real money is a
 * product/legal threshold, not a statement of what any law mandates.
 */
import {
  DEFAULT_AGE_POLICY,
  can,
  type AgeCohort,
  type AgePolicyConfig,
  type ChildControls,
  type FeatureDecision,
  type PolicySubject,
} from "@/lib/child-policy";

export const PAYMENTS_BLOCKED_MESSAGE =
  "Payment coordination isn't available for this account yet.";

/** The same, when it is the host's account that cannot take payments. */
export const PAYMENTS_HOST_BLOCKED_MESSAGE =
  "Payment coordination isn't available for this host account yet.";

/** An account with no date of birth cannot pay for a game (AGE_VERIFICATION_REQUIRED). */
export const PAYMENTS_AGE_REQUIRED_MESSAGE =
  "Add your date of birth in your profile before paying for a game.";

/** A host confirming the claim of a player with no date of birth (the claim can still be turned down). */
export const PAYMENTS_PLAYER_AGE_REQUIRED_MESSAGE =
  "This player needs to add their date of birth before their payment can be confirmed. You can still turn the claim down.";

/** A host with no date of birth confirming a payment on their own game. */
export const PAYMENTS_HOST_AGE_REQUIRED_MESSAGE =
  "Add your date of birth in your profile before taking payments.";

/** A minor with a linked guardian paying before that guardian approved this game. */
export const PAYMENTS_GUARDIAN_APPROVAL_MESSAGE =
  "Your parent needs to approve this game before you can pay. Go back to the game and ask them.";

/**
 * The codes the database refuses a player's own manual payment claim with when the roster place could not be given
 * (trigger zz_payment_claim_preconditions, supabase/migrations/20261119200000_payment_claim_preconditions.sql). They are
 * PayPal checkout's codes for the same rules.
 */
export const PAYMENT_CLAIM_REFUSAL_CODES = [
  "GAME_CANCELLED",
  "GAME_COMPLETED",
  "GAME_JOINS_CLOSED",
  "GAME_FULL",
  "GAME_PARTICIPATION_BLOCKED",
  "BLOCKED_BY_HOST",
  "AGE_REQUIREMENT_NOT_MET",
  "REMOVED_BY_HOST",
] as const;
export type PaymentClaimRefusalCode = (typeof PAYMENT_CLAIM_REFUSAL_CODES)[number];

const NOT_CHARGED = " You weren't charged.";

/**
 * What a player whose manual claim was refused does about money they may already have sent: the refused claim writes
 * no row, so the host is not told of it and has nothing to refund from.
 */
export const CLAIM_REFUSED_REFUND_STEP =
  "If you already sent the host money, message them to ask for it back.";

/**
 * What the player reads when their manual claim is refused: PayPal's wording for the same code, without "You weren't
 * charged." (a manual payment is sent in the player's own payment app before the claim is written, so the money may
 * already have moved), followed by how to get it back (CLAIM_REFUSED_REFUND_STEP).
 */
export function paymentClaimRefusalMessage(
  code: PaymentClaimRefusalCode | "HOST_APPROVAL_REQUIRED",
): string {
  const message = PAYMENT_PRECONDITION_MESSAGES[code]!;
  const reason = message.endsWith(NOT_CHARGED) ? message.slice(0, -NOT_CHARGED.length) : message;
  return `${reason} ${CLAIM_REFUSED_REFUND_STEP}`;
}

/**
 * What a player or host reads when a payment claim, or a host's review of one, fails for a reason that has no sentence
 * of its own. paymentSubmissionErrorMessage, which words those failures, lives in user-error.ts: that module reads the
 * sentences here, so this one cannot import it back.
 */
export const PAYMENT_SAVE_FAILED_MESSAGE = "We couldn't save this payment. Please try again.";

/** Under "I have paid" once the claim has been out for a while (PAYMENT_CLAIM_SLOW_NOTICE_MS): it is still being sent. */
export const PAYMENT_CLAIM_SLOW_MESSAGE = "Still sending your proof. Keep this page open.";

/**
 * Under "I have paid" when a claim's outcome is unknown: no answer in time and a look-up by its id could not tell
 * whether it is in. Tapping again sends the same claim (same id), so it cannot make a second one.
 */
export const PAYMENT_CLAIM_UNCONFIRMED_MESSAGE =
  "We couldn't confirm your proof was sent. Check your connection, then tap “I have paid” again.";

/**
 * After a re-send, when the claim was already in with an earlier version of the proof (the player changed the form
 * after an unknown outcome, or opened it again): that version is the one on file, and this send changed nothing.
 */
export const PAYMENT_CLAIM_EARLIER_PROOF_MESSAGE =
  "Your earlier proof had already arrived, so that's the one the host will review. The changes you just made weren't sent.";

/**
 * When the claim was already in and is no longer waiting for review (verified, rejected, disputed or cancelled): nothing
 * new was sent, and the page shows where it stands.
 */
export const PAYMENT_CLAIM_ALREADY_SETTLED_MESSAGE =
  "Your earlier proof had already arrived. Its status is shown on this page.";

/**
 * A 16-17-year-old with a guardian pays for a game only once a guardian has
 * approved their request for it (enforce_guardian_before_payment). PayPal
 * checkout asks before any money moves, so this also tells them nothing was
 * charged.
 */
export const GUARDIAN_PAYMENT_MESSAGE =
  "A parent or guardian has to approve this game before you can pay. You weren't charged.";

/**
 * What the player reads for each code public.paypal_payment_precondition returns (supabase/migrations/
 * 20261111140000_paypal_payment_preconditions.sql). PayPal checkout asks before an order exists and again right before
 * the capture, so nothing has been charged when one of these is shown.
 */
export const PAYMENT_PRECONDITION_MESSAGES: Readonly<Record<string, string>> = {
  SIGN_IN_REQUIRED: "Sign in to pay for this game. You weren't charged.",
  GAME_NOT_FOUND: "This game isn't available. You weren't charged.",
  GAME_CANCELLED: "This game was cancelled. You weren't charged.",
  GAME_COMPLETED: "This game has already ended. You weren't charged.",
  OWN_GAME: "You host this game, so there's nothing to pay. You weren't charged.",
  PAYMENT_DESTINATION_INVALID: "This game can't take payments right now. You weren't charged.",
  PAYMENTS_NOT_AVAILABLE:
    "Payment coordination isn't available for this account yet. You weren't charged.",
  AGE_VERIFICATION_REQUIRED:
    "Add your date of birth to your profile before joining games. You weren't charged.",
  GAME_PARTICIPATION_BLOCKED:
    "A parent or guardian has to allow game participation before you can pay. You weren't charged.",
  BLOCKED_BY_HOST: "You can't join this host's games. You weren't charged.",
  ALREADY_PAID: "You've already paid for this game. You weren't charged.",
  PAYMENT_IN_PROGRESS:
    "Your earlier PayPal payment for this game is still being confirmed, so you can't pay again yet. Refresh this page in a few minutes, and contact support if it hasn't updated. You weren't charged.",
  HOST_APPROVAL_REQUIRED:
    "The host has to approve your request for a spot before you can pay. You weren't charged.",
  GUARDIAN_APPROVAL_REQUIRED: GUARDIAN_PAYMENT_MESSAGE,
  AGE_REQUIREMENT_NOT_MET:
    "This game has an age requirement, so the host has to approve your request for a spot first. You weren't charged.",
  GAME_JOINS_CLOSED: "Joining is closed for this game. You weren't charged.",
  GAME_FULL: "This game is full. You weren't charged.",
  // payment_claim_block (20261202100000): the host removed the player from this game and has not let them back.
  REMOVED_BY_HOST:
    "The host removed you from this game. Ask them to let you back in before you pay. You weren't charged.",
};

/**
 * The payment_submissions triggers that refuse with a plain sentence and no code, and what a player or host reads for
 * each. Retrying cannot get past any of them, so each says what to change instead (paymentSubmissionErrorMessage).
 */
export const PAYMENT_TRIGGER_REFUSALS: readonly { when: RegExp; message: string }[] = [
  // reject_payment_credentials (trigger no_payment_credentials, 20260901165150): a word like "card number" or "cvv".
  {
    when: /never enter card, bank, or password details/i,
    message:
      "Remove card, bank or password details from the transaction ID and note. Use your payment app's handle or reference instead.",
  },
  // The same trigger: 13 to 19 digits in a row, which a long payment app transaction ID can also look like.
  {
    when: /looks like a card or bank account number/i,
    message:
      "That looks like a card or bank account number. Take long numbers out of the transaction ID and note, and use your payment app's handle or a shorter reference instead.",
  },
  // enforce_approval_before_payment (20261103140000): a requires-approval game, and no approved join request.
  {
    when: /host approval required before payment/i,
    message: paymentClaimRefusalMessage("HOST_APPROVAL_REQUIRED"),
  },
  // The review guard (20260915214000): a host review, or a claim whose details were changed after it.
  {
    when: /only the game host can confirm/i,
    message: "Only the game's host can confirm or decline this payment.",
  },
  {
    when: /payment claim details are locked/i,
    message: "This payment has already been reviewed, so its details can't be changed.",
  },
];

/**
 * The host verified a payment and the player could not be given a roster place (cancelled game, request not approved,
 * full, ended, closed, removed by the host...). The server sent both of them a "payment_not_placed" notice with the reason
 * and what to do, which depends on the reason (for a player the host removed it is not "give them a spot"), so this
 * toast stays neutral.
 */
export const PAID_NOT_PLACED_MESSAGE =
  "Payment verified, but the player couldn't be added to the roster. We've sent you both a notice with the reason and what you can do.";

/** The payment check itself failed (or gave an answer the server does not know): checkout refuses. */
export const PAYMENT_CHECK_FAILED_MESSAGE =
  "We couldn't check this payment right now. Please try again in a moment. You weren't charged.";
export const PAYMENT_REFUSED_MESSAGE =
  "You can't pay for this game right now. You weren't charged.";
/** PayPal would not start the checkout (its own error stays in the server log). */
export const PAYPAL_UNAVAILABLE_MESSAGE =
  "PayPal checkout isn't available right now. Please try again in a moment. You weren't charged.";
/** paypal_orders.amount_cents above what payment_submissions.paid_amount accepts ($100,000). */
export const PAYMENT_TOO_LARGE_MESSAGE =
  "This game's fee is more than checkout can take. You weren't charged.";

/** The message for a precondition code; an unknown code still refuses. */
export function paymentPreconditionMessage(code: string | null | undefined): string {
  return (code && PAYMENT_PRECONDITION_MESSAGES[code]) || PAYMENT_REFUSED_MESSAGE;
}

// ---- capturing an approved PayPal order ---------------------------------------------------------------------------
/** The order is not one that can be captured (failed, cancelled, or not this player's). */
export const ORDER_NOT_CAPTURABLE_MESSAGE =
  "This PayPal checkout can't be completed. Please start again. You weren't charged.";
/** PayPal's order no longer matches the game's price or payee. */
export const PAYPAL_MISMATCH_MESSAGE =
  "This PayPal payment doesn't match the host's current checkout. Please start again. You weren't charged.";
/** PayPal declined the capture and the order is still uncaptured. */
export const CAPTURE_DECLINED_MESSAGE =
  "PayPal couldn't complete the payment. Please try again or use another method. You weren't charged.";
/** Another request is capturing this order right now. */
export const CAPTURE_IN_PROGRESS_MESSAGE =
  "This payment is already being confirmed. Don't pay again: refresh this page in a minute to see it.";
/** The capture failed and PayPal could not say whether money moved. The order stays flagged for support. */
export const CAPTURE_UNCONFIRMED_MESSAGE =
  "We couldn't confirm with PayPal whether this payment went through. Don't pay again: refresh this page in a few minutes, and contact support if it hasn't updated.";
/** PayPal accepted the payment but has not completed it (a PENDING capture). The order is held for support. */
export const CAPTURE_PENDING_MESSAGE =
  "PayPal is still processing this payment, so it isn't confirmed yet and you're not on the roster. Don't pay again: we've flagged it, and support will record or refund it.";
/** PayPal took the money, it could not be recorded, and it was refunded in full. */
export const PAYMENT_REFUNDED_MESSAGE =
  "PayPal took your payment but we couldn't record it, so we refunded it in full. You're not on the roster for this payment. Please try again later or use another method.";
/** PayPal took the money, it could not be recorded, and the refund failed too. The order is flagged for support. */
export const PAYMENT_UNRECORDED_MESSAGE =
  "PayPal took your payment but we couldn't record it, and the automatic refund didn't go through. Don't pay again: we've flagged it, and support will refund or record it.";
/** An order already captured whose payment record could not be checked just now. */
export const PAYMENT_RECORD_UNCONFIRMED_MESSAGE =
  "Your PayPal payment went through, but we couldn't confirm it's recorded yet. Don't pay again: refresh this page in a minute.";
/**
 * PayPal took the money and the app could not finish with it: the payment record's write got no clear answer, or a
 * capture that completed after an earlier attempt could not be checked or held. Nothing settles it by itself; it is
 * reported, and a superadmin records or refunds it.
 */
export const PAYMENT_HELD_FOR_SUPPORT_MESSAGE =
  "Your PayPal payment went through, but we couldn't finish recording it, so your spot isn't confirmed yet. Don't pay again: we've flagged it, and support will record or refund it.";
/**
 * An order PayPal captured whose payment record is gone (for example withdrawn after the host rejected it). The server
 * does not write it again on its own, since that would skip the payment rules; it is flagged for support.
 */
export const PAYMENT_RECORD_MISSING_MESSAGE =
  "Your PayPal payment for this order went through, but its payment record is missing. Don't pay again: we've flagged it, and support will settle it.";
/** The button's fallback for any other failure: the server may or may not have finished. */
export const CHECKOUT_UNCONFIRMED_MESSAGE =
  "We couldn't confirm the PayPal payment. Check this page before paying again.";

/** Messages a payment server function raises for the player to read as they are. */
export const PAYMENT_POLICY_MESSAGES: readonly string[] = [
  PAYMENTS_BLOCKED_MESSAGE,
  GUARDIAN_PAYMENT_MESSAGE,
  ...Object.values(PAYMENT_PRECONDITION_MESSAGES),
  PAYMENT_CHECK_FAILED_MESSAGE,
  PAYMENT_REFUSED_MESSAGE,
  PAYMENT_TOO_LARGE_MESSAGE,
  PAYPAL_UNAVAILABLE_MESSAGE,
  ORDER_NOT_CAPTURABLE_MESSAGE,
  PAYPAL_MISMATCH_MESSAGE,
  CAPTURE_DECLINED_MESSAGE,
  CAPTURE_IN_PROGRESS_MESSAGE,
  CAPTURE_UNCONFIRMED_MESSAGE,
  CAPTURE_PENDING_MESSAGE,
  PAYMENT_REFUNDED_MESSAGE,
  PAYMENT_UNRECORDED_MESSAGE,
  PAYMENT_RECORD_UNCONFIRMED_MESSAGE,
  PAYMENT_HELD_FOR_SUPPORT_MESSAGE,
  PAYMENT_RECORD_MISSING_MESSAGE,
];

/** The error's message when it is one of PAYMENT_POLICY_MESSAGES, else null. */
export function paymentPolicyMessageOf(e: unknown): string | null {
  const message = e instanceof Error ? e.message : null;
  return message && PAYMENT_POLICY_MESSAGES.includes(message) ? message : null;
}

/** Can this member see and use payment coordination at all? */
export function paymentsFeatureDecision(
  subject: (PolicySubject & { controls?: ChildControls | null }) | null,
  config: AgePolicyConfig = DEFAULT_AGE_POLICY,
): FeatureDecision {
  if (!subject) return { allowed: true, level: "allowed", reason: null };
  return can("game_payments", subject, config);
}

export type PaymentPartyGate = { ok: boolean; reason: string | null };

/**
 * Server-side re-check: both sides of a payment must be allowed to
 * coordinate payments before anything is written. Client-side gating is
 * never sufficient on its own.
 */
export function paymentParticipantsGate(
  parties: {
    submitter: (PolicySubject & { controls?: ChildControls | null }) | null;
    recipient: (PolicySubject & { controls?: ChildControls | null }) | null;
  },
  config: AgePolicyConfig = DEFAULT_AGE_POLICY,
): PaymentPartyGate {
  const submitter = paymentsFeatureDecision(parties.submitter, config);
  if (!submitter.allowed) {
    return { ok: false, reason: PAYMENTS_BLOCKED_MESSAGE };
  }
  const recipient = paymentsFeatureDecision(parties.recipient, config);
  if (!recipient.allowed) {
    return {
      ok: false,
      reason: PAYMENTS_HOST_BLOCKED_MESSAGE,
    };
  }
  return { ok: true, reason: null };
}

/** Cohort-only convenience for callers that only know the cohort. */
export function paymentsAllowedForCohort(
  cohort: AgeCohort,
  config: AgePolicyConfig = DEFAULT_AGE_POLICY,
): boolean {
  return paymentsFeatureDecision({ cohort }, config).allowed;
}
