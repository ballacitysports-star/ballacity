# Release record: a cut-off AI job frees its place, staging and production apply, two publishes (2026-12-27)

Production project `cpqihhcqeivbgxqbzatv`. Database: `20261223100000_ai_stuck_jobs_expire`, merged as #591
(`0250e7f8`). App: main `0250e7f8`, then main `02f3df6a`, both published to ballacity.com. This record holds hashes,
check results and counts only, no user data.

**Owner decisions:** 2026-12-27 about 00:31 UTC, "Yes" (merge #590, #587, #589 and #591 into main and publish main;
among others, a PR that removes the old-games backfill tool and closes #592); 2026-12-27 about 03:00 UTC, "Yes" (merge
#593 and #594 into main and publish main; apply this database change to staging and, if it passes there, to
production).

The other open session was told before the merges and after each publish. Its PR #588 is not merged.

## Merged

| PR   | What                                                                                                                      | Production step                             |
| ---- | ------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------- |
| #590 | E2E: every pull request tests on a database of its own; the hosted sandbox run is a separate daily workflow               | none (CI only)                              |
| #587 | Game dates: "Today" and "Tomorrow" follow the New York day                                                                | publish                                     |
| #589 | Game reminders: the scheduled run reads upcoming games first and reports what it couldn't do                              | publish                                     |
| #591 | AI features: running jobs move their heartbeat every minute (app); a job silent for 15 minutes frees its place (database) | publish first, then the apply (this record) |
| #593 | Removes the old-games backfill tool (#592 closed unmerged)                                                                | publish                                     |
| #594 | E2E: the superadmin browser tests also run on the throwaway databases                                                     | none (CI only)                              |

The app half of #591 went live before the database half, so every AI job that was running when the new function took
over already moved its heartbeat.

## CI

- main `0250e7f8`: every check passed (unit and lint, database tests, E2E). E2E against the hosted sandbox, started by
  hand from the same commit: 302 passed, 11 skipped, 0 failed; smoke 30 of 30.
- main `02f3df6a`: every check passed.

## Steps

| Step                 | Detail                                                                                                                                                                                                                                                                                                                         |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Publish 1            | 02:02:44 UTC, Lovable `deploy_project` from this session, latest commit `0250e7f8`, deployment `e18db4db-14b9-5dfb-b552-1993897c3f53`. The new build was served from 02:07 UTC; its files were fetched and hold the new code                                                                                                   |
| Staging pre-check    | 03:06:30 UTC, `qkukefvzwlyusvspablz` (PG 17.11), read-only. Ledger 88, latest `20261211100000`, only this file pending; the function as before (below); 0 AI jobs, 0 idle transactions, 0 waiting locks                                                                                                                        |
| Staging control      | 03:06:42 UTC, the full file text with an expected md5 of zeros: refused, ledger still 88                                                                                                                                                                                                                                       |
| Staging apply        | 03:06:45 UTC, ledger route through the Management API. Ledger 89, ledger text md5 equal to the file, the function as after (below). A second apply was refused on the ledger's primary key                                                                                                                                     |
| Production pre-check | 03:07:16 UTC, read-only, PG 17.6. Ledger 437, latest `20261211100000`; the function as before (below); 0 open AI jobs, 0 `app_error_events` in 24 h                                                                                                                                                                            |
| Production control   | Through Lovable's database tool, the full file text with an expected md5 of zeros: refused, ledger still 437                                                                                                                                                                                                                   |
| Production apply     | Between 03:08:09 and 03:09:04 UTC, ledger route, one transaction, the same text with the file's md5                                                                                                                                                                                                                            |
| After                | Ledger 438, latest `20261223100000`, ledger text md5 equal to the file; the function as after (below), grants unchanged. Two short-lived sessions seen just after the apply were gone at the next look at 03:11 UTC                                                                                                            |
| Lovable warning      | The database tool warned that the project records schema changes as Drizzle migrations and that this change is not among them. It is in `supabase/migrations` and the Supabase ledger, as every ledger-route apply. It replaces one function and creates nothing, so a later Lovable migration has no object of it to run into |
| Publish 2            | 03:24:19 UTC, Lovable `deploy_project`, latest commit `02f3df6a`, deployment `cc2d5fd4-150d-5cb2-a6e8-b29b70e0532b`. First seen served at 13:57:54 UTC: this session was paused from about 04:11 to 13:55 UTC. All 460 script files were fetched; none holds the removed tool. Ten public pages answered 200                   |
| Health               | 13:56:20 UTC: 0 `app_error_events` in 12 h, 1,173 cron runs without a failure, 504 web calls of the database in 6 h without a failure. 13:58:45 UTC, after publish 2: 0 app errors, 24 cron runs and 21 web calls without a failure, 0 open AI jobs                                                                            |

**Pins (production equal to staging and the local Postgres 16):**

| Object                                   | md5 / state                                     |
| ---------------------------------------- | ----------------------------------------------- |
| The migration file                       | `58dc79541d62f899aec9a50cf29df054`              |
| `public.ai_reserve_quota(…)`, before     | `b135f020bdbcad397d717211d5435c1b`              |
| `public.ai_reserve_quota(…)`, after      | `09c3205a2671ce6892c544b04c4cf02a`, definer     |
| Grants of the function, before and after | `{postgres=X/postgres,service_role=X/postgres}` |

## Rollback

`docs/rollbacks/20261223100000_ai_stuck_jobs_expire.down.sql` puts the earlier function back; then delete the ledger row
for `20261223100000` by hand. No data is changed or lost. Afterwards a cut-off job keeps its place again until its row
is closed by hand. The app needs no change.

## Production at the end

- Ledger: 438 rows, latest `20261223100000`.
- App: main `02f3df6a`, deployment `cc2d5fd4` (2026-12-27). Before it, deployment `e18db4db` (main `0250e7f8`).
