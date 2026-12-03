import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useWaitDeadline } from "@/hooks/use-wait-deadline";
import { PaymentClaimUnconfirmedError, type PaymentClaim } from "@/lib/payment-claim";

/**
 * When "I have paid" shows that the claim is still being sent: 6 s after the tap, the same bound as the pay page's
 * reads (GUARDIAN_CHECK_DEADLINE_MS, PAY_ENTRY_READ_DEADLINE_MS). The clock covers the whole send: a proof upload the
 * form had to finish, the wording reads, the insert and a look-up.
 */
export const PAYMENT_CLAIM_SLOW_NOTICE_MS = 6000;

/**
 * How long a tap waits for another form's send of the same claim before sending it anyway: longer than any send takes
 * once its proof is uploaded (src/lib/payments.ts: the session read's 6 s, the wording reads' 4 s together, the
 * insert's 15 s and the look-up's 6 s). Only an inline proof upload with no end keeps a send out longer; past this the
 * claim goes again under the same id, and the primary key still allows one row.
 */
export const PAYMENT_CLAIM_OTHER_SEND_WAIT_MS = 35_000;

/**
 * - idle: nothing out, or the last send was refused (nothing written by it).
 * - sending: a send is out (or this tap waits for another form's send of the claim).
 * - unconfirmed: the last send's outcome is unknown; the next tap sends the same claim again.
 * - sent: the claim is recorded (a send said so, or the page lists it). For good on this form: it never sends again.
 */
export type PaymentClaimPhase = "idle" | "sending" | "unconfirmed" | "sent";

/**
 * - recorded: this send recorded the claim; the caller reports it.
 * - listed: the page listed the claim after this send's outcome was unknown; `onListed` reported it.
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
 * The sends that are out for each viewer and game, each settled (never rejected) when it ends. A form left mid-send
 * keeps sending, so a tap on another form waits for it: one send of a claim at a time, and its outcome is that send's.
 * A send a tap has waited PAYMENT_CLAIM_OTHER_SEND_WAIT_MS for is `waitedOut`: no tap waits for it again, and a listing
 * is not held up for it.
 */
type SendOut = { done: Promise<void>; waitedOut: boolean };
const sendsOut = new Map<string, Set<SendOut>>();
const heldClaimKey = (viewerId: string, gameId: string) => `${viewerId}\u0000${gameId}`;
/** A send of the claim that is out and has not been waited out. */
function liveSend(key: string): SendOut | undefined {
  for (const out of sendsOut.get(key) ?? []) if (!out.waitedOut) return out;
  return undefined;
}

/** Bumped whenever a send ends, so a listing skipped while it was out is looked at again. */
let sendsEnded = 0;
const sendEndListeners = new Set<() => void>();
const onSendEnded = (listener: () => void) => {
  sendEndListeners.add(listener);
  return () => {
    sendEndListeners.delete(listener);
  };
};
const readSendsEnded = () => sendsEnded;
const noSendsEnded = () => 0;
function sendEnded() {
  sendsEnded += 1;
  for (const listener of sendEndListeners) listener();
}

/** Test-only: forget every held claim id and every send out. */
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
 * Sends one viewer's manual claim for one game from a proof form, at most one send at a time, every send of the proof
 * under one claim id (see heldClaims). `listed` is the page's list of the viewer's claims for the game.
 *
 * `send(write)` calls `write` with the claim to send and returns null when a send is already out on this form or its
 * claim is recorded. `write` resolves once the claim is recorded (its value is passed back), throws a
 * PaymentClaimUnconfirmedError when the outcome is unknown, and throws anything else when the claim was refused
 * (nothing written by this send).
 *
 * When the page lists this form's own claim while its outcome is unknown (or after a refusal of a claim sent before),
 * the claim is in: the form turns to `sent` and `onListed` is called once with the listed row. A send that ends unknown
 * while the page already lists its claim does the same, and returns `listed`. A held claim another form sent is the
 * page's to report (useHeldPaymentClaimListing), not a newly opened form's: that form stays as it is.
 *
 * A tap while another form's send for the same viewer and game is out (the player left the page mid-send and came
 * back) waits for it, and for any send that starts meanwhile, each for at most PAYMENT_CLAIM_OTHER_SEND_WAIT_MS (a send
 * still out then is waited out: no tap waits for it again). Then it
 * sends that claim again, whatever became of it: a claim already in is read back and compared with this tap's proof
 * (createPaymentSubmission), so a proof the player changed meanwhile is never dropped without a word.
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

  /** `row`, the listed claim this form sent, is in: the form is sent, and it is reported once. */
  const claimListed = useCallback((row: L) => {
    mine.current = null;
    busy.current = true;
    setPhase("sent");
    latest.current.onListed?.(row);
  }, []);

  useEffect(() => {
    // While this form's send is out, its outcome comes first (a send that ends unknown looks at the list itself).
    if (busy.current) return;
    // This form's own claim, last sent with no answer or refused, is listed: it landed.
    const id = mine.current;
    if (!id) return;
    const row = listedClaim(id, listed);
    if (row) claimListed(row);
  }, [listed, listedClaim, claimListed]);

  const send = useCallback(
    async <T>(
      write: (claim: PaymentClaim) => Promise<T>,
    ): Promise<PaymentClaimSendResult<T> | null> => {
      if (busy.current) return null;
      busy.current = true;
      const key = heldClaimKey(viewerId, gameId);
      setPhase("sending");
      // Another form's send of this claim is out: wait for it, and for any send that starts meanwhile (another waiting
      // tap's), so one send of a claim is out at a time. A send still out past the wait's bound is waited out: go anyway.
      const theirs = liveSend(key) ? heldClaims.get(key)?.id : undefined;
      for (let other = liveSend(key); other; other = liveSend(key)) {
        if (!(await settledWithin(other.done, PAYMENT_CLAIM_OTHER_SEND_WAIT_MS)))
          other.waitedOut = true;
      }
      let settle!: () => void;
      const out: SendOut = {
        done: new Promise<void>((resolve) => (settle = resolve)),
        waitedOut: false,
      };
      const outs = sendsOut.get(key) ?? new Set<SendOut>();
      outs.add(out);
      sendsOut.set(key, outs);
      try {
        // The claim a waited-for send had out is this tap's claim too: still held (its outcome unknown, or refused), or
        // let go because it is in. So is this form's own claim, sent with no answer, when another send of it got it in
        // meanwhile. Either way it goes again, and a claim already in is read back.
        const lastOut = theirs ?? mine.current;
        const prior = heldClaims.get(key) ?? (lastOut ? { id: lastOut, sent: true } : undefined);
        const claim: PaymentClaim = { id: prior?.id ?? newId(), sentBefore: prior?.sent ?? false };
        mine.current = claim.id;
        // Held, as sent, before the write starts: a form closed mid-send leaves the id for the next one.
        const held = { id: claim.id, sent: true };
        heldClaims.set(key, held);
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
          // Refused: this send wrote nothing, so the id is as sent as it was before it, unless another send of it went
          // out meanwhile (this one was waited out), which may have landed.
          if (heldClaims.get(key) === held) {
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
        outs.delete(out);
        if (outs.size === 0 && sendsOut.get(key) === outs) sendsOut.delete(key);
        settle();
        sendEnded();
      }
    },
    [viewerId, gameId, newId, listedClaim, claimListed],
  );

  return { phase, slow, send };
}

/**
 * The page's side of a held claim, whatever proof form is open, or none (the player closed the form after an unknown
 * outcome, or left the page mid-send and came back). Once the page lists the held claim, it is in: a sent one was
 * never reported (the paths that report a claim let its id go), so `onListed` is called once with the listed row; a
 * never-sent one is let go with nothing to report. While a send of the claim is out (and not waited out), its outcome
 * comes first: this looks again when it ends. A claim an open proof form sent is that form's to report
 * (usePaymentClaimSend): the form's effect runs before the page's, as a child's does, and lets the id go.
 */
export function useHeldPaymentClaimListing<L extends { id: string }>(input: {
  viewerId: string | null;
  gameId: string;
  listed: readonly L[];
  onListed: (claim: L) => void;
}): void {
  const { viewerId, gameId, listed } = input;
  const onListed = useRef(input.onListed);
  useEffect(() => {
    onListed.current = input.onListed;
  });
  const ended = useSyncExternalStore(onSendEnded, readSendsEnded, noSendsEnded);
  useEffect(() => {
    if (!viewerId) return;
    const key = heldClaimKey(viewerId, gameId);
    if (liveSend(key)) return;
    const held = heldClaims.get(key);
    const row = held ? listed.find((s) => s.id === held.id) : undefined;
    if (!held || !row) return;
    heldClaims.delete(key);
    if (held.sent) onListed.current(row);
  }, [listed, viewerId, gameId, ended]);
}
