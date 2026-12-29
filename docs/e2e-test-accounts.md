# E2E Test Accounts

Fixture accounts for multi-user notification & messaging flows.

## Credentials

Defined in `src/lib/test-fixtures.ts`:

| Key          | Email                       | Password                    | Role       | Where                                          |
| ------------ | --------------------------- | --------------------------- | ---------- | ---------------------------------------------- |
| `host`       | e2e-host@lovable.test       | `E2E-host-pass-2026!`       | host       | sandbox and local                              |
| `player`     | e2e-player@lovable.test     | `E2E-player-pass-2026!`     | player     | sandbox and local                              |
| `player2`    | e2e-player2@lovable.test    | `E2E-player2-pass-2026!`    | player     | sandbox and local                              |
| `superadmin` | e2e-superadmin@lovable.test | `E2E-superadmin-pass-2026!` | superadmin | sandbox and the tests' throwaway database only |

The first three are `TEST_ACCOUNTS`. The superadmin fixture is
`SUPERADMIN_TEST_ACCOUNT`, kept out of that list on purpose (see below).

## The superadmin fixture (sandbox and throwaway database only)

The owner decided (`docs/product/open-items.md`, "Superadmin E2E fixture") that
a superadmin fixture account, with its password committed here like the others,
may exist on staging, which is the E2E sandbox (2026-11-29), and on the
throwaway databases the tests start for themselves, `e2e/local-stack`
(2026-12-27), and nowhere else. It exists so that
`e2e/superadmin-funnel.spec.ts` and `e2e/free-mode-superadmin.spec.ts` run
instead of skipping.

- **Role.** It holds the `superadmin` role through a `user_roles` row, the same
  row `superadminSetRole` and `scripts/bootstrap-superadmin.mjs` write and
  `is_superadmin` reads. Nothing else grants it. Like every superadmin it also
  passes `has_role(_, 'admin')` and `has_role(_, 'moderator')`.
- **Nowhere else.** It is not in `TEST_ACCOUNTS`, because every loop over that
  list seeds or signs in on any local Supabase too. Both seeds add it only after
  their own check. `seedTestAccounts` asks `superadminFixtureAllowed`
  (`src/lib/seed-target.ts`), which is true only for a project in
  `SEED_ALLOWED_PROJECT_REFS`, so never on a local Supabase. `e2e/global-setup.ts`
  passes the target the E2E guard verified, and the service role key it writes
  with, to `seedSuperadminFixture` (`e2e/helpers/superadmin-fixture.ts`), which
  does nothing unless that target is the sandbox, or is local and the key is one
  that `e2e/local-stack/stack.mjs` made (`mintedByLocalStack` in
  `e2e/safety/target-guard.ts`). The stack makes new keys on every start, and
  only that start's database accepts them. A developer's own `supabase start`, a
  proxy to a hosted project, production, an unknown project or a missing URL
  never gets the account. `seed-target.test.ts` and
  `e2e-superadmin-fixture.test.ts` prove both.
- **The specs.** They skip unless the run's backend is one of the two
  (`superadminFixtureExpected`), and do not skip because seeding failed: a
  missing account or role fails them, so the cause is visible.
  Neither writes a setting; `free-mode-superadmin` checks free mode is on
  before it clicks the switch, because that click would save a setting if free
  mode were off.
- **When they run in CI.** On every pull request and on `main`, on the run's own
  throwaway database (`.github/workflows/e2e.yml`), and in the daily run against
  the hosted sandbox (`.github/workflows/e2e-sandbox.yml`).
- **First run on the sandbox.** The account appears there the first time
  `global-setup` runs there with `SUPABASE_SERVICE_ROLE_KEY` set (the CI E2E
  sandbox run), or when an admin runs `seedTestAccounts` against the sandbox. Until
  then the superadmin specs fail at sign-in on the sandbox.
- **Removing it.** Delete the account in the sandbox's Auth users; its
  `user_roles` row goes with it (`ON DELETE CASCADE`). Remove
  `SUPERADMIN_TEST_ACCOUNT` too, or the next run creates it again. A throwaway
  database needs nothing: it is deleted with the run.

## Seeding

The `seedTestAccounts` server function (`src/lib/seed-test-accounts.functions.ts`)
creates the auth users, enriches their profiles, and inserts one sample
player availability per player account. It is **admin-only** and **idempotent**
— re-running it resets passwords and refreshes the sample availability.

It refuses to run unless the server's `SUPABASE_URL` is a local Supabase or
the E2E sandbox listed in `e2e/safety/target-guard.ts`. In production it
throws before it reads or writes anything (`src/lib/seed-target.ts`). On the
sandbox, and only there, it also creates the superadmin fixture and grants its
role.

CI seeds through `e2e/global-setup.ts` instead, with the service role key:
the shared fixtures on any verified target, and the superadmin fixture on the
sandbox and on the run's own throwaway database only.

Trigger it from an admin session, e.g. via a temporary button or:

```ts
import { seedTestAccounts } from "@/lib/seed-test-accounts.functions";
await seedTestAccounts();
```

## Suggested flows

1. **Approval push** — sign in as `player`, request to join a host's game;
   sign in as `host`, approve; verify `player` receives in-app + push.
2. **Messaging** — open a thread from `host` → `player`, send a message,
   verify badge + toast on `player`.
3. **Join requests** — `player2` requests to join `host`'s game, `host`
   sees the request notification grouped under "Join requests".
