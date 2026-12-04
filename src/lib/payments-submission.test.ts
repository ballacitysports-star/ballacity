import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const rpc = vi.fn();
const insert = vi.fn();
const lookup = vi.fn();
const getSession = vi.fn();
vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    rpc: (...a: unknown[]) => rpc(...a),
    from: (table: string) => ({
      insert: (...a: unknown[]) => insert(...a),
      // The look-up of a claim by its id: select(cols).eq(col, val)...limit(n), answered by `lookup`.
      select: (cols: string) => {
        const eqs: [string, unknown][] = [];
        const chain = {
          eq: (col: string, val: unknown) => {
            eqs.push([col, val]);
            return chain;
          },
          limit: (n: number) => lookup({ table, cols, eqs, limit: n }),
        };
        return chain;
      },
    }),
    auth: { getSession: () => getSession() },
  },
}));

import {
  claimMatchesProof,
  createPaymentSubmission,
  PAYMENT_CLAIM_LOOKUP_DEADLINE_MS,
  PAYMENT_CLAIM_WRITE_DEADLINE_MS,
  PAYMENT_PRECHECK_DEADLINE_MS,
} from "./payments";
import { PaymentClaimUnconfirmedError } from "./payment-claim";
import { PAYMENT_CLAIM_OTHER_SEND_WAIT_MS } from "@/hooks/use-payment-claim-send";
import {
  CLAIM_REFUSED_REFUND_STEP,
  PAYMENTS_AGE_REQUIRED_MESSAGE,
  PAYMENTS_BLOCKED_MESSAGE,
  PAYMENTS_HOST_AGE_REQUIRED_MESSAGE,
  PAYMENTS_PLAYER_AGE_REQUIRED_MESSAGE,
  PAYMENT_CLAIM_REFUSAL_CODES,
  PAYMENT_PRECONDITION_MESSAGES,
  PAYMENT_SAVE_FAILED_MESSAGE,
  paymentClaimRefusalMessage,
} from "./payments-policy";
import { paymentSubmissionErrorMessage } from "./user-error";

const claim = {
  game_id: "g1",
  host_id: "host",
  payment_method_id: "m1",
  payment_type: "venmo",
  screenshot_path: null,
  paid_amount: 10,
};

const first = { id: "c1", sentBefore: false };
const again = { id: "c1", sentBefore: true };

beforeEach(() => {
  rpc.mockReset();
  insert.mockReset();
  lookup.mockReset();
  getSession.mockReset();
  getSession.mockResolvedValue({ data: { session: { user: { id: "me" } } }, error: null });
});

describe("paymentSubmissionErrorMessage (20261111120000)", () => {
  it("turns the database's age refusal into a next step", () => {
    const msg = paymentSubmissionErrorMessage(
      "AGE_VERIFICATION_REQUIRED: add your date of birth before paying for a game.",
    );
    expect(msg).toBe(PAYMENTS_AGE_REQUIRED_MESSAGE);
    expect(msg).not.toMatch(/AGE_VERIFICATION_REQUIRED/);
  });

  it("tells a host what to do when a player or the host has no date of birth", () => {
    const player = paymentSubmissionErrorMessage(
      "AGE_VERIFICATION_REQUIRED: this player must add their date of birth before paying for a game.",
    );
    expect(player).toBe(PAYMENTS_PLAYER_AGE_REQUIRED_MESSAGE);
    expect(player).toMatch(/turn the claim down/);
    expect(
      paymentSubmissionErrorMessage(
        "AGE_VERIFICATION_REQUIRED: add your date of birth before taking payments.",
      ),
    ).toBe(PAYMENTS_HOST_AGE_REQUIRED_MESSAGE);
    for (const m of [player, PAYMENTS_HOST_AGE_REQUIRED_MESSAGE]) {
      expect(m).not.toMatch(/AGE_VERIFICATION_REQUIRED/);
    }
  });

  it("explains the cohort refusal without the code", () => {
    expect(
      paymentSubmissionErrorMessage(
        "PAYMENTS_NOT_AVAILABLE: payment coordination is not available for this account yet.",
      ),
    ).toBe(PAYMENTS_BLOCKED_MESSAGE);
    expect(
      paymentSubmissionErrorMessage(
        "PAYMENTS_NOT_AVAILABLE: payment coordination is not available for this host account yet.",
      ),
    ).toBe("Payment coordination isn't available for this host account yet.");
  });

  it("never shows any other error's own text", () => {
    expect(paymentSubmissionErrorMessage("network down")).toBe(PAYMENT_SAVE_FAILED_MESSAGE);
    for (const raw of [
      "TypeError: Failed to fetch",
      "JWT expired",
      'new row violates row-level security policy for table "payment_submissions"',
      'new row for relation "payment_submissions" violates check constraint "paid_amount_positive"',
      "Could not find the function public.game_payments_allowed(_user) in the schema cache",
    ]) {
      const msg = paymentSubmissionErrorMessage(raw);
      expect(msg, raw).not.toContain(raw);
      expect(msg, raw).toMatch(/^[A-Z].*\.$/);
    }
    // Other codes the database raises on a claim read as the shared catalog words them.
    expect(
      paymentSubmissionErrorMessage(
        "PAYMENT_DESTINATION_INVALID: payment for this game must go to its host.",
      ),
    ).toBe("This payment has to go to the game's host.");
    // A sentence that is already ours is passed on (payments.tsx maps the error a mapper threw).
    expect(paymentSubmissionErrorMessage(PAYMENTS_BLOCKED_MESSAGE)).toBe(PAYMENTS_BLOCKED_MESSAGE);
    expect(paymentSubmissionErrorMessage(PAYMENT_SAVE_FAILED_MESSAGE)).toBe(
      PAYMENT_SAVE_FAILED_MESSAGE,
    );
  });
});

describe("paymentSubmissionErrorMessage: the roster rules on a manual claim (20261119200000, 20261202100000)", () => {
  /**
   * Each code the trigger raises, with the sentence it raises it with, read from the migration that last defines it
   * (20261202100000_removal_sticks added REMOVED_BY_HOST to 20261119200000's list).
   */
  const raised = [
    ...readFileSync(
      new URL("../../supabase/migrations/20261202100000_removal_sticks.sql", import.meta.url),
      "utf8",
    ).matchAll(/WHEN '([A-Z_]+)' THEN '((?:[^']|'')*)'/g),
  ].map(([, code, sentence]) => ({
    code: code!,
    raw: `${code}: ${sentence!.replace(/''/g, "'")}`,
  }));

  it("knows every code the trigger raises, and only those", () => {
    expect(raised.map((r) => r.code).sort()).toEqual([...PAYMENT_CLAIM_REFUSAL_CODES].sort());
  });

  it.each(PAYMENT_CLAIM_REFUSAL_CODES)(
    "%s reads as PayPal's sentence, without saying nothing was charged, then how to get money back",
    (code) => {
      const { raw } = raised.find((r) => r.code === code)!;
      const msg = paymentSubmissionErrorMessage(raw);
      expect(msg).toBe(paymentClaimRefusalMessage(code));
      const reason = PAYMENT_PRECONDITION_MESSAGES[code]!.replace(/ You weren't charged\.$/, "");
      expect(msg).toBe(`${reason} ${CLAIM_REFUSED_REFUND_STEP}`);
      // The money may already have moved in the player's payment app, and no row tells the host.
      expect(msg).not.toMatch(/charged/i);
      expect(msg).toMatch(/message them to ask for it back\.$/);
      expect(msg).not.toContain(code);
      expect(msg.length).toBeGreaterThan(10);
    },
  );

  it("gives the plain sentences the player sees", () => {
    expect(paymentSubmissionErrorMessage("GAME_FULL: this game is full.")).toBe(
      "This game is full. If you already sent the host money, message them to ask for it back.",
    );
    expect(paymentSubmissionErrorMessage("GAME_CANCELLED: x")).toBe(
      "This game was cancelled. If you already sent the host money, message them to ask for it back.",
    );
    expect(paymentSubmissionErrorMessage("GAME_PARTICIPATION_BLOCKED: x")).toBe(
      "A parent or guardian has to allow game participation before you can pay. If you already sent the host money, message them to ask for it back.",
    );
  });

  it("matches whole codes at the start only", () => {
    // A longer code that merely ends in one of these is not that code.
    const child =
      "CHILD_GAME_PARTICIPATION_BLOCKED: a parent or guardian must approve this account.";
    expect(paymentSubmissionErrorMessage(child)).toBe(
      "A parent or guardian needs to allow games on this account first.",
    );
    // A code at the start that is not a claim refusal, and a refusal code later in the text, are not claim refusals.
    expect(paymentSubmissionErrorMessage("PAYMENT_IN_PROGRESS: x")).toBe(
      PAYMENT_SAVE_FAILED_MESSAGE,
    );
    const late = paymentSubmissionErrorMessage("network down: GAME_FULL");
    expect(late).not.toBe(paymentClaimRefusalMessage("GAME_FULL"));
    expect(late).not.toContain("network down");
  });
});

/**
 * The payment_submissions triggers that refuse with a plain sentence and no code, in their exact words: retrying
 * cannot get past them, so the player or host must read what to change, not "try again".
 */
const TRIGGER_TEXTS = {
  // reject_payment_credentials (trigger no_payment_credentials, 20260901165150).
  credentialWords:
    "Never enter card, bank, or password details here. OpenRun does not store payment credentials.",
  credentialNumber:
    "That looks like a card or bank account number. OpenRun does not store payment credentials — use your payment app handle instead.",
  // enforce_approval_before_payment (20261103140000:207), ERRCODE 42501.
  hostApproval: "Host approval required before payment can be submitted for this game.",
  // The review guard (20260915214000).
  hostOnlyReview: "Only the game host can confirm or decline a payment",
  hostOnlyDetails: "Only the game host can confirm payment details",
  locked: "Payment claim details are locked once a submission leaves pending review",
};

describe("paymentSubmissionErrorMessage: the triggers that refuse without a code", () => {
  it("says what to change for each, never 'try again' and never the trigger's own text", () => {
    for (const [name, raw] of Object.entries(TRIGGER_TEXTS)) {
      for (const err of [raw, { message: raw, code: "P0001", details: null, hint: null }]) {
        const msg = paymentSubmissionErrorMessage(err);
        expect(msg, name).not.toBe(PAYMENT_SAVE_FAILED_MESSAGE);
        expect(msg, name).not.toBe(raw);
        expect(msg, name).not.toMatch(/OpenRun|try again/i);
        expect(msg, name).toMatch(/^[A-Z].*\.$/);
      }
    }
  });

  it("tells a player to take card or bank numbers out of the transaction ID", () => {
    for (const raw of [TRIGGER_TEXTS.credentialWords, TRIGGER_TEXTS.credentialNumber]) {
      expect(paymentSubmissionErrorMessage(raw)).toMatch(/transaction ID and note/);
      expect(paymentSubmissionErrorMessage(raw)).toMatch(/payment app's handle/);
    }
  });

  it("tells an unapproved player to wait for the host, and how to get money back, even with its SQLSTATE", () => {
    const expected = paymentClaimRefusalMessage("HOST_APPROVAL_REQUIRED");
    expect(expected).toMatch(
      /^The host has to approve your request for a spot before you can pay\./,
    );
    expect(expected).toContain(CLAIM_REFUSED_REFUND_STEP);
    expect(expected).not.toMatch(/weren't charged/);
    expect(paymentSubmissionErrorMessage(TRIGGER_TEXTS.hostApproval)).toBe(expected);
    expect(
      paymentSubmissionErrorMessage({ message: TRIGGER_TEXTS.hostApproval, code: "42501" }),
    ).toBe(expected);
  });

  it("tells a reviewer who is not the host that only the host can review", () => {
    for (const raw of [TRIGGER_TEXTS.hostOnlyReview, TRIGGER_TEXTS.hostOnlyDetails]) {
      expect(paymentSubmissionErrorMessage(raw)).toBe(
        "Only the game's host can confirm or decline this payment.",
      );
    }
  });

  it("reads the SQLSTATE of an error passed whole, where an uncoded refusal has no better words", () => {
    expect(
      paymentSubmissionErrorMessage({ message: "something we have not seen", code: "42501" }),
    ).toBe("You don't have permission to do that.");
    expect(paymentSubmissionErrorMessage("something we have not seen")).toBe(
      PAYMENT_SAVE_FAILED_MESSAGE,
    );
  });

  it("matches the triggers' texts as the migrations raise them", () => {
    const migration = (f: string) =>
      readFileSync(new URL(`../../supabase/migrations/${f}`, import.meta.url), "utf8");
    const credentials = migration("20260901165150_7ebeef7d-965a-4f5d-8935-a90a9a6b940b.sql");
    expect(credentials).toContain(TRIGGER_TEXTS.credentialWords);
    expect(credentials).toContain(TRIGGER_TEXTS.credentialNumber);
    expect(migration("20261103140000_payment_settings_host_guard.sql")).toContain(
      TRIGGER_TEXTS.hostApproval,
    );
    const review = migration("20260915214000_freeze_payment_claim_metadata_on_dispute.sql");
    for (const raw of [
      TRIGGER_TEXTS.hostOnlyReview,
      TRIGGER_TEXTS.hostOnlyDetails,
      TRIGGER_TEXTS.locked,
    ]) {
      expect(review).toContain(raw);
    }
  });
});

describe("createPaymentSubmission", () => {
  it("tells an account with no date of birth to add one, and writes nothing", async () => {
    // Not allowed to pay, and no declared age.
    rpc.mockResolvedValue({ data: false });
    await expect(createPaymentSubmission(claim, first)).rejects.toThrow(
      PAYMENTS_AGE_REQUIRED_MESSAGE,
    );
    expect(rpc).toHaveBeenCalledWith("age_verified", { _user: "me" });
    expect(insert).not.toHaveBeenCalled();
  });

  it("keeps the general refusal for an account that has a date of birth", async () => {
    rpc.mockImplementation(async (fn: string) =>
      fn === "game_payments_allowed" ? { data: false } : { data: true },
    );
    await expect(createPaymentSubmission(claim, first)).rejects.toThrow(PAYMENTS_BLOCKED_MESSAGE);
    expect(insert).not.toHaveBeenCalled();
  });

  it("explains the database's refusal when the gate is passed", async () => {
    rpc.mockResolvedValue({ data: true });
    insert.mockResolvedValue({
      // As PostgREST sends a RAISE EXCEPTION: with its SQLSTATE.
      error: {
        message: "AGE_VERIFICATION_REQUIRED: add your date of birth before paying for a game.",
        code: "P0001",
        details: null,
        hint: null,
      },
      status: 400,
    });
    await expect(createPaymentSubmission(claim, first)).rejects.toThrow(
      PAYMENTS_AGE_REQUIRED_MESSAGE,
    );
    expect(lookup).not.toHaveBeenCalled();
  });

  it("tells the player why a 19-digit transaction ID was refused instead of 'try again'", async () => {
    rpc.mockResolvedValue({ data: true });
    insert.mockResolvedValue({
      error: { message: TRIGGER_TEXTS.credentialNumber, code: "P0001", details: null, hint: null },
      status: 400,
    });
    await expect(createPaymentSubmission(claim, first)).rejects.toThrow(/transaction ID and note/);
  });

  it("passes the whole error on, so a refusal's SQLSTATE is read", async () => {
    rpc.mockResolvedValue({ data: true });
    insert.mockResolvedValue({
      error: { message: TRIGGER_TEXTS.hostApproval, code: "42501", details: null, hint: null },
      status: 403,
    });
    await expect(createPaymentSubmission(claim, first)).rejects.toThrow(
      paymentClaimRefusalMessage("HOST_APPROVAL_REQUIRED"),
    );
  });

  it("writes the claim as the signed-in player", async () => {
    rpc.mockResolvedValue({ data: true });
    insert.mockResolvedValue({ error: null, status: 201 });
    await expect(createPaymentSubmission(claim, first)).resolves.toEqual({ kind: "written" });
    // Under the claim's own id, so a second send of it meets the primary key instead of making a second claim.
    expect(insert).toHaveBeenCalledWith({ ...claim, id: "c1", player_id: "me" });
    expect(insert).toHaveBeenCalledTimes(1);
  });
});

describe("createPaymentSubmission never hangs and never makes a second claim", () => {
  const never = () => new Promise<never>(() => {});
  const row = {
    id: "c1",
    status: "pending",
    payment_method_id: "m1",
    payment_type: "venmo",
    screenshot_path: null,
    transaction_reference: null,
    paid_amount: 10,
    paid_at: null,
    notes: null,
  };
  const found = { data: [row], error: null };
  const foundResult = { kind: "found", claim: row };
  const notFound = { data: [], error: null };
  const pkeyTaken = {
    error: {
      code: "23505",
      message: 'duplicate key value violates unique constraint "payment_submissions_pkey"',
      details: "Key (id)=(c1) already exists.",
      hint: null,
    },
    status: 409,
  };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  /** Settles `p` into a plain outcome so a test can advance timers before looking at it. */
  function track<T>(p: Promise<T>) {
    const out: { done: boolean; value?: T; error?: unknown } = { done: false };
    p.then(
      (value) => Object.assign(out, { done: true, value }),
      (error) => Object.assign(out, { done: true, error }),
    );
    return out;
  }

  it("a tap waits for a closed form's send longer than a send can take once its proof is uploaded", () => {
    // usePaymentClaimSend: past this wait the claim goes again under the same id; before it, the send that was out
    // has ended whatever happened (session read, wording reads, insert, look-up).
    expect(PAYMENT_CLAIM_OTHER_SEND_WAIT_MS).toBeGreaterThan(
      2 * PAYMENT_CLAIM_LOOKUP_DEADLINE_MS +
        PAYMENT_PRECHECK_DEADLINE_MS +
        PAYMENT_CLAIM_WRITE_DEADLINE_MS,
    );
  });

  it("has the deadlines the docs give", () => {
    expect(PAYMENT_PRECHECK_DEADLINE_MS).toBe(4000);
    expect(PAYMENT_CLAIM_WRITE_DEADLINE_MS).toBe(15_000);
    expect(PAYMENT_CLAIM_LOOKUP_DEADLINE_MS).toBe(6000);
  });

  it("sends the claim when the wording check has not answered by its deadline (main waited for good)", async () => {
    rpc.mockImplementation(never);
    insert.mockResolvedValue({ error: null, status: 201 });
    const out = track(createPaymentSubmission(claim, first));
    await vi.advanceTimersByTimeAsync(PAYMENT_PRECHECK_DEADLINE_MS - 1);
    expect(insert).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(out).toEqual({ done: true, value: { kind: "written" } });
    expect(insert).toHaveBeenCalledTimes(1);
    expect(insert).toHaveBeenCalledWith({ ...claim, id: "c1", player_id: "me" });
    expect(rpc).not.toHaveBeenCalledWith("age_verified", expect.anything());
  });

  it("sends the claim when the wording check fails or rejects, as an RPC error always did", async () => {
    insert.mockResolvedValue({ error: null, status: 201 });
    rpc.mockResolvedValue({ data: null, error: { message: "boom", code: "XX000" } });
    await createPaymentSubmission(claim, first);
    rpc.mockReset();
    rpc.mockRejectedValue(new TypeError("Failed to fetch"));
    await createPaymentSubmission(claim, first);
    expect(insert).toHaveBeenCalledTimes(2);
  });

  it("a false in time and an age check with no answer in the time left: the claim goes, and the database words the refusal", async () => {
    rpc.mockImplementation((fn: string) =>
      fn === "game_payments_allowed"
        ? new Promise((r) => setTimeout(() => r({ data: false }), 3000))
        : never(),
    );
    // enforce_game_payment_cohort (20261111120000) on the insert: no date of birth, nothing written.
    insert.mockResolvedValue({
      error: {
        message: "AGE_VERIFICATION_REQUIRED: add your date of birth before paying for a game.",
        code: "P0001",
        details: null,
        hint: null,
      },
      status: 400,
    });
    const out = track(createPaymentSubmission(claim, first));
    await vi.advanceTimersByTimeAsync(3999);
    expect(out.done).toBe(false);
    expect(rpc).toHaveBeenCalledWith("age_verified", { _user: "me" });
    expect(insert).not.toHaveBeenCalled();
    // One budget for both reads: the age check gets the 1 s left, not 4 s of its own. Past it, the age check has said
    // nothing, so the general refusal would be a guess: the database says which.
    await vi.advanceTimersByTimeAsync(1);
    expect(insert).toHaveBeenCalledTimes(1);
    expect(out.done).toBe(true);
    expect((out.error as Error).message).toBe(PAYMENTS_AGE_REQUIRED_MESSAGE);
    expect(lookup).not.toHaveBeenCalled();
  });

  it("an age check that fails words nothing either: the claim goes and the database decides", async () => {
    rpc.mockImplementation(async (fn: string) =>
      fn === "game_payments_allowed"
        ? { data: false, error: null }
        : { data: null, error: { message: "upstream timeout", code: "57014" } },
    );
    insert.mockResolvedValue({
      error: {
        message:
          "PAYMENTS_NOT_AVAILABLE: payment coordination is not available for this account yet.",
        code: "P0001",
        details: null,
        hint: null,
      },
      status: 400,
    });
    await expect(createPaymentSubmission(claim, first)).rejects.toThrow(PAYMENTS_BLOCKED_MESSAGE);
    expect(insert).toHaveBeenCalledTimes(1);
    expect(lookup).not.toHaveBeenCalled();
  });

  it("an insert with no answer by its deadline is looked up by id, as the player's own claim: found is recorded", async () => {
    rpc.mockResolvedValue({ data: true });
    insert.mockImplementation(never);
    lookup.mockResolvedValue(found);
    const out = track(createPaymentSubmission(claim, first));
    await vi.advanceTimersByTimeAsync(PAYMENT_CLAIM_WRITE_DEADLINE_MS - 1);
    expect(lookup).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(out).toEqual({ done: true, value: foundResult });
    expect(lookup).toHaveBeenCalledWith({
      table: "payment_submissions",
      cols: "id, status, payment_method_id, payment_type, screenshot_path, transaction_reference, paid_amount, paid_at, notes",
      eqs: [
        ["id", "c1"],
        ["player_id", "me"],
      ],
      limit: 1,
    });
    expect(insert).toHaveBeenCalledTimes(1);
  });

  it("an unknown outcome the look-up cannot confirm is 'couldn't confirm', never 'not saved, try again'", async () => {
    rpc.mockResolvedValue({ data: true });
    insert.mockImplementation(never);
    lookup.mockResolvedValue(notFound);
    const out = track(createPaymentSubmission(claim, first));
    await vi.advanceTimersByTimeAsync(PAYMENT_CLAIM_WRITE_DEADLINE_MS);
    expect(out.error).toBeInstanceOf(PaymentClaimUnconfirmedError);
    expect((out.error as Error).message).not.toBe(PAYMENT_SAVE_FAILED_MESSAGE);
    expect(paymentSubmissionErrorMessage(out.error)).toBe((out.error as Error).message);
  });

  it("a look-up that fails or does not answer is unconfirmed too", async () => {
    rpc.mockResolvedValue({ data: true });
    insert.mockImplementation(never);
    lookup.mockResolvedValue({ data: null, error: { message: "boom", code: "XX000" } });
    const failed = track(createPaymentSubmission(claim, first));
    await vi.advanceTimersByTimeAsync(PAYMENT_CLAIM_WRITE_DEADLINE_MS);
    expect(failed.error).toBeInstanceOf(PaymentClaimUnconfirmedError);

    lookup.mockReset();
    lookup.mockImplementation(never);
    const silent = track(createPaymentSubmission(claim, first));
    await vi.advanceTimersByTimeAsync(PAYMENT_CLAIM_WRITE_DEADLINE_MS);
    expect(silent.done).toBe(false);
    await vi.advanceTimersByTimeAsync(PAYMENT_CLAIM_LOOKUP_DEADLINE_MS);
    expect(silent.error).toBeInstanceOf(PaymentClaimUnconfirmedError);
  });

  it("a failed request or a gateway page with no code may have committed: looked up, not refused", async () => {
    rpc.mockResolvedValue({ data: true });
    lookup.mockResolvedValue(found);
    insert.mockResolvedValue({
      error: { message: "TypeError: Failed to fetch", details: "", hint: "", code: "" },
      status: 0,
    });
    await createPaymentSubmission(claim, first);
    insert.mockResolvedValue({ error: { message: "<html>502 Bad Gateway</html>" }, status: 502 });
    await expect(createPaymentSubmission(claim, first)).resolves.toEqual(foundResult);
    expect(lookup).toHaveBeenCalledTimes(2);
  });

  it("a refusal from the database or the API is the refusal, with no look-up: nothing was written", async () => {
    rpc.mockResolvedValue({ data: true });
    // A coded 500 is a rollback (here a statement timeout), not an unknown outcome.
    insert.mockResolvedValue({
      error: { message: "canceling statement due to statement timeout", code: "57014" },
      status: 500,
    });
    await expect(createPaymentSubmission(claim, first)).rejects.toThrow(
      paymentSubmissionErrorMessage({
        message: "canceling statement due to statement timeout",
        code: "57014",
      }),
    );
    // A 4xx with no code.
    insert.mockResolvedValue({ error: { message: "Bad Request" }, status: 400 });
    await expect(createPaymentSubmission(claim, first)).rejects.toThrow(
      PAYMENT_SAVE_FAILED_MESSAGE,
    );
    expect(lookup).not.toHaveBeenCalled();
  });

  it("a second send of the same claim that meets the primary key is read back: recorded once, never twice", async () => {
    rpc.mockResolvedValue({ data: true });
    insert.mockResolvedValue(pkeyTaken);
    lookup.mockResolvedValue(found);
    await expect(createPaymentSubmission(claim, again)).resolves.toEqual(foundResult);
    expect(insert).toHaveBeenCalledTimes(1);
    expect(lookup).toHaveBeenCalledTimes(1);
  });

  it("a taken id is never success on its own: only the player's own claim read back is", async () => {
    rpc.mockResolvedValue({ data: true });
    insert.mockResolvedValue(pkeyTaken);
    lookup.mockResolvedValue(notFound);
    await expect(createPaymentSubmission(claim, again)).rejects.toBeInstanceOf(
      PaymentClaimUnconfirmedError,
    );
    // A row with another id in the answer is not this claim.
    lookup.mockResolvedValue({ data: [{ id: "other" }], error: null });
    await expect(createPaymentSubmission(claim, again)).rejects.toBeInstanceOf(
      PaymentClaimUnconfirmedError,
    );
  });

  it("a refusal of a claim sent before is looked up first: found is recorded, not found is the refusal", async () => {
    rpc.mockImplementation(async (fn: string) =>
      fn === "game_payments_allowed" ? { data: false } : { data: true },
    );
    lookup.mockResolvedValue(found);
    await expect(createPaymentSubmission(claim, again)).resolves.toEqual(foundResult);
    lookup.mockResolvedValue(notFound);
    await expect(createPaymentSubmission(claim, again)).rejects.toThrow(PAYMENTS_BLOCKED_MESSAGE);
    rpc.mockReset();
    rpc.mockResolvedValue({ data: true });
    insert.mockResolvedValue({
      error: { message: TRIGGER_TEXTS.credentialNumber, code: "P0001", details: null, hint: null },
      status: 400,
    });
    await expect(createPaymentSubmission(claim, again)).rejects.toThrow(/transaction ID and note/);
    lookup.mockResolvedValue({ data: null, error: { message: "boom", code: "XX000" } });
    await expect(createPaymentSubmission(claim, again)).rejects.toBeInstanceOf(
      PaymentClaimUnconfirmedError,
    );
  });

  it("a failed request is unknown whatever its code, and so is a connection lost mid-statement", async () => {
    rpc.mockResolvedValue({ data: true });
    lookup.mockResolvedValue(found);
    for (const answer of [
      // A fetch failure postgrest-js passes on with the error's own code (status 0).
      { error: { message: "FetchError: socket hang up", code: "EPIPE" }, status: 0 },
      {
        error: { message: "Database client error. Retrying the connection.", code: "PGRST001" },
        status: 503,
      },
      {
        error: { message: "terminating connection due to administrator command", code: "57P01" },
        status: 503,
      },
      {
        error: { message: "server closed the connection unexpectedly", code: "08006" },
        status: 503,
      },
    ]) {
      lookup.mockClear();
      insert.mockResolvedValue(answer);
      await expect(createPaymentSubmission(claim, first), answer.error.code).resolves.toEqual(
        foundResult,
      );
      expect(lookup, answer.error.code).toHaveBeenCalledTimes(1);
    }
  });

  it("a connection error before any statement ran is a refusal (nothing written)", async () => {
    rpc.mockResolvedValue({ data: true });
    for (const code of ["PGRST000", "PGRST002", "PGRST003"]) {
      insert.mockResolvedValue({ error: { message: "no connection", code }, status: 503 });
      await expect(createPaymentSubmission(claim, first), code).rejects.toThrow();
    }
    expect(lookup).not.toHaveBeenCalled();
  });

  it("an insert call that throws is unknown too: looked up, never a refusal", async () => {
    rpc.mockResolvedValue({ data: true });
    insert.mockRejectedValue(new TypeError("Failed to fetch"));
    lookup.mockResolvedValue(found);
    await expect(createPaymentSubmission(claim, first)).resolves.toEqual(foundResult);
    lookup.mockResolvedValue(notFound);
    await expect(createPaymentSubmission(claim, first)).rejects.toBeInstanceOf(
      PaymentClaimUnconfirmedError,
    );
  });

  it("a found claim comes back as recorded, whatever its status or version: the page decides what to say", async () => {
    rpc.mockResolvedValue({ data: true });
    insert.mockResolvedValue(pkeyTaken);
    const reviewed = { ...row, status: "verified", paid_amount: 51 };
    lookup.mockResolvedValue({ data: [reviewed], error: null });
    await expect(createPaymentSubmission(claim, again)).resolves.toEqual({
      kind: "found",
      claim: reviewed,
    });
  });

  it("a session read that fails (a refresh error) is not 'signed out': not saved for a first send, still unknown for one sent before", async () => {
    // auth-js keeps a failed refresh's error and answers getSession with it at once, with no session.
    getSession.mockResolvedValue({
      data: { session: null },
      error: Object.assign(new Error("Failed to fetch"), { name: "AuthRetryableFetchError" }),
    });
    await expect(createPaymentSubmission(claim, first)).rejects.toThrow(
      PAYMENT_SAVE_FAILED_MESSAGE,
    );
    await expect(createPaymentSubmission(claim, again)).rejects.toBeInstanceOf(
      PaymentClaimUnconfirmedError,
    );
    getSession.mockRejectedValue(new Error("storage unavailable"));
    await expect(createPaymentSubmission(claim, first)).rejects.toThrow(
      PAYMENT_SAVE_FAILED_MESSAGE,
    );
    await expect(createPaymentSubmission(claim, again)).rejects.toBeInstanceOf(
      PaymentClaimUnconfirmedError,
    );
    expect(rpc).not.toHaveBeenCalled();
    expect(insert).not.toHaveBeenCalled();
    // Only no session at all, with no error, is signed out.
    getSession.mockResolvedValue({ data: { session: null }, error: null });
    await expect(createPaymentSubmission(claim, again)).rejects.toThrow("Sign in to submit proof.");
    expect(insert).not.toHaveBeenCalled();
  });

  it("a session read with no answer sends nothing: not saved for a first send, still unknown for one sent before", async () => {
    getSession.mockImplementation(never);
    const firstOut = track(createPaymentSubmission(claim, first));
    const againOut = track(createPaymentSubmission(claim, again));
    await vi.advanceTimersByTimeAsync(PAYMENT_CLAIM_LOOKUP_DEADLINE_MS);
    expect((firstOut.error as Error).message).toBe(PAYMENT_SAVE_FAILED_MESSAGE);
    expect(againOut.error).toBeInstanceOf(PaymentClaimUnconfirmedError);
    expect(rpc).not.toHaveBeenCalled();
    expect(insert).not.toHaveBeenCalled();
  });
});

describe("claimMatchesProof", () => {
  const proof = {
    game_id: "g1",
    host_id: "host",
    payment_method_id: "m1",
    payment_type: "venmo",
    screenshot_path: "me/a.png",
    transaction_reference: "R1",
    paid_amount: 10,
    paid_at: "2026-12-03T12:00:00.000Z",
    notes: null,
  };
  const stored = {
    id: "c1",
    status: "pending" as const,
    payment_method_id: "m1",
    payment_type: "venmo",
    screenshot_path: "me/a.png",
    transaction_reference: "R1",
    // As PostgREST returns them: a numeric, a timestamptz with an offset.
    paid_amount: 10.0,
    paid_at: "2026-12-03T12:00:00+00:00",
    notes: null,
  };

  it("matches the same proof as the database stores it", () => {
    expect(claimMatchesProof(stored, proof)).toBe(true);
    expect(claimMatchesProof({ ...stored, notes: null }, { ...proof, notes: undefined })).toBe(
      true,
    );
  });

  it("tells any changed field apart", () => {
    for (const change of [
      { payment_method_id: "m2" },
      { payment_type: "zelle" },
      { screenshot_path: "me/b.png" },
      { screenshot_path: null },
      { transaction_reference: "R2" },
      { paid_amount: 15 },
      { paid_amount: null },
      { paid_at: "2026-12-04T12:00:00.000Z" },
      { notes: "sent from my phone" },
    ]) {
      expect(claimMatchesProof(stored, { ...proof, ...change }), JSON.stringify(change)).toBe(
        false,
      );
    }
  });
});
