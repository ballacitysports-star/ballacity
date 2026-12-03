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
 * How long a tap waits for a closed form's send of the same claim before sending it anyway: longer than any send takes
 * once its proof is uploaded (src/lib/payments.ts: the session read's 6 s, the wording reads' 4 s together, the
 * insert's 15 s and the look-up's 6 s). Only an inline proof upload with no end keeps a send out longer; past this the
 * claim goes again under the same id, and the primary key still allows one row.
 */
export const PAYMENT_CLAIM_OTHER_SEND_WAIT_MS = 35_000;

/**
 * - idle: nothing out, or the last send was refused (nothing written by it).
 * - sending: a send is out.
 * - unconfirmed: the last send's outcome is unknown; the next tap sends the same claim again.
 * - sent: the claim is recorded (a send said so, or the page lists it). For good on this form: it never sends again.
 */
export type PaymentClaimPhase = "idle" | "sending" | "unconfirmed" | "sent";

/**
 * - recorded: this send recorded the claim; the caller reports it.
 * - listed: the claim is in and already reported (`onListed`, or the closed form whose send recorded it).
 * - unconfirmed: the outcome is unknown.
 * - refused: nothing was written by this send.
 */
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
 * in, and a new proof after that is a new claim. A held id that has been sent was never reported: the paths that report
 * a claim let its id go. A reload starts afresh, as before: by then the page lists any claim that landed.
 */
const heldClaims = new Map<string, { id: string; sent: boolean }>();
/**
 * The send that is out for each viewer and game, settled (never rejected) when it ends. A form left mid-send keeps
 * sending, so the next form waits for it: one send of a claim at a time, and its outcome is that send's to report.
 */
const sendsOut = new Map<string, Promise<void>>();
const heldClaimKey = (viewerId: string, gameId: string) => `${viewerId}\u0000${gameId}`;

/** Test-only: forget every held claim id. */
export function forgetHeldPaymentClaims(): void {
  heldClaims.clear();
  sendsOut.clear();
}

const randomClaimId = () => crypto.randomUUID();

/** Whether `p` settles within `ms`. */
function settledWithin(p: Promise<void>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    p.then(() => true),
    new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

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
 * claim is in: the form turns to `sent` and `onListed` is called once with the listed row. So does a held claim a
 * closed form sent (it was never reported). A send that ends unknown while the page already lists its claim does the
 * same, and returns `listed`.
 *
 * A tap while a closed form's send for the same viewer and game is out waits for that send. If it got the claim in, the
 * claim is in for this form too (`listed`, reported by that send); otherwise this form sends the claim as usual.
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

  /** `row`, the listed claim this form sent or took over, is in: the form is sent, and it is reported once. */
  const claimListed = useCallback((row: L) => {
    mine.current = null;
    busy.current = true;
    setPhase("sent");
    latest.current.onListed?.(row);
  }, []);

  useEffect(() => {
    const key = heldClaimKey(viewerId, gameId);
    // While a send is out (this form's or a closed form's), what the page lists is that send's to settle.
    if (busy.current || sendsOut.has(key)) return;
    const held = heldClaims.get(key);
    // This form's own claim, last sent with no answer or refused; else a held claim a closed form sent, never reported.
    const id = mine.current ?? (held?.sent ? held.id : null);
    // Any other held id that is listed is in, so a new proof is a new claim.
    if (held && held.id !== id) listedClaim(held.id, listed);
    if (!id) return;
    const row = listedClaim(id, listed);
    if (row) claimListed(row);
  }, [listed, viewerId, gameId, listedClaim, claimListed]);

  const send = useCallback(
    async <T>(
      write: (claim: PaymentClaim) => Promise<T>,
    ): Promise<PaymentClaimSendResult<T> | null> => {
      if (busy.current) return null;
      busy.current = true;
      const key = heldClaimKey(viewerId, gameId);
      setPhase("sending");
      // A closed form's send of this claim is still out (the player left mid-send and came back): wait for it, for at
      // most PAYMENT_CLAIM_OTHER_SEND_WAIT_MS.
      const other = sendsOut.get(key);
      const theirs = heldClaims.get(key)?.id;
      if (other && (await settledWithin(other, PAYMENT_CLAIM_OTHER_SEND_WAIT_MS))) {
        const now = heldClaims.get(key);
        // That send got the claim in (recorded or listed), and reported it.
        if (theirs && now?.id !== theirs) {
          mine.current = null;
          setPhase("sent");
          return { kind: "listed", id: theirs };
        }
        // Its outcome is unknown, and this form's list shows the claim: it is in, and never reported.
        const row = now?.sent ? listedClaim(now.id, latest.current.listed) : undefined;
        if (row) {
          claimListed(row);
          return { kind: "listed", id: row.id };
        }
      }
      let settle!: () => void;
      const out = new Promise<void>((resolve) => (settle = resolve));
      sendsOut.set(key, out);
      try {
        const prior = heldClaims.get(key);
        const claim: PaymentClaim = { id: prior?.id ?? newId(), sentBefore: prior?.sent ?? false };
        mine.current = claim.id;
        // Held, as sent, before the write starts: a form closed mid-send leaves the id for the next one.
        heldClaims.set(key, { id: claim.id, sent: true });
        let value: T;
        try {
          value = await write(claim);
        } catch (error) {
          if (error instanceof PaymentClaimUnconfirmedError) {
            // The page may have listed it meanwhile (a listing seen while the send was out is not acted on).
            const row = listedClaim(claim.id, latest.current.listed);
            if (row) {
              claimListed(row);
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
      } finally {
        if (sendsOut.get(key) === out) sendsOut.delete(key);
        settle();
      }
    },
    [viewerId, gameId, newId, listedClaim, claimListed],
  );

  return { phase, slow, send };
}
