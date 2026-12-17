# Release record: G3b private image staging and the F06 switch, production apply (2026-12-12)

Production project `cpqihhcqeivbgxqbzatv` (PostgreSQL 17.6). Database: `20261211100000_private_image_staging`, merged
as #532 (`166fdf01`). App: unchanged, nothing published. The switch is seeded open, so uploads work exactly as before
until the staging client ships and the switch is closed, each with its own approval. This record holds hashes, check
results and counts only, no user data.

**Owner decisions:** 2026-11-29 "yes, migration first" (G3b); 2026-12-12 "yes, apply to staging and watch the PR"; "Yes"
(merge #532); "Apply to production".

The other session was told before the pre-check. It confirmed it publishes nothing and does not touch production; its
work since was PR CI and merges of PRs without migrations (main moved to `0727a667`; the migration file is unchanged).

## Steps

| Step                 | Detail                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Pre-check            | About 15:53 UTC, read-only, through Lovable's database tool as `postgres` (not a superuser). Ledger 436, latest `20261207110000`, no row for this version, no other pending migration on main. None of the new objects (bucket, policies, functions, switch row). `sandbox_exec` present; `supabase_storage_admin` without USAGE on `private_sec`; 0 `private_sec` functions executable by PUBLIC; 0 write policies for anon or PUBLIC on `storage.objects`; `postgres` holds TRIGGER on `storage.objects` and INSERT on `storage.buckets`; `storage.objects` triggers `protect_objects_delete`, `update_objects_updated_at` only; 0 idle transactions, 0 waiting locks; 1 `app_error_events` row in 24 h |
| Control              | About 15:54 UTC, the full file text with an expected md5 of zeros: refused, and the message gave the sent text's md5 as `ca284c31aa1636eef422258c79999cbb`, the file's, so the text sent was exact. Ledger still 436                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Re-check             | 15:54:57 UTC and again 16:25:03 UTC (two apply attempts did not run: the session restarted while each waited for approval): ledger 436, no row, none of the objects, 0 idle transactions, 0 waiting locks, 0 locks on `storage.objects`                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Apply                | About 16:30 UTC, ledger route, one transaction, the same text with the file's md5. No lock wait. Lovable's tool gave its usual warning that the change is not among its Drizzle migrations; it is in `supabase/migrations` and the Supabase ledger, as every ledger-route apply. If a later Lovable migration fails on one of these objects already existing, contact Lovable support                                                                                                                                                                                                                                                                                                                     |
| After (16:31:51 UTC) | Ledger 437, latest `20261211100000`, ledger text md5 `ca284c31aa1636eef422258c79999cbb`, equal to the file. Every pin below equal to staging and the rollback's guard. Bucket private, 8 MB, JPEG/PNG/WEBP, 0 objects. The four policies. Switch `{"closed": false}`, private. `supabase_storage_admin` and `sandbox_exec` hold USAGE and both helpers; anon cannot run `direct_image_uploads_closed`; 0 `private_sec` functions executable by PUBLIC; all five functions owned by `postgres`, only `direct_image_uploads_closed` a definer. 0 waiting locks; 2 idle transactions (see below)                                                                                                             |

**Pins (production PG 17.6 equal to staging PG 17.11, the local Postgres 16 and the rollback's guard):**

| Object                                            | md5 / state                                 |
| ------------------------------------------------- | ------------------------------------------- |
| `private_sec.direct_image_uploads_closed()`       | `e7a4db802e0a4a835f3cb935eeec1356`, definer |
| `private_sec.guard_direct_image_upload_switch()`  | `55af992221d0373eba407b1e79a87bdd`, invoker |
| `private_sec.image_staging_refuse_overwrite()`    | `1ffe25e4326dcedb7ed89ddee5b273f0`, invoker |
| `private_sec.refuse_direct_public_image_write()`  | `d4f7a7a42a82487da660f6b507e6ae74`, invoker |
| `private_sec.storage_write_is_trusted(uuid,text)` | `50a7ef7819cc22248f6fdf88dfbf9690`, invoker |
| `a_guard_direct_image_upload_switch`              | `a992933a57dfbb60cdef443a2fbc5aa1`, enabled |
| `a_refuse_direct_public_image_insert`             | `7437fad628a681989dc9df2ade43929b`, enabled |
| `a_refuse_direct_public_image_update`             | `48166d96fe24143ba4bb09f0a066e500`, enabled |
| `image_staging_refuse_overwrite`                  | `52e943ff2d6a8381cda04caa61e5b416`, enabled |

## Not closed

- **Idle transactions after the apply.** Two sessions were idle in a transaction at 16:31 UTC, as after earlier
  ledger-route applies (Lovable's schema capture). They were not identified: the read-only follow-up was interrupted by
  session restarts before it ran. To check: who they are, that they are gone, and 0 errors and normal uploads since.
- **The staging client** (step 2, the app) is built on a local branch and not pushed; until it ships and the switch is
  closed, uploads still go straight to the public buckets. No production rehearsal over HTTP was run (staging's 42
  checks cover the same objects; production has no test account for it).
