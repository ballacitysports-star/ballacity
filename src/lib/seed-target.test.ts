/**
 * seedTestAccounts creates accounts with known passwords. It must never run against production. Production is
 * recognised by the project ref in SUPABASE_URL, the same rule the E2E target guard uses.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  NON_PRODUCTION_E2E_PROJECT_REFS,
  PRODUCTION_PROJECT_REFS,
} from "../../e2e/safety/target-guard";
import { readFileSync } from "node:fs";
import {
  SEED_ALLOWED_PROJECT_REFS,
  seedTargetRefusal,
  superadminFixtureAllowed,
} from "./seed-target";
import { SUPERADMIN_TEST_ACCOUNT, TEST_ACCOUNTS } from "./test-fixtures";

const PROD = `https://${PRODUCTION_PROJECT_REFS[0]}.supabase.co`;
const SANDBOX = `https://${NON_PRODUCTION_E2E_PROJECT_REFS[0]}.supabase.co`;

const h = vi.hoisted(() => ({
  adminTouched: false,
  rpcCalled: false,
  // When set, the service-role client is this recording stand-in instead of the one that throws.
  fake: null as Record<PropertyKey, unknown> | null,
}));

vi.mock("@tanstack/react-start", () => ({
  createServerFn: () => {
    const b = {
      middleware() {
        return b;
      },
      handler(fn: (ctx: { context: unknown }) => unknown) {
        return (arg: { context: unknown }) => fn(arg);
      },
    };
    return b;
  },
}));
vi.mock("@/integrations/supabase/auth-middleware", () => ({ requireSupabaseAuth: {} }));
vi.mock("@/integrations/supabase/client.server", () => ({
  supabaseAdmin: new Proxy(
    {},
    {
      get(_target, prop) {
        h.adminTouched = true;
        if (h.fake) return h.fake[prop];
        throw new Error("the service-role client must not be used");
      },
    },
  ),
}));

import { seedTestAccounts } from "./seed-test-accounts.functions";

const run = () =>
  (seedTestAccounts as unknown as (arg: { context: unknown }) => Promise<unknown>)({
    context: {
      userId: "11111111-1111-4111-8111-111111111111",
      supabase: {
        rpc: async () => {
          h.rpcCalled = true;
          return { data: true, error: null };
        },
      },
    },
  });

describe("seedTargetRefusal", () => {
  it("refuses production", () => {
    expect(seedTargetRefusal(PROD)).toMatch(/never in production/);
    expect(seedTargetRefusal(PROD.toUpperCase())).toMatch(/never in production/);
  });

  it("refuses an unknown project, a missing URL and a URL it cannot read", () => {
    expect(seedTargetRefusal("https://bbbbbbbbbbbbbbbbbbbb.supabase.co")).not.toBeNull();
    expect(seedTargetRefusal(undefined)).not.toBeNull();
    expect(seedTargetRefusal("")).not.toBeNull();
    expect(seedTargetRefusal("not a url")).not.toBeNull();
  });

  it("allows exactly the E2E guard's sandbox projects, and never names production", () => {
    expect([...SEED_ALLOWED_PROJECT_REFS].sort()).toEqual(
      [...NON_PRODUCTION_E2E_PROJECT_REFS].sort(),
    );
    const source = readFileSync(new URL("./seed-target.ts", import.meta.url), "utf8");
    for (const ref of PRODUCTION_PROJECT_REFS) expect(source).not.toContain(ref);
    expect(source).not.toMatch(/from\s+["'][^"']*e2e\//);
  });

  it("allows a local Supabase and the E2E sandbox", () => {
    expect(seedTargetRefusal("http://127.0.0.1:54321")).toBeNull();
    expect(seedTargetRefusal("http://localhost:54321")).toBeNull();
    expect(seedTargetRefusal(SANDBOX)).toBeNull();
  });
});

describe("seedTestAccounts in production", () => {
  beforeEach(() => {
    h.adminTouched = false;
    h.rpcCalled = false;
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("refuses before it checks roles or touches the database", async () => {
    vi.stubEnv("SUPABASE_URL", PROD);
    await expect(run()).rejects.toThrow(/never in production/);
    expect(h.rpcCalled).toBe(false);
    expect(h.adminTouched).toBe(false);
  });

  it("refuses when the server has no SUPABASE_URL", async () => {
    vi.stubEnv("SUPABASE_URL", "");
    await expect(run()).rejects.toThrow(/local Supabase or the E2E sandbox/);
    expect(h.adminTouched).toBe(false);
  });

  it("goes on to the admin check on the sandbox", async () => {
    vi.stubEnv("SUPABASE_URL", SANDBOX);
    // Past the target gate, the admin gate passes and the first service-role call hits the stand-in.
    await expect(run()).rejects.toThrow(/must not be used/);
    expect(h.rpcCalled).toBe(true);
  });
});

type Write = { table: string; op: string; payload: unknown };

/** A service-role client that records the accounts it creates and the rows it writes, and finds nothing existing. */
function recordingAdmin() {
  const created: string[] = [];
  const writes: Write[] = [];
  let n = 0;
  const from = (table: string) => {
    const chain: Record<string, unknown> = {};
    const self = () => chain;
    const write = (op: string) => (payload: unknown) => {
      writes.push({ table, op, payload });
      return chain;
    };
    Object.assign(chain, {
      select: self,
      eq: self,
      like: self,
      limit: self,
      upsert: write("upsert"),
      insert: write("insert"),
      update: write("update"),
      then: (ok: (v: unknown) => unknown, fail: (e: unknown) => unknown) =>
        Promise.resolve({ data: [], error: null }).then(ok, fail),
    });
    return chain;
  };
  const client = {
    auth: {
      admin: {
        listUsers: async () => ({ data: { users: [] }, error: null }),
        createUser: async ({ email }: { email: string }) => {
          created.push(email);
          const id = `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`;
          return { data: { user: { id, email } }, error: null };
        },
        updateUserById: async () => ({ data: null, error: null }),
      },
    },
    from,
  };
  return { created, writes, client };
}

type SeedResult = { accounts: Array<{ key: string; email: string; userId: string }> };

describe("superadminFixtureAllowed", () => {
  it("allows only the E2E sandbox", () => {
    expect(superadminFixtureAllowed(SANDBOX)).toBe(true);
    expect(superadminFixtureAllowed(SANDBOX.toUpperCase())).toBe(true);
  });

  it("refuses a local Supabase, production, an unknown project and a missing or unreadable URL", () => {
    expect(superadminFixtureAllowed("http://127.0.0.1:54321")).toBe(false);
    expect(superadminFixtureAllowed("http://localhost:54321")).toBe(false);
    expect(superadminFixtureAllowed(PROD)).toBe(false);
    expect(superadminFixtureAllowed("https://bbbbbbbbbbbbbbbbbbbb.supabase.co")).toBe(false);
    expect(superadminFixtureAllowed(undefined)).toBe(false);
    expect(superadminFixtureAllowed("")).toBe(false);
    expect(superadminFixtureAllowed("not a url")).toBe(false);
  });
});

describe("seedTestAccounts and the superadmin fixture", () => {
  beforeEach(() => {
    h.adminTouched = false;
    h.rpcCalled = false;
    h.fake = null;
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    h.fake = null;
  });

  it("is kept out of TEST_ACCOUNTS, so loops over the shared fixtures never create it", () => {
    expect(TEST_ACCOUNTS.map((a) => a.email)).not.toContain(SUPERADMIN_TEST_ACCOUNT.email);
    expect(TEST_ACCOUNTS.map((a) => a.key)).not.toContain(SUPERADMIN_TEST_ACCOUNT.key);
  });

  it("on the sandbox, creates the superadmin fixture and grants the role through user_roles", async () => {
    vi.stubEnv("SUPABASE_URL", SANDBOX);
    const rec = recordingAdmin();
    h.fake = rec.client;

    const res = (await run()) as SeedResult;

    expect(rec.created).toEqual([
      ...TEST_ACCOUNTS.map((a) => a.email),
      SUPERADMIN_TEST_ACCOUNT.email,
    ]);
    const superadmin = res.accounts.find((a) => a.key === SUPERADMIN_TEST_ACCOUNT.key);
    expect(superadmin?.email).toBe(SUPERADMIN_TEST_ACCOUNT.email);
    const roleWrites = rec.writes.filter((w) => w.table === "user_roles");
    expect(roleWrites).toEqual([
      {
        table: "user_roles",
        op: "upsert",
        payload: { user_id: superadmin!.userId, role: "superadmin" },
      },
    ]);
  });

  it("on a local Supabase, seeds the shared fixtures but never the superadmin fixture or any role", async () => {
    vi.stubEnv("SUPABASE_URL", "http://127.0.0.1:54321");
    const rec = recordingAdmin();
    h.fake = rec.client;

    const res = (await run()) as SeedResult;

    expect(rec.created).toEqual(TEST_ACCOUNTS.map((a) => a.email));
    expect(rec.created).not.toContain(SUPERADMIN_TEST_ACCOUNT.email);
    expect(res.accounts.map((a) => a.key)).not.toContain(SUPERADMIN_TEST_ACCOUNT.key);
    expect(rec.writes.filter((w) => w.table === "user_roles")).toEqual([]);
  });

  it.each([
    ["production", PROD],
    ["an unknown project", "https://bbbbbbbbbbbbbbbbbbbb.supabase.co"],
    ["a missing URL", ""],
  ])(
    "on %s, creates nothing at all, even with a working service-role client",
    async (_label, url) => {
      vi.stubEnv("SUPABASE_URL", url);
      const rec = recordingAdmin();
      h.fake = rec.client;

      await expect(run()).rejects.toThrow(/local Supabase or the E2E sandbox/);
      expect(h.adminTouched).toBe(false);
      expect(rec.created).toEqual([]);
      expect(rec.writes).toEqual([]);
    },
  );
});
