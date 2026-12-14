/**
 * The reads behind the /admin panel's lists (src/routes/admin.index.tsx). A failed database read is an error, not an
 * empty list: before, each read kept only its data, so a failed read showed "No reels yet", "No reviews" or "None", and
 * a failed roles read showed every account as a member with "Make admin" offered. Each now throws fixed words for the
 * browser and keeps the failure for error-report-middleware (errorInsteadOf). An empty table still answers [], and the
 * admin check still runs first. These run the real server functions with the database faked; a server function is its
 * handler here.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  tables: {} as Record<string, unknown[]>,
  /** The error a read of the table answers, by table. */
  failing: {} as Record<string, unknown>,
  listUsers: null as unknown,
  reads: [] as string[],
  isAdmin: true as unknown,
}));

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
vi.mock("@/integrations/supabase/client.server", () => {
  // Every method chains; awaiting the read answers the table's rows, or its error.
  const from = (table: string) => {
    h.reads.push(table);
    const q: Record<string, unknown> = {};
    for (const m of ["select", "order", "limit"]) q[m] = () => q;
    q.then = (ok: (v: unknown) => unknown, ko: (e: unknown) => unknown) =>
      Promise.resolve(
        table in h.failing
          ? { data: null, error: h.failing[table] }
          : { data: h.tables[table] ?? [], error: null },
      ).then(ok, ko);
    return q;
  };
  return {
    supabaseAdmin: { from, auth: { admin: { listUsers: async () => h.listUsers } } },
  };
});

import { failureBehind } from "./error-report";
import {
  adminListGames,
  adminListPayments,
  adminListReels,
  adminListReviews,
  adminListUsers,
} from "./admin.functions";

const ADMIN = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const USER = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const context = {
  userId: ADMIN,
  supabase: { rpc: async () => ({ data: h.isAdmin, error: null }) },
};

type Run = (arg: { data: unknown; context: unknown }) => Promise<unknown>;
const call = (fn: unknown) => (fn as Run)({ data: undefined, context });

/** Makes every read of `table` answer the database's own text, which must never reach the browser. */
function failRead(table: string) {
  const failure = {
    message: `permission denied for table ${table}: Key (user_id)=(secret-value)`,
    code: "42501",
  };
  h.failing[table] = failure;
  return failure;
}

/** The call rejects with exactly `words`, none of the database's text, and keeps `failure` for the error report. */
async function expectReadError(run: Promise<unknown>, words: string, failure: unknown) {
  const err = await run.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(Error);
  expect((err as Error).message).toBe(words);
  expect((err as Error).message).not.toMatch(/permission denied|secret-value|42501/);
  expect(failureBehind(err)).toBe(failure);
}

beforeEach(() => {
  h.tables = {};
  h.failing = {};
  h.listUsers = { data: { users: [] }, error: null };
  h.reads = [];
  h.isAdmin = true;
});

describe("adminListUsers", () => {
  const WORDS = "Couldn't load the users.";

  beforeEach(() => {
    h.tables.profiles = [{ id: USER, display_name: "Riley", username: "riley" }];
    h.tables.user_roles = [{ user_id: USER, role: "moderator" }];
    h.listUsers = { data: { users: [{ id: USER, email: "riley@example.com" }] }, error: null };
  });

  it("rejects when profiles can't be read", async () => {
    const failure = failRead("profiles");
    await expectReadError(call(adminListUsers), WORDS, failure);
  });

  it("rejects when user_roles can't be read, instead of showing a moderator as a member", async () => {
    const failure = failRead("user_roles");
    await expectReadError(call(adminListUsers), WORDS, failure);
  });

  it("rejects when the sign-in records can't be listed, instead of showing no emails", async () => {
    const failure = { name: "AuthRetryableFetchError", message: "upstream timeout", status: 503 };
    h.listUsers = { data: { users: [] }, error: failure };
    await expectReadError(call(adminListUsers), WORDS, failure);
  });

  it("returns each account with its roles and email, as before", async () => {
    await expect(call(adminListUsers)).resolves.toEqual({
      users: [
        {
          id: USER,
          display_name: "Riley",
          username: "riley",
          email: "riley@example.com",
          roles: ["moderator"],
        },
      ],
    });
  });

  it("returns no accounts for an empty table", async () => {
    h.tables = {};
    await expect(call(adminListUsers)).resolves.toEqual({ users: [] });
  });
});

describe("adminListPayments", () => {
  const WORDS = "Couldn't load the payments.";

  it.each(["purchases", "subscriptions"])("rejects when %s can't be read", async (table) => {
    const failure = failRead(table);
    await expectReadError(call(adminListPayments), WORDS, failure);
  });

  it("returns the purchases and subscriptions, and an empty table as []", async () => {
    h.tables.purchases = [{ id: "p1", product_id: "day_pass" }];
    await expect(call(adminListPayments)).resolves.toEqual({
      purchases: [{ id: "p1", product_id: "day_pass" }],
      subscriptions: [],
    });
  });
});

describe.each([
  {
    name: "adminListReviews",
    fn: adminListReviews,
    table: "reviews",
    field: "reviews",
    words: "Couldn't load the reviews.",
  },
  {
    name: "adminListGames",
    fn: adminListGames,
    table: "game_payment_settings",
    field: "games",
    words: "Couldn't load the games.",
  },
  {
    name: "adminListReels",
    fn: adminListReels,
    table: "highlight_reels",
    field: "reels",
    words: "Couldn't load the reels.",
  },
])("$name", ({ fn, table, field, words }) => {
  it(`rejects when ${table} can't be read`, async () => {
    const failure = failRead(table);
    await expectReadError(call(fn), words, failure);
  });

  it("returns the rows, and an empty table as []", async () => {
    h.tables[table] = [{ id: "row-1" }];
    await expect(call(fn)).resolves.toEqual({ [field]: [{ id: "row-1" }] });
    h.tables = {};
    await expect(call(fn)).resolves.toEqual({ [field]: [] });
  });
});

describe("who may read", () => {
  it.each([adminListUsers, adminListPayments, adminListReviews, adminListGames, adminListReels])(
    "still refuses a non-admin before reading anything (%#)",
    async (fn) => {
      h.isAdmin = false;
      await expect(call(fn)).rejects.toThrow("Forbidden");
      expect(h.reads).toEqual([]);
    },
  );
});
