# Local Supabase stack for E2E

Runs the Playwright suite against a throwaway Supabase backend in Docker, on your machine or
inside a CI runner, instead of the hosted E2E sandbox project. Nothing here contacts a hosted
project.

```sh
node e2e/local-stack/stack.mjs pull        # images (about 1.2 GB, 5.4 GB on disk): once, and after a version change
node e2e/local-stack/stack.mjs up          # ~35s: fresh database, all migrations, services
set -a; . e2e/local-stack/.state/env.sh; set +a
bunx playwright test --trace=off --workers=1          # or a subset, e.g. the smoke set below
node e2e/local-stack/stack.mjs down        # stop everything and delete the database
```

Smoke set only (as CI judges it):

```sh
node -e 'const s=require("./e2e/smoke-set.json");console.log([...new Set(s.tests.map(t=>"e2e/"+t.file))].join(" "))' \
  | xargs bunx playwright test --trace=off --workers=1 --reporter=list,json
# with PLAYWRIGHT_JSON_OUTPUT_NAME=results.json set, then:
node .github/e2e-smoke-gate.mjs results.json e2e/smoke-set.json
```

Needs Docker (with Compose v2), `psql` and Node 22 on the host. Stop any dev server on port 8080
first: Playwright starts its own (see `e2e/safety/dev-server.ts`).

## In CI

`.github/workflows/e2e.yml` starts this stack in the runner for every pull request and every push
to `main`, so each run has a database of its own with that commit's migrations. It uses two
commands that are also there for you:

- `node e2e/local-stack/stack.mjs pull` downloads every image the compose file names, three tries
  each of at most five minutes, and fails if one is missing. `up` alone goes on without Realtime
  when its image is not there.
- `node e2e/local-stack/stack.mjs logs` prints the last 40 lines each service and the gateway
  wrote. CI does it when a run failed, because the runner is gone afterwards.

The image versions are pinned in `docker-compose.yml`, so a run does not change until someone
changes them. They can differ from what the hosted platform runs. That is one reason for the daily
`.github/workflows/e2e-sandbox.yml`, which runs the same suite against the hosted sandbox.

## Slow auth (reproducing the hosted sandbox)

The hosted sandbox answers `GET /auth/v1/user` in 1-8 s under load, so specs that pass against
this fast local stack can still race the app there (and a slow phone connection can race it in
real use). Set `E2E_LOCAL_AUTH_LATENCY_MS` when
starting the gateway to make it hold the calls the app makes to learn or renew who is signed in
(`GET /auth/v1/user` and the refresh-token grant) before forwarding them:

```sh
E2E_LOCAL_AUTH_LATENCY_MS=2000 node e2e/local-stack/stack.mjs gateway       # fixed 2 s
E2E_LOCAL_AUTH_LATENCY_MS=500-4000 node e2e/local-stack/stack.mjs gateway   # random per call
node e2e/local-stack/stack.mjs gateway                                      # back to none
```

`gateway` restarts only the gateway, from the config `up` saved in `.state/gateway.json`: the
database, the services and the keys in `env.sh` stay as they are, so there is nothing to
re-source. `up` takes the variable too. Unset, empty or `0` adds nothing; anything that is not
`<ms>` or `<min>-<max>` is refused. The gateway reads it when it starts, not per run of the suite,
so set it on the gateway, not on `playwright test`; `.state/gateway.log` says what is in effect.

## What runs

| Service  | Image                          | Port (127.0.0.1 only) | Notes                                       |
| -------- | ------------------------------ | --------------------- | ------------------------------------------- |
| gateway  | `gateway.mjs` on the host      | 24321                 | the `SUPABASE_URL` the app and suite use    |
| Postgres | `supabase/postgres:17.6.1.003` | 24322                 | real auth/storage schemas and API roles     |
| Auth     | `supabase/gotrue:v2.180.0`     | 24331                 | email sign-up autoconfirmed, no mail sent   |
| REST     | `postgrest/postgrest:v14.5`    | 24332                 | `PostgrestVersion` in the generated types   |
| Realtime | `supabase/realtime:v2.51.11`   | 24333                 | optional: skipped if the image is not local |
| Storage  | `supabase/storage-api:v1.28.0` | 24334                 | required: files live inside the container   |

The ports are not the Supabase CLI's (54321 and up). Those lie in the range Linux takes ports from for
outgoing connections, and a connection the migrations just closed could still hold the one a service
needs ("address already in use").

`up` brings them up in the order the schema needs: Postgres, then Auth (it migrates `auth`),
Realtime (creates `realtime.messages`) and Storage (migrates `storage`), then the repository's
migrations, then PostgREST and the gateway.

The migrations are applied the way the CI replay applies them (`scripts/db-test.mjs`): every file
in `supabase/migrations` and `drizzle/migrations`, in `scripts/migration-order.mjs` order, known
twins skipped, each in one transaction, as the `postgres` role. The platform stub
`supabase/tests/support/supabase-stub.sql` is not loaded: the services provide the real schemas.

`gateway.mjs` stands in for Supabase's Kong: it routes `/auth/v1`, `/rest/v1`, `/realtime/v1`
(HTTP and WebSocket) and `/storage/v1`, refuses requests without the anon or service-role key
(except the auth redirect endpoints and storage, as Kong does), copies the key into
`Authorization` when the client sent none, and answers CORS.

Without the Realtime image, `up` creates a plain `realtime.messages` table so the migrations'
policies apply, and the realtime specs fail. Without the Storage image `up` stops: the migrations
create buckets with columns only Storage's own migrations add.

## Secrets

`up` generates a new JWT secret, database password and Realtime keys on every run, mints the
`anon` and `service_role` keys from that secret, and writes them to `e2e/local-stack/.state/`
(git-ignored, mode 600). They are valid only for that run's containers, which publish ports on
127.0.0.1 only, and `down` deletes them. Nothing secret is committed.

The keys carry no project `ref` claim, and the project label is `127`, so the E2E target guard
(`e2e/safety/target-guard.ts`) classifies the run as **local**: both Supabase URLs must be
loopback, and a session injected by global setup is accepted only when its issuer is a loopback
URL and the target is local. A remote or production target is refused exactly as before.

`127` is the label because supabase-js stores the session under `sb-<first label of the API
host>-auth-token`, i.e. `sb-127-auth-token`, and global setup injects it under
`sb-<SUPABASE_PROJECT_ID>-auth-token`.

## Fixture data

Global setup seeds the fixture accounts and the `g1`/`g2` games whenever
`SUPABASE_SERVICE_ROLE_KEY` is set, which `env.sh` does. It also records each fixture account's
acceptance of the current Terms and Privacy versions: on a fresh database they have none, and the
legal re-accept dialog would otherwise cover every signed-in page. Each `up` starts from an empty
database, so a run never inherits another run's rows.

## Server-function warm-up

Before any spec runs, global setup calls one server function in each `src/**/*.functions.ts`
module, one module at a time (`e2e/helpers/server-fn-warmup.ts`). Global setup imports that
helper only after the target checks have passed and the service role key has been removed from
its environment. The output shows one line:

```
[e2e global-setup] Loaded 76 server-function modules in 4.8 s (slowest src/lib/audit-log.functions.ts 407 ms).
```

Why: `vite dev` loads a server function's module the first time something calls it. A second
call that arrives while that first load is still running gets the half-loaded module, finds no
function, and the server logs `TypeError: Cannot read properties of undefined (reading 'method')`
and answers with the 500 page. A page that fires a query and a mutation into a module nobody has
called yet can hit that window. `team-post-create` did in CI on PR #487's re-run. A call that is
the only one in flight always works, and once a module has loaded every later lookup finds its
functions. So the warm-up loads every module while nothing else is calling.

What it sends, to the dev server the target checks verified and with no credential, for each
module:

1. `GET /<module>`. Vite answers with the module transformed for the browser, as a page load
   would fetch it, which carries the function ids. No app code runs for it.
2. `PUT /_serverFn/<id>` with the `x-tsr-serverFn` header and no body. This runs the app's request
   middleware in `src/start.ts` (the header check and the error wrapper), then TanStack Start's
   lookup, which loads the module: the first time, its top-level code and that of every module it
   imports statically run. TanStack Start then rejects the method with
   `405 expected GET|POST method` before it reads a body. No server function accepts `PUT`, so the
   function middleware (`attachSupabaseAuth`, `errorReportMiddleware`, `requireSupabaseAuth`), the
   input validator and the handler never run. If loading the module throws, or the lookup finds no
   function, the error wrapper logs it, records it in `app_error_events` with the dev server's
   service-role client (in the database the target checks verified) and answers the 500 page, and
   the warm-up fails.

What it covers: the module behind every server function, and everything those modules import
statically. `src/lib/e2e-server-fn-warmup.test.ts` fails if a `createServerFn` call appears
outside a `*.functions.ts` file.

What it does not cover: modules that a handler, a middleware or a server route loads with `await import()`
(`client.server`, most `*.server.ts` helpers). The first spec call that runs that code loads them,
unless a warmed module also imports them statically. Warming them would mean running handlers. By
a static reading of their imports, most are outside the import cycle, so a second call waits for
the first load to finish. Three are in it today, because they import `@tanstack/react-start/server`
or a server-function module: `src/lib/reel-visibility.server.ts` (loaded by six reel and highlight
modules), `src/lib/server-fn-report.server.ts` (loaded when a server function's failure is
reported) and `src/lib/city-sitemap.server.ts` (loaded by the `/sitemap.xml` route, which no spec
requests). Two calls that reach one of them for the first time at the same moment can still be handed it
half-loaded. Their exports are function declarations, so the functions are there, but a call that
runs before the module's own imports have finished can still fail. The same test file keeps this
list current: it fails when a static reading of the imports finds another such module.

Global setup stops with `ServerFnWarmupError` if any module does not answer with that 405: a
module whose transform names no server function, an id that does not name its module, a 500 (the
module threw while loading), or a request that fails. It also stops early, listing the modules it
did not try, after three modules in a row whose request failed (the server is down or hung) or
when the whole warm-up passes its 3-minute deadline. That deadline is 36 times the 4.4 to 5.3 s
measured locally. The CI runner is about as fast at cold dev-server work: the first a11y page,
which compiles the app, took 18.8 s in CI and 20.0 to 21.5 s locally. Without a deadline, a server
that never answers would cost 60 s per module, about 76 minutes, past the E2E job's 75-minute
limit, and the list would never be printed. The built app does not have this race (its resolver
loads each module once) and does not include the warm-up.

## Real-auth integration tests

Some behaviours only a real auth server (GoTrue) can show, such as the managed-account handover's Admin API calls
(docs/managed-account-handover.md, section 6). `*.itest.ts` files here call the app's real server code against this stack with
the service-role key, and sign in with the real client. They are not part of `vitest run`, and they
refuse to start unless the environment is this stack: `local-only.ts` rejects the E2E sandbox, production and any non-loopback URL
(`src/lib/e2e-local-only.test.ts` checks that guard in the default run).

```sh
node e2e/local-stack/stack.mjs up
set -a; . e2e/local-stack/.state/env.sh; set +a
npm run test:realauth        # vitest -c vitest.realauth.config.ts; needs psql on the host (one birthday move, SQL probes)
```

`handover-browser-seed.itest.ts` makes a managed adult and a pending handover and writes the link to `.state/handover-browser.json`
for `e2e/managed-handover-real-auth.spec.ts` (a spec never holds the service-role key; global setup removes it), which skips when
the file or the local stack is missing (CI starts the stack but does not run the seed, so the Playwright job shows it as one
skipped test).
