import { useCallback, useEffect, useRef, useState } from "react";
import { useWaitDeadline } from "@/hooks/use-wait-deadline";
import { PaymentClaimUnconfirmedError, type PaymentClaim } from "@/lib/payment-claim";

/**
 * When "I have paid" shows that the claim is still being sent: 6 s after the tap, the same bound as the pay page's
 * reads (GUARDIAN_CHECK_DEADLINE_MS, PAY_ENTRY_READ_DEADLINE_MS). The clock covers the whole send: a proof upload the
 * form had to finish, the wording reads, the insert and a look-up.
 */
export const PAYMENT_CLAIM_SLOW_NOTICE_MS = 6000;

/**
 * - idle: nothing out, or the last send was refused (nothing written).
 * - sending: a send is out.
 * - unconfirmed: the last send's outcome is unknown; the next tap sends the same claim again.
 * - sent: the claim is recorded. For good on this form: it never sends again (the page closes it).
 */
export type PaymentClaimPhase = "idle" | "sending" | "unconfirmed" | "sent";

export type PaymentClaimSendResult =
  { kind: "recorded"; id: string } | { kind: "unconfirmed" } | { kind: "refused"; error: unknown };

/**
 * The claim id each viewer's proof for each game is sent under, for this page session. It outlives the proof form,
 * so a player who leaves the form after an unknown outcome and opens it again still sends the same claim, and a
 * claim that did land is read back instead of being made twice. An id is let go once its claim is recorded by a send,
 * or once the page lists its claim as no longer pending (reviewed or cancelled): a new proof after that is a new claim.
 * A reload starts afresh, as before: by then the page lists any claim that landed.
 */
const heldClaims = new Map<string, { id: string; sent: boolean }>();
const heldClaimKey = (viewerId: string, gameId: string) => `${viewerId}\u0000${gameId}`;

/** Test-only: forget every held claim id. */
export function forgetHeldPaymentClaims(): void {
  heldClaims.clear();
}

const randomClaimId = () => crypto.randomUUID();

/**
 * Sends one viewer's manual claim for one game, at most one send at a time, every send of the proof under one claim
 * id (see heldClaims). `listed` is the page's list of the viewer's claims for the game. `send(write)` calls `write`
 * with the claim to send and returns null when a send is already out or this form already recorded its claim.
 * `slow` is true while a send has been out for PAYMENT_CLAIM_SLOW_NOTICE_MS.
 */
export function usePaymentClaimSend(input: {
  viewerId: string;
  gameId: string;
  listed: readonly { id: string; status: string }[];
  newId?: () => string;
}): {
  phase: PaymentClaimPhase;
  slow: boolean;
  send: (write: (claim: PaymentClaim) => Promise<void>) => Promise<PaymentClaimSendResult | null>;
} {
  const { viewerId, gameId, listed } = input;
  const newId = input.newId ?? randomClaimId;
  const [phase, setPhase] = useState<PaymentClaimPhase>("idle");
  // Set synchronously, so two taps in one tick send once; never released after a recorded claim.
  const busy = useRef(false);
  const slow = useWaitDeadline(
    phase === "sending",
    `claim:${viewerId}:${gameId}`,
    PAYMENT_CLAIM_SLOW_NOTICE_MS,
  );

  useEffect(() => {
    const key = heldClaimKey(viewerId, gameId);
    const held = heldClaims.get(key);
    if (held && listed.some((s) => s.id === held.id && s.status !== "pending")) {
      heldClaims.delete(key);
    }
  }, [listed, viewerId, gameId]);

  const send = useCallback(
    async (
      write: (claim: PaymentClaim) => Promise<void>,
    ): Promise<PaymentClaimSendResult | null> => {
      if (busy.current) return null;
      busy.current = true;
      const key = heldClaimKey(viewerId, gameId);
      const prior = heldClaims.get(key);
      const claim: PaymentClaim = { id: prior?.id ?? newId(), sentBefore: prior?.sent ?? false };
      // Held before the write starts, so a form closed mid-send leaves the id for the next one.
      heldClaims.set(key, { id: claim.id, sent: true });
      setPhase("sending");
      try {
        await write(claim);
      } catch (error) {
        busy.current = false;
        if (error instanceof PaymentClaimUnconfirmedError) {
          setPhase("unconfirmed");
          return { kind: "unconfirmed" };
        }
        setPhase("idle");
        return { kind: "refused", error };
      }
      if (heldClaims.get(key)?.id === claim.id) heldClaims.delete(key);
      setPhase("sent");
      return { kind: "recorded", id: claim.id };
    },
    [viewerId, gameId, newId],
  );

  return { phase, slow, send };
}
