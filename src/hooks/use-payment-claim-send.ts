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
 * - idle: nothing out, or the last send was refused (nothing written by it).
 * - sending: a send is out.
 * - unconfirmed: the last send's outcome is unknown; the next tap sends the same claim again.
 * - sent: the claim is recorded (a send said so, or the page lists it). For good on this form: it never sends again.
 */
export type PaymentClaimPhase = "idle" | "sending" | "unconfirmed" | "sent";

export type PaymentClaimSendResult<T> =
  | { kind: "recorded"; id: string; value: T }
  | { kind: "listed"; id: string }
  | { kind: "unconfirmed" }
  | { kind: "refused"; error: unknown };

/**
 * The claim id each viewer's proof for each game is sent under, for this page session, and whether that id has been
 * sent (so its outcome may be a row). It outlives the proof form, so a player who leaves the form after an unknown
 * outcome and opens it again still sends the same claim, and a claim that did land is read back instead of being made
 * twice. An id is let go once a send records it, or once the page lists it in any status: either way it is known to be
 * in, and a new proof after that is a new claim. A reload starts afresh, as before: by then the page lists any claim
 * that landed.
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
 * id (see heldClaims). `listed` is the page's list of the viewer's claims for the game.
 *
 * `send(write)` calls `write` with the claim to send and returns null when a send is already out or this form's claim
 * is recorded. `write` resolves once the claim is recorded (its value is passed back), throws a
 * PaymentClaimUnconfirmedError when the outcome is unknown, and throws anything else when the claim was refused
 * (nothing written by this send).
 *
 * When the page lists this form's claim while its outcome is unknown (or after a refusal of a claim sent before), the
 * claim is in: the form turns to `sent` and `onListed` is called once with the listed row. A send that ends unknown
 * while the page already lists its claim does the same, and returns `listed`.
 *
 * `slow` is true while a send has been out for PAYMENT_CLAIM_SLOW_NOTICE_MS.
 */
export function usePaymentClaimSend<L extends { id: string; status: string }>(input: {
  viewerId: string;
  gameId: string;
  listed: readonly L[];
  onListed?: (claim: L) => void;
  newId?: () => string;
}): {
  phase: PaymentClaimPhase;
  slow: boolean;
  send: <T>(
    write: (claim: PaymentClaim) => Promise<T>,
  ) => Promise<PaymentClaimSendResult<T> | null>;
} {
  const { viewerId, gameId, listed } = input;
  const newId = input.newId ?? randomClaimId;
  const [phase, setPhase] = useState<PaymentClaimPhase>("idle");
  // Set synchronously, so two taps in one tick send once; never released after the claim is recorded.
  const busy = useRef(false);
  // The id this form last sent, until it is recorded.
  const mine = useRef<string | null>(null);
  const latest = useRef({ listed, onListed: input.onListed });
  useEffect(() => {
    latest.current = { listed, onListed: input.onListed };
  });
  const slow = useWaitDeadline(
    phase === "sending",
    `claim:${viewerId}:${gameId}`,
    PAYMENT_CLAIM_SLOW_NOTICE_MS,
  );

  /** The listed row for `id`, letting the held id go when it is there. */
  const listedClaim = useCallback(
    (id: string, rows: readonly L[]): L | undefined => {
      const row = rows.find((s) => s.id === id);
      const key = heldClaimKey(viewerId, gameId);
      if (row && heldClaims.get(key)?.id === id) heldClaims.delete(key);
      return row;
    },
    [viewerId, gameId],
  );

  useEffect(() => {
    // The held id (this form's or a closed form's) is listed: it is in, so a new proof is a new claim.
    const held = heldClaims.get(heldClaimKey(viewerId, gameId));
    if (held && !busy.current) listedClaim(held.id, listed);
    // This form's own claim, last sent with no answer or refused, is listed: it landed.
    const id = mine.current;
    if (!id || busy.current) return;
    const row = listedClaim(id, listed);
    if (!row) return;
    mine.current = null;
    busy.current = true;
    setPhase("sent");
    latest.current.onListed?.(row);
  }, [listed, viewerId, gameId, listedClaim]);

  const send = useCallback(
    async <T>(
      write: (claim: PaymentClaim) => Promise<T>,
    ): Promise<PaymentClaimSendResult<T> | null> => {
      if (busy.current) return null;
      busy.current = true;
      const key = heldClaimKey(viewerId, gameId);
      const prior = heldClaims.get(key);
      const claim: PaymentClaim = { id: prior?.id ?? newId(), sentBefore: prior?.sent ?? false };
      mine.current = claim.id;
      // Held, as sent, before the write starts: a form closed mid-send leaves the id for the next one.
      heldClaims.set(key, { id: claim.id, sent: true });
      setPhase("sending");
      let value: T;
      try {
        value = await write(claim);
      } catch (error) {
        if (error instanceof PaymentClaimUnconfirmedError) {
          // The page may have listed it meanwhile (a listing seen while the send was out is not acted on).
          const row = listedClaim(claim.id, latest.current.listed);
          if (row) {
            mine.current = null;
            setPhase("sent");
            latest.current.onListed?.(row);
            return { kind: "listed", id: claim.id };
          }
          busy.current = false;
          setPhase("unconfirmed");
          return { kind: "unconfirmed" };
        }
        // Refused: this send wrote nothing, so the id is as sent as it was before it.
        if (heldClaims.get(key)?.id === claim.id) {
          heldClaims.set(key, { id: claim.id, sent: prior?.sent ?? false });
        }
        busy.current = false;
        setPhase("idle");
        return { kind: "refused", error };
      }
      if (heldClaims.get(key)?.id === claim.id) heldClaims.delete(key);
      mine.current = null;
      setPhase("sent");
      return { kind: "recorded", id: claim.id, value };
    },
    [viewerId, gameId, newId, listedClaim],
  );

  return { phase, slow, send };
}
