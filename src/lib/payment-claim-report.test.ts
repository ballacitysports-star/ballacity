import { beforeEach, describe, expect, it, vi } from "vitest";

const toastInfo = vi.fn();
const toastSuccess = vi.fn();
vi.mock("sonner", () => ({
  toast: {
    info: (...a: unknown[]) => toastInfo(...a),
    success: (...a: unknown[]) => toastSuccess(...a),
  },
}));
const createNotification = vi.fn();
vi.mock("@/lib/notifications", () => ({
  createNotification: (...a: unknown[]) => createNotification(...a),
}));
const emailHostPaymentSubmitted = vi.fn();
vi.mock("@/lib/payment-alerts.functions", () => ({
  emailHostPaymentSubmitted: (...a: unknown[]) => emailHostPaymentSubmitted(...a),
}));

import {
  forgetReportedPaymentClaims,
  PAYMENT_CLAIM_SUBMITTED_MESSAGE,
  reportPaymentClaimIn,
} from "./payment-claim-report";
import {
  PAYMENT_CLAIM_ALREADY_SETTLED_MESSAGE,
  PAYMENT_CLAIM_EARLIER_PROOF_MESSAGE,
} from "./payments-policy";

/**
 * Contract: a manual claim is said to be in, and its host alerted, once per claim in a page session, whichever path
 * reports it first (a send, a form's listing, the page's listing, a tap that waited and read it back); the alert
 * carries the amount on file; the earlier-proof message answers every tap whose proof differs from what is on file; a
 * claim already reviewed or cancelled is said to be in once, with no alert.
 */

const alert = { hostId: "host-1", gameId: "g1", gameTitle: "Friday run", typeName: "Venmo" };
const pending = { status: "pending" as const, paid_amount: 15 };

/** Lets the alerts' dynamic imports and calls run. */
const settle = async () => {
  for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0));
};

beforeEach(() => {
  forgetReportedPaymentClaims();
  vi.clearAllMocks();
  createNotification.mockResolvedValue(undefined);
  emailHostPaymentSubmitted.mockResolvedValue(undefined);
});

describe("reportPaymentClaimIn", () => {
  it("a claim waiting for review: Submitted and one host alert with what is on file, once per claim", async () => {
    reportPaymentClaimIn("c1", pending, false, alert);
    await settle();
    expect(toastSuccess).toHaveBeenCalledTimes(1);
    expect(toastSuccess).toHaveBeenCalledWith(PAYMENT_CLAIM_SUBMITTED_MESSAGE);
    expect(PAYMENT_CLAIM_SUBMITTED_MESSAGE).toBe("Submitted — host will verify shortly.");
    expect(createNotification).toHaveBeenCalledTimes(1);
    expect(createNotification).toHaveBeenCalledWith({
      user_id: "host-1",
      type: "payment_submitted",
      title: "Payment proof to review",
      body: "$15 via Venmo for Friday run",
      link: "/games/g1",
    });
    expect(emailHostPaymentSubmitted).toHaveBeenCalledWith({ data: { gameId: "g1" } });
    // Another path sees the same claim in (the page's listing, a waiting tap's read-back): nothing more.
    reportPaymentClaimIn("c1", pending, false, alert);
    reportPaymentClaimIn("c1", { status: "pending", paid_amount: 15 }, false, alert);
    await settle();
    expect(toastSuccess).toHaveBeenCalledTimes(1);
    expect(toastInfo).not.toHaveBeenCalled();
    expect(createNotification).toHaveBeenCalledTimes(1);
    expect(emailHostPaymentSubmitted).toHaveBeenCalledTimes(1);
  });

  it("an earlier version on file: the earlier-proof message for every tap it answers, one host alert", async () => {
    reportPaymentClaimIn("c1", pending, true, alert);
    await settle();
    expect(toastInfo).toHaveBeenCalledWith(PAYMENT_CLAIM_EARLIER_PROOF_MESSAGE);
    expect(toastSuccess).not.toHaveBeenCalled();
    expect(createNotification).toHaveBeenCalledTimes(1);
    reportPaymentClaimIn("c1", pending, true, alert);
    await settle();
    expect(toastInfo).toHaveBeenCalledTimes(2);
    expect(createNotification).toHaveBeenCalledTimes(1);
  });

  it("a tap whose changed proof finds the claim already reported is told so, with no second alert", async () => {
    reportPaymentClaimIn("c1", pending, false, alert);
    reportPaymentClaimIn("c1", pending, true, alert);
    await settle();
    expect(toastSuccess).toHaveBeenCalledTimes(1);
    expect(toastInfo).toHaveBeenCalledTimes(1);
    expect(toastInfo).toHaveBeenCalledWith(PAYMENT_CLAIM_EARLIER_PROOF_MESSAGE);
    expect(createNotification).toHaveBeenCalledTimes(1);
  });

  it("a claim already reviewed or cancelled: said once, and no host alert", async () => {
    for (const status of ["verified", "rejected", "disputed", "cancelled"] as const) {
      forgetReportedPaymentClaims();
      vi.clearAllMocks();
      reportPaymentClaimIn("c1", { status, paid_amount: 15 }, false, alert);
      reportPaymentClaimIn("c1", { status, paid_amount: 15 }, true, alert);
      await settle();
      expect(toastInfo, status).toHaveBeenCalledTimes(1);
      expect(toastInfo, status).toHaveBeenCalledWith(PAYMENT_CLAIM_ALREADY_SETTLED_MESSAGE);
      expect(toastSuccess, status).not.toHaveBeenCalled();
      expect(createNotification, status).not.toHaveBeenCalled();
      expect(emailHostPaymentSubmitted, status).not.toHaveBeenCalled();
    }
  });

  it("each claim is its own: another claim is reported in its turn", async () => {
    reportPaymentClaimIn("c1", pending, false, alert);
    await settle();
    reportPaymentClaimIn("c2", { status: "pending", paid_amount: 20 }, false, alert);
    await settle();
    expect(toastSuccess).toHaveBeenCalledTimes(2);
    expect(createNotification).toHaveBeenCalledTimes(2);
    expect(createNotification.mock.calls[1][0]).toMatchObject({
      body: "$20 via Venmo for Friday run",
    });
  });

  it("a failed alert is only logged: the player is never held up or shown an error", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    createNotification.mockRejectedValue(new Error("offline"));
    expect(() => reportPaymentClaimIn("c1", pending, false, alert)).not.toThrow();
    await settle();
    expect(warn).toHaveBeenCalledWith("host payment alert failed", expect.any(Error));
    expect(emailHostPaymentSubmitted).not.toHaveBeenCalled();
    expect(toastSuccess).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });
});
