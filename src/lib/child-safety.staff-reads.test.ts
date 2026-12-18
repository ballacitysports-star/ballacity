/**
 * The staff child-safety reads (/admin/child-safety and the superadmin Youth tab): childSafetyOverview,
 * adminFamilyOverview and resolveParentRequest's moderator check, and the queue writes (resolveAgeReview,
 * resolveParentRequest).
 *
 * A failed read is not an answer. assertModerator used to drop is_moderator's error, so a failed role read threw the
 * same "Not authorized." as a real no; the overviews dropped every table read's error, so a failed read showed empty
 * queues, "No guardian links yet." and "Consent: not required". Each now throws a fixed sentence with the failure
 * behind it (errorInsteadOf). Only an explicit true grants, and a refusal never reads a row. A queue write that failed
 * throws fixed words with the failure behind it, never database text, and an update that changed no row is refused,
 * never answered ok. These run the real server functions with the database faked. A server function is its handler
 * here.
 *
 * The age group, consent and invite stats were tallied from one read of every row, which PostgREST cuts at its max-rows
 * (1000 by default), so past that they undercounted with nothing to say so. Each is now a HEAD count per value; a failed
 * count, or one that comes back with no number, fails the overview, never a 0.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { failureBehind } from "@/lib/error-report";
import { DEFAULT_AGE_POLICY } from "@/lib/child-policy";
import { isChildSafetyRefusal } from "@/lib/child-safety-refusal";

const USER = "44444444-4444-4444-8444-444444444444";
const REQUEST = "55555555-5555-4555-8555-555555555555";

type Read = { data: unknown; error: unknown; status?: number };
type Row = Record<string, unknown>;

const h = vi.hoisted(() => ({
  /** Each read's answer, by `table(columns)`; a read with none answers no rows. */
  reads: {} as Record<string, Read>,
  /** The rows a HEAD count counts, by table. */
  rows: {} as Record<string, Row[]>,
  /**
   * HEAD counts that fail, by `table#column=value` (`table#column=rest` for countByValue's other values): an error, or
   * "missing" for no count and no error, as postgrest-js answers a HEAD 404.
   */
  countFails: {} as Record<string, unknown>,
  /** The service-role reads made, by `table(columns)` or `table#column=value`. */
  adminAsked: [] as string[],
  /** The service-role writes made. */
  updates: [] as Record<string, unknown>[],
}));

/** countByValue's `or` for the other values: `col.is.null,col.not.in.(a,b)`. */
function restFilter(expr: string): { column: string; test: (r: Row) => boolean } {
  const m = /^(\w+)\.is\.null,\1\.not\.in\.\(([^)]*)\)$/.exec(expr);
  if (!m) throw new Error(`unexpected or filter ${expr}`);
  const values = m[2].split(",");
  return { column: m[1], test: (r) => r[m[1]] == null || !values.includes(String(r[m[1]])) };
}

/**
 * A PostgREST query that answers its `table(columns)` read once awaited, whatever filters it was given; a HEAD count
 * counts the rows of h.rows that its eq and or filters match.
 */
function query(table: string, asked: string[]) {
  let columns = "";
  let head = false;
  let counted = "";
  const filters: ((r: Row) => boolean)[] = [];
  const answer = () => {
    if (head) {
      const name = `${table}#${counted}`;
      asked.push(name);
      const fail = h.countFails[name];
      if (fail === "missing") return { data: null, count: null, error: null, status: 204 };
      if (fail) return { data: null, count: null, error: fail, status: 500 };
      const n = (h.rows[table] ?? []).filter((r) => filters.every((f) => f(r))).length;
      return { data: null, count: n, error: null, status: 200 };
    }
    const name = `${table}(${columns})`;
    asked.push(name);
    return h.reads[name] ?? { data: table === "app_settings" ? null : [], error: null };
  };
  const q: Record<string, unknown> = {};
  q.select = (c: string, opts?: { head?: boolean }) => {
    columns = c;
    head = opts?.head === true;
    return q;
  };
  q.eq = (c: string, v: unknown) => {
    counted = `${c}=${String(v)}`;
    filters.push((r) => r[c] === v);
    return q;
  };
  q.or = (expr: string) => {
    const rest = restFilter(expr);
    counted = `${rest.column}=rest`;
    filters.push(rest.test);
    return q;
  };
  q.in = () => q;
  q.order = () => q;
  q.limit = () => q;
  q.update = (values: Record<string, unknown>) => {
    h.updates.push(values);
    columns = "update";
    return q;
  };
  q.maybeSingle = async () => answer();
  q.then = (resolve: (r: unknown) => unknown, reject: (e: unknown) => unknown) =>
    Promise.resolve().then(answer).then(resolve, reject);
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
    from: (table: string) => query(table, h.adminAsked),
    rpc: async (fn: string) => {
      throw new Error(`unexpected admin call of ${fn}`);
    },
  },
}));

const fns = await import("./child-safety.functions");

type Run = (arg: { data: unknown; context: unknown }) => Promise<unknown>;

/**
 * Runs a server function as the signed-in USER, whose is_moderator call answers `moderator`; `rpcs` answers other
 * calls by name.
 */
function run(fn: unknown, moderator: Read, data?: unknown, rpcs: Record<string, Read> = {}) {
  const ownAsked: string[] = [];
  const rpc = vi.fn(async (name: string, _args?: Record<string, unknown>) => {
    if (name === "is_moderator") return moderator;
    if (name === "my_child_context") return { data: [{ cohort: "adult" }], error: null };
    if (rpcs[name]) return rpcs[name];
    throw new Error(`unexpected call of ${name}`);
  });
  const result = (fn as Run)({
    data,
    context: { userId: USER, supabase: { rpc, from: (t: string) => query(t, ownAsked) } },
  });
  return { rpc, ownAsked, result };
}

async function rejection(p: Promise<unknown>): Promise<Error> {
  try {
    await p;
  } catch (e) {
    return e as Error;
  }
  throw new Error("expected a rejection");
}

const YES: Read = { data: true, error: null };
/** What postgrest-js answers for a failed call: it does not throw. */
const timeout = () => ({ code: "57014", message: "canceling statement due to statement timeout" });
const failed = (error = timeout()): Read => ({ data: null, error });

const MODERATOR_CHECK_FAILED = "Couldn't check your access right now. Please try again.";
const AGE_REVIEW_FAILED = "Couldn't save the age review. Please try again.";
const REQUEST_FAILED = "Couldn't update the request. Please try again.";
const REQUEST_GONE = "That request no longer exists.";
/** resolveParentRequest's update, which answers the ids of the rows it changed. */
const REQUEST_WRITE = "parent_requests(id)";
const QUEUES_FAILED = "Couldn't load the child-safety queues. Please try again.";
const FAMILY_FAILED = "Couldn't load the family links. Please try again.";

const OVERVIEW_READS = {
  ageReviews: "profiles(id, display_name, age_cohort)",
  requests: "parent_requests(id, kind, status, child_user_id, created_at, details)",
};
const POLICY_READ = "app_settings(value)";
/** The HEAD counts behind the overview's age group and consent stats. */
const OVERVIEW_COUNTS = [
  "profiles#age_cohort=child_under_13",
  "profiles#age_cohort=teen_13_15",
  "profiles#age_cohort=teen_16_17",
  "profiles#age_cohort=adult",
  "profiles#age_cohort=rest",
  "parental_consents#status=required",
  "parental_consents#status=pending",
  "parental_consents#status=approved",
  "parental_consents#status=revoked",
  "parental_consents#status=expired",
];
const FAMILY_READS = {
  links:
    "guardian_links(id, parent_user_id, child_user_id, relationship, status, verified_at, created_at)",
  people: "profiles(id, display_name, age_cohort)",
  consents: "parental_consents(child_user_id, status)",
};

const GUARDED = [
  { name: "childSafetyOverview", fn: fns.childSafetyOverview as unknown, data: undefined },
  { name: "adminFamilyOverview", fn: fns.adminFamilyOverview as unknown, data: undefined },
  {
    name: "resolveParentRequest",
    fn: fns.resolveParentRequest as unknown,
    data: { id: REQUEST, status: "completed" },
  },
] as const;

/** The HEAD counts behind the family invitations stat. */
const INVITE_COUNTS = [
  "minor_invites#status=pending",
  "minor_invites#status=redeemed",
  "minor_invites#status=revoked",
  "minor_invites#status=rest",
];

/** `n` rows with `column` set to `value`. */
const many = (n: number, column: string, value: unknown): Row[] =>
  Array.from({ length: n }, () => ({ [column]: value }));

beforeEach(() => {
  h.reads = {};
  h.rows = {};
  h.countFails = {};
  h.adminAsked.length = 0;
  h.updates.length = 0;
});

describe.each(GUARDED)("$name: the moderator check", ({ fn, data }) => {
  it("throws a failure, not the refusal, when is_moderator fails, and reads nothing", async () => {
    const rpcError = timeout();
    const { rpc, result } = run(fn, { data: null, error: rpcError }, data);
    const err = await rejection(result);
    expect(err.message).toBe(MODERATOR_CHECK_FAILED);
    expect(err.message).not.toBe("Not authorized.");
    expect(err.message).not.toContain("canceling statement");
    expect(isChildSafetyRefusal(err)).toBe(false);
    // The reporter records the read's failure, not the sentence.
    expect(failureBehind(err)).toBe(rpcError);
    expect(rpc).toHaveBeenCalledWith("is_moderator", { _user_id: USER });
    expect(h.adminAsked).toEqual([]);
    expect(h.updates).toEqual([]);
  });

  it("throws on an error even when data says true: an error never grants", async () => {
    const { result } = run(fn, { data: true, error: timeout() }, data);
    const err = await rejection(result);
    expect(err.message).toBe(MODERATOR_CHECK_FAILED);
    expect(h.adminAsked).toEqual([]);
    expect(h.updates).toEqual([]);
  });

  it.each([false, null, undefined, "true", 1])(
    "refuses with exactly 'Not authorized.' when is_moderator answers %j, and reads nothing",
    async (answer) => {
      const { result } = run(fn, { data: answer, error: null }, data);
      const err = await rejection(result);
      expect(err.message).toBe("Not authorized.");
      expect(isChildSafetyRefusal(err)).toBe(true);
      // A refusal is an answer: nothing behind it for the reporter.
      expect(failureBehind(err)).toBe(err);
      expect(h.adminAsked).toEqual([]);
      expect(h.updates).toEqual([]);
    },
  );
});

describe("resolveParentRequest", () => {
  const input = { id: REQUEST, status: "completed" };

  it("updates the request for a moderator", async () => {
    h.reads[REQUEST_WRITE] = { data: [{ id: REQUEST }], error: null };
    const { result } = run(fns.resolveParentRequest, YES, { id: REQUEST, status: "completed" });
    await expect(result).resolves.toEqual({ ok: true });
    expect(h.updates).toHaveLength(1);
    expect(h.updates[0]).toMatchObject({ status: "completed", handled_by: USER });
    expect(h.adminAsked).toEqual([REQUEST_WRITE]);
  });

  it("refuses, and never answers ok, when the update changed no row", async () => {
    h.reads[REQUEST_WRITE] = { data: [], error: null };
    const err = await rejection(run(fns.resolveParentRequest, YES, input).result);
    expect(err.message).toBe(REQUEST_GONE);
    // A refusal is an answer: nothing behind it for the reporter.
    expect(failureBehind(err)).toBe(err);
    expect(h.updates).toHaveLength(1);
  });

  it("throws fixed words with the failure behind them, never database text, when the update fails", async () => {
    const writeError = timeout();
    h.reads[REQUEST_WRITE] = failed(writeError);
    const err = await rejection(run(fns.resolveParentRequest, YES, input).result);
    expect(err.message).toBe(REQUEST_FAILED);
    expect(err.message).not.toContain("canceling statement");
    expect(isChildSafetyRefusal(err)).toBe(false);
    expect(failureBehind(err)).toBe(writeError);
  });

  it("throws the same fixed words, not ok and not 'no longer exists', when the update answers nothing", async () => {
    h.reads[REQUEST_WRITE] = { data: null, error: null, status: 204 };
    const err = await rejection(run(fns.resolveParentRequest, YES, input).result);
    expect(err.message).toBe(REQUEST_FAILED);
    expect(failureBehind(err)).toEqual({ status: 204 });
  });
});

describe("resolveAgeReview", () => {
  const USER_UNDER_REVIEW = "66666666-6666-4666-8666-666666666666";
  const input = { userId: USER_UNDER_REVIEW, approve: true };
  const OK: Read = { data: null, error: null };

  it.each([true, false])(
    "clears the review through clear_age_review (approve: %s)",
    async (approve) => {
      const { rpc, result } = run(
        fns.resolveAgeReview,
        YES,
        { userId: USER_UNDER_REVIEW, approve },
        { clear_age_review: OK },
      );
      await expect(result).resolves.toEqual({ ok: true });
      expect(rpc).toHaveBeenCalledWith("clear_age_review", {
        _user: USER_UNDER_REVIEW,
        _approve: approve,
      });
    },
  );

  it("refuses with exactly 'Not authorized.' when clear_age_review raises NOT_AUTHORIZED", async () => {
    const refusal = { code: "P0001", message: "NOT_AUTHORIZED" };
    const { result } = run(fns.resolveAgeReview, YES, input, {
      clear_age_review: { data: null, error: refusal },
    });
    const err = await rejection(result);
    expect(err.message).toBe("Not authorized.");
    expect(isChildSafetyRefusal(err)).toBe(true);
    expect(failureBehind(err)).toBe(err);
  });

  it("throws fixed words with the failure behind them, never database text, when clear_age_review fails", async () => {
    const rpcError = timeout();
    const { result } = run(fns.resolveAgeReview, YES, input, {
      clear_age_review: { data: null, error: rpcError },
    });
    const err = await rejection(result);
    expect(err.message).toBe(AGE_REVIEW_FAILED);
    expect(err.message).not.toContain("canceling statement");
    expect(isChildSafetyRefusal(err)).toBe(false);
    expect(failureBehind(err)).toBe(rpcError);
  });
});

describe("childSafetyOverview", () => {
  it("answers with the tallies, the queues and the stored policy for a moderator", async () => {
    h.rows.profiles = [
      { age_cohort: "adult" },
      { age_cohort: "teen_13_15" },
      { age_cohort: "adult" },
    ];
    h.rows.parental_consents = [{ status: "pending" }];
    h.reads[OVERVIEW_READS.ageReviews] = {
      data: [{ id: "u1", display_name: "Sam", age_cohort: "teen_13_15" }],
      error: null,
    };
    h.reads[OVERVIEW_READS.requests] = {
      data: [
        {
          id: "r1",
          kind: "data_export",
          status: "open",
          child_user_id: "c1",
          created_at: "2026-12-01T00:00:00Z",
          details: null,
        },
      ],
      error: null,
    };
    h.reads[POLICY_READ] = {
      data: { value: { adult_age: 19 } },
      error: null,
    };
    const { result, ownAsked } = run(fns.childSafetyOverview, YES);
    const overview = (await result) as Record<string, unknown>;
    expect(overview.cohortCounts).toEqual({ adult: 2, teen_13_15: 1 });
    expect(overview.consentCounts).toEqual({ pending: 1 });
    expect(overview.ageReviews).toEqual([
      { userId: "u1", displayName: "Sam", cohort: "teen_13_15" },
    ]);
    expect(overview.openRequests).toEqual([
      {
        id: "r1",
        kind: "data_export",
        status: "open",
        childUserId: "c1",
        createdAt: "2026-12-01T00:00:00Z",
        details: null,
      },
    ]);
    expect((overview.policy as { adultAge: number }).adultAge).toBe(19);
    expect(ownAsked).toEqual([POLICY_READ]);
  });

  it("counts past PostgREST's 1000-row cap: a HEAD count per value, never a read of every row", async () => {
    h.rows.profiles = [
      ...many(1500, "age_cohort", "adult"),
      ...many(700, "age_cohort", "teen_13_15"),
      ...many(1200, "age_cohort", "child_under_13"),
      ...many(2, "age_cohort", "unknown"),
      // Not one of the cohorts: counted as unknown, as parseCohort reads it.
      ...many(1, "age_cohort", "toddler"),
    ];
    h.rows.parental_consents = [
      ...many(1100, "status", "approved"),
      ...many(1300, "status", "pending"),
      ...many(4, "status", "expired"),
    ];
    const { result } = run(fns.childSafetyOverview, YES);
    const overview = (await result) as Record<string, unknown>;
    expect(overview.cohortCounts).toEqual({
      adult: 1500,
      teen_13_15: 700,
      child_under_13: 1200,
      unknown: 3,
    });
    expect(overview.consentCounts).toEqual({ approved: 1100, pending: 1300, expired: 4 });
    expect([...h.adminAsked].sort()).toEqual(
      [...OVERVIEW_COUNTS, OVERVIEW_READS.ageReviews, OVERVIEW_READS.requests].sort(),
    );
  });

  it.each(OVERVIEW_COUNTS)(
    "throws a failure, not a 0, when the %s count fails",
    async (counted) => {
      const countError = { message: "" };
      h.countFails[counted] = countError;
      const { result } = run(fns.childSafetyOverview, YES);
      const err = await rejection(result);
      expect(err.message).toBe(QUEUES_FAILED);
      expect(isChildSafetyRefusal(err)).toBe(false);
      expect(failureBehind(err)).toBe(countError);
    },
  );

  it.each(OVERVIEW_COUNTS)(
    "throws a failure, not a 0, when the %s count comes back with no number",
    async (counted) => {
      h.countFails[counted] = "missing";
      const { result } = run(fns.childSafetyOverview, YES);
      const err = await rejection(result);
      expect(err.message).toBe(QUEUES_FAILED);
      expect(isChildSafetyRefusal(err)).toBe(false);
      expect(failureBehind(err)).toEqual({ table: counted.split("#")[0], status: 204 });
    },
  );

  it("answers with the built-in policy only when no policy is stored", async () => {
    const { result } = run(fns.childSafetyOverview, YES);
    const overview = (await result) as Record<string, unknown>;
    expect(overview.policy).toEqual(DEFAULT_AGE_POLICY);
    expect(overview.ageReviews).toEqual([]);
    expect(overview.openRequests).toEqual([]);
  });

  it.each([...Object.entries(OVERVIEW_READS), ["policy", POLICY_READ]])(
    "throws a failure, not empty queues or the built-in policy, when the %s read fails",
    async (_label, read) => {
      const readError = timeout();
      h.reads[read] = failed(readError);
      const { result } = run(fns.childSafetyOverview, YES);
      const err = await rejection(result);
      expect(err.message).toBe(QUEUES_FAILED);
      expect(err.message).not.toContain("canceling statement");
      expect(isChildSafetyRefusal(err)).toBe(false);
      expect(failureBehind(err)).toBe(readError);
    },
  );
});

describe("adminFamilyOverview", () => {
  const link = {
    id: "l1",
    parent_user_id: "p1",
    child_user_id: "c1",
    relationship: "parent",
    status: "active",
    verified_at: "2026-12-01T00:00:00Z",
    created_at: "2026-12-01T00:00:00Z",
  };
  beforeEach(() => {
    h.reads[FAMILY_READS.links] = { data: [link], error: null };
  });

  it("answers with each family, its names, cohort and consent for a moderator", async () => {
    h.rows.minor_invites = [{ status: "pending" }];
    h.reads[FAMILY_READS.people] = {
      data: [
        { id: "p1", display_name: "Pat", age_cohort: "adult" },
        { id: "c1", display_name: "Sam", age_cohort: "child_under_13" },
      ],
      error: null,
    };
    h.reads[FAMILY_READS.consents] = {
      data: [{ child_user_id: "c1", status: "pending" }],
      error: null,
    };
    const { result } = run(fns.adminFamilyOverview, YES);
    const overview = (await result) as {
      families: Record<string, unknown>[];
      inviteCounts: unknown;
    };
    expect(overview.inviteCounts).toEqual({ pending: 1 });
    expect(overview.families).toHaveLength(1);
    expect(overview.families[0]).toMatchObject({
      parentName: "Pat",
      childName: "Sam",
      childCohort: "child_under_13",
      consentStatus: "pending",
    });
  });

  it("counts the invitations past PostgREST's 1000-row cap, and leaves out a status with none", async () => {
    h.rows.minor_invites = [
      ...many(1800, "status", "redeemed"),
      ...many(1001, "status", "pending"),
    ];
    const { result } = run(fns.adminFamilyOverview, YES);
    const overview = (await result) as { inviteCounts: unknown };
    expect(overview.inviteCounts).toEqual({ redeemed: 1800, pending: 1001 });
    expect(h.adminAsked).not.toContain("minor_invites(status)");
  });

  it("answers no invitation counts when there are none", async () => {
    const { result } = run(fns.adminFamilyOverview, YES);
    const overview = (await result) as { inviteCounts: unknown };
    expect(overview.inviteCounts).toEqual({});
  });

  it.each(INVITE_COUNTS)("throws a failure, not a 0, when the %s count fails", async (counted) => {
    const countError = timeout();
    h.countFails[counted] = countError;
    const { result } = run(fns.adminFamilyOverview, YES);
    const err = await rejection(result);
    expect(err.message).toBe(FAMILY_FAILED);
    expect(err.message).not.toContain("canceling statement");
    expect(isChildSafetyRefusal(err)).toBe(false);
    expect(failureBehind(err)).toBe(countError);
  });

  it.each(INVITE_COUNTS)(
    "throws a failure, not a 0, when the %s count comes back with no number",
    async (counted) => {
      h.countFails[counted] = "missing";
      const { result } = run(fns.adminFamilyOverview, YES);
      const err = await rejection(result);
      expect(err.message).toBe(FAMILY_FAILED);
      expect(failureBehind(err)).toEqual({ table: "minor_invites", status: 204 });
    },
  );

  it.each(Object.entries(FAMILY_READS))(
    "throws a failure, not missing families or consent, when the %s read fails",
    async (_label, read) => {
      const readError = timeout();
      h.reads[read] = failed(readError);
      const { result } = run(fns.adminFamilyOverview, YES);
      const err = await rejection(result);
      expect(err.message).toBe(FAMILY_FAILED);
      expect(err.message).not.toContain("canceling statement");
      expect(isChildSafetyRefusal(err)).toBe(false);
      expect(failureBehind(err)).toBe(readError);
    },
  );
});

describe("getMyChildStatus (member-facing, unchanged)", () => {
  it("still answers with the built-in policy when the policy read fails", async () => {
    h.reads[POLICY_READ] = failed();
    const { result } = run(fns.getMyChildStatus, YES);
    const status = (await result) as { policy: unknown };
    expect(status.policy).toEqual(DEFAULT_AGE_POLICY);
  });
});
