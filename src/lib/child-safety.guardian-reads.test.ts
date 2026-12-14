/**
 * The Parent Center's reads for one linked child: getChildFootprint (the Videos, Games and Chats counts) and
 * getChildConsentTrail (the approval history).
 *
 * A failed read is not an answer. Both dropped is_guardian_of's error, so a failed check threw the same "Not authorized
 * for this child account." as a real no; the footprint dropped each count's error and answered 0, and the trail threw
 * the database's own text. Each now throws fixed words with the failure behind it (errorInsteadOf). Only an explicit
 * true grants, and a refusal never reads a row. These run the real server functions with the database faked. A server
 * function is its handler here.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { failureBehind } from "@/lib/error-report";

const USER = "44444444-4444-4444-8444-444444444444";
const CHILD = "77777777-7777-4777-8777-777777777777";

type Read = { data: unknown; error: unknown; status?: number };
type Count = { count: unknown; error: unknown; status: number };

const h = vi.hoisted(() => ({
  /** is_guardian_of's answer. */
  guardian: { data: true, error: null } as { data: unknown; error: unknown },
  /** Each count's answer, by table (and "+hidden" for the hidden-reels filter). */
  counts: {} as Record<string, { count: unknown; error: unknown; status: number }>,
  /** The consent trail read's answer. */
  trail: { data: [], error: null } as Read,
  /** The reads made after the guardian check. */
  asked: [] as string[],
}));

/** A HEAD count read on the service-role client that answers its table's count once awaited. */
function countQuery(table: string) {
  let name = table;
  const q: Record<string, unknown> = {};
  q.select = () => q;
  q.eq = () => q;
  q.not = () => {
    name = `${table}+hidden`;
    return q;
  };
  q.then = (resolve: (r: Count) => unknown, reject: (e: unknown) => unknown) =>
    Promise.resolve()
      .then(() => {
        h.asked.push(name);
        return h.counts[name] ?? { count: 0, error: null, status: 200 };
      })
      .then(resolve, reject);
  return q;
}

/** The signed-in guardian's read of parental_consent_events. */
function trailQuery(table: string) {
  if (table !== "parental_consent_events") throw new Error(`unexpected read of ${table}`);
  const q: Record<string, unknown> = {};
  q.select = () => q;
  q.eq = () => q;
  q.order = () => q;
  q.limit = () => q;
  q.then = (resolve: (r: Read) => unknown, reject: (e: unknown) => unknown) =>
    Promise.resolve()
      .then(() => {
        h.asked.push(table);
        return h.trail;
      })
      .then(resolve, reject);
  return q;
}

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
        return async (arg: { data: unknown; context: unknown }) =>
          fn({ data: validate(arg.data), context: arg.context });
      },
    };
    return b;
  },
}));
vi.mock("@/integrations/supabase/auth-middleware", () => ({ requireSupabaseAuth: {} }));
vi.mock("@/integrations/supabase/client.server", () => ({
  supabaseAdmin: {
    from: (table: string) => countQuery(table),
    rpc: async (fn: string) => {
      throw new Error(`unexpected admin call of ${fn}`);
    },
  },
}));

const fns = await import("./child-safety.functions");

type Run = (arg: { data: unknown; context: unknown }) => Promise<unknown>;

/** Runs a server function as the signed-in guardian USER, for CHILD. */
function run(fn: unknown) {
  const rpc = vi.fn(async (name: string, _args?: Record<string, unknown>) => {
    if (name === "is_guardian_of") return h.guardian;
    throw new Error(`unexpected call of ${name}`);
  });
  const result = (fn as Run)({
    data: { childUserId: CHILD },
    context: { userId: USER, supabase: { rpc, from: trailQuery } },
  });
  return { rpc, result };
}

async function rejection(p: Promise<unknown>): Promise<Error> {
  try {
    await p;
  } catch (e) {
    return e as Error;
  }
  throw new Error("expected a rejection");
}

/** What postgrest-js answers for a failed call: it does not throw. */
const timeout = () => ({ code: "57014", message: "canceling statement due to statement timeout" });

const NOT_GUARDIAN = "Not authorized for this child account.";
const GUARDIAN_CHECK_FAILED = "Couldn't check your link to this child. Please try again.";
const FOOTPRINT_FAILED = "Couldn't load this child's activity. Please try again.";
const TRAIL_FAILED = "Couldn't load the approval history. Please try again.";

const COUNTS = {
  reels: "highlight_reels",
  hiddenReels: "highlight_reels+hidden",
  games: "game_participants",
  conversations: "conversation_participants",
  availabilities: "player_availabilities",
};

const READS = [
  { name: "getChildFootprint", fn: fns.getChildFootprint as unknown },
  { name: "getChildConsentTrail", fn: fns.getChildConsentTrail as unknown },
] as const;

beforeEach(() => {
  h.guardian = { data: true, error: null };
  h.counts = {};
  h.trail = { data: [], error: null };
  h.asked.length = 0;
});

describe.each(READS)("$name: the guardian check", ({ fn }) => {
  it("asks is_guardian_of about the signed-in guardian and this child", async () => {
    const { rpc, result } = run(fn);
    await result;
    expect(rpc).toHaveBeenCalledWith("is_guardian_of", { _parent: USER, _child: CHILD });
  });

  it("throws a failure, not the refusal, when is_guardian_of fails, and reads nothing", async () => {
    const rpcError = timeout();
    h.guardian = { data: null, error: rpcError };
    const err = await rejection(run(fn).result);
    expect(err.message).toBe(GUARDIAN_CHECK_FAILED);
    expect(err.message).not.toBe(NOT_GUARDIAN);
    expect(err.message).not.toContain("canceling statement");
    // The reporter records the check's failure, not the sentence.
    expect(failureBehind(err)).toBe(rpcError);
    expect(h.asked).toEqual([]);
  });

  it("throws on an error even when data says true: an error never grants", async () => {
    h.guardian = { data: true, error: timeout() };
    const err = await rejection(run(fn).result);
    expect(err.message).toBe(GUARDIAN_CHECK_FAILED);
    expect(h.asked).toEqual([]);
  });

  it.each([false, null, undefined, "true", 1])(
    "refuses with exactly the guardian check's sentence when is_guardian_of answers %j, and reads nothing",
    async (answer) => {
      h.guardian = { data: answer, error: null };
      const err = await rejection(run(fn).result);
      expect(err.message).toBe(NOT_GUARDIAN);
      // A refusal is an answer: nothing behind it for the reporter.
      expect(failureBehind(err)).toBe(err);
      expect(h.asked).toEqual([]);
    },
  );
});

describe("getChildFootprint", () => {
  it("answers with each count for the child's guardian, 0 included", async () => {
    h.counts[COUNTS.reels] = { count: 4, error: null, status: 200 };
    h.counts[COUNTS.hiddenReels] = { count: 1, error: null, status: 200 };
    h.counts[COUNTS.games] = { count: 2, error: null, status: 200 };
    h.counts[COUNTS.conversations] = { count: 3, error: null, status: 200 };
    h.counts[COUNTS.availabilities] = { count: 0, error: null, status: 200 };
    await expect(run(fns.getChildFootprint).result).resolves.toEqual({
      reels: 4,
      hiddenReels: 1,
      games: 2,
      conversations: 3,
      availabilities: 0,
    });
    expect([...h.asked].sort()).toEqual(Object.values(COUNTS).sort());
  });

  it.each(Object.entries(COUNTS))(
    "throws fixed words, not 0, with the failure behind them when the %s count fails",
    async (_label, table) => {
      const countError = timeout();
      h.counts[table] = { count: null, error: countError, status: 500 };
      const err = await rejection(run(fns.getChildFootprint).result);
      expect(err.message).toBe(FOOTPRINT_FAILED);
      expect(err.message).not.toContain("canceling statement");
      expect(failureBehind(err)).toBe(countError);
    },
  );

  it.each(Object.entries(COUNTS))(
    "throws fixed words, not 0, when the %s count answers no count and no error",
    async (_label, table) => {
      // postgrest-js answers a HEAD read's 404 with { error: null, count: null, status: 204 }.
      h.counts[table] = { count: null, error: null, status: 204 };
      const err = await rejection(run(fns.getChildFootprint).result);
      expect(err.message).toBe(FOOTPRINT_FAILED);
      expect(failureBehind(err)).toEqual({ status: 204 });
    },
  );

  it.each(Object.entries(COUNTS))(
    "throws on an error even when the %s count has a number: an error is never a count",
    async (_label, table) => {
      const countError = timeout();
      h.counts[table] = { count: 3, error: countError, status: 500 };
      const err = await rejection(run(fns.getChildFootprint).result);
      expect(err.message).toBe(FOOTPRINT_FAILED);
      expect(err.message).not.toContain("canceling statement");
      expect(failureBehind(err)).toBe(countError);
    },
  );
});

describe("getChildConsentTrail", () => {
  it("answers with the trail for the child's guardian", async () => {
    h.trail = {
      data: [
        {
          id: "e1",
          action: "consent_approved",
          from_status: "pending",
          to_status: "approved",
          method: "email_confirmation",
          created_at: "2026-12-01T00:00:00Z",
        },
      ],
      error: null,
    };
    await expect(run(fns.getChildConsentTrail).result).resolves.toEqual([
      {
        id: "e1",
        action: "consent_approved",
        fromStatus: "pending",
        toStatus: "approved",
        method: "email_confirmation",
        createdAt: "2026-12-01T00:00:00Z",
      },
    ]);
    expect(h.asked).toEqual(["parental_consent_events"]);
  });

  it("answers with an empty trail when there is none", async () => {
    await expect(run(fns.getChildConsentTrail).result).resolves.toEqual([]);
  });

  it("throws fixed words, not an empty trail or database text, with the failure behind them when the read fails", async () => {
    const readError = timeout();
    h.trail = { data: null, error: readError };
    const err = await rejection(run(fns.getChildConsentTrail).result);
    expect(err.message).toBe(TRAIL_FAILED);
    expect(err.message).not.toContain("canceling statement");
    expect(failureBehind(err)).toBe(readError);
  });

  it("throws fixed words, not an empty trail, when the read answers no rows and no error (a 404 answers 204)", async () => {
    h.trail = { data: null, error: null, status: 204 };
    const err = await rejection(run(fns.getChildConsentTrail).result);
    expect(err.message).toBe(TRAIL_FAILED);
    expect(failureBehind(err)).toEqual({ status: 204 });
  });
});
