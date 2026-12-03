# Release record: way back after removal, production apply (2026-12-01 to 2026-12-03)

Production project `cpqihhcqeivbgxqbzatv`. Database only: `20261207100000_removal_allows_reinvite`. The app side
(#498's "Removed from this game" list) is not published yet; it goes out in the next publish, which the other session's
batch 34 record covers and which needs its own owner OK.

**Owner decisions:**

- 2026-11-29, "Implement all decisions as you'd recommend": a host may invite back an adult they removed from that game
  (`docs/product/open-items.md`, "Way back after the third ask").
- 2026-12-02: "Merge" for #498; "Staging, then production (Recommended)" for `20261207100000`; "Keep free for now" for the
  staging project's plan; "Merge" for #499.
- 2026-12-03: "Merge #501", "Merge #503", "Merge #500".

The other session applied `20261205100000`, `20261205110000` and `20261206100000` (sandbox, then production) before this
apply and was told before each step here. This record holds hashes, check results and counts only, no user data.

## Merged

| PR   | What                                                                                                                                                                                                                                                                     | Production step                              |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------- |
| #498 | `20261207100000` (game_invite_player: a removal record lets the host invite back an adult, except after an invitation-only removal), rollback, SQL test 1000; host panel "Removed from this game"; minor wait copy; superadmin E2E fixture (sandbox only); register docs | apply (this record), then publish (batch 34) |
| #499 | Host roster count no longer double counts before the roster loads; a failed roster read retries once; roster and pay specs wait on the reads they need                                                                                                                   | publish (batch 34)                           |
| #501 | Superadmin funnel spec's first wait 30 s; 13 pay specs answer the entry reads they do not test                                                                                                                                                                           | none (specs only)                            |
| #503 | `answerPayEntryChecks` also answers the submit-time age check                                                                                                                                                                                                            | none (specs only)                            |
| #500 | (other session) Game page: a failed join-policy or game read is retried, never taken as the answer; a confirmed Leave runs the leave. Merged from this session with the owner's OK; the other session's merge was refused by its permission check                        | publish (batch 34)                           |

## CI

Main E2E went red several times between #498 and #503. Each failure was traced to its cause, each with a sceptic check;
none was a regression of the change it ran on.

- **14ff721f (#498):** two pay specs left the guardian checks to the sandbox, which stalled for about 20 s. Fixed in #499.
- **22a0edb7, 920ae9c3, de63e262:** the game page's join-policy read failed once (sandbox pool timeouts, 504 PGRST003) and
  was never retried, so the page stayed on "Request Spot". Fixed in #500.
- **ba196780:** the superadmin funnel spec's first wait was the default 5 s against a 12 s sandbox stall. Fixed in #501.
- **#501's first run:** after #494's 6 s client deadline, a pay spec that left the guardian check to the sandbox failed.
  Fixed in #501's second commit for every pay spec that does not test those reads.
- **462549f6 (#501):** `createPaymentSubmission` awaits `game_payments_allowed`, with no deadline, before the insert, and no
  spec answered it. Fixed in #503 (specs). The app follow-up (a deadline on that check) is the other session's.
- **66c4810b (#503):** main E2E, database tests and unit/lint all passed. This was the gate for the production apply.

## Checks before the PR (#498)

- Unit tests 5844 passed; tsc, lint ratchet, format, policy and quality gates, build and bundle budget passed; the
  production ref is not in the build output.
- SQL tests on a local replay of every migration: 5276 passed, 0 failed. Test 1000 has 79 assertions; 26 fail on the
  definition before this migration.
- Four review rounds, each finding checked by a sceptic; every confirmed finding fixed with a test that fails before it.

## Steps

| Step                 | Detail                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Staging rehearsal    | 2026-12-02 about 02:05 UTC, the other session told first. Before: `game_invite_player` `955ca0a1`, ledger 84. The wrong-md5 control was refused and changed nothing. Apply: `16d6c569`, ledger 85. The rollback refused without its confirmation; with it, back to `955ca0a1` (ledger row deleted). Re-applied: `16d6c569`; running the migration text again directly was refused ("already applied"). Staging was left with it applied |
| Production pre-check | 2026-12-03 02:38 UTC, read-only, after main E2E on `66c4810b` passed. `game_invite_player` `955ca0a1`, owner `postgres`, SECURITY DEFINER, `search_path=""`, EXECUTE for authenticated, postgres and service_role. Ledger 433, latest `20261206100000`, no row for this version. `game_removals` exists with 0 records. 0 sessions idle in a transaction, 0 waiting locks, 0 `app_error_events` in 24 h                                 |
| Wrong-md5 control    | Refused ("ledger text md5 ... does not match the file"); ledger still 433, function unchanged                                                                                                                                                                                                                                                                                                                                           |
| Apply                | About 02:40 UTC, ledger route, file md5 `8de9b94e08b34dda60a5f32d9e203c8d`. No lock wait                                                                                                                                                                                                                                                                                                                                                |
| After                | `game_invite_player` `16d6c569332d023af87d431c55fe1e40`; owner, SECURITY DEFINER, settings and grants unchanged. Ledger 434, latest `20261207100000`, ledger text md5 equal to the file. At 02:49: 0 idle transactions, 0 waiting locks, 0 `app_error_events` in 15 min, 0 removal records                                                                                                                                              |
| Platform sessions    | Just after the apply, Lovable's schema capture (user `postgres` through Supavisor: `dumpFunc`, `storage_policy_capture`) held two transactions open for about 30 s, with AccessShare and advisory locks only. As after batches 30 and 31                                                                                                                                                                                                |
| Lovable warning      | Lovable's database tool warned that the project records schema changes as Drizzle migrations (`drizzle/migrations`, last changed in `f3c38763`) and that this change is not among them. It is in `supabase/migrations` and the Supabase ledger, as every ledger-route apply. It is a `CREATE OR REPLACE FUNCTION`, so a replay cannot fail on an existing object                                                                        |

## Not closed

- **Publish.** The app side of #498, #499 and #500 is on `main` and not published. Until the publish, the live app does not
  offer Invite back; the server already accepts it.
- **Gaps recorded in the migration header:** a player who had an invitation from before the removal but joined by Join,
  a removed player with no accepted invitation who deleted their own request, and a repeat removal that cancels a
  pending invitation back are refused until they ask again. Telling them apart needs a table change.
- **Removed minors** keep the post path and its guardian rules.
- **Staging capacity.** The sandbox stays on the free plan (owner, 2026-12-02, and again 2026-12-03 after an outage);
  its stalls caused most of the red runs above. On 2026-12-03 from about 05:00 to past 08:18 UTC its auth, rest, db and
  storage services failed the Management API health check, and three E2E runs (#505 twice and this record's PR twice)
  hit the 75-minute Playwright limit. By 15:50 UTC it was healthy again.

## Rollback

`docs/rollbacks/20261207100000_removal_allows_reinvite.down.sql`, with `SET LOCAL app.confirm_removal_allows_reinvite_rollback = 'yes'` (through the Management API, right after the
`BEGIN`). It refuses unless `game_invite_player` is `16d6c569` with the same owner, settings and grants, and puts back
`955ca0a1`. Then delete the ledger row for `20261207100000`. Rehearsed on staging 2026-12-02. Before publishing the app
side, a rollback needs no app step; after it, the "Removed from this game" Invite back gets the neutral refusal.

## Production at the end

- Ledger: 434 rows, latest `20261207100000`.
- `game_invite_player`: `16d6c569`.
- App: unchanged since batch 33 (deployment `b55429c3`, `main` `e1763860`) unless batch 34 says otherwise.
