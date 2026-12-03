import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * "I have paid" sends the manual claim through usePaymentClaimSend (src/hooks/use-payment-claim-send.ts) and
 * createPaymentSubmission (src/lib/payments.ts): it never hangs, a send whose outcome is unknown says so under the
 * button, the next tap sends the same claim id, and a claim that turns out to be in already is reported as what is on
 * file, once per claim (reportPaymentClaimIn), whichever path sees it in first, the page's listing of a closed form's
 * claim included. These read the route source, as pay-entry-deadlines.test.ts does: the page is too large to render
 * here. The decisions are tested in use-payment-claim-send.test.tsx, payment-claim-report.test.ts and
 * payments-submission.test.ts; the page end to end in e2e/pay-claim-slow-network.spec.ts.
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
const page = pay.slice(
  pay.indexOf("function PayPage() {"),
  pay.indexOf("function PayEntryBlockedCard("),
);
const heldListing = page.slice(
  page.indexOf("useHeldPaymentClaimListing({"),
  page.indexOf("useHeldPaymentClaimListing({") + 1400,
);

describe("pay page: sending the manual claim", () => {
  it("the proof form sends through usePaymentClaimSend, for the signed-in viewer and the page's own list", () => {
    expect(pay).toContain(
      'import { useHeldPaymentClaimListing, usePaymentClaimSend } from "@/hooks/use-payment-claim-send";',
    );
    expect(pay).toMatch(
      /<PaymentInstructionsAndProof\s+key=\{viewerKey\}\s+viewerId=\{user\.id\}\s+submissions=\{mySubs\}/,
    );
    expect(form).toMatch(
      /const claim = usePaymentClaimSend\(\{\s*viewerId,\s*gameId: game_id,\s*listed: submissions,\s*onListed: \(listed\) => \{/,
    );
    // A listed claim is compared with the proof last sent under its id (by this form or a closed one), as a found
    // claim is with the proof just sent: an earlier version on file is said to be one.
    expect(pay).toContain("const proofSentUnder = new Map<string, PaymentClaimInput>();");
    expect(form).toMatch(
      /onListed: \(listed\) => \{\s*const sent = proofSentUnder\.get\(listed\.id\);\s*claimIsIn\(listed\.id, listed, sent !== undefined && !claimMatchesProof\(listed, sent\)\);\s*\},\s*\}\);/,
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
      /if \(outcome\.kind === "found"\) \{\s*claimIsIn\(result\.id, outcome\.claim, !claimMatchesProof\(outcome\.claim, proof\)\);/,
    );
    // A claim this send wrote is the proof it sent, under the id it was sent under.
    expect(submitProof).toMatch(
      /\} else \{\s*claimIsIn\(\s*result\.id,\s*\{ status: "pending", paid_amount: proof\.paid_amount, payment_type: proof\.payment_type \},\s*false,\s*\);/,
    );
    expect(submitProof).not.toContain("toast.success");
    expect(submitProof).not.toContain("createNotification");
    expect(submitProof).not.toMatch(/catch \(e: unknown\) \{\s*toast\.error/);
  });

  it("a claim is reported once, through reportPaymentClaimIn, with the method on file, then the form closes", () => {
    expect(pay).toContain('import { reportPaymentClaimIn } from "@/lib/payment-claim-report";');
    // The page reports no claim any other way: no toast of its own words, no host alert of its own.
    expect(pay).not.toContain("Submitted — host will verify shortly.");
    expect(pay).not.toContain("createNotification");
    expect(pay).not.toContain("emailHostPaymentSubmitted");
    expect(pay).not.toContain("PAYMENT_CLAIM_EARLIER_PROOF_MESSAGE");
    expect(pay).not.toContain("PAYMENT_CLAIM_ALREADY_SETTLED_MESSAGE");
    expect(claimIsIn).toMatch(
      /reportPaymentClaimIn\(id, recorded, earlierProof, \{\s*hostId: host_id,\s*gameId: game_id,\s*gameTitle: game_title,\s*typeName: paymentTypeMeta\(recorded\.payment_type \?\? method\.payment_type\)\.name,\s*\}\);/,
    );
    expect(claimIsIn).not.toContain("parsed.data");
    expect(claimIsIn.indexOf("onSubmitted();")).toBeGreaterThan(
      claimIsIn.indexOf("reportPaymentClaimIn("),
    );
  });

  it("the page reports a closed form's claim it lists, whatever form is open, or none, and leaves `picked` alone", () => {
    expect(page).toMatch(
      /useHeldPaymentClaimListing\(\{\s*viewerId: game \? userId : null,\s*gameId: game\?\.id \?\? gameId,\s*listed: mySubs,\s*onListed: \(row\) => \{/,
    );
    // A hook of the page's: called before the page's first early return.
    expect(page.indexOf("useHeldPaymentClaimListing({")).toBeGreaterThan(0);
    expect(page.indexOf("useHeldPaymentClaimListing({")).toBeLessThan(
      page.indexOf("if (loading || (!game && !lookupTimedOut)) {"),
    );
    expect(heldListing).toMatch(
      /const sent = proofSentUnder\.get\(row\.id\);[\s\S]*?reportPaymentClaimIn\(row\.id, row, sent !== undefined && !claimMatchesProof\(row, sent\), \{\s*hostId: row\.host_id,\s*gameId: row\.game_id,/,
    );
    expect(heldListing).toMatch(
      /row\.payment_type \?\? methods\.find\(\(m\) => m\.id === row\.payment_method_id\)\?\.payment_type/,
    );
    expect(heldListing).toMatch(
      /window\.sessionStorage\.removeItem\(\s*externalPaymentResumeKey\(row\.game_id, row\.payment_method_id\),\s*\);/,
    );
    const onListedBody = heldListing.slice(0, heldListing.indexOf("\n  });\n"));
    expect(onListedBody).not.toContain("setPicked");
  });

  it("a send that ends after the player went on to another game's pay page leaves that page's list and form alone", () => {
    const at = page.indexOf("onSubmitted={async () => {");
    const onSubmitted = page.slice(at, page.indexOf("}}", at));
    // The key of the game and viewer the form was for, passed to the read after the write, which checks it before and
    // after it reads and sets the list only while it holds; checked again before `picked` is set: the same key as the
    // page's own reads (viewerKey).
    expect(page).toContain('const viewerKey = `${gameId}:${userId ?? ""}`;');
    expect(onSubmitted).toMatch(
      /const key = `\$\{gameId\}:\$\{userId \?\? ""\}`;\s*await readSubsAfterWrite\(gameId, key\);\s*if \(viewerKeyRef\.current !== key\) return;\s*setPicked\(null\);/,
    );
    const at2 = page.indexOf("const readSubsAfterWrite = useCallback(");
    const readAfterWrite = page.slice(at2, page.indexOf("}, []);", at2));
    expect(readAfterWrite).toMatch(
      /if \(viewerKeyRef\.current !== forViewer\) return;[\s\S]*await listMySubmissionsForGame\(forGame\);\s*if \(viewerKeyRef\.current !== forViewer\) return;\s*if \(claimNewestRead\(subsReadOrder\.current, readNo\)\) setMySubs\(subs\);/,
    );
  });

  it("every write's read is for the viewer the write was for, not the page's when it ends", () => {
    // No default viewer: each caller passes the game and the viewerKey of the render that started its write, both from
    // the route's gameId (the key's), never game.id, which can still be the last game's for a render.
    expect(page).toMatch(
      /const readSubsAfterWrite = useCallback\(\s*async \(forGame: string, forViewer: string\) =>/,
    );
    const calls = page.match(/readSubsAfterWrite\([^)]*\)/g) ?? [];
    expect(calls).toEqual([
      "readSubsAfterWrite(gameId, viewerKey)",
      "readSubsAfterWrite(gameId, viewerKey)",
      "readSubsAfterWrite(gameId, key)",
    ]);
    // viewerKey is the render's own: declared once, never assigned or bound again (a `const viewerKey =
    // viewerKeyRef.current` in a callback would be the page's viewer when the write ends, which is the bug).
    expect(page.match(/\bviewerKey\s*=(?!=)/g)).toHaveLength(1);
    expect(page).not.toMatch(/\((?:[^()]*,)?\s*viewerKey\s*(?:,[^()]*)?\)\s*=>/);
    // The status timeline's change: its handler awaits the write, then calls the onChanged of the render it was
    // clicked in.
    expect(page).toMatch(
      /<PaymentStatusTimeline[\s\S]*?onChanged=\{\(\) => readSubsAfterWrite\(gameId, viewerKey\)\}\s*\/>/,
    );
    // PayPal: one checkout per viewer, and its onPaid reads for the render's viewer.
    const at = page.indexOf("onPaid={async () => {");
    const onPaid = page.slice(at, page.indexOf("}}", at));
    expect(page).toMatch(/<PayPalCheckoutButton\s+key=\{viewerKey\}\s+gameId=\{game\.id\}/);
    expect(onPaid).toContain(
      "await Promise.all([readSubsAfterWrite(gameId, viewerKey), reloadRoster()]);",
    );
    expect(onPaid).not.toContain("viewerKeyRef");
    // The proof form: one per viewer, so the onListed a send calls back is from a render for the same game and viewer.
    expect(page).toMatch(
      /<PaymentInstructionsAndProof\s+key=\{viewerKey\}\s+viewerId=\{user\.id\}/,
    );
  });

  it("a read after a write that went through never reports the write as failed", () => {
    // PayPal: onApprove calls onPaid without awaiting it, so a read that fails after the payment is caught here, not an
    // unhandled rejection.
    const at = page.indexOf("onPaid={async () => {");
    const onPaid = page.slice(at, page.indexOf("}}", at));
    expect(onPaid).toMatch(
      /try \{\s*await Promise\.all\(\[readSubsAfterWrite\(gameId, viewerKey\), reloadRoster\(\)\]\);\s*\} catch \(e\) \{\s*(?:\/\/[^\n]*\n\s*)*console\.warn\([^;]*\);\s*\} finally \{\s*setRosterReloadFor/,
    );
    // Withdraw and dispute: the error toast is the write's only; the read after it has its own catch.
    const actions = pay.slice(pay.indexOf("function PaymentClaimActions("));
    const at2 = actions.indexOf("  async function run() {");
    const run = actions.slice(at2, actions.indexOf("\n  }\n", at2));
    expect(run).toMatch(
      /\} catch \(e: unknown\) \{[\s\S]*?toast\.error\(paymentSubmissionErrorMessage\(e\)\);\s*return;\s*\}\s*setMode\(null\);\s*setReason\(""\);[\s\S]*?try \{\s*await onChanged\?\.\(\);\s*\} catch \(e: unknown\) \{\s*console\.warn\(/,
    );
    expect(run.match(/toast\.error\(/g)).toHaveLength(1);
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
