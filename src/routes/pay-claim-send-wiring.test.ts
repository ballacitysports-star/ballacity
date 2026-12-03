import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * "I have paid" sends the manual claim through usePaymentClaimSend (src/hooks/use-payment-claim-send.ts) and
 * createPaymentSubmission (src/lib/payments.ts): it never hangs, a send whose outcome is unknown says so under the
 * button, the next tap sends the same claim id, and a claim that turns out to be in already is reported as what is on
 * file. These read the route source, as pay-entry-deadlines.test.ts does: the page is too large to render here. The
 * decisions are tested in use-payment-claim-send.test.tsx and payments-submission.test.ts; the page end to end in
 * e2e/pay-claim-slow-network.spec.ts.
 */
const pay = readFileSync("src/routes/games.$gameId.pay.tsx", "utf8");
const form = pay.slice(pay.indexOf("function PaymentInstructionsAndProof("));
const submitProof = form.slice(
  form.indexOf("const submitProof = async () => {"),
  form.indexOf("const submit = (e: React.FormEvent) => {"),
);
const claimIsIn = form.slice(
  form.indexOf("const claimIsIn = ("),
  form.indexOf("const claim = usePaymentClaimSend("),
);

describe("pay page: sending the manual claim", () => {
  it("the proof form sends through usePaymentClaimSend, for the signed-in viewer and the page's own list", () => {
    expect(pay).toContain('import { usePaymentClaimSend } from "@/hooks/use-payment-claim-send";');
    expect(pay).toMatch(
      /<PaymentInstructionsAndProof\s+viewerId=\{user\.id\}\s+submissions=\{mySubs\}/,
    );
    expect(form).toMatch(
      /const claim = usePaymentClaimSend\(\{\s*viewerId,\s*gameId: game_id,\s*listed: submissions,\s*onListed: \(listed\) => \{/,
    );
    // A listed claim is compared with the proof last sent under its id (by this form or a closed one), as a found
    // claim is with the proof just sent: an earlier version on file is said to be one.
    expect(pay).toContain("const proofSentUnder = new Map<string, PaymentClaimInput>();");
    expect(form).toMatch(
      /onListed: \(listed\) => \{\s*const sent = proofSentUnder\.get\(listed\.id\);\s*claimIsIn\(listed, sent !== undefined && !claimMatchesProof\(listed, sent\)\);\s*\},\s*\}\);/,
    );
    expect(form).toContain('const submitting = claim.phase === "sending";');
    // The busy flag is the hook's: nothing else sets it.
    expect(pay).not.toContain("setSubmitting");
  });

  it("every write of the claim goes through one send, with the claim it is given, and hands back what it sent", () => {
    expect(submitProof).toContain(
      'if (claim.phase === "sending" || claim.phase === "sent") return;',
    );
    expect(submitProof).toContain("const result = await claim.send(async (attempt) => {");
    expect(submitProof).toMatch(
      /proofSentUnder\.set\(attempt\.id, proof\);\s*return \{ proof, outcome: await createPaymentSubmission\(proof, attempt\) \};/,
    );
    expect(pay.match(/createPaymentSubmission\(/g)).toHaveLength(1);
    // An inline upload keeps its path, so a second send of this claim does not upload again.
    expect(submitProof).toMatch(
      /path = await uploadProofScreenshot\(file\);\s*setUploadedPath\(path\);/,
    );
  });

  it("an unknown outcome is no toast and no success; a refusal is the refusal's words; a recorded claim is claimIsIn", () => {
    expect(submitProof).toContain(
      'if (!result || result.kind === "unconfirmed" || result.kind === "listed") return;',
    );
    expect(submitProof).toMatch(
      /if \(result\.kind === "refused"\) \{\s*toast\.error\(paymentSubmissionErrorMessage\(result\.error\)\);\s*return;\s*\}/,
    );
    // A claim a look-up found is reported as what is on file: an earlier version when it differs from this proof.
    expect(submitProof).toMatch(
      /if \(outcome\.kind === "found"\) \{\s*claimIsIn\(outcome\.claim, !claimMatchesProof\(outcome\.claim, proof\)\);/,
    );
    expect(submitProof).not.toContain("toast.success");
    expect(submitProof).not.toContain("createNotification");
    expect(submitProof).not.toMatch(/catch \(e: unknown\) \{\s*toast\.error/);
  });

  it("the host is told only about a claim waiting for review, with what is on file", () => {
    expect(claimIsIn).toMatch(
      /if \(recorded\.status !== "pending"\) \{\s*toast\.info\(PAYMENT_CLAIM_ALREADY_SETTLED_MESSAGE\);\s*\} else \{/,
    );
    expect(claimIsIn).toContain(
      "if (earlierProof) toast.info(PAYMENT_CLAIM_EARLIER_PROOF_MESSAGE);",
    );
    expect(claimIsIn).toContain('else toast.success("Submitted — host will verify shortly.");');
    expect(claimIsIn).toContain("alertHost(recorded.paid_amount, recorded.payment_type);");
    expect(claimIsIn.indexOf("alertHost(")).toBeGreaterThan(claimIsIn.indexOf("} else {"));
    expect(claimIsIn.indexOf("onSubmitted();")).toBeGreaterThan(claimIsIn.indexOf("alertHost("));
    // The alert's amount and method are the recorded claim's, never the form's fields.
    const alertHost = form.slice(
      form.indexOf("const alertHost = ("),
      form.indexOf("const claimIsIn = ("),
    );
    expect(alertHost).toContain("paymentTypeMeta(paymentType ?? method.payment_type).name");
    expect(alertHost).not.toContain("parsed.data");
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
    // The form cannot be closed mid-send.
    expect(form).toMatch(/onClick=\{onCancel\}\s+disabled=\{submitting\}/);
  });
});
