/**
 * The superadmin fixture account (SUPERADMIN_TEST_ACCOUNT in src/lib/test-fixtures.ts), on the E2E sandbox and on the
 * throwaway database of e2e/local-stack only.
 *
 * Owner decisions (docs/product/open-items.md): a superadmin fixture whose password is committed to source may exist on
 * staging (2026-11-29) and on the throwaway databases the tests run on (2026-12-27), and nowhere else. The target guard
 * calls every loopback URL local, which is enough for the other fixtures but not for this one: such a URL can also be a
 * developer's own `supabase start` or a proxy to a hosted project. So on a local target both halves here also ask for
 * the keys that the stack itself minted (mintedByLocalStack), which no other backend accepts:
 *
 *  - seedSuperadminFixture runs from e2e/global-setup.ts with the target the guard has already verified and the service
 *    role key that writes. It creates the account only on the sandbox or the throwaway stack, and grants the role by a
 *    user_roles row, the way superadminSetRole and scripts/bootstrap-superadmin.mjs do. There is no other path that
 *    grants it.
 *  - superadminFixtureExpected tells the specs whether this run's backend is one of the two, so they run there and skip
 *    elsewhere. They do not skip because seeding failed: a failed grant should fail the specs, not hide behind a skip.
 */
import { SUPERADMIN_TEST_ACCOUNT } from "../../src/lib/test-fixtures";
import {
  mintedByLocalStack,
  NON_PRODUCTION_E2E_PROJECT_REFS,
  normalizeRef,
  refFromSupabaseUrl,
  type E2eTarget,
} from "../safety/target-guard";

type RoleWriteResult = { error: { message: string } | null };

export type SuperadminFixtureDeps = {
  /** global-setup's upsertAccount: creates or refreshes the account, its birthday and legal acceptance. */
  upsertAccount: (acct: {
    email: string;
    password: string;
    displayName: string;
  }) => Promise<string | null>;
  /** Writes the user_roles row { user_id, role: "superadmin" } with the service role. */
  grantSuperadmin: (userId: string) => PromiseLike<RoleWriteResult>;
  warn?: (message: string) => void;
};

/**
 * Seeds the superadmin fixture when, and only when, the verified target is the sandbox, or is local and
 * `serviceRoleKey` (the key `deps` writes with) is the throwaway stack's own. Returns the account id, or null when it
 * was not seeded (another target, or a failure that has been warned about).
 */
export async function seedSuperadminFixture(
  target: E2eTarget,
  serviceRoleKey: string,
  deps: SuperadminFixtureDeps,
): Promise<string | null> {
  const allowed =
    target.kind === "sandbox"
      ? NON_PRODUCTION_E2E_PROJECT_REFS.map(normalizeRef).includes(normalizeRef(target.ref))
      : target.kind === "local" && mintedByLocalStack(serviceRoleKey, "service_role");
  if (!allowed) return null;
  const warn = deps.warn ?? ((m: string) => console.warn(m));
  const id = await deps.upsertAccount(SUPERADMIN_TEST_ACCOUNT);
  if (!id) {
    warn(
      `[e2e global-setup] No superadmin fixture account; the superadmin specs will fail at sign-in.`,
    );
    return null;
  }
  let error: { message: string } | null;
  try {
    ({ error } = await deps.grantSuperadmin(id));
  } catch (err) {
    error = { message: err instanceof Error ? err.message : String(err) };
  }
  if (error) {
    warn(
      `[e2e global-setup] Could not grant the superadmin role to ${SUPERADMIN_TEST_ACCOUNT.email}: ${error.message}. ` +
        "The superadmin specs will fail.",
    );
    return null;
  }
  return id;
}

/**
 * Whether this run's backend is one the fixture is seeded on, read from what the target guard checks. The sandbox: both
 * URLs name it. The throwaway stack: both URLs are local and both publishable keys are the ones it minted (the service
 * role key is gone by the time a spec runs). Another local Supabase, a missing value or anything else is false.
 */
export function superadminFixtureExpected(env: Record<string, string | undefined>): boolean {
  const sandboxes = NON_PRODUCTION_E2E_PROJECT_REFS.map(normalizeRef);
  const refs = [env.SUPABASE_URL, env.VITE_SUPABASE_URL].map((u) =>
    u?.trim() ? refFromSupabaseUrl(u) : null,
  );
  if (refs.every((ref) => ref === "local")) {
    const keys = [env.SUPABASE_PUBLISHABLE_KEY, env.VITE_SUPABASE_PUBLISHABLE_KEY];
    return keys.every((key) => mintedByLocalStack(key, "anon"));
  }
  return refs.every((ref) => ref !== null && ref !== "local" && sandboxes.includes(ref));
}
