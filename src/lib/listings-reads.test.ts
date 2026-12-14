/**
 * The reads behind the staff listings panel (claims queue, unclaimed listings, featured gyms). A failed database read
 * is not an empty queue, a "Deleted listing", a "Someone" or a count of 0: it throws words, never the database's text,
 * with the failure behind them for the error reporter. setOrgFeatured refuses to feature, and writes nothing, when it
 * cannot count the featured facilities, so the cap is never skipped. reviewClaim stops before any rpc or audit entry
 * when it cannot read the claim, so no entry names a blank target. These run the real server functions with the
 * database faked, as staff-access-checks.test.ts does. A server function is its handler here.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const USER = "44444444-4444-4444-8444-444444444444";
const ORG = "55555555-5555-4555-8555-555555555555";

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
vi.mock("@tanstack/react-start/server", () => ({ getRequest: () => null }));
vi.mock("@/integrations/supabase/auth-middleware", () => ({ requireSupabaseAuth: {} }));
vi.mock("@/integrations/supabase/client.server", () => ({ supabaseAdmin: {} }));

type Call = [string, unknown[]];
type Answer = { data?: unknown; error?: unknown; count?: number | null; status?: number };
/** What one awaited query answers, from its table and the calls that built it. */
type Resolve = (table: string, calls: Call[]) => Answer;

const assertModerator = vi.fn(async (_ctx: unknown) => {});
const writeAudit = vi.fn(async (..._args: unknown[]) => {});
/** The moderator's own client's rpc (reviewClaim's approve, deny and request-info). */
const rpc = vi.fn(async (_name: string, _args: Record<string, unknown>) => ({
  data: null as unknown,
  error: null as unknown,
}));
let resolve: Resolve = () => ({ data: [], error: null });
let built: { table: string; calls: Call[] }[] = [];

/** A query builder: every method chains and records itself; awaiting it gives resolve's answer. */
const admin = {
  from(table: string) {
    const calls: Call[] = [];
    built.push({ table, calls });
    const q: Record<string, unknown> = {};
    for (const m of [
      "select",
      "in",
      "eq",
      "is",
      "or",
      "not",
      "order",
      "limit",
      "maybeSingle",
      "update",
    ]) {
      q[m] = (...args: unknown[]) => {
        calls.push([m, args]);
        return q;
      };
    }
    q.then = (ok: (v: unknown) => unknown, ko: (e: unknown) => unknown) =>
      Promise.resolve()
        .then(() => ({ data: null, error: null, count: null, ...resolve(table, calls) }))
        .then(ok, ko);
    return q;
  },
};

vi.mock("@/lib/moderation.server", () => ({
  assertModerator: (ctx: unknown) => assertModerator(ctx),
}));
vi.mock("@/lib/superadmin.server", () => ({
  getAdmin: async () => admin,
  writeAudit: (...args: unknown[]) => writeAudit(...args),
}));

import {
  listFeaturableOrgs,
  listPendingClaims,
  listUnclaimedListings,
  reviewClaim,
  setOrgFeatured,
} from "./listings.functions";
import { failureBehind } from "./error-report";
import { FEATURED_LIMIT_MESSAGE } from "./featured-orgs";

type Run = (arg: { data: unknown; context: unknown }) => Promise<unknown>;
const call = (fn: unknown, data?: unknown) =>
  (fn as Run)({
    data,
    context: {
      userId: USER,
      supabase: { rpc: (name: string, args: Record<string, unknown>) => rpc(name, args) },
    },
  });

/** The database's own text, which must never reach the browser. */
const RAW = {
  message: "permission denied for table listing_claims: Key (user_id)=(secret-value)",
  code: "42501",
};

const CLAIMS_WORDS = "Couldn't load the claims. Please try again.";
const UNCLAIMED_WORDS = "Couldn't load unclaimed listings. Please try again.";
const GYMS_WORDS = "Couldn't load gyms. Please try again.";
const COUNT_WORDS =
  "Couldn't check how many facilities are featured, so nothing was changed. Please try again.";
const FACILITY_WORDS = "Couldn't load the facility. Nothing was changed. Please try again.";
const CLAIM_WORDS = "Couldn't load the claim. Nothing was changed. Please try again.";

/** Runs `p`, expecting it to throw `words` with `behind` (RAW by default) behind it and none of RAW's text. */
async function expectWords(p: Promise<unknown>, words: string, behind: unknown = RAW) {
  const error = await p.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(Error);
  expect((error as Error).message).toBe(words);
  expect((error as Error).message).not.toContain("permission denied");
  expect((error as Error).message).not.toContain("secret-value");
  expect(failureBehind(error)).toEqual(behind);
}

const has = (calls: Call[], method: string) => calls.some(([m]) => m === method);
const isCount = (calls: Call[]) =>
  calls.some(([m, args]) => m === "select" && (args[1] as { head?: boolean })?.head === true);
const wrote = () => built.some((b) => has(b.calls, "update"));

beforeEach(() => {
  assertModerator.mockClear();
  writeAudit.mockClear();
  rpc.mockReset();
  rpc.mockResolvedValue({ data: null, error: null });
  built = [];
  resolve = () => ({ data: [], error: null });
});

const claimRow = (over: Record<string, unknown> = {}) => ({
  id: "c1",
  subject_type: "team",
  subject_id: "t1",
  user_id: "u1",
  message: "I coach here",
  evidence_url: null,
  created_at: "2026-12-01T10:00:00Z",
  status: "pending",
  relationship: "coach",
  attested_at: "2026-12-01T10:00:00Z",
  info_request: null,
  ...over,
});

/** A healthy queue: one team claim and one gym claim, with every name found. */
function claimsDb(fail: Partial<Record<string, unknown>> = {}): Resolve {
  return (table) => {
    if (table in fail) return { data: null, error: fail[table] };
    if (table === "listing_claims")
      return {
        data: [claimRow(), claimRow({ id: "c2", subject_type: "gym", subject_id: "g1" })],
        error: null,
      };
    if (table === "teams") return { data: [{ id: "t1", name: "Hawks" }], error: null };
    if (table === "trainer_orgs")
      return { data: [{ id: "g1", name: "Eastside Courts" }], error: null };
    if (table === "profiles")
      return { data: [{ id: "u1", display_name: "Sam", username: "sam" }], error: null };
    throw new Error(`unexpected table ${table}`);
  };
}

describe("listPendingClaims", () => {
  it("throws words, not an empty queue, when the claims read fails", async () => {
    resolve = claimsDb({ listing_claims: RAW });
    await expectWords(call(listPendingClaims), CLAIMS_WORDS);
    expect(assertModerator).toHaveBeenCalledTimes(1);
  });

  it.each(["teams", "trainer_orgs", "profiles"])(
    'throws words, not "Deleted listing" or "Someone", when the %s lookup fails',
    async (table) => {
      resolve = claimsDb({ [table]: RAW });
      await expectWords(call(listPendingClaims), CLAIMS_WORDS);
    },
  );

  it("shapes the queue when every read answers", async () => {
    resolve = claimsDb();
    const rows = (await call(listPendingClaims)) as Record<string, unknown>[];
    expect(rows.map((r) => [r.id, r.subjectName, r.claimantName])).toEqual([
      ["c1", "Hawks", "Sam"],
      ["c2", "Eastside Courts", "Sam"],
    ]);
    expect(rows[0]).toMatchObject({ subjectType: "team", status: "pending", competingClaims: 0 });
  });

  it('says "Deleted listing" and "Someone" only when the rows are truly missing', async () => {
    resolve = (table) =>
      table === "listing_claims" ? { data: [claimRow()], error: null } : { data: [], error: null };
    const rows = (await call(listPendingClaims)) as Record<string, unknown>[];
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ subjectName: "Deleted listing", claimantName: "Someone" });
  });

  it("answers an empty queue only when the read answers with none", async () => {
    resolve = (table) => {
      if (table === "listing_claims") return { data: [], error: null };
      throw new Error(`unexpected table ${table}`);
    };
    await expect(call(listPendingClaims)).resolves.toEqual([]);
  });
});

describe("listUnclaimedListings", () => {
  const healthy: Resolve = (table) => {
    if (table === "teams")
      return {
        data: [
          {
            id: "t1",
            name: "Hawks",
            handle: "hawks",
            city: "Austin",
            listed_at: null,
            created_at: "2026-12-01T10:00:00Z",
          },
        ],
        error: null,
      };
    if (table === "trainer_orgs")
      return {
        data: [
          {
            id: "g1",
            name: "Eastside Courts",
            handle: null,
            city: null,
            listed_at: null,
            created_at: "2026-12-02T10:00:00Z",
          },
        ],
        error: null,
      };
    if (table === "listing_claims")
      return {
        data: [
          { subject_type: "team", subject_id: "t1" },
          { subject_type: "team", subject_id: "t1" },
        ],
        error: null,
      };
    throw new Error(`unexpected table ${table}`);
  };

  it.each(["teams", "trainer_orgs", "listing_claims"])(
    "throws words, not a partial list, when the %s read fails",
    async (failing) => {
      resolve = (table, calls) =>
        table === failing ? { data: null, error: RAW } : healthy(table, calls);
      await expectWords(call(listUnclaimedListings, {}), UNCLAIMED_WORDS);
      expect(assertModerator).toHaveBeenCalledTimes(1);
    },
  );

  it("lists both kinds, newest first, with their claim counts, when every read answers", async () => {
    resolve = healthy;
    const rows = (await call(listUnclaimedListings, {})) as Record<string, unknown>[];
    expect(rows.map((r) => [r.subjectType, r.id, r.pendingClaims])).toEqual([
      ["gym", "g1", 0],
      ["team", "t1", 2],
    ]);
  });
});

describe("listFeaturableOrgs", () => {
  const orgs = [
    {
      id: "g1",
      name: "Eastside Courts",
      handle: "eastside",
      city: "Austin",
      featured_at: "2026-12-01T10:00:00Z",
    },
  ];

  it("throws words, not 0 featured, when the count fails", async () => {
    resolve = (_table, calls) =>
      isCount(calls) ? { count: null, error: RAW } : { data: orgs, error: null };
    await expectWords(call(listFeaturableOrgs, {}), GYMS_WORDS);
  });

  it("throws words, not 0 featured, when the count answers no count and no error", async () => {
    // postgrest-js answers a HEAD 404 as { error: null, count: null, status: 204 }.
    resolve = (_table, calls) =>
      isCount(calls) ? { count: null, error: null, status: 204 } : { data: orgs, error: null };
    await expectWords(call(listFeaturableOrgs, {}), GYMS_WORDS, { status: 204 });
  });

  it("throws words, not the database's text, when the list read fails", async () => {
    resolve = (_table, calls) =>
      isCount(calls) ? { count: 1, error: null } : { data: null, error: RAW };
    await expectWords(call(listFeaturableOrgs, {}), GYMS_WORDS);
  });

  it("answers the gyms and the featured count when both reads answer", async () => {
    resolve = (_table, calls) =>
      isCount(calls) ? { count: 3, error: null } : { data: orgs, error: null };
    await expect(call(listFeaturableOrgs, {})).resolves.toEqual({
      max: 6,
      featuredCount: 3,
      orgs: [
        {
          id: "g1",
          name: "Eastside Courts",
          handle: "eastside",
          city: "Austin",
          featuredAt: "2026-12-01T10:00:00Z",
        },
      ],
    });
  });
});

describe("setOrgFeatured", () => {
  /** The org read answers `featuredAt`; the count answers `count`; the update succeeds. */
  const db =
    (featuredAt: string | null, count: Answer): Resolve =>
    (_table, calls) => {
      if (has(calls, "maybeSingle"))
        return { data: { id: ORG, name: "Eastside Courts", featured_at: featuredAt }, error: null };
      if (isCount(calls)) return count;
      if (has(calls, "update")) return { data: null, error: null };
      throw new Error("unexpected query");
    };

  it.each([true, false])(
    "changes nothing, and counts nothing, when the facility read fails (featured: %s)",
    async (featured) => {
      resolve = (_table, calls) => {
        if (has(calls, "maybeSingle")) return { data: null, error: RAW };
        throw new Error("unexpected query");
      };
      await expectWords(call(setOrgFeatured, { orgId: ORG, featured }), FACILITY_WORDS);
      expect(built.some((b) => isCount(b.calls))).toBe(false);
      expect(wrote()).toBe(false);
      expect(writeAudit).not.toHaveBeenCalled();
      expect(assertModerator).toHaveBeenCalledTimes(1);
    },
  );

  it("refuses to feature, and writes nothing, when the featured count fails", async () => {
    resolve = db(null, { count: null, error: RAW });
    await expectWords(call(setOrgFeatured, { orgId: ORG, featured: true }), COUNT_WORDS);
    expect(wrote()).toBe(false);
    expect(writeAudit).not.toHaveBeenCalled();
    expect(assertModerator).toHaveBeenCalledTimes(1);
  });

  it("refuses to feature, and writes nothing, when the count answers no count and no error", async () => {
    // postgrest-js answers a HEAD 404 as { error: null, count: null, status: 204 }: unknown, never 0 featured.
    resolve = db(null, { count: null, error: null, status: 204 });
    await expectWords(call(setOrgFeatured, { orgId: ORG, featured: true }), COUNT_WORDS, {
      status: 204,
    });
    expect(wrote()).toBe(false);
    expect(writeAudit).not.toHaveBeenCalled();
  });

  it("still refuses at the cap", async () => {
    resolve = db(null, { count: 6, error: null });
    await expect(call(setOrgFeatured, { orgId: ORG, featured: true })).rejects.toThrow(
      FEATURED_LIMIT_MESSAGE,
    );
    expect(wrote()).toBe(false);
  });

  it("features below the cap", async () => {
    resolve = db(null, { count: 5, error: null });
    const res = (await call(setOrgFeatured, { orgId: ORG, featured: true })) as {
      ok: boolean;
      featuredAt: string | null;
    };
    expect(res.ok).toBe(true);
    expect(typeof res.featuredAt).toBe("string");
    expect(wrote()).toBe(true);
    expect(writeAudit).toHaveBeenCalledTimes(1);
  });

  it("unfeatures without counting", async () => {
    resolve = db("2026-12-01T10:00:00Z", { count: null, error: RAW });
    await expect(call(setOrgFeatured, { orgId: ORG, featured: false })).resolves.toEqual({
      ok: true,
      featuredAt: null,
    });
    expect(built.some((b) => isCount(b.calls))).toBe(false);
    expect(wrote()).toBe(true);
  });
});

describe("reviewClaim", () => {
  const CLAIM = "66666666-6666-4666-8666-666666666666";
  /** The claim snapshot (a maybeSingle on listing_claims) answers `snapshot`; nothing else is read. */
  const snapshotDb =
    (snapshot: Answer): Resolve =>
    (table, calls) => {
      if (table === "listing_claims" && has(calls, "maybeSingle")) return snapshot;
      throw new Error(`unexpected query on ${table}`);
    };
  const claimOf = (subjectType: "team" | "gym", subjectId: string) => ({
    data: { subject_type: subjectType, subject_id: subjectId, user_id: "u1" },
    error: null,
  });

  it.each([
    { action: "approve" },
    { action: "deny", reason: "Not the coach" },
    { action: "request_info", reason: "Which club do you coach?" },
  ])(
    "stops with words, before any rpc or audit entry, when the claim read fails ($action)",
    async (input) => {
      resolve = snapshotDb({ data: null, error: RAW });
      await expectWords(call(reviewClaim, { claimId: CLAIM, ...input }), CLAIM_WORDS);
      expect(rpc).not.toHaveBeenCalled();
      expect(writeAudit).not.toHaveBeenCalled();
      expect(assertModerator).toHaveBeenCalledTimes(1);
    },
  );

  it("approves, and audits the claimed team with its claimant as the owner", async () => {
    resolve = snapshotDb(claimOf("team", "t1"));
    await expect(call(reviewClaim, { claimId: CLAIM, action: "approve" })).resolves.toEqual({
      ok: true,
    });
    expect(rpc).toHaveBeenCalledWith("approve_listing_claim", { _claim: CLAIM });
    expect(writeAudit).toHaveBeenCalledTimes(1);
    expect(writeAudit).toHaveBeenCalledWith(admin, USER, {
      action: "listing.claim_approve",
      targetType: "team",
      targetId: "t1",
      reason: null,
      before: { ownerId: null },
      after: { ownerId: "u1", claimId: CLAIM },
    });
  });

  it("denies, and audits the claimed gym", async () => {
    resolve = snapshotDb(claimOf("gym", "g1"));
    await expect(
      call(reviewClaim, { claimId: CLAIM, action: "deny", reason: "Not the coach" }),
    ).resolves.toEqual({ ok: true });
    expect(rpc).toHaveBeenCalledWith("deny_listing_claim", {
      _claim: CLAIM,
      _reason: "Not the coach",
    });
    expect(writeAudit).toHaveBeenCalledTimes(1);
    expect(writeAudit).toHaveBeenCalledWith(admin, USER, {
      action: "listing.claim_deny",
      targetType: "org",
      targetId: "g1",
      reason: "Not the coach",
      before: { ownerId: null },
      after: { ownerId: null, claimId: CLAIM },
    });
  });

  it("asks the claimant for more information, and audits the claimed team", async () => {
    resolve = snapshotDb(claimOf("team", "t1"));
    await expect(
      call(reviewClaim, { claimId: CLAIM, action: "request_info", reason: "Which club?" }),
    ).resolves.toEqual({ ok: true });
    expect(rpc).toHaveBeenCalledWith("request_listing_claim_info", {
      _claim: CLAIM,
      _note: "Which club?",
    });
    expect(writeAudit).toHaveBeenCalledTimes(1);
    expect(writeAudit).toHaveBeenCalledWith(admin, USER, {
      action: "listing.claim_request_info",
      targetType: "team",
      targetId: "t1",
      reason: "Which club?",
      after: { claimId: CLAIM, status: "needs_info" },
    });
  });

  it.each([
    { action: "approve", fn: "approve_listing_claim" },
    { action: "deny", reason: "Not the coach", fn: "deny_listing_claim" },
    { action: "request_info", reason: "Which club?", fn: "request_listing_claim_info" },
  ])(
    "leaves a claim the read did not find to the rpc, which refuses it, and audits nothing ($action)",
    async ({ fn, ...input }) => {
      resolve = snapshotDb({ data: null, error: null });
      rpc.mockResolvedValueOnce({ data: null, error: { message: "CLAIM_NOT_FOUND" } });
      await expect(call(reviewClaim, { claimId: CLAIM, ...input })).rejects.toThrow(
        "CLAIM_NOT_FOUND",
      );
      expect(rpc).toHaveBeenCalledTimes(1);
      expect(rpc.mock.calls[0][0]).toBe(fn);
      expect(writeAudit).not.toHaveBeenCalled();
    },
  );
});
