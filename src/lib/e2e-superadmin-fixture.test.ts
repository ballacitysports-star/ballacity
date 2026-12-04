/**
 * e2e/global-setup.ts seeds the superadmin fixture through seedSuperadminFixture. The account has a committed password
 * and the superadmin role, so it must be created on the verified E2E sandbox and nowhere else: not on a local stack,
 * not on any other project.
 */
import { describe, expect, it, vi } from "vitest";
import {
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
    await expect(seedSuperadminFixture({ kind: "sandbox", ref: SANDBOX_REF }, d)).resolves.toBe(ID);
    expect(d.upsertAccount).toHaveBeenCalledTimes(1);
    expect(d.upsertAccount).toHaveBeenCalledWith(SUPERADMIN_TEST_ACCOUNT);
    expect(d.grantSuperadmin).toHaveBeenCalledWith(ID);
    expect(d.warn).not.toHaveBeenCalled();
  });

  it("on a local stack, creates nothing and grants nothing", async () => {
    const d = deps();
    await expect(seedSuperadminFixture({ kind: "local" }, d)).resolves.toBeNull();
    expect(d.upsertAccount).not.toHaveBeenCalled();
    expect(d.grantSuperadmin).not.toHaveBeenCalled();
  });

  it("on a project that is not a listed sandbox, creates nothing, even if handed one as a sandbox", async () => {
    for (const ref of [PRODUCTION_PROJECT_REFS[0], "bbbbbbbbbbbbbbbbbbbb"]) {
      const d = deps();
      await expect(seedSuperadminFixture({ kind: "sandbox", ref }, d)).resolves.toBeNull();
      expect(d.upsertAccount).not.toHaveBeenCalled();
      expect(d.grantSuperadmin).not.toHaveBeenCalled();
    }
  });

  it("warns and grants nothing when the account could not be created", async () => {
    const d = deps({ id: null });
    await expect(
      seedSuperadminFixture({ kind: "sandbox", ref: SANDBOX_REF }, d),
    ).resolves.toBeNull();
    expect(d.grantSuperadmin).not.toHaveBeenCalled();
    expect(d.warn).toHaveBeenCalledWith(expect.stringMatching(/No superadmin fixture account/));
  });

  it("warns when the role could not be granted", async () => {
    const d = deps({ grantError: "permission denied" });
    await expect(
      seedSuperadminFixture({ kind: "sandbox", ref: SANDBOX_REF }, d),
    ).resolves.toBeNull();
    expect(d.warn).toHaveBeenCalledWith(expect.stringMatching(/permission denied/));
  });
});

it("warns instead of aborting global setup when the grant throws", async () => {
  const d = deps();
  d.grantSuperadmin.mockRejectedValueOnce(new Error("network down"));
  await expect(seedSuperadminFixture({ kind: "sandbox", ref: SANDBOX_REF }, d)).resolves.toBeNull();
  expect(d.warn).toHaveBeenCalledWith(expect.stringMatching(/network down/));
});

describe("superadminFixtureExpected", () => {
  it("is true only when both URLs name the sandbox", () => {
    expect(superadminFixtureExpected({ SUPABASE_URL: SANDBOX, VITE_SUPABASE_URL: SANDBOX })).toBe(
      true,
    );
    expect(superadminFixtureExpected({ SUPABASE_URL: SANDBOX })).toBe(false);
    expect(
      superadminFixtureExpected({
        SUPABASE_URL: "http://127.0.0.1:54321",
        VITE_SUPABASE_URL: "http://127.0.0.1:54321",
      }),
    ).toBe(false);
    expect(superadminFixtureExpected({ SUPABASE_URL: PROD, VITE_SUPABASE_URL: PROD })).toBe(false);
    expect(superadminFixtureExpected({})).toBe(false);
  });
});
