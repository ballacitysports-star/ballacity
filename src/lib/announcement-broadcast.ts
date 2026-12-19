/**
 * What the Ops tab says when an announcement reached some accounts and then failed to send: how many got it, so a
 * resend (which reaches them again) is made knowing that. superadminBroadcast throws these words; the error report keeps
 * the failure behind them.
 */
export function broadcastFailedPartway(sent: number, total: number): string {
  return `Sent to ${sent.toLocaleString("en-US")} of ${total.toLocaleString("en-US")} accounts, then sending failed.`;
}

const FAILED_PARTWAY = /^Sent to [\d,]+ of [\d,]+ accounts, then sending failed\.$/;

/** The words above when `message` is them, else null. */
export function broadcastFailedPartwayText(message: unknown): string | null {
  return typeof message === "string" && FAILED_PARTWAY.test(message) ? message : null;
}
