import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * reviewPaymentAction when its conditional update matches no row (another writer changed the claim between the read and
 * the update). It used to re-read, drop the re-read's error, and answer `changed: false` with whatever it found (or the
 * claim as it was before), so the host's screen said "Already up to date." and kept the status it had asked for while
 * the database held another. Now it answers `changed: false` only when the claim holds the asked status; a different
 * status (or no claim) is the "changed since you loaded the page" refusal, and a failed re-read throws fixed words with
 * the failure kept for the error report.
 */

// A server function is its handler for these tests: validate, then run with the given context.
vi.mock("@tanstack/react-start", () => ({
  createServerFn: () => {
    let validate = (d: unknown) => d;
    const b = {
      middleware() {
        return b;
      },
      inputValidator(fn: (d: unknown) => unknown) {
        validate = fn;
        return b;
      },
      handler(fn: (ctx: { data: unknown; context: unknown }) => unknown) {
        return (arg: { data?: unknown; context?: unknown }) =>
          fn({ data: validate(arg?.data), context: arg?.context });
      },
    };
    return b;
  },
}));
vi.mock("@/integrations/supabase/auth-middleware", () => ({ requireSupabaseAuth: {} }));

type Answer = { data: unknown; error: { code?: string; message: string } | null };
const CLAIM = {
  id: "s1",
  status: "pending",
  screenshot_path: null,
  game_id: "g1",
  player_id: "player-1",
  host_id: "host-1",
};
const env = vi.hoisted(() => ({
  // The latest claim read, the conditional update, and the re-read after it.
  existing: null as unknown as Answer,
  update: null as unknown as Answer,
  after: null as unknown as Answer,
  // With no claim yet: the host's insert, and the latest-claim re-read after a failed one.
  insert: null as unknown as Answer,
  raceAfter: null as unknown as Answer,
  // Latest-claim reads in this call.
  latestReads: 0,
  updates: [] as unknown[],
  inserts: [] as unknown[],
  placed: [] as unknown[],
}));

// The service role: the caller hosts g1, the player is on its roster, and both payment gates are open.
vi.mock("@/integrations/supabase/client.server", () => {
  const chain = (answer: () => unknown) => {
    const c: Record<string, unknown> = {};
    for (const m of ["select", "eq", "in"]) c[m] = () => c;
    c.maybeSingle = async () => answer();
    c.then = (resolve: (r: unknown) => unknown) => resolve(answer());
    return c;
  };
  return {
    supabaseAdmin: {
      rpc: async () => ({ data: true, error: null }),
      from: (table: string) =>
        chain(() =>
          table === "hosted_games"
            ? { data: { host_id: "host-1" }, error: null }
            : { data: null, error: null, count: table === "game_participants" ? 1 : 0 },
        ),
    },
  };
});
vi.mock("@/lib/roster-on-payment.server", () => ({
  addPaidPlayerToRoster: async (...args: unknown[]) => {
    env.placed.push(args);
    return { ok: true };
  },
  placedAfterVerify: () => true,
}));

/**
 * The host's own client: the latest-claim read is ordered (the first one answers `existing`, a second one after a
 * failed insert answers `raceAfter`), the re-read by id is not, and the update and insert are marked.
 */
const userClient = {
  rpc: async () => ({ data: true, error: null }),
  from: () => {
    let op: "read" | "update" | "insert" = "read";
    let ordered = false;
    const c: Record<string, unknown> = {};
    for (const m of ["select", "eq", "limit"]) c[m] = () => c;
    c.order = () => ((ordered = true), c);
    c.update = (patch: unknown) => {
      op = "update";
      env.updates.push(patch);
      return c;
    };
    c.insert = (row: unknown) => {
      op = "insert";
      env.inserts.push(row);
      return c;
    };
    c.single = async () => env.insert;
    c.maybeSingle = async () => {
      if (op === "update") return env.update;
      if (!ordered) return env.after;
      env.latestReads += 1;
      return env.latestReads === 1 ? env.existing : env.raceAfter;
    };
    return c;
  },
};

const { reviewPaymentAction } = await import("@/lib/payments.functions");
const { failureBehind } = await import("@/lib/error-report");
const { PAYMENT_SAVE_FAILED_MESSAGE } = await import("@/lib/payments-policy");

const review = (next: "verified" | "rejected" = "verified", expectedFrom = "pending") => {
  env.latestReads = 0;
  return reviewPaymentAction({
    data: { gameId: "g1", playerId: "player-1", next, expectedFrom },
    context: { userId: "host-1", supabase: userClient },
  } as never);
};

beforeEach(() => {
  env.existing = { data: CLAIM, error: null };
  // The update matched no row: another writer got there first.
  env.update = { data: null, error: null };
  env.after = { data: CLAIM, error: null };
  env.insert = { data: null, error: null };
  env.raceAfter = { data: null, error: null };
  env.updates.length = 0;
  env.inserts.length = 0;
  env.placed.length = 0;
});

describe("reviewPaymentAction when its update matched no row", () => {
  it("answers changed: false, with the claim as the database holds it, only when it already holds the asked status", async () => {
    env.after = { data: { ...CLAIM, status: "verified" }, error: null };
    await expect(review("verified")).resolves.toEqual({
      ok: true,
      changed: false,
      submission: { ...CLAIM, status: "verified" },
    });
    expect(env.updates).toHaveLength(1);
    // Nothing was verified by this call, so nobody is placed.
    expect(env.placed).toEqual([]);
  });

  it("refuses when the claim now holds another status, instead of 'already up to date'", async () => {
    env.after = { data: { ...CLAIM, status: "rejected" }, error: null };
    await expect(review("verified")).rejects.toThrow(
      "Payment status changed since you loaded the page. Please refresh.",
    );
    env.after = { data: { ...CLAIM, status: "pending" }, error: null };
    await expect(review("rejected")).rejects.toThrow(
      "Payment status changed since you loaded the page. Please refresh.",
    );
    expect(env.placed).toEqual([]);
  });

  it("refuses when the claim is gone, instead of answering with the claim as it was", async () => {
    env.after = { data: null, error: null };
    await expect(review("verified")).rejects.toThrow(
      "Payment status changed since you loaded the page. Please refresh.",
    );
  });

  it("throws fixed words when the re-read fails, keeping the failure for the report", async () => {
    const failure = { code: "57014", message: 'canceling statement due to "statement_timeout"' };
    env.after = { data: null, error: failure };
    const err = await review("verified").then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe(PAYMENT_SAVE_FAILED_MESSAGE);
    expect((err as Error).message).not.toContain("statement");
    expect(failureBehind(err)).toBe(failure);
  });

  it("still answers changed: true, and places the player, when the update did land", async () => {
    env.update = { data: { ...CLAIM, status: "verified" }, error: null };
    await expect(review("verified")).resolves.toEqual({
      ok: true,
      changed: true,
      placed: true,
      submission: { ...CLAIM, status: "verified" },
    });
    expect(env.placed).toEqual([["g1", "player-1"]]);
  });
});

/**
 * "Mark paid" with no claim yet, when the insert fails because another write made a claim first. It used to answer
 * `changed: false` for any claim it then found, so the host was told "Already marked as paid." while the player's own
 * claim waited, still pending. Now only a verified claim is a no-op.
 */
describe("reviewPaymentAction when its mark-paid insert lost a race", () => {
  const RACE = {
    code: "23505",
    message: 'duplicate key value violates unique constraint "one_open_claim"',
  };
  const markPaid = () => review("verified", "none");
  beforeEach(() => {
    env.existing = { data: null, error: null };
    env.insert = { data: null, error: RACE };
  });

  it("answers changed: false only when the claim there is verified", async () => {
    env.raceAfter = { data: { ...CLAIM, status: "verified" }, error: null };
    await expect(markPaid()).resolves.toEqual({
      ok: true,
      changed: false,
      submission: { ...CLAIM, status: "verified" },
    });
    expect(env.inserts).toHaveLength(1);
    expect(env.placed).toEqual([]);
  });

  it("refuses when the claim there holds another status, instead of 'already marked as paid'", async () => {
    env.raceAfter = { data: { ...CLAIM, status: "pending" }, error: null };
    await expect(markPaid()).rejects.toThrow(
      "Payment status changed since you loaded the page. Please refresh.",
    );
    expect(env.placed).toEqual([]);
  });

  it("throws the insert's error when the re-read fails or finds no claim", async () => {
    env.raceAfter = { data: null, error: { code: "57014", message: "statement timeout" } };
    await expect(markPaid()).rejects.toThrow(RACE.message);
    env.raceAfter = { data: null, error: null };
    await expect(markPaid()).rejects.toThrow(RACE.message);
    expect(env.placed).toEqual([]);
  });

  it("answers changed: true, and places the player, when the insert lands", async () => {
    env.insert = { data: { ...CLAIM, status: "verified" }, error: null };
    await expect(markPaid()).resolves.toEqual({
      ok: true,
      changed: true,
      placed: true,
      submission: { ...CLAIM, status: "verified" },
    });
    expect(env.placed).toEqual([["g1", "player-1"]]);
  });
});

/**
 * The host taps a claim: the call names it, and the server reviews only that claim. It used to review the player's
 * newest claim for the game, whichever claim was tapped, so with two claims out a tap on the older one changed the newer
 * one and the player was told about it.
 */
describe("reviewPaymentAction with the claim the host saw", () => {
  const CHANGED = "Payment status changed since you loaded the page. Please refresh.";
  const reviewClaim = (expectedId: string, next: "verified" | "rejected" = "verified") => {
    env.latestReads = 0;
    return reviewPaymentAction({
      data: { gameId: "g1", playerId: "player-1", next, expectedFrom: "pending", expectedId },
      context: { userId: "host-1", supabase: userClient },
    } as never);
  };
  beforeEach(() => {
    // Were the review to go ahead, its update would land.
    env.update = { data: { ...CLAIM, status: "verified" }, error: null };
  });

  it("refuses when the newest claim is a different one: nothing written, nobody placed or told", async () => {
    env.existing = { data: { ...CLAIM, id: "s2" }, error: null };
    await expect(reviewClaim("s1")).rejects.toThrow(CHANGED);
    await expect(reviewClaim("s1", "rejected")).rejects.toThrow(CHANGED);
    expect(env.updates).toEqual([]);
    expect(env.inserts).toEqual([]);
    expect(env.placed).toEqual([]);
  });

  it("refuses, instead of 'already up to date', when a different newest claim already holds the asked status", async () => {
    env.existing = { data: { ...CLAIM, id: "s2", status: "verified" }, error: null };
    await expect(reviewClaim("s1")).rejects.toThrow(CHANGED);
    expect(env.updates).toEqual([]);
  });

  it("refuses when the claim is gone, instead of marking a new one paid", async () => {
    env.existing = { data: null, error: null };
    await expect(reviewClaim("s1")).rejects.toThrow(CHANGED);
    expect(env.inserts).toEqual([]);
    expect(env.placed).toEqual([]);
  });

  it("reviews the claim when it is the newest one", async () => {
    await expect(reviewClaim("s1")).resolves.toEqual({
      ok: true,
      changed: true,
      placed: true,
      submission: { ...CLAIM, status: "verified" },
    });
    expect(env.updates).toHaveLength(1);
    expect(env.placed).toEqual([["g1", "player-1"]]);
  });
});
