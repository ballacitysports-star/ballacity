/**
 * Shared test account fixtures for multi-user E2E flows.
 *
 * These accounts are seeded via `seedTestAccounts` (admin-gated server fn).
 * Passwords are intentionally non-secret — they exist only on seeded
 * fixture accounts used for notification/messaging E2E tests.
 */
export const TEST_ACCOUNTS = [
  {
    key: "host",
    email: "e2e-host@lovable.test",
    password: "E2E-host-pass-2026!",
    displayName: "E2E Host",
    role: "host" as const,
    sport: "Basketball",
    skill: "Intermediate",
    city: "Brooklyn, NY",
  },
  {
    key: "player",
    email: "e2e-player@lovable.test",
    password: "E2E-player-pass-2026!",
    displayName: "E2E Player",
    role: "player" as const,
    sport: "Basketball",
    skill: "Intermediate",
    city: "Brooklyn, NY",
  },
  {
    key: "player2",
    email: "e2e-player2@lovable.test",
    password: "E2E-player2-pass-2026!",
    displayName: "E2E Player Two",
    role: "player" as const,
    sport: "Soccer",
    skill: "Advanced",
    city: "Queens, NY",
  },
] as const;

export type TestAccountKey = (typeof TEST_ACCOUNTS)[number]["key"];

export function getTestAccount(key: TestAccountKey) {
  const acct = TEST_ACCOUNTS.find((a) => a.key === key);
  if (!acct) throw new Error(`Unknown test account: ${key}`);
  return acct;
}

/**
 * The superadmin fixture for the superadmin E2E specs (superadmin-funnel, free-mode-superadmin). Owner decisions
 * 2026-11-29 and 2026-12-27 (docs/product/open-items.md): it may exist on the E2E sandbox and on the throwaway database
 * the tests start (e2e/local-stack) only, with its password committed here like the others.
 *
 * It is kept out of TEST_ACCOUNTS on purpose. Every loop over TEST_ACCOUNTS seeds or signs in on every allowed
 * target, any local Supabase included, and this account must never be created anywhere but on those two. The two seeds
 * add it only after their own check: superadminFixtureAllowed in seed-target.ts for seedTestAccounts, which allows the
 * sandbox alone, and e2e/global-setup.ts, which asks for the target guard's verdict and, on a local target, for the
 * key only that throwaway stack has. Both grant the role by a user_roles row, as superadminSetRole does.
 */
export const SUPERADMIN_TEST_ACCOUNT = {
  key: "superadmin",
  email: "e2e-superadmin@lovable.test",
  password: "E2E-superadmin-pass-2026!",
  displayName: "E2E Superadmin",
  role: "superadmin",
  sport: "Basketball",
  skill: "Intermediate",
  city: "Brooklyn, NY",
} as const;
