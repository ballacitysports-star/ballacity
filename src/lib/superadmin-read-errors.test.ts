/**
 * The superadmin console reads: a failed database read is an error, not empty data. Before, a read error came back as
 * [] or 0, so a settings card showed the built-in defaults as stored (with its save controls on) and the attention
 * strip read as nothing waiting. Each read now throws fixed words for the browser and keeps the database error for
 * error-report-middleware (errorInsteadOf). An empty table still answers [] or 0.
 *
 * These run the real server functions against a small in-memory database that can fail a chosen read.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

type Row = Record<string, unknown>;
type Read = { table: string; cols: string; head: boolean; ops: string[]; eqs: Row };
type Failure = { message: string; code?: string; status?: number; name?: string };
const h = vi.hoisted(() => ({
  tables: {} as Record<string, Row[]>,
  failing: [] as Array<{ when: (r: Read) => boolean; error: Failure }>,
  listUsers: null as unknown,
  getUserById: null as unknown,
  storageRows: [] as Row[],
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
        return (arg: { data: unknown; context: unknown }) =>
          fn({ data: validate(arg.data), context: arg.context });
      },
    };
    return b;
  },
}));
vi.mock("@/integrations/supabase/auth-middleware", () => ({ requireSupabaseAuth: {} }));
vi.mock("@/lib/reels-pipeline.server", () => ({ MAX_ATTEMPTS: 3, STUCK_AFTER_MS: 600_000 }));
vi.mock("@/lib/image-moderation.server", async (importOriginal) => ({
  // G3b: the listing names a picture's uploader from its moderation row when Storage records no owner (the real one).
  uploaderIds: (await importOriginal<typeof import("@/lib/image-moderation.server")>()).uploaderIds,
  imageObjectUrl: async (_admin: unknown, bucket: string, path: string) =>
    `https://images.test/${bucket}/${path}`,
  clearImageReferences: async () => 0,
}));

vi.mock("@/integrations/supabase/client.server", () => {
  // Enough of PostgREST for the console reads. A read that matches h.failing answers as postgrest-js does for a
  // missing table: a GET has the error; a HEAD has no body to read, so its 404 comes back as 204, no error, no count.
  const query = (table: string) => {
    const read: Read = { table, cols: "*", head: false, ops: [], eqs: {} };
    const filters: Array<(r: Row) => boolean> = [];
    const answer = () => {
      const failed = h.failing.find((f) => f.when(read));
      if (failed && read.head) return { data: null, count: null, error: null, status: 204 };
      if (failed) return { data: null, count: null, error: failed.error, status: 404 };
      const rows = (h.tables[table] ?? []).filter((r) => filters.every((f) => f(r)));
      return { data: rows, count: rows.length, error: null };
    };
    const op = (name: string, c: string) => {
      read.ops.push(`${name}:${c}`);
      return q;
    };
    const q = {
      select(cols: string, opts?: { head?: boolean }) {
        read.cols = cols;
        read.head = opts?.head === true;
        return q;
      },
      eq(c: string, v: unknown) {
        read.eqs[c] = v;
        filters.push((r) => r[c] === v);
        return op("eq", c);
      },
      in(c: string, vs: readonly unknown[]) {
        filters.push((r) => vs.includes(r[c]));
        return op("in", c);
      },
      is(c: string, v: unknown) {
        filters.push((r) => (r[c] ?? null) === v);
        return op("is", c);
      },
      not(c: string, _op: string, v: unknown) {
        filters.push((r) => (r[c] ?? null) !== v);
        return op("not", c);
      },
      gte: (c: string) => op("gte", c),
      lt: (c: string) => op("lt", c),
      contains: (c: string) => op("contains", c),
      or: () => q,
      order: () => q,
      limit: () => q,
      range: () => q,
      async maybeSingle() {
        const { data, error } = answer();
        return { data: data?.[0] ?? null, error };
      },
      then(resolve: (v: unknown) => unknown) {
        return resolve(answer());
      },
    };
    return q;
  };
  return {
    supabaseAdmin: {
      from: query,
      auth: {
        admin: {
          listUsers: async () => h.listUsers,
          getUserById: async () => h.getUserById,
        },
      },
    },
  };
});

import { failureBehind } from "./error-report";
import { isReportableServerFnError } from "./error-report-middleware";
import { countRows } from "./superadmin.server";
import {
  superadminAuditLog,
  superadminListPayments,
  superadminListQueues,
  superadminListSettings,
  superadminListUsers,
  superadminOverview,
  superadminSportActivity,
  superadminUserDetail,
} from "./superadmin.functions";
import { superadminAttention } from "./superadmin-attention.functions";
import { superadminReelsWorkerStatus } from "./superadmin-reels.functions";
import { superadminImageStats, superadminListImages } from "./superadmin-images.functions";

const USER = "11111111-1111-4111-8111-111111111111";
const OTHER = "33333333-3333-4333-8333-333333333333";
const context = {
  userId: "22222222-2222-4222-8222-222222222222",
  supabase: {
    rpc: async (name: string) =>
      name === "is_superadmin" ? { data: true, error: null } : { data: h.storageRows, error: null },
  },
};

// A server function is its handler here.
type Run<T> = (arg: { data: unknown; context: unknown }) => Promise<T>;
function call<T>(fn: (...args: never[]) => Promise<T>, data: unknown = {}): Promise<T> {
  return (fn as unknown as Run<T>)({ data, context });
}

/** Makes the reads of `table` that match `when` fail as a missing table does. */
function failRead(table: string, when: (r: Read) => boolean = () => true): Failure {
  const error = { message: `relation "public.${table}" does not exist`, code: "42P01" };
  h.failing.push({ when: (r) => r.table === table && when(r), error });
  return error;
}

async function rejectionOf(run: Promise<unknown>): Promise<unknown> {
  return run.then(
    () => null,
    (e: unknown) => e,
  );
}

/** The call rejects with exactly `words`, no database text, and keeps `failure` for the error report. */
async function expectReadError(run: Promise<unknown>, words: string, failure: Failure) {
  const err = await rejectionOf(run);
  expect(err).toBeInstanceOf(Error);
  expect((err as Error).message).toBe(words);
  expect((err as Error).message).not.toMatch(/relation|does not exist|42P01/);
  if (failure.message) expect((err as Error).message).not.toContain(failure.message);
  expect(failureBehind(err)).toBe(failure);
}

/** A count of `table` came back with no count: the call rejects, and the report names the table. */
async function expectCountError(run: Promise<unknown>, table: string) {
  const err = await rejectionOf(run);
  expect(err).toBeInstanceOf(Error);
  expect((err as Error).message).toBe("Couldn't load the counts.");
  expect(failureBehind(err)).toEqual({ table, status: 204 });
}

beforeEach(() => {
  h.tables = {};
  h.failing = [];
  h.listUsers = { data: { users: [] }, error: null };
  h.getUserById = { data: { user: null }, error: null };
  h.storageRows = [];
});

describe("countRows", () => {
  const admin = (answer: unknown) => ({
    from: () => ({
      select: () => ({ then: (resolve: (v: unknown) => unknown) => resolve(answer) }),
    }),
  });

  it("answers the count, 0 included", async () => {
    await expect(countRows(admin({ count: 0, error: null, status: 200 }), "t")).resolves.toBe(0);
    await expect(countRows(admin({ count: 3, error: null, status: 200 }), "t")).resolves.toBe(3);
  });

  it("throws on a read error instead of answering 0", async () => {
    // postgrest-js reads no body for a HEAD: a 500 or 401 comes back with an empty message.
    const failure = { message: "" };
    await expectReadError(
      countRows(admin({ count: null, error: failure, status: 500 }), "t"),
      "Couldn't load the counts.",
      failure,
    );
  });

  it("throws when there is no count, as postgrest-js answers a HEAD 404 (a missing table)", async () => {
    const err = await rejectionOf(
      countRows(admin({ data: null, count: null, error: null, status: 204 }), "parent_requests"),
    );
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe("Couldn't load the counts.");
    expect(failureBehind(err)).toEqual({ table: "parent_requests", status: 204 });
    // error-report-middleware files it.
    expect(isReportableServerFnError(failureBehind(err))).toBe(true);
  });
});

describe("superadminListSettings", () => {
  it("rejects when app_settings can't be read", async () => {
    const failure = failRead("app_settings");
    await expectReadError(call(superadminListSettings), "Couldn't load the settings.", failure);
  });

  it("returns the stored rows", async () => {
    h.tables.app_settings = [{ key: "maintenance", value: { enabled: false } }];
    await expect(call(superadminListSettings)).resolves.toEqual({
      settings: [{ key: "maintenance", value: { enabled: false } }],
    });
  });

  it("returns no settings for an empty table", async () => {
    await expect(call(superadminListSettings)).resolves.toEqual({ settings: [] });
  });
});

describe("superadminListQueues", () => {
  it.each(["join_requests", "game_position_waitlist", "org_member_requests"])(
    "rejects when %s can't be read",
    async (table) => {
      const failure = failRead(table);
      await expectReadError(call(superadminListQueues), "Couldn't load the live queues.", failure);
    },
  );

  it("returns each queue, and empty queues as []", async () => {
    h.tables.join_requests = [{ id: "j1", status: "pending" }];
    await expect(call(superadminListQueues)).resolves.toEqual({
      joins: [{ id: "j1", status: "pending" }],
      waitlist: [],
      orgRequests: [],
    });
  });

  it("no longer reads highlight_reels, which the Live queues card never showed", async () => {
    failRead("highlight_reels");
    const queues = await call(superadminListQueues);
    expect(queues).not.toHaveProperty("reels");
  });
});

describe("superadminAuditLog", () => {
  it("rejects when admin_audit_log can't be read", async () => {
    const failure = failRead("admin_audit_log");
    await expectReadError(call(superadminAuditLog), "Couldn't load the audit log.", failure);
  });

  it("returns the rows and their total", async () => {
    h.tables.admin_audit_log = [{ id: "a1", action: "role.grant" }];
    await expect(call(superadminAuditLog)).resolves.toEqual({
      rows: [{ id: "a1", action: "role.grant" }],
      total: 1,
    });
  });

  it("returns no rows for an empty log", async () => {
    await expect(call(superadminAuditLog)).resolves.toEqual({ rows: [], total: 0 });
  });
});

describe("superadminListUsers", () => {
  beforeEach(() => {
    h.tables.profiles = [{ id: USER, display_name: "Sam" }];
    h.tables.user_roles = [{ user_id: USER, role: "superadmin" }];
    h.listUsers = { data: { users: [{ id: USER, email: "sam@example.com" }] }, error: null };
  });

  it("rejects when profiles can't be read", async () => {
    const failure = failRead("profiles");
    await expectReadError(call(superadminListUsers), "Couldn't load accounts.", failure);
  });

  it("rejects when user_roles can't be read, instead of showing a superadmin as a member", async () => {
    const failure = failRead("user_roles");
    await expectReadError(call(superadminListUsers), "Couldn't load accounts.", failure);
  });

  it("rejects when the sign-in records can't be listed", async () => {
    const failure = { name: "AuthRetryableFetchError", message: "upstream timeout", status: 503 };
    h.listUsers = { data: { users: [] }, error: failure };
    await expectReadError(call(superadminListUsers), "Couldn't load accounts.", failure);
  });

  it("returns each account with its roles and email", async () => {
    await expect(call(superadminListUsers)).resolves.toEqual({
      total: 1,
      users: [{ id: USER, display_name: "Sam", email: "sam@example.com", roles: ["superadmin"] }],
    });
  });

  it("returns no accounts for an empty table", async () => {
    h.tables = {};
    await expect(call(superadminListUsers)).resolves.toEqual({ total: 0, users: [] });
  });
});

describe("superadminUserDetail", () => {
  const detail = () => call(superadminUserDetail, { userId: USER });

  beforeEach(() => {
    h.tables.profiles = [{ id: USER, display_name: "Sam", suspended_at: null }];
    h.tables.user_roles = [{ user_id: USER, role: "admin" }];
    h.getUserById = {
      data: { user: { id: USER, email: "sam@example.com", last_sign_in_at: null } },
      error: null,
    };
  });

  it.each([
    "profiles",
    "user_roles",
    "teams",
    "trainer_orgs",
    "hosted_games",
    "player_availabilities",
    "user_reports",
    "user_blocks",
    "purchases",
    "subscriptions",
  ])("rejects when %s can't be read", async (table) => {
    const failure = failRead(table);
    await expectReadError(detail(), "Couldn't load this account.", failure);
  });

  it("returns the account", async () => {
    const result = await detail();
    expect(result.profile).toMatchObject({ id: USER, display_name: "Sam" });
    expect(result.email).toBe("sam@example.com");
    expect(result.roles).toEqual(["admin"]);
    expect(result.teams).toEqual([]);
  });

  it.each([
    [
      "404 user_not_found",
      { name: "AuthApiError", message: "User not found", status: 404, code: "user_not_found" },
    ],
    [
      "404 with no code (older GoTrue)",
      { name: "AuthApiError", message: "User not found", status: 404 },
    ],
  ])("opens a profile whose sign-in record is gone (%s) with no email", async (_label, error) => {
    h.getUserById = { data: { user: null }, error };
    const result = await detail();
    expect(result.email).toBeNull();
    expect(result.profile).toMatchObject({ id: USER });
    expect(result.roles).toEqual(["admin"]);
  });

  it.each([
    [
      "500",
      {
        name: "AuthApiError",
        message: "Database error loading user",
        status: 500,
        code: "unexpected_failure",
      },
    ],
    [
      "401 not_admin",
      { name: "AuthApiError", message: "User not allowed", status: 401, code: "not_admin" },
    ],
    [
      "503 retryable",
      { name: "AuthRetryableFetchError", message: "upstream timeout", status: 503 },
    ],
    [
      "404 other code",
      { name: "AuthApiError", message: "Not found", status: 404, code: "not_found" },
    ],
    [
      "404 from the gateway",
      { name: "AuthApiError", message: "no Route matched with those values", status: 404 },
    ],
  ])("rejects on any other sign-in record failure (%s)", async (_label, failure) => {
    h.getUserById = { data: { user: null }, error: failure };
    await expectReadError(detail(), "Couldn't load this account.", failure);
  });

  it("returns profile null for a missing profile row", async () => {
    h.tables.profiles = [{ id: OTHER, display_name: "Someone else" }];
    const result = await detail();
    expect(result.profile).toBeNull();
  });
});

describe("superadminOverview", () => {
  it.each(["profiles", "hosted_games", "user_reports", "payment_submissions"])(
    "rejects when %s can't be counted",
    async (table) => {
      failRead(table, (r) => r.head);
      await expectCountError(call(superadminOverview), table);
    },
  );

  it.each([
    ["profiles", (r: Read) => r.cols === "account_type"],
    ["auth_signin_events", () => true],
    ["location_denial_events", () => true],
    ["admin_audit_log", () => true],
  ])("rejects when the recent %s read fails", async (table, when) => {
    const failure = failRead(table, when);
    await expectReadError(call(superadminOverview), "Couldn't load the overview stats.", failure);
  });

  it("answers zeros and empty lists for an empty database", async () => {
    const result = await call(superadminOverview);
    expect(Object.values(result.counts).every((n) => n === 0)).toBe(true);
    expect(result).toMatchObject({ byType: {}, signins: [], denials: [], recentAudit: [] });
  });
});

describe("superadminAttention", () => {
  it.each([
    "user_reports",
    "birthday_correction_requests",
    "parent_requests",
    "profiles",
    "listing_claims",
    "legal_documents",
    "highlight_reels",
  ])("rejects when %s can't be counted, instead of showing 0", async (table) => {
    failRead(table);
    await expectCountError(call(superadminAttention), table);
  });

  it("answers 0 for empty queues", async () => {
    await expect(call(superadminAttention)).resolves.toEqual({
      newReports: 0,
      birthdayCorrections: 0,
      guardianRequests: 0,
      ageReviews: 0,
      pendingClaims: 0,
      legalDrafts: 0,
      stuckReels: 0,
    });
  });
});

describe("superadminSportActivity", () => {
  it.each(["hosted_games", "teams"])("rejects when %s can't be counted", async (table) => {
    failRead(table);
    await expectCountError(call(superadminSportActivity), table);
  });

  it("answers a row per sport for an empty database", async () => {
    const { rows } = await call(superadminSportActivity);
    expect(rows.length).toBeGreaterThan(0);
  });
});

describe("superadminReelsWorkerStatus", () => {
  it("rejects when highlight_reels can't be counted", async () => {
    failRead("highlight_reels", (r) => r.head);
    await expectCountError(call(superadminReelsWorkerStatus), "highlight_reels");
  });

  it.each([
    ["last activity", (r: Read) => r.cols === "processing_started_at"],
    ["failed rows", (r: Read) => !r.head && r.eqs.status === "failed"],
    ["stuck rows", (r: Read) => !r.head && r.ops.includes("lt:processing_started_at")],
    ["exhausted rows", (r: Read) => !r.head && r.ops.includes("gte:attempts")],
  ])("rejects when the %s read fails", async (_label, when) => {
    const failure = failRead("highlight_reels", when);
    await expectReadError(
      call(superadminReelsWorkerStatus),
      "Couldn't load the reels worker status.",
      failure,
    );
  });

  it("answers an idle worker for an empty queue", async () => {
    await expect(call(superadminReelsWorkerStatus)).resolves.toMatchObject({
      counts: { processing: 0, failed: 0, stuck: 0, exhausted: 0 },
      lastActivityAt: null,
      problems: [],
    });
  });
});

describe("superadminListPayments", () => {
  it.each([
    "purchases",
    "subscriptions",
    "payment_submissions",
    "host_payment_methods",
    "game_payment_settings",
    "payment_verification_events",
  ])("rejects when %s can't be read", async (table) => {
    const failure = failRead(table);
    await expectReadError(call(superadminListPayments), "Couldn't load payments.", failure);
  });

  it("returns each list, and empty tables as []", async () => {
    h.tables.payment_submissions = [{ id: "s1", status: "pending" }];
    await expect(call(superadminListPayments)).resolves.toEqual({
      purchases: [],
      subscriptions: [],
      submissions: [{ id: "s1", status: "pending" }],
      methods: [],
      settings: [],
      events: [],
    });
  });
});

describe("superadminImageStats", () => {
  it("rejects when image_moderation can't be read, instead of showing 0 pending", async () => {
    const failure = failRead("image_moderation");
    await expectReadError(call(superadminImageStats), "Couldn't load the image counts.", failure);
  });

  it("counts each status", async () => {
    h.tables.image_moderation = [
      { bucket: "avatars", status: "pending" },
      { bucket: "game-covers", status: "pending" },
      { bucket: "covers", status: "kept" },
    ];
    await expect(call(superadminImageStats)).resolves.toEqual({
      pending: 2,
      kept: 1,
      quarantined: 0,
      removed: 0,
    });
  });

  it("counts image buckets only, so held reel media never raises the Quarantined count", async () => {
    h.tables.image_moderation = [
      { bucket: "avatars", status: "quarantined" },
      { bucket: "highlight-videos", status: "quarantined" },
      { bucket: "highlight-videos", status: "quarantined" },
      { bucket: "highlight-videos", status: "kept" },
    ];
    await expect(call(superadminImageStats)).resolves.toEqual({
      pending: 0,
      kept: 0,
      quarantined: 1,
      removed: 0,
    });
  });

  it("counts held uploads in image-staging, which the list shows, alongside the image buckets", async () => {
    h.tables.image_moderation = [
      { bucket: "avatars", status: "kept" },
      { bucket: "image-staging", status: "quarantined" },
      { bucket: "image-staging", status: "pending" },
      { bucket: "highlight-videos", status: "quarantined" },
    ];
    await expect(call(superadminImageStats)).resolves.toEqual({
      pending: 1,
      kept: 1,
      quarantined: 1,
      removed: 0,
    });
  });
});

describe("superadminListImages owner lookup", () => {
  beforeEach(() => {
    h.storageRows = [{ bucket_id: "avatars", name: "a.png", owner: USER, total: 1 }];
    h.tables.profiles = [{ id: USER, display_name: "Sam", username: "sam", suspended_at: null }];
  });

  it("rejects when the owners' profiles can't be read", async () => {
    const failure = failRead("profiles");
    await expectReadError(call(superadminListImages), "Couldn't load images.", failure);
  });

  it("names each image's owner", async () => {
    const { total, images } = await call(superadminListImages);
    expect(total).toBe(1);
    expect(images[0].owner).toMatchObject({ id: USER, display_name: "Sam" });
  });
});
