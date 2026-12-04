import { toast } from "sonner";
import type { PaymentSubmission } from "@/lib/payments";
import {
  PAYMENT_CLAIM_ALREADY_SETTLED_MESSAGE,
  PAYMENT_CLAIM_EARLIER_PROOF_MESSAGE,
} from "@/lib/payments-policy";

/** The words of a manual claim reported in, waiting for review, that the player's own proof is. */
export const PAYMENT_CLAIM_SUBMITTED_MESSAGE = "Submitted — host will verify shortly.";

/** Who is alerted about a manual claim waiting for review, and the method's name for it. */
export type PaymentClaimAlert = {
  hostId: string;
  gameId: string;
  gameTitle: string;
  typeName: string;
};

/**
 * The manual claims already reported in this page session, by id. A claim is said to be in, and its host alerted,
 * once, whichever path sees it in first on the pay page: a send that records it or finds it, a proof form's listing of
 * its own claim, the page's listing of a closed form's claim, or a tap that waited for another form's send of it and
 * read it back. A reload starts afresh: by then the page lists the claim, and nothing reports a listed claim it did not
 * send in this session.
 */
const claimsReported = new Set<string>();

/** Test-only: forget every claim reported. */
export function forgetReportedPaymentClaims(): void {
  claimsReported.clear();
}

/** Alert the host (in-app + push, and email) about a claim waiting for review, without blocking the player. */
function alertHostOfClaim(alert: PaymentClaimAlert, amount: number | null) {
  void (async () => {
    try {
      const { createNotification } = await import("@/lib/notifications");
      await createNotification({
        user_id: alert.hostId,
        type: "payment_submitted",
        title: "Payment proof to review",
        body: `$${amount ?? ""} via ${alert.typeName} for ${alert.gameTitle}`,
        link: `/games/${alert.gameId}`,
      });
      const { emailHostPaymentSubmitted } = await import("@/lib/payment-alerts.functions");
      await emailHostPaymentSubmitted({ data: { gameId: alert.gameId } });
    } catch (e) {
      console.warn("host payment alert failed", e);
    }
  })();
}

/**
 * Manual claim `id` is in, and `onFile` is what is on file. Waiting for review: say so (or that an earlier version of
 * the player's proof is the one on file) and tell the host what is on file. Already reviewed or cancelled: nothing new
 * was sent, so no host alert. Once per claim (see claimsReported), but for the earlier-proof message, which answers a
 * tap whose own proof differs from what is on file.
 */
export function reportPaymentClaimIn(
  id: string,
  onFile: Pick<PaymentSubmission, "status" | "paid_amount">,
  earlierProof: boolean,
  alert: PaymentClaimAlert,
): void {
  const first = !claimsReported.has(id);
  claimsReported.add(id);
  if (onFile.status !== "pending") {
    if (first) toast.info(PAYMENT_CLAIM_ALREADY_SETTLED_MESSAGE);
    return;
  }
  if (earlierProof) toast.info(PAYMENT_CLAIM_EARLIER_PROOF_MESSAGE);
  else if (first) toast.success(PAYMENT_CLAIM_SUBMITTED_MESSAGE);
  if (first) alertHostOfClaim(alert, onFile.paid_amount);
}
