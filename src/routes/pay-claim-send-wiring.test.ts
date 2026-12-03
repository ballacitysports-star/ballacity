import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * "I have paid" sends the manual claim through usePaymentClaimSend (src/hooks/use-payment-claim-send.ts) and
 * createPaymentSubmission (src/lib/payments.ts): it never hangs, a send whose outcome is unknown says so under the
 * button, and the next tap sends the same claim id. These read the route source, as pay-entry-deadlines.test.ts does:
 * the page is too large to render here. The decisions are tested in use-payment-claim-send.test.tsx and
 * payments-submission.test.ts; the page end to end in e2e/pay-claim-slow-network.spec.ts.
 */
const pay = readFileSync("src/routes/games.$gameId.pay.tsx", "utf8");
const form = pay.slice(pay.indexOf("function PaymentInstructionsAndProof("));
const submitProof = form.slice(
  form.indexOf("const submitProof = async () => {"),
  form.indexOf("const submit = (e: React.FormEvent) => {"),
);

describe("pay page: sending the manual claim", () => {
  it("the proof form sends through usePaymentClaimSend, for the signed-in viewer and the page's own list", () => {
    expect(pay).toContain('import { usePaymentClaimSend } from "@/hooks/use-payment-claim-send";');
    expect(pay).toMatch(
      /<PaymentInstructionsAndProof\s+viewerId=\{user\.id\}\s+submissions=\{mySubs\}/,
    );
    expect(form).toContain(
      "const claim = usePaymentClaimSend({ viewerId, gameId: game_id, listed: submissions });",
    );
    expect(form).toContain('const submitting = claim.phase === "sending";');
    // The busy flag is the hook's: nothing else sets it.
    expect(pay).not.toContain("setSubmitting");
  });

  it("every write of the claim goes through one send, with the claim it is given", () => {
    expect(submitProof).toContain(
      'if (claim.phase === "sending" || claim.phase === "sent") return;',
    );
    expect(submitProof).toContain("const result = await claim.send(async (attempt) => {");
    expect(submitProof.match(/createPaymentSubmission\(/g)).toHaveLength(1);
    expect(submitProof).toMatch(
      /createPaymentSubmission\(\s*\{[\s\S]*?\},\s*attempt,\s*\);\s*\}\);/,
    );
    expect(pay.match(/createPaymentSubmission\(/g)).toHaveLength(1);
    // An inline upload keeps its path, so a second send of this claim does not upload again.
    expect(submitProof).toMatch(
      /path = await uploadProofScreenshot\(file\);\s*setUploadedPath\(path\);/,
    );
  });

  it("an unknown outcome is no toast and no success; a refusal is the refusal's words; only a recorded claim is success", () => {
    expect(submitProof).toContain('if (!result || result.kind === "unconfirmed") return;');
    expect(submitProof).toMatch(
      /if \(result\.kind === "refused"\) \{\s*toast\.error\(paymentSubmissionErrorMessage\(result\.error\)\);\s*return;\s*\}/,
    );
    const success = submitProof.indexOf('toast.success("Submitted — host will verify shortly.");');
    expect(success).toBeGreaterThan(submitProof.indexOf('if (result.kind === "refused")'));
    expect(submitProof.indexOf("onSubmitted();")).toBeGreaterThan(success);
    expect(submitProof).not.toMatch(/catch \(e: unknown\) \{\s*toast\.error/);
  });

  it("says a slow send is still going and an unconfirmed one may not have landed, and locks a recorded one", () => {
    expect(form).toMatch(
      /\{claim\.slow && \(\s*<p\s+role="status"\s+data-testid="pay-claim-slow"[\s\S]*?\{PAYMENT_CLAIM_SLOW_MESSAGE\}/,
    );
    expect(form).toMatch(
      /\{claim\.phase === "unconfirmed" && \(\s*<p\s+role="alert"\s+data-testid="pay-claim-unconfirmed"[\s\S]*?\{PAYMENT_CLAIM_UNCONFIRMED_MESSAGE\}/,
    );
    expect(form).toMatch(
      /disabled=\{\s*uploadState === "uploading" \|\|\s*submitting \|\|\s*claim\.phase === "sent" \|\|\s*!acceptedRefundTerms\s*\}/,
    );
    // The form cannot be closed mid-send (a closed form keeps the id for the next one, but the page should not
    // invite a second proof while the first is out).
    expect(form).toMatch(/onClick=\{onCancel\}\s+disabled=\{submitting\}/);
  });
});
