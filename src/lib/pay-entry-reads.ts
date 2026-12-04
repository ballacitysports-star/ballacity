import type { GamePaymentSettings, GamePaymentTerms, PaymentMethod } from "@/lib/payments";
import { payMethodsHeldForApproval, paySetupFrom, type PaySetup } from "@/lib/pay-entry-gate";

/**
 * How long each of the pay page's entry reads may take before the page shows its Retry: the host's payment settings,
 * the public join policy and the host's methods ("Couldn't reach the payment service."), and the viewer's own payments
 * and join request (the "We couldn't check…" card). The same 6 s as the guardian checks (GUARDIAN_CHECK_DEADLINE_MS),
 * the roster count (ROSTER_COUNT_DEADLINE_MS) and the PayPal config (PAYPAL_CONFIG_DEADLINE_MS).
 */
export const PAY_ENTRY_READ_DEADLINE_MS = 6000;

/**
 * Waits for `read`, calling `onPastDeadline` once if it is still out after `deadlineMs`. The read is not given up: the
 * promise returned settles with the read's own answer or failure, however late. Aborting `signal` clears the timer
 * (the reads here take no signal of their own, so the read itself runs on; the caller ignores its answer).
 */
export function noticePastDeadline<T>(
  read: Promise<T>,
  deadlineMs: number,
  onPastDeadline: () => void,
  signal?: AbortSignal,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const clear = () => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    signal?.removeEventListener("abort", clear);
  };
  if (!signal?.aborted) {
    timer = setTimeout(() => {
      timer = undefined;
      signal?.removeEventListener("abort", clear);
      onPastDeadline();
    }, deadlineMs);
    signal?.addEventListener("abort", clear);
  }
  return read.finally(clear);
}

/** What `readPastDeadline` passes to `onFailure` when the deadline passed before the read settled. */
export class PastDeadline extends Error {
  constructor(deadlineMs: number) {
    super(`no answer within ${deadlineMs} ms (still waiting for it)`);
    this.name = "PastDeadline";
  }
}

/**
 * One read with a deadline that does not give it up. `onFailure` is called at most once: when the read fails, or when
 * the deadline passes first (with a PastDeadline). `onAnswer` gets the answer whenever it comes, after a PastDeadline
 * too. Nothing is called once `signal` is aborted.
 */
export function readPastDeadline<T>(
  read: Promise<T>,
  options: {
    deadlineMs?: number;
    signal: AbortSignal;
    onAnswer: (answer: T) => void;
    onFailure: (why: unknown) => void;
  },
): void {
  const { deadlineMs = PAY_ENTRY_READ_DEADLINE_MS, signal, onAnswer, onFailure } = options;
  let failed = false;
  const fail = (why: unknown) => {
    if (failed || signal.aborted) return;
    failed = true;
    onFailure(why);
  };
  noticePastDeadline(read, deadlineMs, () => fail(new PastDeadline(deadlineMs)), signal).then(
    (answer) => {
      if (!signal.aborted) onAnswer(answer);
    },
    fail,
  );
}

export type PayEntryReads = {
  settings: (gameId: string) => Promise<GamePaymentSettings | null>;
  policy: (gameId: string) => Promise<{ requires_approval: boolean } | null>;
  terms: (gameId: string) => Promise<GamePaymentTerms | null>;
  methods: (hostId: string, gameId: string) => Promise<PaymentMethod[]>;
};

export type PayEntryLoaded = {
  settings: GamePaymentSettings | null;
  setup: PaySetup | null;
  /** payMethodsHeldForApproval: the host's methods were not asked for. */
  held: boolean;
  methods: PaymentMethod[];
};

/**
 * The pay page's critical entry reads, one after the other: the host's payment settings row; for a viewer who cannot
 * read it (row level security hides it from a viewer who is not yet the payee, an approved requester, a payer or a
 * participant), the public join policy, where a failure is a failure, never "no approval needed"; then the host's
 * methods, unless they are held back until the host approves the viewer (payMethodsHeldForApproval, which reads
 * `approved()` at that point).
 *
 * Each read has `deadlineMs`. Past it, `onStalled` is called (the page shows "Couldn't reach the payment service." with
 * Retry), but the read is not given up: when it answers, the next read is sent, and `onLoaded` still comes however
 * late (the page then takes the Retry away and shows what it loaded). The page used to drop an answer that came after
 * 6 s, so a slow but working backend left the Retry up until it was tapped.
 *
 * The payment terms a viewer without the row may read are best effort and off the critical path: asked once the policy
 * has answered, never awaited, with no deadline; `onTerms` gets them whenever they come, and a failed read is no terms
 * (no callback: never a Retry, never an error on screen).
 *
 * A failed read is `onFailed`, and nothing more comes. Nothing is called once `signal` is aborted.
 */
export async function loadPayEntry(input: {
  gameId: string;
  /** The game's host (hosted_games.host_id), the payee when the setup comes from the public policy. */
  gameHostId: string | null | undefined;
  /** Whether the viewer's request for this game is approved, read once the setup is known. */
  approved: () => boolean;
  reads: PayEntryReads;
  signal: AbortSignal;
  deadlineMs?: number;
  /** A read passed its deadline and is still out; called once per read. */
  onStalled: (read: "settings" | "policy" | "methods") => void;
  onTerms: (terms: GamePaymentTerms | null) => void;
  onLoaded: (loaded: PayEntryLoaded) => void;
  onFailed: (error: unknown) => void;
}): Promise<void> {
  const { gameId, reads, signal, deadlineMs = PAY_ENTRY_READ_DEADLINE_MS } = input;
  const waitFor = <T>(read: Promise<T>, name: "settings" | "policy" | "methods") =>
    noticePastDeadline(
      read,
      deadlineMs,
      () => {
        if (!signal.aborted) input.onStalled(name);
      },
      signal,
    );
  try {
    const settings = await waitFor(reads.settings(gameId), "settings");
    if (signal.aborted) return;
    const policy = settings ? null : await waitFor(reads.policy(gameId), "policy");
    if (signal.aborted) return;
    if (!settings) {
      reads.terms(gameId).then(
        (terms) => {
          if (!signal.aborted) input.onTerms(terms);
        },
        () => {},
      );
    }
    const setup = paySetupFrom({ settings, policy, gameHostId: input.gameHostId });
    const held = payMethodsHeldForApproval({ setup, approved: input.approved() });
    const methods =
      setup && !held ? await waitFor(reads.methods(setup.hostId, gameId), "methods") : [];
    if (signal.aborted) return;
    input.onLoaded({ settings, setup, held, methods });
  } catch (error) {
    if (!signal.aborted) input.onFailed(error);
  }
}
