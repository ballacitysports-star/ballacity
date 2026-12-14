/**
 * The compliance reads (/admin/compliance): a failed database read is an error, not empty data. Before, a read error
 * came back as [], 0 or null, so the readiness snapshot showed counts of 0, no published documents, "never reviewed"
 * or no public buckets, and the youth card showed an empty consent backlog and no minor activity. Each read now throws
 * fixed words for the browser and keeps the database error for error-report-middleware (errorInsteadOf). A count with
 * no error and no number (postgrest-js answers a HEAD read of a missing table that way) is a failure too. An empty
 * table still answers [] or 0, and who may read is unchanged.
 *
 * These run the real server functions against a small in-memory database that can fail a chosen read.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

type Row = Record<string, unknown>;
type Read = { kind: "table" | "rpc" | "buckets"; name: string; head: boolean };
type Failure = { message: string; code?: string };

const h = vi.hoisted(() => ({
  tables: {} as Record<string, Row[]>,
  rpcs: {} as Record<string, unknown>,
  buckets: [] as Row[],
  isAdmin: true,
  failing: [] as Array<{ when: (r: Read) => boolean; error: Failure | null }>,
  /** Each RPC called, with the client it went through. */
  calls: [] as Array<{ name: string; by: "service role" | "admin" }>,
}));

vi.mock("@tanstack/react-start", () => ({
  // error-report-middleware is imported for its classifier only.
  createMiddleware: () => ({ server: (fn: unknown) => fn }),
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
        return (arg: { data?: unknown; context: unknown }) =>
          fn({ data: validate(arg.data), context: arg.context });
      },
    };
    return b;
  },
}));
vi.mock("@/integrations/supabase/auth-middleware", () => ({ requireSupabaseAuth: {} }));

/** A failed read as postgrest-js answers it: a GET has the error; a HEAD's 404 comes back as 204, no error, no count. */
function answer(read: Read, rows: () => Row[]) {
  const failed = h.failing.find((f) => f.when(read));
  if (failed && read.head && failed.error === null) {
    return { data: null, count: null, error: null, status: 204 };
  }
  if (failed) return { data: null, count: null, error: failed.error, status: 500 };
  const found = rows();
  return { data: read.head ? null : found, count: read.head ? found.length : null, error: null };
}

/**
 * RPCs that check the caller's role by auth.uid(). The service role has none, so Postgres raises for it
 * (has_role(NULL, ...) is false); only the signed-in admin's own client gets an answer.
 */
const ROLE_CHECKED: Record<string, string> = {
  legal_consent_stats: "Forbidden",
  legal_reacceptance_pending: "Admin access required",
  minor_time_on_platform: "NOT_AUTHORIZED",
};

function rpc(name: string, by: "service role" | "admin") {
  h.calls.push({ name, by });
  if (by === "service role" && ROLE_CHECKED[name]) {
    return { data: null, error: { code: "P0001", message: ROLE_CHECKED[name] } };
  }
  const read: Read = { kind: "rpc", name, head: false };
  const failed = h.failing.find((f) => f.when(read));
  if (failed) return { data: null, error: failed.error };
  return { data: h.rpcs[name] ?? null, error: null };
}

vi.mock("@/integrations/supabase/client.server", () => {
  const query = (table: string) => {
    const read: Read = { kind: "table", name: table, head: false };
    const filters: Array<(r: Row) => boolean> = [];
    const rows = () => (h.tables[table] ?? []).filter((r) => filters.every((f) => f(r)));
    const q = {
      select(_cols: string, opts?: { head?: boolean }) {
        read.head = opts?.head === true;
        return q;
      },
      eq(c: string, v: unknown) {
        filters.push((r) => r[c] === v);
        return q;
      },
      in(c: string, vs: readonly unknown[]) {
        filters.push((r) => vs.includes(r[c]));
        return q;
      },
      not(c: string, _op: string, v: unknown) {
        filters.push((r) => (r[c] ?? null) !== v);
        return q;
      },
      order: () => q,
      limit: () => q,
      async maybeSingle() {
        const { data, error } = answer(read, rows);
        return { data: (data as Row[] | null)?.[0] ?? null, error };
      },
      then(resolve: (v: unknown) => unknown) {
        return resolve(answer(read, rows));
      },
    };
    return q;
  };
  return {
    supabaseAdmin: {
      from: query,
      rpc: async (name: string) => rpc(name, "service role"),
      storage: {
        listBuckets: async () => {
          const read: Read = { kind: "buckets", name: "buckets", head: false };
          const failed = h.failing.find((f) => f.when(read));
          if (failed) return { data: null, error: failed.error };
          return { data: h.buckets, error: null };
        },
      },
    },
  };
});

import { failureBehind } from "./error-report";
import { isReportableServerFnError } from "./error-report-middleware";
import { adminComplianceOverview, adminYouthOversight } from "./compliance.functions";

const ADMIN = "11111111-1111-4111-8111-111111111111";
/** The signed-in admin's own client: the role reads and the role-checked RPCs go through it. */
const context = {
  userId: ADMIN,
  supabase: {
    rpc: async (name: string) => {
      if (name === "has_role") return { data: h.isAdmin, error: null };
      if (name === "is_superadmin") return { data: false, error: null };
      return rpc(name, "admin");
    },
  },
};

type Overview = Awaited<ReturnType<typeof adminComplianceOverview>>;
type Youth = Awaited<ReturnType<typeof adminYouthOversight>>;
const overview = () =>
  (adminComplianceOverview as unknown as (a: { context: unknown }) => Promise<Overview>)({
    context,
  });
const youth = () =>
  (adminYouthOversight as unknown as (a: { data: unknown; context: unknown }) => Promise<Youth>)({
    data: { days: 30 },
    context,
  });

const OVERVIEW_WORDS = "Couldn't load compliance readiness.";
const YOUTH_WORDS = "Couldn't load youth metrics.";
const COUNT_WORDS = "Couldn't load the counts.";
const timeout: Failure = { code: "57014", message: "canceling statement due to statement timeout" };

const fail = (when: (r: Read) => boolean, error: Failure | null = timeout) =>
  h.failing.push({ when, error });
const table = (name: string) => (r: Read) => r.kind === "table" && r.name === name;
const call = (name: string) => (r: Read) => r.kind === "rpc" && r.name === name;

async function rejection(p: Promise<unknown>): Promise<Error> {
  try {
    await p;
  } catch (e) {
    return e as Error;
  }
  throw new Error("expected the read to fail");
}

/** The browser gets the words only; the reporter gets the failure and records it. */
function expectFixedWords(error: Error, words: string, behind: unknown) {
  expect(error.message).toBe(words);
  // The server-function serializer copies every own property to the browser.
  for (const key of Object.getOwnPropertyNames(error)) {
    const value = String((error as unknown as Record<string, unknown>)[key]);
    expect(value).not.toContain("canceling statement");
    expect(value).not.toContain("57014");
  }
  expect(failureBehind(error)).toEqual(behind);
  expect(isReportableServerFnError(failureBehind(error))).toBe(true);
}

beforeEach(() => {
  h.failing.length = 0;
  h.calls.length = 0;
  h.isAdmin = true;
  h.buckets = [{ name: "reels", public: false }];
  h.rpcs = {
    legal_consent_stats: [{ document_type: "terms", document_version: "2.0", accepted_count: 2 }],
    legal_reacceptance_pending: 1,
    minor_time_on_platform: [
      { cohort: "teen_13_15", day_part: "evening_18_24", members: 6, avg_daily_minutes: 42 },
    ],
  };
  h.tables = {
    legal_documents: [
      {
        document_type: "terms",
        version: "2.0",
        published: true,
        published_at: "2026-11-01T00:00:00Z",
        effective_date: null,
        requires_reacceptance: true,
        created_at: "2026-11-01T00:00:00Z",
      },
    ],
    profiles: [
      { id: "p1", age_cohort: "adult", suspended_at: null, moderation_state: null },
      { id: "p2", age_cohort: "teen_13_15", suspended_at: null, moderation_state: null },
      { id: "p3", age_cohort: "child_under_13", suspended_at: "x", moderation_state: "banned" },
    ],
    user_reports: [{ status: "escalated" }],
    data_export_requests: [{ status: "failed" }, { status: "requested" }],
    privacy_preferences: [{ ai_processing: false, ai_training_opt_in: false }],
    user_roles: [{ role: "admin" }],
    app_settings: [{ key: "compliance_last_reviewed_at", value: "2026-12-01T10:00:00Z" }],
    parental_consents: [
      { child_user_id: "p2", status: "pending", requested_at: "2026-12-01T00:00:00Z" },
    ],
    session_activity: [{ id: "s1" }, { id: "s2" }],
  };
});

describe("adminComplianceOverview", () => {
  it("answers from the tables when every read works", async () => {
    const o = await overview();
    expect(o.consent.totalUsers).toBe(3);
    expect(o.consent.termsAccepted).toBe(2);
    expect(o.safety.escalatedReports).toBe(1);
    expect(o.safety.suspendedUsers).toBe(1);
    expect(o.safety.bannedUsers).toBe(1);
    expect(o.data.exportRequestsTotal).toBe(2);
    expect(o.data.exportFailed).toBe(1);
    expect(o.data.aiOptOuts).toBe(1);
    expect(o.lastReviewedAt).toBe("2026-12-01T10:00:00Z");
    expect(o.legal.find((l) => l.type === "terms")?.pendingReacceptance).toBe(1);
  });

  it("reads the consent stats and the re-acceptance count as the signed-in admin, not the service role", async () => {
    const o = await overview();
    expect(o.consent.termsAccepted).toBe(2);
    expect(o.legal.find((l) => l.type === "terms")?.pendingReacceptance).toBe(1);
    const roleChecked = h.calls.filter((c) => c.name.startsWith("legal_"));
    expect(roleChecked).toEqual([
      { name: "legal_consent_stats", by: "admin" },
      { name: "legal_reacceptance_pending", by: "admin" },
    ]);
  });

  it("answers 0 and no documents from empty tables", async () => {
    h.tables = {};
    h.rpcs = {};
    h.buckets = [];
    const o = await overview();
    expect(o.consent.totalUsers).toBe(0);
    expect(o.safety.openReports).toBe(0);
    expect(o.data.exportRequestsTotal).toBe(0);
    expect(o.legal.every((l) => l.version === null)).toBe(true);
    expect(o.lastReviewedAt).toBeNull();
  });

  it.each([
    ["the legal documents read", table("legal_documents")],
    ["the consent stats", call("legal_consent_stats")],
    ["the last-reviewed setting", table("app_settings")],
    ["the re-acceptance count", call("legal_reacceptance_pending")],
    ["the bucket list", (r: Read) => r.kind === "buckets"],
  ])("throws fixed words, with the failure behind them, when %s fails", async (_name, when) => {
    fail(when);
    expectFixedWords(await rejection(overview()), OVERVIEW_WORDS, timeout);
  });

  it("throws fixed words when a count fails, never 0", async () => {
    fail(table("user_reports"));
    expectFixedWords(await rejection(overview()), COUNT_WORDS, timeout);
  });

  it("takes a count with no error and no number for a failure, never 0", async () => {
    fail(table("data_export_requests"), null);
    const error = await rejection(overview());
    expectFixedWords(error, COUNT_WORDS, { table: "data_export_requests", status: 204 });
  });

  it("still refuses an account that is not an admin, before any read", async () => {
    h.isAdmin = false;
    fail(() => true);
    await expect(overview()).rejects.toThrow("Admin access required");
  });
});

describe("adminYouthOversight", () => {
  it("answers from the tables when every read works", async () => {
    const y = await youth();
    expect(y.windowDays).toBe(30);
    expect(y.usage).toEqual([
      { cohort: "teen_13_15", dayPart: "evening_18_24", members: 6, avgDailyMinutes: 42 },
    ]);
    expect(y.backlog.pending).toBe(1);
    // p3 is under 13 with no consent record; p2's request is pending.
    expect(y.backlog.required).toBe(1);
    expect(y.minorsTotal).toBe(2);
    expect(y.tracked).toBe(2);
  });

  it("answers an empty backlog and no activity from empty tables", async () => {
    h.tables = {};
    h.rpcs = {};
    const y = await youth();
    expect(y.usage).toEqual([]);
    expect(y.backlog.required).toBe(0);
    expect(y.backlog.pending).toBe(0);
    expect(y.minorsTotal).toBe(0);
    expect(y.tracked).toBe(0);
  });

  it.each([
    ["the minor usage read", call("minor_time_on_platform")],
    ["the parental consents read", table("parental_consents")],
    [
      "the minor profiles read",
      (r: Read) => r.kind === "table" && r.name === "profiles" && !r.head,
    ],
  ])("throws fixed words, with the failure behind them, when %s fails", async (_name, when) => {
    fail(when);
    expectFixedWords(await rejection(youth()), YOUTH_WORDS, timeout);
  });

  it("throws fixed words when the minor count fails, never 0", async () => {
    fail((r) => r.kind === "table" && r.name === "profiles" && r.head);
    expectFixedWords(await rejection(youth()), COUNT_WORDS, timeout);
  });

  it("takes a session count with no error and no number for a failure, never 0", async () => {
    fail(table("session_activity"), null);
    const error = await rejection(youth());
    expectFixedWords(error, COUNT_WORDS, { table: "session_activity", status: 204 });
  });

  it("still refuses an account that is not an admin, before any read", async () => {
    h.isAdmin = false;
    fail(() => true);
    await expect(youth()).rejects.toThrow("Admin access required");
  });
});
