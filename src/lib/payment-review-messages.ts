import { errorText, paymentSubmissionErrorMessage } from "@/lib/user-error";
import {
  CANCELLED_CLAIM_REVIEW_MESSAGE,
  DECLINED_CLAIM_REVIEW_MESSAGE,
} from "@/lib/payment-states";

/**
 * The sentences reviewPaymentAction words itself for a host; shown as they are (WP 4.0). Used by the game page's
 * Payments tab and by /payments. Same list as RosterPlayerRow.
 */
const PAYMENT_REVIEW_SENTENCES: readonly string[] = [
  "Only this game's host can review its payments.",
  "This player isn't part of this game.",
  "Payment coordination isn't available for this account yet.",
  "Payment coordination isn't available for this player's account yet.",
  "No payment submission to update.",
  CANCELLED_CLAIM_REVIEW_MESSAGE,
  DECLINED_CLAIM_REVIEW_MESSAGE,
];

/** What a host sees when reviewing a payment fails: our own sentence, else the payment mapper's, never raw text. */
export function paymentReviewErrorMessage(e: unknown): string {
  const text = errorText(e) ?? "";
  if (text.startsWith("Payment status changed since you loaded the page")) {
    return "This payment changed since you loaded the page. Refresh and try again.";
  }
  if (PAYMENT_REVIEW_SENTENCES.includes(text)) return text;
  return paymentSubmissionErrorMessage(e);
}
