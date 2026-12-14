/**
 * The reads behind /admin/audit's list and filters. A failed database read is not an empty log, a total of 0, an
 * "Unknown admin" on every entry or a log with nothing to filter by: it throws words, never the database's text, with
 * the failure behind them for the error reporter. A count that is missing with no error (a 404 answers 204) is a
 * failure too. The export, unchanged, still names an actor "Unknown admin" when the names read fails. These run the
 * real server functions with the caller's database faked, as listings-reads.test.ts does.
 * A server function is its handler here.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const USER = "44444444-4444-4444-8444-444444444444";
const ADMIN_A = "55555555-5555-4555-8555-555555555555";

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
vi.mock("@/lib/audit-log.server", () => ({ logAdminAction: vi.fn(async () => {}) }));

type Call = [string, unknown[]];
type Answer = { data?: unknown; error?: unknown; count?: number | null; status?: number };

/** What each table read answers, by table. */
let tables: Record<string, Answer> = {};
/** What the facets function answers. */
let facets: Answer = { data: [], error: null };
let built: { table: string; calls: Call[] }[] = [];

/**
 * The caller's client: the reader and exporter gates say yes; every table read is a chaining builder that answers
 * `tables`.
 */
const supabase = {
  rpc: vi.fn(async (name: string) =>
    name === "is_moderator" || name === "has_role"
      ? { data: true, error: null }
      : { data: null, error: null, status: 200, ...facets },
  ),
  from(table: string) {
    const calls: Call[] = [];
    built.push({ table, calls });
    const q: Record<string, unknown> = {};
    for (const m of ["select", "in", "eq", "or", "gte", "lte", "order", "range", "limit"]) {
      q[m] = (...args: unknown[]) => {
        calls.push([m, args]);
        return q;
      };
    }
    q.then = (ok: (v: unknown) => unknown, ko: (e: unknown) => unknown) =>
      Promise.resolve()
        .then(() => ({ data: null, error: null, count: null, status: 200, ...tables[table] }))
        .then(ok, ko);
    return q;
  },
};

import { auditLogFacets, exportAuditLogs, listAuditLogs } from "./audit-log.functions";
import { failureBehind } from "./error-report";

type Run = (arg: { data: unknown; context: unknown }) => Promise<unknown>;
const call = (fn: unknown, data?: unknown) =>
  (fn as Run)({ data, context: { userId: USER, supabase } });

/** The database's own text, which must never reach the browser. */
const RAW = {
  message: "permission denied for table admin_audit_log: Key (actor_id)=(secret-value)",
  code: "42501",
};

const LIST_WORDS = "Couldn't load the audit log. Please try again.";
const FACETS_WORDS = "Couldn't load the audit log filters. Please try again.";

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

const entryRow = (over: Record<string, unknown> = {}) => ({
  id: "e1",
  created_at: "2026-12-01T10:00:00Z",
  actor_id: ADMIN_A,
  action: "user.suspend",
  target_type: "user",
  target_id: "u1",
  reason: "spam",
  before: { suspended_at: null },
  after: { summary: "Suspended" },
  metadata: { source: "admin_ui" },
  ...over,
});

beforeEach(() => {
  supabase.rpc.mockClear();
  built = [];
  facets = { data: [], error: null };
  tables = {
    admin_audit_log: { data: [entryRow()], count: 1 },
    profiles: { data: [{ id: ADMIN_A, display_name: "Avery" }] },
  };
});

describe("listAuditLogs", () => {
  it("lists a page of entries with the total and who acted (unchanged)", async () => {
    tables.admin_audit_log = {
      data: [entryRow(), entryRow({ id: "e2", actor_id: null, action: "security.audit_export" })],
      count: 120,
    };
    const res = (await call(listAuditLogs, { limit: 50, offset: 50 })) as {
      entries: { id: string; actorName: string; summary: string | null }[];
      total: number;
      limit: number;
      offset: number;
    };
    expect(res.total).toBe(120);
    expect(res.limit).toBe(50);
    expect(res.offset).toBe(50);
    expect(res.entries.map((e) => [e.id, e.actorName])).toEqual([
      ["e1", "Avery"],
      ["e2", "System"],
    ]);
    expect(res.entries[0].summary).toBe("Suspended");
    const log = built.find((b) => b.table === "admin_audit_log")!;
    expect(log.calls).toContainEqual(["range", [50, 99]]);
    expect(log.calls).toContainEqual(["select", [expect.any(String), { count: "exact" }]]);
  });

  it("answers an empty log, with a total of 0, only when the read says so", async () => {
    tables.admin_audit_log = { data: [], count: 0 };
    await expect(call(listAuditLogs, {})).resolves.toEqual({
      entries: [],
      total: 0,
      limit: 50,
      offset: 0,
    });
    // No one acted, so no names are read.
    expect(built.some((b) => b.table === "profiles")).toBe(false);
  });

  it("names an actor with no profile Unknown admin (unchanged)", async () => {
    tables.profiles = { data: [] };
    const res = (await call(listAuditLogs, {})) as { entries: { actorName: string }[] };
    expect(res.entries[0].actorName).toBe("Unknown admin");
  });

  it("throws words, not an empty log, when the read fails", async () => {
    tables.admin_audit_log = { error: RAW, status: 403 };
    await expectWords(call(listAuditLogs, {}), LIST_WORDS);
  });

  it("throws words, not an empty log, when the read answers no rows and no count with no error", async () => {
    tables.admin_audit_log = { data: null, count: null, status: 204 };
    await expectWords(call(listAuditLogs, {}), LIST_WORDS, { status: 204 });
  });

  it("throws words, not an empty log, when the count comes back without rows", async () => {
    tables.admin_audit_log = { data: null, count: 1, status: 200 };
    await expectWords(call(listAuditLogs, {}), LIST_WORDS, { status: 200 });
  });

  it("throws words, not a total of 0, when the rows come back without a count", async () => {
    tables.admin_audit_log = { data: [entryRow()], count: null, status: 200 };
    await expectWords(call(listAuditLogs, {}), LIST_WORDS, { status: 200 });
  });

  it("throws words, not Unknown admin on every entry, when the names read fails", async () => {
    tables.profiles = { error: RAW, status: 500 };
    await expectWords(call(listAuditLogs, {}), LIST_WORDS);
  });

  it("throws words when the names read answers nothing with no error", async () => {
    tables.profiles = { data: null, status: 204 };
    await expectWords(call(listAuditLogs, {}), LIST_WORDS, { status: 204 });
  });
});

describe("exportAuditLogs", () => {
  it("names an actor Unknown admin when the names read fails, as before", async () => {
    tables.profiles = { error: RAW, status: 500 };
    const res = (await call(exportAuditLogs, {})) as { csv: string; rows: number };
    expect(res.rows).toBe(1);
    const [, line] = res.csv.split("\n");
    expect(line.split(",").slice(0, 3)).toEqual([
      '"2026-12-01T10:00:00Z"',
      '"Unknown admin"',
      `"${ADMIN_A}"`,
    ]);
    expect(res.csv).not.toContain("permission denied");
  });
});

describe("auditLogFacets", () => {
  it("lists the actions, targets and admins in the log, most used first (unchanged)", async () => {
    facets = {
      data: [
        { kind: "action", value: "user.suspend", label: "user.suspend", uses: 2 },
        { kind: "action", value: "legal.publish", label: "legal.publish", uses: "5" },
        { kind: "target_type", value: "user", label: "user", uses: 7 },
        { kind: "actor", value: ADMIN_A, label: "Avery", uses: 3 },
      ],
      error: null,
    };
    await expect(call(auditLogFacets)).resolves.toEqual({
      actions: [
        { value: "legal.publish", label: "legal.publish", uses: 5 },
        { value: "user.suspend", label: "user.suspend", uses: 2 },
      ],
      targetTypes: [{ value: "user", label: "user", uses: 7 }],
      actors: [{ value: ADMIN_A, label: "Avery", uses: 3 }],
    });
    expect(supabase.rpc).toHaveBeenCalledWith("admin_audit_log_facets");
  });

  it("answers no filters only when the log has none", async () => {
    facets = { data: [], error: null };
    await expect(call(auditLogFacets)).resolves.toEqual({
      actions: [],
      targetTypes: [],
      actors: [],
    });
  });

  it("throws words, not empty filters, when the read fails", async () => {
    facets = { error: RAW, status: 400 };
    await expectWords(call(auditLogFacets), FACETS_WORDS);
  });

  it("throws words, not empty filters, when the read answers nothing with no error", async () => {
    facets = { data: null, error: null, status: 204 };
    await expectWords(call(auditLogFacets), FACETS_WORDS, { status: 204 });
  });
});
