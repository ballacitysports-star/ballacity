# Release record: asks limited per player and per game, staging and production apply, publish (2026-12-09)

Production project `cpqihhcqeivbgxqbzatv`. Database: `20261207110000_join_request_asks_per_player`. App: main `f8dc6857`
published (deployment `6a01d4b5-e215-59ba-a463-0b5ac976a52f`), which carries #523's host button and list and #520's
payment-settings change. This record holds hashes, check results and counts only, no user data.

**Owner decisions:**

- 2026-12-06: "Per player per game", then "Host can let them ask again" (quoted in the migration header;
  `docs/product/open-items.md`, "Request caps for players not removed").
- 2026-12-09: "Yes to all three, go ahead" (the "At the ask limit" list, test 860's fix in its own PR, push and open
  #523); "yes and continue" (merge #522); "approve all" (staging apply, merge #523, production apply, publish, this
  record).

The other session was told before each step and confirmed that no E2E run of its own was in progress. It has published
nothing at any time; #520 was merged by the owner on 2026-12-08.

## Merged

| PR   | What                                                                                                                                                                                                       | Production step                   |
| ---- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------- |
| #523 | `20261207110000` (per-player, per-game ask record; `host_allow_ask_again`; `host_ask_limited_players`), rollback, SQL test 1001, three races; host "Let them ask again" button and "At the ask limit" list | apply (this record), then publish |
| #522 | Test 860 builds its week from today, not from fixed December dates                                                                                                                                         | none (test only)                  |
| #520 | (merged by the owner, 2026-12-08) Payment settings: save only over the row that was read                                                                                                                   | publish (first published here)    |
| #521 | (other session) E2E: background server functions answered before taps into code-split routes                                                                                                               | none (specs only)                 |
| #526 | (other session) E2E: managed-child answers the Parent Center's display reads                                                                                                                               | none (specs only)                 |

## CI

- #523's head `97841618`: every check passed (Playwright, E2E smoke, SQL replay and tests, unit, lint, typecheck and
  build). The Playwright job timed out once on `risk-ack-before-join`; the one re-run passed.
- main `13e426ec` (#526): every check passed. The staging apply waited for its E2E run to finish (shared sandbox).
- main `f8dc6857` (#523): every check passed. This was the gate for the production apply.

## Steps

| Step                 | Detail                                                                                                                                                                                                                                                                                                                                                                                               |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Local rehearsal      | Copy of the rolled-back replay with a stand-in ledger: the wrong-md5 control refused, the apply matched every pin below with 0 records, a second run refused                                                                                                                                                                                                                                         |
| Staging pre-check    | 2026-12-09 20:26 UTC, `qkukefvzwlyusvspablz` (PG 17.11), read-only. Ledger 86, latest `20261207100000`, no row for this version, none of the new objects, 0 idle transactions, 0 waiting locks, 0 requests, 0 removal records                                                                                                                                                                        |
| Staging control      | Wrong-md5 control refused ("ledger text md5 7c64ec8d… does not match the file (000…)"); ledger still 86                                                                                                                                                                                                                                                                                              |
| Staging apply        | 20:26:42 UTC, ledger route through the Management API. Ledger 87, ledger text md5 equal to the file. Every function and trigger md5 equal to the pins below. A second apply was refused on the ledger's primary key; ledger stayed 87                                                                                                                                                                |
| Staging smoke        | Read-only, rolled back: `private_sec.join_request_asks` has row level security on, no API-role grant, no policy; a signed-out call to `host_ask_limited_players` gets `AUTH_REQUIRED`                                                                                                                                                                                                                |
| Merge                | #523 merged at 20:27 UTC, guarded on head `97841618`, as `f8dc6857`                                                                                                                                                                                                                                                                                                                                  |
| Production pre-check | 20:27 UTC, read-only, PG 17.6. Ledger 435, latest `20261207100000`, no row for this version, none of the new objects. 0 idle transactions, 0 waiting locks, 0 `app_error_events` in 24 h. 4 requests (1 pending, 3 declined), 0 removal records. The 17 existing triggers on `public.join_requests` and `is_moderator`, `blocks_exist_between` have the same md5 as on staging                       |
| Production control   | About 20:53 UTC, through Lovable's database tool, with the full file text and an expected md5 of zeros: refused, and the message gave the sent text's md5 as `7c64ec8d68420d373d6b206db84f349f`, the file's, so the text sent was exact. Ledger still 435, no new objects                                                                                                                            |
| Production apply     | About 21:07 UTC, ledger route, one transaction, the same text with the file's md5. No lock wait                                                                                                                                                                                                                                                                                                      |
| After (21:09 UTC)    | Ledger 436, latest `20261207110000`, ledger text md5 equal to the file. Functions and triggers below, all equal to the pins. 4 records backfilled (asks 1: 2, asks 2: 1, asks 3: 1; 3 carry a decline). 0 waiting locks, 0 errors                                                                                                                                                                    |
| Production smoke     | Read-only, rolled back: a signed-out call to `host_ask_limited_players` gets `AUTH_REQUIRED`; `authenticated` reading the table gets 42501. Row level security on, no API-role grant, no policy                                                                                                                                                                                                      |
| Platform sessions    | Just after the apply, Lovable's schema capture (user `postgres` through Supavisor: `storage_policy_capture`, `dumpFunc`) held two transactions idle for about a minute, AccessShare locks only, as after batches 30 and 31 and the 2026-12-03 apply. Gone at 22:39                                                                                                                                   |
| Lovable warning      | The database tool warned that the project records schema changes as Drizzle migrations and that this change is not among them. It is in `supabase/migrations` and the Supabase ledger, as every ledger-route apply. Unlike the 2026-12-03 apply this one uses `CREATE` (table, functions, triggers), so if a later Lovable migration fails on an object that already exists, contact Lovable support |
| Publish              | 21:10 UTC, Lovable `deploy_project` from this session; Lovable's latest commit was `f8dc6857`. Lovable reported no status other than success. At 22:39 UTC the project showed published, status ready, latest commit `f8dc6857`. The published host is not reachable from the session's network, so the live bundle was not fetched                                                                  |
| Health (22:39 UTC)   | 0 `app_error_events` since the apply and 0 today (latest 2026-12-07 14:43); 140 cron runs since 21:13, all succeeded; 0 idle transactions; 0 waiting locks; 4 requests, 4 ask records                                                                                                                                                                                                                |

**Pins (production equal to staging and the local Postgres 16):**

| Object                                                 | md5 / state                                 |
| ------------------------------------------------------ | ------------------------------------------- |
| `public.host_allow_ask_again(text,uuid)`               | `e8b43b1984dae36536069ecf726bb491`, definer |
| `public.host_ask_limited_players(text)`                | `a46537036d70276fe1d4788d13f2938e`, definer |
| `private_sec.join_request_ask_counted(text,uuid,text)` | `ff8081afc6275c09fb860303aba81b71`, invoker |
| `private_sec.join_request_asks_answered()`             | `080cb475b7b66d1355365b425c2e9a31`, definer |
| `private_sec.join_request_asks_count()`                | `e6c0f19f85d093f1c0a5a3202ddbd6af`, definer |
| `private_sec.join_request_attempt_from_asks()`         | `9c68d832edd7bfb44381b367325d51b3`, definer |
| `trg_join_request_asks_approved`                       | `d83b808576498bdf49c966b69c018966`, enabled |
| `trg_join_request_asks_declined`                       | `a19361805c41fde05cffd4f94e0331a5`, enabled |
| `trg_join_request_asks_insert`                         | `96b824aa1187bc09ec76ff19cf5b17ca`, enabled |
| `trg_join_request_asks_resend`                         | `453196dc54fb7e4ac609df4e803946ba`, enabled |
| `zzz_join_request_attempt_from_asks`                   | `2bc241d122a607b2882d4a8179eb2570`, enabled |

All functions are owned by `postgres`. The two public functions grant EXECUTE to `authenticated` only
(`{postgres=X/postgres,authenticated=X/postgres}`). This is the rollback's PRODUCTION CHECK: the values on PG 17.6
equal its guard, so the guard needs no change. The table's ACL text on PG 17 also shows `m` (MAINTAIN, which PG 16 does
not have); test 1001 and the rollback compare grantees through `aclexplode`, not the text, so they are unaffected.

## Not closed

- **Players are not told.** After the third ask the way back is the host's "Let them ask again" or an invitation;
  nothing tells the player. Recorded in the migration header.
- **Asks before the apply** count only through the backfill (4 records) and the resend's seed from `attempt_count`.
- **Production smoke of the host path.** Only the signed-out refusal and the grants were checked in production; the
  host's reset and list are covered by SQL 1001 and the unit tests, not by a production call.

## Rollback

`docs/rollbacks/20261207110000_join_request_asks_per_player.down.sql`, with
`SET LOCAL app.confirm_join_request_asks_per_player_rollback = 'yes'` right after the `BEGIN` (through Lovable's tool or
the Management API). Run it before the rollbacks of `20261206110000`, `20261204100000` and `20261202100000`, which
refuse while it is applied. It drops the triggers, the functions and the table with its counts; then delete the ledger
row for `20261207110000`. After it, a deleted request starts over again, the host's "Let them ask again" answers the
catalog's generic sentence, and the "At the ask limit" list shows nothing; publish an app without them, or accept that.

## Production at the end

- Ledger: 436 rows, latest `20261207110000`.
- App: main `f8dc6857`, deployment `6a01d4b5` (2026-12-09, 21:10 UTC). Before it, deployment `d878cfb0`
  (2026-12-06, 21:41 UTC).
