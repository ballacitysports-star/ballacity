# CI security: what the repository enforces and what the owner must configure

This describes the GitHub Actions setup as of this change. The right-hand column
says whether a thing is enforced by files in this repository or must be set by the
repository owner in GitHub. Nothing in the second group is configured by merging
this change. What has been verified is under "Verification status".

There are two E2E workflows. `e2e.yml` runs for every pull request and every push to
`main`, against a database it starts inside its own runner (`e2e/local-stack`). It gets no
secret. `e2e-sandbox.yml` runs the same suite against the hosted sandbox once a day, or
when someone starts it by hand, from `main` only. It is the only workflow with secrets.

## Enforced by files in the repository

| Control                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | Where                                          |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------- |
| Every workflow has an explicit token scope: `contents: read`, or `{}` for the runner probe                                                                                                                                                                                                                                                                                                                                                                                          | `.github/workflows/*.yml`                      |
| `preserve-artifact.yml` keeps `contents: write` and `actions: read`, which it needs to re-publish an artifact as a Release. It runs only on manual dispatch and is reviewed separately.                                                                                                                                                                                                                                                                                             | `preserve-artifact.yml`                        |
| No workflow uses `pull_request_target` or `workflow_run`, so pull requests from forks never receive secrets                                                                                                                                                                                                                                                                                                                                                                         | all workflows                                  |
| Only the sandbox run references secrets (`E2E_SUPABASE_URL`, `E2E_SUPABASE_PUBLISHABLE_KEY`, `E2E_SUPABASE_PROJECT_ID`, `E2E_SUPABASE_SERVICE_ROLE_KEY`). A test checks that no other workflow names a secret, a repository variable or an Environment                                                                                                                                                                                                                              | `e2e-sandbox.yml`                              |
| The sandbox run declares `environment: e2e-sandbox`, has no pull request or push trigger, and is skipped on any branch but `main`                                                                                                                                                                                                                                                                                                                                                   | `e2e-sandbox.yml`                              |
| Every pull request and every push to `main` runs the suite against a database started inside its own runner, with keys made for that run. The build and the Playwright step first check that they hold that database's values and nothing of a hosted project (`--local`, `--local-service`)                                                                                                                                                                                        | `e2e.yml`, `.github/e2e-preflight.mjs`         |
| The first step of the sandbox run (`.github/e2e-preflight.mjs`) refuses to continue unless all four `E2E_*` secrets and the `E2E_SANDBOX_PROJECT_REF` variable are present, name one project consistently (URL host, project id, designation, and any readable key claim), and that project is not a production reference. It prints check names only, never a value, and makes no network call. Without it, empty secrets fall through `vite.config.ts` to the production backend. | `.github/e2e-preflight.mjs`, `e2e-sandbox.yml` |
| Review is requested from the owner for workflows, the Playwright config, E2E global setup and its server-function warm-up helper, `e2e/local-stack/`, `e2e/safety/` and `supabase/config*.toml`, `vite.config.ts`, `.env.production`, `package.json` and `bun.lock`                                                                                                                                                                                                                 | `.github/CODEOWNERS`                           |
| Every `actions/checkout` step sets `persist-credentials: false`, so the job token is not left in the workspace's git config for later steps, dependency install scripts or spec code. No workflow runs an authenticated git operation after checkout (a test checks this). The checkout step itself still authenticates its own fetch, including the full-history fetch the lint job needs.                                                                                         | `.github/workflows/*.yml`                      |

A skipped sandbox run is **not** a passing remote test. Nothing ran.

## Must be configured by the repository owner (not done by this change)

1. **Create the Environment `e2e-sandbox`** (Settings, Environments) and add required
   reviewers if you want to approve each sandbox run yourself. Only after the sandbox
   project and the secret mapping have been independently verified in the Supabase
   dashboard:
   - add the four `E2E_*` secrets as **Environment** secrets, and
   - add the Environment **variable** `E2E_SANDBOX_PROJECT_REF` (not a secret) set to
     that project's reference. This is your explicit designation. The preflight
     requires it to match the URL and project id, so a run cannot start until you have
     made it. It does not prove the project is isolated; you do.
2. **Delete the repository-level `E2E_*` secrets** once the Environment copies exist.
   Environment scoping only protects secrets that live in the Environment. If
   repository-level copies remain, a branch whose workflow names no `environment:` can
   still read them. No file in this repository can prevent that; only removing them does.
   The preflight limits the damage (a run with a production or inconsistent target is
   refused) but not their exposure to such a workflow.
3. **Deployment branches:** set the Environment to "Selected branches and tags" with `main`
   as its only entry, but not before this change is on `main`: until then the browser tests of
   every pull request still run in this Environment, and GitHub would refuse them. Afterwards
   nothing but `main` needs these secrets. GitHub then refuses them to a workflow on any other
   branch, whatever its file says. The `if:` in `e2e-sandbox.yml` alone does not, because a
   branch can change it.
4. **Prevent self-review** on the Environment: with a single reviewer account, leaving
   it on means that account cannot approve its own run.
5. **Settings, Actions, General:** set "Require approval for all outside
   collaborators" for fork pull request workflows, and set default workflow
   permissions to read-only.
6. **Branch protection on `main`:** choose the required status checks. Enable "Require
   review from Code Owners" only when a second reviewer exists; with one account a
   code-owner review requirement blocks every change to the covered paths.
   CODEOWNERS only _requests_ review; it does not stop a contributor from approving or
   merging their own change to these paths. To make it enforce independent approval, the
   owner configures a branch protection rule or ruleset on `main` (not done by any file here):
   require a pull request before merging; require at least one approval; require review
   from Code Owners; dismiss stale approvals on new pushes; require approval of the most
   recent reviewable push, so the person who pushed cannot be the approver; and do not
   allow bypass. GitHub does not count a PR author's own approval, so with a single
   account these rules block every change to the covered paths. They need a second
   reviewer (a second account or a team). Until one exists, leave "Require review from
   Code Owners" off and treat CODEOWNERS as a notification. The Environment's "Prevent
   self-review" (item 4) is the matching control for the sandbox run. The login in
   `.github/CODEOWNERS` is the repository owner's; if a team should own these paths
   instead, the owner replaces it there.
7. **Supabase GitHub integration:** confirm which project it targets and whether it
   deploys migrations on merge. A per-pull-request preview check has been seen
   reporting that preview branching is disabled.

## Required status checks on `main`

Which checks should block a merge. The workflow files cannot enforce this: only a branch
protection rule or ruleset the owner creates in GitHub (Settings, Branches or Rules) does.
Nothing here has been configured or verified; the repository's current protection settings
were not readable from where this was written. Exact steps for the administrator, including how
to treat Lovable's direct pushes, are in `docs/branch-protection.md`.

| Check (job name)                      | Workflow       | Fails the check when                                                                                                                                    | Require it?                                                                                                                                                                                                                                                                           |
| ------------------------------------- | -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Unit tests`                          | Unit & Lint    | any Vitest test fails                                                                                                                                   | Yes                                                                                                                                                                                                                                                                                   |
| `Lint`                                | Unit & Lint    | a `react-hooks/rules-of-hooks` hit, or (pull requests) a changed `.ts`, `.tsx`, `.js`, `.mjs`, `.cjs`, `.json` or `.css` file is not Prettier-formatted | Yes. The full `eslint .` step is informational (`continue-on-error`) and does not fail the check.                                                                                                                                                                                     |
| `Typecheck & build`                   | Unit & Lint    | `tsc --noEmit` reports an error, `vite build` fails, or the production project reference is found in the build output                                   | Yes                                                                                                                                                                                                                                                                                   |
| `Replay migrations and run SQL tests` | Database tests | a migration does not replay or a SQL test fails                                                                                                         | Yes, once the workflow reports on every pull request (it has no path filter) and has reported on `main` after that change merged. Before that, a pull request that touches no migration never reports it, and a required check that never runs stays "Expected" and blocks the merge. |
| `Playwright`                          | E2E            | the run's own database does not start, its preflight fails, or any test fails                                                                           | Not yet: after 10 green `main` runs in a row (`docs/product/open-items.md`).                                                                                                                                                                                                          |
| `E2E smoke`                           | E2E            | any test in `e2e/smoke-set.json` is missing, skipped or failed, or the Playwright job did not produce a sanitized report                                | No, not yet. Require after three consecutive green runs; see `docs/e2e-smoke.md`. The job holds no secrets, no checkout and no token permissions.                                                                                                                                     |

Order matters. A required check that has never reported waits as "Expected" and blocks every
merge, so merge the change that adds `Typecheck & build` first, let it run once on `main`,
and only then add it to the rule. All four required jobs have no path filters, so they report
on every pull request, documentation-only ones included.

`Typecheck & build` runs without secrets and sets every variable that `.env.production` would
seed to an inert placeholder, so the build neither contains nor contacts the real backend.
Its last step fails the job if the production project reference is still in the output.
The artifact is not uploaded or deployed.

## What approval does to checks

With required reviewers on `e2e-sandbox`, the daily sandbox run (and one started by hand)
pauses in "waiting" until a reviewer approves. Nothing else waits: `E2E`, `Unit & Lint` and
`Database tests` use no secrets and no Environment, so an approval never holds up a merge.

## Events: what runs, skips or waits

| Event                                | `Unit & Lint`, `Database tests`                          | `E2E`                                        | `E2E sandbox`                                                              |
| ------------------------------------ | -------------------------------------------------------- | -------------------------------------------- | -------------------------------------------------------------------------- |
| Push to `main`                       | run                                                      | run                                          | no                                                                         |
| Pull request from this repository    | run                                                      | run                                          | no                                                                         |
| Pull request from a fork             | run after outside-collaborator approval, with no secrets | run after the same approval, with no secrets | no                                                                         |
| Dependabot pull request              | run                                                      | run                                          | no                                                                         |
| Daily schedule, or by hand on `main` | no                                                       | no                                           | waits for Environment approval if one is set, then the preflight must pass |
| By hand on another branch            | no                                                       | no                                           | skipped                                                                    |

A skipped sandbox run is not a passing remote test.

A pull request from a fork runs its own version of the suite, as it does for the unit
tests. It gets a read-only token, no secret, and a database that exists only in its own
runner.

## Relationship to the E2E target guard

Two independent checks stand in front of the sandbox:
the CI preflight (`.github/e2e-preflight*.mjs`, which needs the owner's
`E2E_SANDBOX_PROJECT_REF`) and the Playwright guard (`e2e/safety/**`, which has its own
hardcoded sandbox allowlist and production block list). **Both must name the same
project.** If they differ, the run is refused by whichever sees the mismatch. Changing
the guard's allowlist is a code change that CODEOWNERS routes to the owner.

The same two stand in front of the run's own database: the preflight's local modes, then
the guard, which accepts a target as local only when every URL is a loopback address and
no value names a hosted project.

## Validation contract and credential scope

The preflight (`.github/e2e-preflight.mjs`, logic in `e2e-preflight-lib.mjs`) always runs
its checks when invoked; there is no "am I the entrypoint" test. Any failure, unknown
argument or unexpected error exits nonzero. It reads the repository files that name
production relative to its own location, so it does not depend on the working directory
or on spaces in the path. It prints check names only.

| Mode              | Used by                      | Requires                                                                                                               | Refuses                                                                                                                                                                                                                                                                                      |
| ----------------- | ---------------------------- | ---------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| _(none)_ gate     | sandbox run, first step      | all five `E2E_*` inputs                                                                                                | missing, malformed, inconsistent or production target; wrong key role; same key twice; non-local `E2E_BASE_URL`                                                                                                                                                                              |
| `--runtime`       | sandbox run, build           | the `E2E_*` inputs except the service key, plus `SUPABASE_*` and `VITE_SUPABASE_*` URL, project id and publishable key | any of those six differing from the validated `E2E_*` value; the service key under any name                                                                                                                                                                                                  |
| `--service`       | sandbox run, Playwright step | as `--runtime` plus `SUPABASE_SERVICE_ROLE_KEY`, equal to the validated one                                            | a differing service key; the service key in any `VITE_*` variable                                                                                                                                                                                                                            |
| `--local`         | `e2e.yml`, build             | `SUPABASE_*` and `VITE_SUPABASE_*` URL, project label and anon key of a Supabase on this machine                       | a URL that is not plain `http` on a loopback address; browser values that differ from the server's; a key that cannot be read or names a project; any `E2E_SUPABASE_*`/`E2E_SANDBOX_*` input; a hosted project in any `SUPABASE`, `VITE_` or `E2E_` variable; the service key under any name |
| `--local-service` | `e2e.yml`, Playwright step   | as `--local` plus that database's `SUPABASE_SERVICE_ROLE_KEY`                                                          | as `--local`, but the service key only in a `VITE_*` variable                                                                                                                                                                                                                                |

In every mode but the gate the preflight also requires every variable that
`.env.production` would seed to be set to something else, and refuses a live
`pk_`/`sk_`/`rk_` key under any name (case-insensitive, anywhere in the value, never
printed). Each step that receives credentials runs the preflight on those very values
first, so the validated values are the values the process gets. Nothing is set at job
level except `E2E_BASE_URL` and the Chromium path.

The local modes matter although no secret is at stake. `vite.config.ts` fills every variable
that is unset or empty from `.env.production`, so a step that ran without the database's
values would build and serve the app against production. Without those values both steps stop
before the build, the server or a browser starts.

### The jobs, step by step

The Playwright step starts the dev server itself (`webServer` in `playwright.config.ts`,
built by `e2e/safety/dev-server.ts`). There are no separate server start or stop steps:
the config refuses to reuse a running server.

After its target checks and the removal of the service role key, global setup imports
`e2e/helpers/server-fn-warmup.ts` and loads every server-function module on that server
once, one at a time, so no spec's server-function lookup meets its module half-loaded
(why, and what it does not cover, in `e2e/local-stack/README.md`). For each module it sends
a `GET` for the module's browser transform and a `PUT` to one of its functions, to the
server the guard verified and with no credential. The `PUT` runs the app's request
middleware and loads the module, then the function rejects the method with 405, so no
function middleware or handler runs. If a module throws while loading, the app's error
wrapper records it in `app_error_events` on that server's database, as for any failed
request. The warm-up has a 3-minute deadline and stops after three failed requests in a
row. It changes nothing in the guard, the launcher or the environment allowlist, and
CODEOWNERS covers the helper as it covers global setup.

`e2e.yml`, with its own database:

| Step                                              | Database values | Payments placeholder | Service role key                                                 |
| ------------------------------------------------- | --------------- | -------------------- | ---------------------------------------------------------------- |
| Install dependencies, Playwright browsers, psql   | no              | no                   | **no**                                                           |
| Start the database                                | makes them      | no                   | makes it, for this database only                                 |
| Build (dev mode)                                  | yes             | yes                  | **no**: dropped first, and the preflight checks it               |
| Run Playwright tests                              | yes             | yes                  | `SUPABASE_SERVICE_ROLE_KEY`                                      |
| Show the services' last log lines                 | no              | no                   | **no**; only after a failed or stopped run, through the redactor |
| Redact report, Summarise, Check smoke set, Upload | no              | no                   | **no**                                                           |

The database's start makes a new password, signing secret and keys, and writes them to
`e2e/local-stack/.state/env.sh`. The two steps that need them read that file themselves, so no
other step has them in its environment. They open nothing but containers that listen on the
runner's loopback address and are deleted with the runner.

`e2e-sandbox.yml`, against the hosted sandbox:

| Step                                              | Browser-facing values | Payments placeholder | Service role key                                                                                       |
| ------------------------------------------------- | --------------------- | -------------------- | ------------------------------------------------------------------------------------------------------ |
| Verify E2E target                                 | `E2E_*`               | no                   | `E2E_` alias only (first-party script, before install)                                                 |
| Install dependencies, Playwright browsers         | no                    | no                   | **no**                                                                                                 |
| Build (dev mode)                                  | yes                   | yes                  | **no**                                                                                                 |
| Run Playwright tests                              | yes                   | yes                  | `SUPABASE_SERVICE_ROLE_KEY` (and the `E2E_` alias only until the preflight in the same script is done) |
| Redact report, Summarise, Check smoke set, Upload | no                    | no                   | **no**                                                                                                 |

### Where the service role key goes, and where it does not

1. **Preflight.** In the sandbox run the Playwright step receives the key as both `SUPABASE_SERVICE_ROLE_KEY`
   and `E2E_SUPABASE_SERVICE_ROLE_KEY`; the preflight compares them. The script then runs
   `unset E2E_SUPABASE_SERVICE_ROLE_KEY` before Playwright starts, so the alias never
   reaches the Playwright process, a spec worker or a child process.
   Unsetting before the preflight would defeat the comparison. `e2e.yml` has no such
   second copy: its key comes from the file the database's start wrote.
2. **Guard.** `playwright.config.ts` runs the target guard at config load, and
   `e2e/global-setup.ts` runs it again as its first statement. Both see the key and check
   its claims.
3. **Dev server.** The launcher (`e2e/safety/start-dev-server.mjs`) takes the key from its
   own inherited environment, and only when the spec's `inheritServiceKey` flag is true.
   The key is **not** in `E2E_DEV_SERVER_SPEC` or anywhere else in Playwright's
   configuration: Playwright's JSON report writes `webServer.env` verbatim into
   `results.json`. The launcher and the global-setup check both refuse a spec that
   carries it. The Vite child gets an explicit, allowlisted environment.
4. **Fixture seeding.** `globalSetup` reads the key once, after the guard and the
   launched-server check, and then deletes it from `process.env`, so the workers
   Playwright starts next and their children do not inherit it. Deleting a variable does
   not erase copies already handed to child processes (the dev server and the launcher
   keep theirs) or any copy already in a serialized object, which is why the key is kept
   out of the spec in the first place.

### Payments

`vite.config.ts` fills every variable that is unset or empty from `.env.production`, which
also holds a live Stripe publishable key (`VITE_PAYMENTS_CLIENT_TOKEN`). Two processes need
the placeholder, and each gets `VITE_PAYMENTS_CLIENT_TOKEN: e2e-payments-disabled`:

- **The build step.** It is a verification gate and its output is not used by the server,
  but without the placeholder it would bake the live token into `dist`.
- **The dev server.** The launcher always sets the placeholder in the child, refuses any
  other parent value (a live key, a test key, an altered placeholder), and refuses to start
  if the spec lacks it or carries a live-shaped value. The global-setup check repeats that.

The placeholder is not a `pk_test_`/`pk_live_` key, so `src/lib/stripe.ts` reads it as
payments-not-configured: Stripe is never loaded and billing stays in the sandbox partition.
Specs that need a configured checkout would have to mock it; no remote run was made to
check this. Production payment code and `vite.config.ts` are unchanged.

### Logs and artifacts

- **Output.** Playwright's output, including the dev server's stderr that Playwright
  forwards, is piped through `ci-redact.mjs --stream` (`shell: bash`, so `pipefail`): the
  step fails if Playwright or the redactor fails, Playwright's exit status is preserved, and
  a redactor failure prints one fixed line and never the offending line. If the consumer of its output goes away (a closed pipe) or the output cannot be written, it prints one fixed line without a stack trace and exits 1. Exact values come
  from the step's own environment, which holds the key, so this is the one place exact-value
  redaction applies to secret-bearing logs.
- **Traces.** `--trace=off`. Traces record requests and DOM snapshots, and the fixture
  user's session is injected into the page.
- **Report.** The only artifact is `ci-sanitized/results.json`, a separate file written by
  `ci-redact.mjs --in playwright-report/results.json --out ci-sanitized/results.json`. Input
  and output must both be valid JSON. The report is redacted string by string, so the output
  is always valid JSON (a text-level redaction once cut the `\n` escape after
  `case "check_worker_secret":` in the diff Playwright puts in the report, and the run lost
  its report). On any failure the tool removes the output, prints one fixed line and
  exits 1. The step sets `sanitized=true` only after the redactor exits 0, and the upload
  runs only when that output is `true` and uploads exactly that file with 3-day retention. The raw report, `test-results/` (screenshots, per-test files) and logs are
  never upload candidates. Failure screenshots and traces are not available from CI.
- **What is in the report.** `results.json` contains Playwright's serialized config,
  including `webServer.env.E2E_DEV_SERVER_SPEC`. That has the Supabase URL, project id and
  publishable key (not secrets) and, by design, no service role key and no live payments
  token. The report step receives no secrets.

### What the redactor covers, and what it cannot

- **Exact values** (strong, but only for values the process has): the Playwright output
  stream, whose step holds the key. Matched raw and in up to three layers of JSON
  escaping (embedded quotes, newlines, tabs, backslashes, escaped slashes), and per long
  line of a multiline value.
- **Patterns** (a safety net, not a guarantee): `user:password@` in any `scheme://` URL;
  JWTs; `sb_secret_`/`sb_publishable_` and Stripe-style keys; bearer/basic credentials;
  whole cookie headers; values of fields named like `access_token`, `refresh_token`,
  `id_token`, `password`, `secret`, `token`, `api_key`, `service_role_key`,
  `authorization`, at any depth of backslash escaping, including unicode-escaped values.
  The report step is given no secrets. Of the workflow's own values only the job-level
  `E2E_BASE_URL` reaches it, as an exact value, so `http://localhost:8080` shows as
  `[REDACTED:E2E_BASE_URL]` in the report. For secrets it relies on these patterns.
- **The report, specifically.** In each string exact values go first, as written and
  decoded. Then the string is redacted as written in the file, with rules that never start
  inside an escape sequence, and again decoded, exactly as a log line is (the result is
  written back as JSON, so no rule can split an escape there). The report therefore loses
  nothing log mode would remove from that string: a JWT or key right after an escaped
  newline, a value on the line after its field name, a unicode-escaped field name. As a
  check, a string whose result keeps any word more often than log mode's result for it is
  replaced whole by `"[REDACTED]"` (a rule as written can take part of what a rule decoded
  needs, such as a cookie name inside a field's value). A credential-named key's value is
  replaced whole: every string and number in it, at any depth, becomes `"[REDACTED]"`;
  null and booleans are kept. The step fails (nothing uploaded) if an exact value occurs
  outside a single string, such as in a number or across JSON structure, or is still in
  the output.
- **Not reliably caught:** an opaque value with no recognizable format that is neither a
  known environment value nor next to a credential-looking field name; in logs, a field
  _name_ that is itself escaped; secrets split across lines or fields; base64- or
  URL-re-encoded secrets; and tokens minted at run time. The fixture user's session tokens are created
  inside the Playwright process and are deliberately not handed to the report step (that
  would widen secret scope for convenience). JWT-form tokens are still caught by shape; an
  opaque refresh token only next to its field name.
- Malformed or non-JSON reports are not repaired: the report step fails and nothing is
  uploaded. Streams are redacted line by line, so a secret split across lines is not
  matched as a whole.

### Tests

`src/lib/e2e-dev-server.test.ts`, `e2e-dev-server.integration.test.ts` (real launcher, fake
Supabase, the real `.env.production` shown not to leak), `e2e-service-key.integration.test.ts`
(Playwright's real reporter path, opaque synthetic key, negative control),
`e2e-target-guard.test.ts`, `e2e-preflight.test.ts` (including the real Playwright-step
script run under `bash -eo pipefail` with a stub `bunx`, the alias probe and its negative
control, and static assertions on step order, upload path and absence of raw uploads) and
`ci-redact.test.ts`.

## Other limits, stated plainly

- A readable JWT exposes the project it was issued for, and that is checked. `sb_*` style
  keys expose nothing, so for them only equality with the validated value is checked.
  Neither proves the remote project is isolated from production; the owner verifies that
  in the Supabase dashboard.
- The dev server and the Playwright process hold the service role key while running. The
  dev server needs it for the app's server functions. Seeding could move to its own earlier
  step so the Playwright process never holds it, but `global-setup.ts` also signs the player
  in and hands that session to the workers. Splitting it is a follow-up: extract the seeding
  half into `e2e/seed-fixtures.ts`, run it as a step with the key, and leave sign-in
  (publishable key only) in global setup.
- A job skipped by its `if:` reports as skipped, and a skipped required check is treated as
  passing by branch protection. The two `E2E` checks have no such condition (`E2E smoke`
  always reports). The sandbox run does, so never make it a required check.
- The run's own database uses the image versions pinned in
  `e2e/local-stack/docker-compose.yml` and applies every migration of the commit under test.
  The hosted platform can differ in both. The daily sandbox run is there to notice. It is the
  only run that tries new code on a database that may lack the newest migrations, which is what
  production is until they are applied there. And only it covers the specs that need the
  superadmin fixture (`docs/e2e-test-accounts.md`). No pull request shows its result: look for
  it in the Actions tab, under E2E sandbox. GitHub also lists it on the `main` commit it ran
  on, as the check `Playwright (hosted sandbox)`, so a slow or paused sandbox can put a red
  cross there although the code is fine.
- Third-party actions (`actions/checkout@v4`, `oven-sh/setup-bun@v2`,
  `actions/upload-artifact@v4`) are pinned to major-version tags, not commit SHAs, and
  `bun-version` is `latest`. The repository has no documented pinning convention, and no
  trustworthy tag-to-SHA mapping exists locally; a SHA invented or copied without checking
  it against the action's repository would be worse than a tag. Recommended as a separate,
  authorized change: resolve each tag to its commit in the action's own repository, pin
  those SHAs with a comment naming the tag, and set `bun-version` to the exact release that
  produced `bun.lock` (the repository records no Bun version: `package.json` has no
  `packageManager` or `engines`, and no `.bun-version` file exists). Until then a compromised
  or moved tag would run in these jobs. The sandbox run exposes secrets only to steps
  that reference them, and none of the third-party action steps do.

## Verification status

Verified locally with synthetic data: the preflight, launcher and redactor behavior; the
Playwright step's real script under `bash -eo pipefail`; the report path through
Playwright's real JSON reporter; and the workflow's static structure.

Verified on GitHub: `e2e.yml` with a database of its own, from its first run on 2026-12-26
(its public log holds no key, password or hosted project name); and the `e2e-sandbox`
Environment's secrets and variable, which the runs since 2026-11-04 used.

**Not verified:** `e2e-sandbox.yml` as a workflow of its own, which can only run once it is on
`main`; the Environment's protection settings, which were not read for this change; the
contents of an artifact downloaded from GitHub; the behavior of a real built bundle under the
placeholder; and the isolation of the E2E sandbox project from production, which only the
owner can establish in the Supabase dashboard. Nothing in this document is a guarantee beyond
what these tests and runs support.
