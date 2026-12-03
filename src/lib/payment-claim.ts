import { PAYMENT_CLAIM_UNCONFIRMED_MESSAGE } from "@/lib/payments-policy";

/**
 * The id a manual claim ("I have paid") is written with, chosen by the app so a claim whose outcome is unknown can be
 * looked up and sent again without making a second one: every send of one proof uses the same id, and the
 * payment_submissions primary key allows one row per id. `sentBefore` says whether this id has already been sent, so
 * that its outcome may be a row.
 */
export type PaymentClaim = { id: string; sentBefore: boolean };

/**
 * The claim may or may not have been recorded, and a look-up by its id could not tell. Never "not saved, try again":
 * that invites a fresh claim. The player sends it again under the same id instead.
 */
export class PaymentClaimUnconfirmedError extends Error {
  constructor() {
    super(PAYMENT_CLAIM_UNCONFIRMED_MESSAGE);
    this.name = "PaymentClaimUnconfirmedError";
  }
}
