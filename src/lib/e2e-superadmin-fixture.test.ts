/**
 * e2e/global-setup.ts seeds the superadmin fixture through seedSuperadminFixture. The account has a committed password
 * and the superadmin role, so it must be created on the verified E2E sandbox and on the throwaway database that
 * e2e/local-stack starts, and nowhere else: not on another local Supabase, not on any other project.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
// @ts-expect-error plain ESM without types
import { LOCAL_KEY_ISSUER, generateSecrets, localApiKeys } from "../../e2e/local-stack/lib.mjs";
import {
  LOCAL_STACK_KEY_ISSUER,
  mintedByLocalStack,
  NON_PRODUCTION_E2E_PROJECT_REFS,
  PRODUCTION_PROJECT_REFS,
} from "../../e2e/safety/target-guard";
import {
  seedSuperadminFixture,
  superadminFixtureExpected,
} from "../../e2e/helpers/superadmin-fixture";
import { SUPERADMIN_TEST_ACCOUNT } from "./test-fixtures";

const SANDBOX_REF = NON_PRODUCTION_E2E_PROJECT_REFS[0];
const SANDBOX = `https://${SANDBOX_REF}.supabase.co`;
const PROD = `https://${PRODUCTION_PROJECT_REFS[0]}.supabase.co`;
const ID = "22222222-2222-4222-8222-222222222222";

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
const jwt = (claims: Record<string, unknown>) => `${b64({ alg: "HS256" })}.${b64(claims)}.junk`;
/** The keys a start of the throwaway stack mints, by the function stack.mjs mints them with. */
const STACK: { anon: string; serviceRole: string } = localApiKeys(generateSecrets().jwtSecret);
const SANDBOX_SERVICE = jwt({ iss: "supabase", ref: SANDBOX_REF, role: "service_role" });
/** Service role keys that the throwaway stack did not mint. */
const NOT_THE_STACKS: [string, string][] = [
  [
    "the key of a developer's `supabase start`",
    jwt({ iss: "supabase-demo", role: "service_role" }),
  ],
  ["a new-style key, which says nothing about its project", "sb_secret_abcdefghijklmnop"],
  ["a hosted project's key", jwt({ iss: "supabase", ref: "b".repeat(20), role: "service_role" })],
  [
    "a key with the stack's issuer that names a project",
    jwt({ iss: LOCAL_KEY_ISSUER, ref: "b".repeat(20), role: "service_role" }),
  ],
  ["the stack's publishable key", STACK.anon],
  ["no key", ""],
  ["something that is not a key", "not-a-key"],
];

function deps(opts: { id?: string | null; grantError?: string } = {}) {
  const upsertAccount = vi.fn(async () => (opts.id === undefined ? ID : opts.id));
  const grantSuperadmin = vi.fn(async () => ({
    error: opts.grantError ? { message: opts.grantError } : null,
  }));
  const warn = vi.fn();
  return { upsertAccount, grantSuperadmin, warn };
}

describe("seedSuperadminFixture", () => {
  it("on the sandbox, creates the fixture account and grants it the superadmin role", async () => {
    const d = deps();
    await expect(
      seedSuperadminFixture({ kind: "sandbox", ref: SANDBOX_REF }, SANDBOX_SERVICE, d),
    ).resolves.toBe(ID);
    expect(d.upsertAccount).toHaveBeenCalledTimes(1);
    expect(d.upsertAccount).toHaveBeenCalledWith(SUPERADMIN_TEST_ACCOUNT);
    expect(d.grantSuperadmin).toHaveBeenCalledWith(ID);
    expect(d.warn).not.toHaveBeenCalled();
  });

  it("on the throwaway stack, creates the fixture account and grants it the superadmin role", async () => {
    const d = deps();
    await expect(seedSuperadminFixture({ kind: "local" }, STACK.serviceRole, d)).resolves.toBe(ID);
    expect(d.upsertAccount).toHaveBeenCalledTimes(1);
    expect(d.upsertAccount).toHaveBeenCalledWith(SUPERADMIN_TEST_ACCOUNT);
    expect(d.grantSuperadmin).toHaveBeenCalledWith(ID);
    expect(d.warn).not.toHaveBeenCalled();
  });

  it.each(NOT_THE_STACKS)(
    "on a local target with %s, creates nothing and grants nothing",
    async (_what, serviceRoleKey) => {
      const d = deps();
      await expect(seedSuperadminFixture({ kind: "local" }, serviceRoleKey, d)).resolves.toBeNull();
      expect(d.upsertAccount).not.toHaveBeenCalled();
      expect(d.grantSuperadmin).not.toHaveBeenCalled();
    },
  );

  it("on a project that is not a listed sandbox, creates nothing, even if handed one as a sandbox", async () => {
    for (const ref of [PRODUCTION_PROJECT_REFS[0], "bbbbbbbbbbbbbbbbbbbb"]) {
      for (const serviceRoleKey of [SANDBOX_SERVICE, STACK.serviceRole]) {
        const d = deps();
        await expect(
          seedSuperadminFixture({ kind: "sandbox", ref }, serviceRoleKey, d),
        ).resolves.toBeNull();
        expect(d.upsertAccount).not.toHaveBeenCalled();
        expect(d.grantSuperadmin).not.toHaveBeenCalled();
      }
    }
  });

  it("warns and grants nothing when the account could not be created", async () => {
    const d = deps({ id: null });
    await expect(
      seedSuperadminFixture({ kind: "sandbox", ref: SANDBOX_REF }, SANDBOX_SERVICE, d),
    ).resolves.toBeNull();
    expect(d.grantSuperadmin).not.toHaveBeenCalled();
    expect(d.warn).toHaveBeenCalledWith(expect.stringMatching(/No superadmin fixture account/));
  });

  it("warns when the role could not be granted", async () => {
    const d = deps({ grantError: "permission denied" });
    await expect(
      seedSuperadminFixture({ kind: "local" }, STACK.serviceRole, d),
    ).resolves.toBeNull();
    expect(d.warn).toHaveBeenCalledWith(expect.stringMatching(/permission denied/));
  });
});

it("warns instead of aborting global setup when the grant throws", async () => {
  const d = deps();
  d.grantSuperadmin.mockRejectedValueOnce(new Error("network down"));
  await expect(
    seedSuperadminFixture({ kind: "sandbox", ref: SANDBOX_REF }, SANDBOX_SERVICE, d),
  ).resolves.toBeNull();
  expect(d.warn).toHaveBeenCalledWith(expect.stringMatching(/network down/));
});

it("global setup asks for the sandbox or the stack's own service role key before it seeds the account", () => {
  const setup = readFileSync("e2e/global-setup.ts", "utf8");
  expect(setup.match(/seedSuperadminFixture\(/g)).toHaveLength(1);
  expect(setup).toMatch(
    /if \(\s*target\.kind === "sandbox" \|\|\s*mintedByLocalStack\(SUPABASE_SERVICE_ROLE_KEY, "service_role"\)\s*\) \{\s*await seedSuperadminFixture\(target, SUPABASE_SERVICE_ROLE_KEY, \{/,
  );
  // The key it checks is the one the writes go out with.
  expect(setup).toMatch(/const admin = createClient\(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY,/);
});

describe("mintedByLocalStack", () => {
  it("knows the stack's keys by the issuer stack.mjs mints them with, each for its own role", () => {
    expect(LOCAL_STACK_KEY_ISSUER).toBe(LOCAL_KEY_ISSUER);
    expect(mintedByLocalStack(STACK.serviceRole, "service_role")).toBe(true);
    expect(mintedByLocalStack(STACK.anon, "anon")).toBe(true);
    expect(mintedByLocalStack(STACK.anon, "service_role")).toBe(false);
    expect(mintedByLocalStack(STACK.serviceRole, "anon")).toBe(false);
  });

  it.each(NOT_THE_STACKS)("is false for %s", (_what, key) => {
    expect(mintedByLocalStack(key, "service_role")).toBe(false);
  });

  it("is false when there is no value", () => {
    expect(mintedByLocalStack(undefined, "service_role")).toBe(false);
  });
});

describe("superadminFixtureExpected", () => {
  const LOCAL = "http://127.0.0.1:24321";
  const stackEnv = {
    SUPABASE_URL: LOCAL,
    VITE_SUPABASE_URL: LOCAL,
    SUPABASE_PUBLISHABLE_KEY: STACK.anon,
    VITE_SUPABASE_PUBLISHABLE_KEY: STACK.anon,
  };

  it("is true when both URLs name the sandbox", () => {
    expect(superadminFixtureExpected({ SUPABASE_URL: SANDBOX, VITE_SUPABASE_URL: SANDBOX })).toBe(
      true,
    );
    expect(superadminFixtureExpected({ SUPABASE_URL: SANDBOX })).toBe(false);
    expect(superadminFixtureExpected({ SUPABASE_URL: PROD, VITE_SUPABASE_URL: PROD })).toBe(false);
    expect(superadminFixtureExpected({})).toBe(false);
  });

  it("is true on the throwaway stack, without the service role key, which no spec has", () => {
    expect(superadminFixtureExpected(stackEnv)).toBe(true);
  });

  it("is false on any other local Supabase", () => {
    const demo = jwt({ iss: "supabase-demo", role: "anon" });
    for (const over of [
      { SUPABASE_PUBLISHABLE_KEY: demo, VITE_SUPABASE_PUBLISHABLE_KEY: demo },
      {
        SUPABASE_PUBLISHABLE_KEY: "sb_publishable_abc",
        VITE_SUPABASE_PUBLISHABLE_KEY: "sb_publishable_abc",
      },
      { SUPABASE_PUBLISHABLE_KEY: demo },
      { VITE_SUPABASE_PUBLISHABLE_KEY: demo },
      { SUPABASE_PUBLISHABLE_KEY: undefined },
      { VITE_SUPABASE_PUBLISHABLE_KEY: undefined },
      { SUPABASE_PUBLISHABLE_KEY: STACK.serviceRole },
    ]) {
      expect(
        superadminFixtureExpected({ ...stackEnv, ...over }),
        JSON.stringify(Object.keys(over)),
      ).toBe(false);
    }
  });

  it("is false when the URLs do not agree, whatever the keys", () => {
    for (const over of [
      { SUPABASE_URL: SANDBOX },
      { VITE_SUPABASE_URL: SANDBOX },
      { SUPABASE_URL: PROD },
      { SUPABASE_URL: undefined },
      { VITE_SUPABASE_URL: "not a url" },
    ]) {
      expect(superadminFixtureExpected({ ...stackEnv, ...over })).toBe(false);
    }
  });
});
