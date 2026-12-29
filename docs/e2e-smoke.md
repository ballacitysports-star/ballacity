# E2E smoke check (P0-9)

The `Playwright` check runs the whole suite. The `E2E smoke` check judges only a small set of its
tests, chosen in November 2026 because they already passed while the rest of the suite was being
repaired. That gave us an E2E signal we could trust from the start.

Both come from one run on a database of its own, started inside the CI runner (`e2e/local-stack`),
for every pull request and every push to `main`. The hosted sandbox has a separate daily run
(`e2e-sandbox.yml`). This check does not look at it, but that run judges the same smoke set in a step
of its own. Where this file names sandbox runs below, it records what was true before that split.

## How it works

- `e2e/smoke-set.json` lists the smoke tests by spec file and title path. A title path is the
  describe titles, then the test title, joined with `›`. The file lists 30 tests.
- The `Playwright` job runs the whole suite once, as before. After the report is sanitized, its
  `Check smoke set` step runs `.github/e2e-smoke-gate.mjs` on `ci-sanitized/results.json`.
- The gate passes only if every listed test is in the report and passed. A skipped, missing
  (renamed or never reached), failed, flaky or interrupted test fails it.
- The `E2E smoke` job reads that result and fails closed. It also fails if `Playwright` failed
  before the report or was cancelled (a newer push to the same branch does that).
- There is no second run and no secret. The smoke job has no checkout, no environment and no token
  permissions.

Run the smoke set locally, on the same kind of database (`e2e/local-stack/README.md`):

```sh
node e2e/local-stack/stack.mjs pull   # downloads the images: once, and after a version change
node e2e/local-stack/stack.mjs up
set -a; . e2e/local-stack/.state/env.sh; set +a
node -e 'const s=require("./e2e/smoke-set.json");console.log([...new Set(s.tests.map(t=>"e2e/"+t.file))].join(" "))' \
  | xargs bunx playwright test --trace=off --workers=1
```

That runs the whole of each listed file. The gate then judges only the listed tests.

## What is in the set

The tests were chosen on 2026-11-06. Each passed in all four sandbox runs available then: #298 run
42138934406 attempt 3, and the latest runs of #304, #314 and #317. None was skipped in any of them.

| Area                                    | Spec                                                              | Tests |
| --------------------------------------- | ----------------------------------------------------------------- | ----- |
| Route persistence on refresh            | `desktop-refresh-protected`, `mobile-refresh-protected`           | 7     |
| Sign-in, session survival, bad password | `fixture-auth-flows`                                              | 7     |
| Minor and consent safety                | `fixture-age-gated-flows`, `child-lifecycle-cohorts`              | 7     |
| No leaks on public reel pages           | `public-reel-page`                                                | 3     |
| Signed-out entry and invite fallback    | `signed-out-preview`, `invite-fallback-params`                    | 2     |
| Payment security (no cross-host leak)   | `pay-screen-no-cross-host-leak`, `pay-screen-rpc-and-empty-state` | 2     |

The two payment security specs (`pay-screen-no-cross-host-leak`, `pay-screen-rpc-and-empty-state`)
were added on 2026-11-07, after #298 and #341 fixed them and they passed in three sandbox runs (#341,
#334, #347). The audit also names the invite happy path. It is still left out because it fails on
the sandbox (the invite and join specs wait on the payment-settings guard decision).

## Changing the set

- Add a test only after it has passed in CI, and preferably in three runs. Never add one that
  needs a local database: the daily sandbox run judges the same set, and there it would skip.
- Keep the set between 20 and 30 tests. A unit test enforces this.
- If you rename a smoke test, update its entry in the same pull request. Otherwise the gate reports
  it as "missing from the report" and fails.
- Never remove a test from the set just to turn the check green. If a smoke test fails, fix the test
  or the app.

## Making it required (owner, in GitHub settings)

The audit's rule: require `E2E smoke` after three consecutive green runs. Before switching it on:

- `E2E smoke` has passed on three consecutive pull request runs.
- You accept the wait: it reports when the whole suite is done, about half an hour after a push.

It needs no approval, does not wait for other runs, and works for Dependabot and fork pull requests
too, because the run uses no secret and no shared database.

Then add `E2E smoke` under required status checks (see `docs/branch-protection.md`). To roll back,
remove it from the required checks. Nothing in the repository needs to change.

## Accessibility gate (P3-5)

`e2e/a11y-public-pages.spec.ts` runs axe (`@axe-core/playwright`, WCAG 2.1 A and AA) on eleven public
pages, signed out, plus `/` at phone width. A serious or critical violation fails the test.
Moderate and minor findings are only printed.

- Baseline, 2026-11-09, dev server on the sandbox: 18 public pages scanned. The only serious
  finding was `aria-prohibited-attr` on the skip-link target, on every page. It is fixed in the
  same change. Putting the old target back fails the spec on every page.
- The 12 tests join `e2e/smoke-set.json` once they have passed in CI, like every other smoke test.
- Signed-in pages: `e2e/a11y-signed-in-pages.spec.ts` signs in once as the adult `host` fixture and
  runs the same check on `/feed`, `/discover`, `/teams`, `/players`, `/messages`, `/notifications`,
  `/profile`, `/settings` and `/create`. Its baseline (2026-11-10) found one serious problem on every
  one of them: white text on the brand coral in the unread badges (4.1:1, under AA's 4.5:1). Those
  now use `bg-coral-strong` (4.9:1, and 5.3:1 in the light theme), and `src/lib/coral-contrast.test.ts`
  keeps plain `bg-coral` out from behind white text.
