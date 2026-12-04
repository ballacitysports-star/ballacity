/**
 * The superadmin fixture account (SUPERADMIN_TEST_ACCOUNT in src/lib/test-fixtures.ts) on the E2E sandbox only.
 *
 * Owner decision 2026-11-29 (docs/product/open-items.md): a superadmin fixture whose password is committed to source
 * may exist on staging, and nowhere else. A local Supabase is an allowed E2E target for every other fixture, but not
 * for this one, so both halves here key off the sandbox and nothing weaker:
 *
 *  - seedSuperadminFixture runs from e2e/global-setup.ts with the target the guard has already verified. It creates
 *    the account only when that target is the sandbox, and grants the role by a user_roles row, the way
 *    superadminSetRole and scripts/bootstrap-superadmin.mjs do. There is no other path that grants it.
 *  - superadminFixtureExpected tells the specs whether this run's backend is the sandbox, so they run there and
 *    skip on a local stack. They do not skip because seeding failed: a failed grant on the sandbox should fail the
 *    specs, not hide behind a skip.
 */
import { SUPERADMIN_TEST_ACCOUNT } from "../../src/lib/test-fixtures";
import {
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
 * Seeds the superadmin fixture when, and only when, the verified target is the sandbox. Returns the account id, or
 * null when it was not seeded (another target, or a failure that has been warned about).
 */
export async function seedSuperadminFixture(
  target: E2eTarget,
  deps: SuperadminFixtureDeps,
): Promise<string | null> {
  if (target.kind !== "sandbox") return null;
  if (!NON_PRODUCTION_E2E_PROJECT_REFS.map(normalizeRef).includes(normalizeRef(target.ref))) {
    return null;
  }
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
 * Whether the backend this run uses is the E2E sandbox, read from the same URLs the target guard checks. Both must
 * name a sandbox project; a local stack, a missing URL or anything else is false.
 */
export function superadminFixtureExpected(env: Record<string, string | undefined>): boolean {
  const sandboxes = NON_PRODUCTION_E2E_PROJECT_REFS.map(normalizeRef);
  const urls = [env.SUPABASE_URL, env.VITE_SUPABASE_URL];
  return urls.every((u) => {
    const ref = u?.trim() ? refFromSupabaseUrl(u) : null;
    return ref !== null && ref !== "local" && sandboxes.includes(ref);
  });
}
