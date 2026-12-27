# Release record: at most 50 upcoming games per host, staging and production apply, publish (2026-12-27)

Production project `cpqihhcqeivbgxqbzatv`. Database: `20261227120000_host_upcoming_games_limit`, merged as #600. App:
main `2c2b020c`, published to ballacity.com. This record holds hashes, check results and counts only, no user data.

**Owner decision:** 2026-12-27 about 18:52 UTC, "yes merge all apply the limit and push" (merge #595 to #601 into main;
apply this database change to staging and, if it passes there, to production; publish main).

The other open session was told before the merges, after the database steps and after the publish. Its PR #588 is not
merged.

## Merged

| PR   | What                                                                                                                                                          | Production step                                   |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------- |
| #595 | PayPal: when a game's price can't be read, say so and keep the order                                                                                          | publish                                           |
| #596 | The cancellation rule in plain words, "Try again" on a reel that failed, sports picked for the feed are kept on every device (the profile's apply until then) | publish                                           |
| #597 | Release record: the AI jobs database change and two publishes                                                                                                 | none (docs only)                                  |
| #598 | What an open tab had loaded is forgotten when the signed-in person changes                                                                                    | publish                                           |
| #599 | Restyles count toward the AI allowance, each review is analysed once                                                                                          | publish                                           |
| #600 | At most 50 upcoming games per host: the limit (database) and the words for it (app)                                                                           | publish and the apply (this record), in any order |
| #601 | The browser code is 110 kB smaller                                                                                                                            | publish                                           |

## CI

- main `2c2b020c`: every check passed (unit and lint, database tests, E2E).
- The daily run against the hosted sandbox started at 16:18 UTC on `02f3df6a`, so without these merges: 302 passed, 1
  failed, 11 skipped; smoke 30 of 30. The failure: after "Back to" the guardian, the guardian landed on the sign-in
  page. A check of the child's sign-in was answered just after the guardian was back, and supabase-js then drops the
  stored session without looking whose it is. It is older than these merges and is not fixed by them; #602 is the fix.

## Steps

| Step                 | Detail                                                                                                                                                                                                                                                                                                                                      |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Staging pre-check    | 19:18:01 UTC, `qkukefvzwlyusvspablz` (PG 17.11), read-only. Ledger 89, latest `20261223100000`; `extend_game_series` as before (below), no trigger; 2 games, at most 2 upcoming for one host, 0 active series, 0 idle transactions, 0 waiting locks                                                                                         |
| Staging control      | The full file text with an expected md5 of zeros: refused                                                                                                                                                                                                                                                                                   |
| Staging apply        | 19:18:08 UTC, ledger route through the Management API. Ledger 90, ledger text md5 equal to the file, functions and trigger as after (below)                                                                                                                                                                                                 |
| Staging behaviour    | In one transaction that undoes itself: a test host filled up to 50 upcoming games, the 51st was refused with `HOST_GAME_LIMIT` and the sentence the app shows, a game could still be changed at the limit                                                                                                                                   |
| Staging rollback     | Also undone at the end: the rollback file refused without its confirmation, and with it left none of the four functions, no trigger, and `extend_game_series` as before. A second apply was refused. No test rows left                                                                                                                      |
| Production pre-check | 19:18:49 UTC, read-only, PG 17.6. Ledger 438, latest `20261223100000`; `extend_game_series` as before; 7 games, 0 upcoming, 0 active series, 0 waiting locks, 0 `app_error_events` in 24 h                                                                                                                                                  |
| Production control   | Through Lovable's database tool, the full file text with an expected md5 of zeros: refused; the md5 it computed was the file's                                                                                                                                                                                                              |
| Production apply     | Between 19:18:49 and 19:20:53 UTC, ledger route, one transaction, the same text with the file's md5                                                                                                                                                                                                                                         |
| After                | 19:20:53 UTC. Ledger 439, latest `20261227120000`, ledger text md5 equal to the file; functions, trigger and grants as after (below), equal to staging. Two sessions were idle in a transaction at that moment; none was older than a minute at 19:24:10 UTC                                                                                |
| Lovable warning      | The database tool warned that the project records schema changes as Drizzle migrations and that this change is not among them. It is in `supabase/migrations` and the Supabase ledger, as every ledger-route apply                                                                                                                          |
| Publish              | 19:21 UTC, Lovable `deploy_project`, latest commit `2c2b020c`, deployment `f3d870f5-ab13-5e3a-a495-7dc26552edc4`. The new build was served from 19:23:47 UTC. All 458 script files were fetched: they hold the limit's sentence and the new cancellation words, and no longer the chart library #601 removed. Ten public pages answered 200 |
| Health               | 19:24:10 UTC, after both: 0 app errors in 24 h, 97 cron runs in the hour before without a failure, 84 web calls of the database in that hour, all answered 200                                                                                                                                                                              |

**Pins (production equal to staging and the local Postgres 16):**

| Object                                                                       | md5 / state                                 |
| ---------------------------------------------------------------------------- | ------------------------------------------- |
| The migration file                                                           | `d9f3f86df07cedfd73159257b25ca1c1`          |
| `private_sec.extend_game_series(uuid,timestamptz)`, before                   | `0dddb7ff51c7d0ea8da9f1a27c6db634`          |
| `private_sec.extend_game_series(uuid,timestamptz)`, after                    | `e75466a9f53c7b7c5ab7352bf3da259c`, definer |
| `private_sec.hosted_game_upcoming(timestamptz,timestamptz,text,timestamptz)` | `0a246d6038689b246ef639b021c67e4a`          |
| `private_sec.host_upcoming_games(uuid)`                                      | `d3fa0c95295b118ff8fff00869c23d67`, definer |
| `private_sec.host_upcoming_games_limit()`, answers 50                        | `6b3a9e508df09a361549482752f06e62`          |
| `private_sec.limit_host_upcoming_games()`                                    | `b65c8318de448fd2d240e4dad56ed1ef`, definer |
| Trigger `limit_host_upcoming_games_trg` on `public.hosted_games`, enabled    | `19c69244b2bcbf501e2f8419ab9ab9fa`          |
| Grants of all five functions                                                 | `{postgres=X/postgres}`                     |

## Rollback

`docs/rollbacks/20261227120000_host_upcoming_games_limit.down.sql`, after setting its confirmation, removes the trigger
and the four new functions and puts `extend_game_series` back; then delete the ledger row for `20261227120000` by hand.
No game or series changes. Afterwards a host can have any number of upcoming games again. The app needs no change.

## Production at the end

- Ledger: 439 rows, latest `20261227120000`.
- App: main `2c2b020c`, deployment `f3d870f5` (2026-12-27). Before it, deployment `cc2d5fd4` (main `02f3df6a`).
