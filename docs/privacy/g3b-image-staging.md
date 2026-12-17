# G3b: private staging for image uploads, and the F06 direct-upload switch

Status: **migration `20261211100000_private_image_staging.sql` merged as #532; applied on staging and production
2026-12-12, switch open** (`docs/release/records/2026-12-12-g3b-staging.md`,
`docs/release/records/2026-12-12-g3b-production.md`). **The app that uses it (step 1 below) is built on the branch
`claude/lucid-franklin-bxb02r`, not merged and not published.** Closing the switch comes after the app ships, with its
own approval. Owner decision: open-items "Image staging (G3b, F06)", 2026-11-29, "yes, migration first".

Rebuilt from the reviewed designs on two unmerged branches, adapted to `main`: #268 (`claude/g3b-private-image-staging`,
migration `20261106120000`, test 440) and the F06 switch in #292 (`20261108180000`, test 547). Not taken from them:
SEC-6 (re-encode quarantine, not on `main`; the switch no longer depends on it), the attachment check binding
(`20261106120500`), the regenerated `types.ts`, and #268's "hold when the scan cannot run" (see "Open decisions").

## The gap

On `main` the browser uploads the original picture straight into its destination bucket (avatars, covers, team, org
and trainer images, game covers), then calls `finalizeImageUpload`, which validates it, strips metadata (G3) and scans
it. Until that call completes, and for good if it never does (a dropped connection, a closed tab, a client that skips
it), the original, with its GPS and camera data, is served at a public URL (privacy-gap-register, G3 "Not covered";
audit F06). A member can also PUT straight to Storage and never call finalize.

## What the migration adds (all additive)

| Piece                                                        | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Bucket `image-staging`                                       | Private, 8 MB, JPEG/PNG/WEBP only (the destinations' limits). A bucket left behind by the rollback is reused on a re-apply if its configuration is exactly this.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `image_staging_insert_own_folder`                            | A signed-in user may write a plain file directly in their own folder, `{uid}/{file}`: not the root, not a sub-folder.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `image_staging_no_api_select` (RESTRICTIVE)                  | Nobody but the server reads a staged file: a member cannot list, download or sign a URL for one, their own included, whatever later permissive SELECT policies say (every SELECT policy on `storage.objects` on staging and production names its own bucket; read 2026-12-11). A signed URL is checked only when it is minted, so any read-back window would let a member mint a long-lived link before the scan and keep serving a quarantined or never-scanned original. Hosted Storage checks a non-upsert upload with a plain `INSERT` as the caller, without `RETURNING`, and commits the row as the service role, so uploads work without read access. An upsert's check returns rows, so an upsert into staging is refused. |
| `image_staging_no_api_delete`, `image_staging_no_api_update` | RESTRICTIVE: no API role deletes, renames, moves or overwrites a staged file, whatever later permissive policies say. A quarantined original is possible child-safety evidence.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `image_staging_refuse_overwrite` (trigger)                   | Refuses an UPDATE of a staging row unless the writer is trusted. Storage commits every upload as the service role with the uploader as owner, and a service-key write leaves owner out of an upsert's or move's SET, so the member stays owner.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `private_sec.storage_write_is_trusted(owner, owner_id)`      | True for a superuser, for a console or maintenance session that set `ballacity.storage_service_write = on` (not honoured for `service_role`, `supabase_storage_admin` or `sandbox_exec`: any role can set a custom setting), for Storage's own role outside a request (its migrations and background jobs; every request sets `request.jwt.claims` first), and for the service role or Storage writing a row with no end-user owner. False for anon, authenticated, `sandbox_exec`, any other role, and any write over a member-owned row.                                                                                                                                                                                         |
| Settings row `image_direct_uploads` = `{"closed": false}`    | The F06 switch, seeded **open**.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `a_refuse_direct_public_image_insert` / `_update` (triggers) | While the switch is closed, any untrusted write into the eight image buckets (or out of them) is refused with `DIRECT_IMAGE_UPLOAD_CLOSED` (42501): direct uploads, signed-URL writes minted before closing, and a service-key upsert over a member's file. The server's promotion (service key, a new path, no owner) still writes. DELETE is untouched. Anonymous writes into the eight buckets are refused outright, open or closed, with `IMAGE_UPLOAD_SIGNED_OUT`: no anon write policy exists (staging and production, 2026-12-11), and if one were added, Storage would commit the anonymous upload as the service role with no owner, which would read as the server's promotion.                                          |
| `a_guard_direct_image_upload_switch` (trigger)               | The row cannot be deleted, renamed, made public or set to anything but `{"closed": <boolean>}`. Closing is always allowed. Re-opening, or writing the row back as open once it is missing (a TRUNCATE fires no row trigger), needs `SET LOCAL app.confirm_reopen_direct_image_uploads = 'yes'` (a reviewed migration), so neither the superadmin settings screen nor a stray console statement can do it. A missing row reads as closed.                                                                                                                                                                                                                                                                                           |

**Rules for the server that follow from this.** Promotion writes the cleaned bytes to a new path the server chooses,
with the service key, and then deletes the staged row. It never moves a staged file and never upserts over a member's
existing file: both are refused (always in staging, and in the image buckets once the switch is closed). The same holds
for today's `finalizeImageUpload` strip write-back (an upsert over the member's file): once the switch is closed it is
refused, so it must be retired by then (the staging client does).

**The hosted SQL console is not a superuser** (`postgres` has `rolsuper = false` on hosted Supabase). Console
maintenance of a staged row, or of an image-bucket row while the switch is closed, needs
`SET LOCAL ballacity.storage_service_write = 'on'` in that transaction.

The storage triggers carry a `WHEN` on the bucket, so a write into any other bucket (payment proofs, message
attachments, highlight videos, data exports) never runs them. `supabase_storage_admin` and, on production,
`sandbox_exec` (a NOLOGIN, BYPASSRLS role that only `postgres` can switch to, with INSERT on `storage.objects`) get
USAGE on `private_sec` and EXECUTE on the two helpers; without them their writes into the eight buckets would fail with
a permission error even while the switch is open. `sandbox_exec` (Lovable's agent connects as it) is never trusted, and
the console flag is not honoured for it, so while the switch is closed its writes into the eight buckets are refused
like any other. No `private_sec` function is executable by PUBLIC (the
migration's guard checks this on the target before granting), and the migration checks that each grant took effect.

The migration sets `lock_timeout` to 5 s: `CREATE POLICY` on `storage.objects` takes ACCESS EXCLUSIVE until the
commit, so a stuck session holding a lock (batch-24, batch-26) makes the apply fail instead of queueing all of Storage.
The rollback sets the same limit inside its DO block, so it holds when the file is run with `psql -f` in autocommit
(checked: with another session holding a lock on `storage.objects`, it stopped after 5 s, changing nothing).

Tests: `supabase/tests/1002_image_staging_bucket.test.sql` (49 assertions, modelling hosted Storage's writes as read
from its source on 2026-12-11), `1003_image_direct_upload_switch.test.sql` (75, including the migration file's guard
refusals by their text, a re-apply after the rollback, and the rollback's refusals, each checked to change nothing). Rollback:
`docs/rollbacks/20261211100000_private_image_staging.down.sql`. It needs a typed confirmation
(`app.confirm_private_image_staging_rollback = 'yes'`), and also `app.confirm_reopen_direct_image_uploads = 'yes'` if
the switch is closed. It cannot delete the bucket (Storage refuses SQL deletes); empty and delete that through Storage
once nothing in it is needed for review. Its `DROP TRIGGER` and `DROP POLICY` on `storage.objects` rely on
`supautils.drop_trigger_grants` and `supautils.policy_grants`, which list `storage.objects` for `postgres` on staging
(read 2026-12-11).

## What it does not do yet

With the migration alone nothing changes for members: today's app keeps uploading directly, the switch is open, and the
bucket is unused. The exposure window closes only when all three later steps are done.

1. **The staging client (app change, next pull request).** Upload to `image-staging/{uid}/{uuid}.{ext}`; a server
   function validates, strips (G3), scans the clean bytes and only then writes them to the destination under a path the
   server chooses (a new path, never a move or an overwrite), and removes the staged copy. A flagged file stays in
   staging for review and is never copied out; no member can read it.
   Includes the game cover upload in `EditGameModal`; the superadmin Images tab learning to list and act on
   `image-staging` rows; account deletion removing the user's staging folder; and an E2E spec that uploads a GPS-tagged
   picture through staging and checks the published bytes. `finalizeImageUpload` stays for cached copies of the old app
   while the switch is open. Deploy order: this migration on staging, the app's CI green against staging, this
   migration on production, then merge and publish the app. Built as `promoteImageUpload`
   (`src/lib/image-promotion.server.ts`, unit tests beside it) and `e2e/g3b-image-staging.spec.ts`. Every upload
   screen goes through `uploadDataUrlToBucket` or `uploadImageFileToBucket`, so none writes to a destination bucket.
   Each staged file is claimed before the server reads it: `promoteStagedImage` inserts an `image_moderation` row for
   it (status `pending`, reason `Processing upload`), and the table's (bucket, path) key lets exactly one call win.
   While that row exists, any other call on the file is refused without reading it, whatever the row says: being
   processed, held, flagged, approved or refused. Once a file is published its staged copy and row are deleted, so a
   later call finds nothing to read. So two racing calls cannot both publish one file, or publish what the other
   flagged. Just before publishing, the call moves its claim to `Publishing upload` with a conditional update. A
   reviewer never writes over a live claim: the Images tool says the upload is still being processed, and its own write on a
   staging row is a compare-and-swap on what it read (status, reason and last update), recorded before it deletes
   the file. If the staged file is gone by the time the row is read, the upload was already processed and the tool
   says so instead of recording a decision; a decision inserted for a file that has no row is checked again after the
   insert, and taken back if the file has gone meanwhile (the take-back deletes only the row exactly as this call
   wrote it, so another reviewer's row is left alone). So exactly one side decides each file. If deleting a staged
   file reports an error after the decision was recorded, that does not prove the file is still there (the delete
   may have gone through and its answer been lost), so the file is looked up again:
   - Gone: the delete is done. The removal goes on as if it had succeeded: the decision stands, the uploader is
     suspended if that was asked for, the removal is audited and the tool reports it done.
   - Still there: the decision is taken back. A row the call inserted is deleted, and a row it updated is written back
     to what was read (status, reason, reviewer, review and quarantine times), again only while the row is still
     exactly what the call wrote (status, reason, reviewer and review time all match; the same reviewer pressing
     Remove twice, in two tabs, writes rows that differ only in review time, so one call's take-back never undoes the
     other's decision). The upload is then listed as before and the tool says nothing was changed, so Remove can
     simply be pressed again. (The database's touch trigger refreshes the row's last update, so if the row read was a
     claim left behind, the written-back claim reads as live again and the retry waits out `STALE_CLAIM_MS`.) If
     another reviewer rewrote the row meanwhile, their row stands and the tool says the upload changed. If the
     take-back fails too, the upload stays marked as removed with its file still there, and the tool says so: it is
     listed under Removed, where the tool offers only Reopen, so Reopen and then Remove deletes it.
   - The lookup fails: the decision is kept, never taken back over a file that may already be gone, and the tool
     says the delete could not be confirmed and nobody was suspended: after a reload, an upload still listed under
     Removed is deleted with Reopen, then Remove, and the reviewer suspends the uploader from the Users tab if needed.
     If the file was in fact deleted, nothing lists it again (the list starts from Storage), the row stays `removed`
     with no file (counted in the Images totals, never listed), and the removal is not audited.
   Residual: a delete that reports an error and only goes through after the lookup found the file is taken back over
   a file that then disappears. On the update path that leaves the row as it was read (a `pending` or decided row
   with no file, counted in the Images totals but never listed); on the insert path the take-back deleted the row, so
   nothing is left at all and nothing was suspended or audited. This needs a delete whose error arrives before it
   commits, as with an upload that commits late (below).
   Staging references are cleared only once the file is deleted (a staged file is never referenced). In the destination
   buckets the decision is recorded after the file is deleted, as on `main`, so a failed delete leaves the moderation
   row as it was and the reviewer can retry.
   Only a member's own upload (`{user id}/{file}`) is listed or decided in staging: a `_scan/` scratch copy is not.
   The list's total is the listing function's as it is, scratch copies included, so it is the same on every page and
   every page stays reachable; a page holding a scratch copy shows fewer rows than the page size.
   A flagged file keeps its row as `quarantined`. A refused or published file has its staged copy deleted and then its
   row deleted too, so uploads do not grow the blocklist every member's app loads (`blocked_image_paths`). Only when
   the staged copy cannot be deleted does the row stay, as `removed`, so the copy is never processed again. A call
   that fails before any of that releases its claim, except after a failed destination upload (below), which keeps it. A claim left by a crash (or by a flagged file whose quarantine
   record failed) stays `pending` and is listed for review; once it has been untouched for 15 minutes
   (`STALE_CLAIM_MS`) a reviewer can decide it. A promotion works within a budget of 5 minutes
   (`PROMOTION_BUDGET_MS`, a third of the stale cutoff, leaving ten minutes for the server's and the database's clocks
   to differ): the scan is cut off at the budget, nothing is published past it, a copy whose upload outlasts it is
   taken back down (if that fails too, the copy stays public with no record and the claim is kept, as below), and the staged original is deleted only within it (checked again right before the delete) and only while the row is still the call's own
   open claim. A destination upload that reports an error may still have stored the copy, or (a gateway timeout with
   the request still in flight) may commit it later. Its path is taken down and logged, and the claim is always kept,
   whether or not the take-down worked, so that staged file is never published a second time: the member has to upload
   the picture again, and the old staged file waits for a reviewer once its claim is stale. A known residual: a copy
   that commits after the take-down is public with no moderation row and no recorded uploader. The Images tool still
   lists it as pending, because `admin_list_storage_objects` (`20260824140223`) lists every object in the reviewed
   buckets with a `LEFT JOIN` on `image_moderation` and `COALESCE(m.status, 'pending')`. A flag records `quarantined` only over the call's own claim, so a reviewer's decision taken meanwhile
   stands (a child-safety hit is still escalated). If a published copy's moderation record fails and the copy cannot
   be taken down either, the claim is kept so a retry cannot publish the file twice; the copy is listed as pending,
   with no recorded uploader (its path is only in the server log), so "Also suspend the uploader" finds nobody for it.
   The Images tool shows the staging refusals as they are (still being processed, changed, already processed, not an
   upload, file not deleted and nothing changed, marked as removed but file not deleted).
   A known residual, cosmetic: if a published file's claim row cannot be deleted after its staged copy was, the row
   stays `pending` with no object, so the Images counts include one pending upload that the list never shows.
   A published picture has no Storage owner (a service-key write; the trust rule requires it), so the superadmin
   Images tool takes the uploader from the picture's `image_moderation` row, and a review never writes null over it.
   `finalizeImageUpload` (kept for old clients) no longer re-scans a picture that already has a quarantined, removed
   or reviewed row, and its passing write only replaces a row that is still unreviewed and pending (or inserts a new
   one), so a fresh "safe" verdict cannot undo a quarantine that lands while it runs.
   Account deletion removes the member's staging folder with their other media (`MEDIA_BUCKETS`). A promotion still
   running while the account is deleted can publish its copy after the purge has listed the folders (a known residual,
   low: the copy is recorded as pending and listed for review).
2. **Closing the switch (a release cutover, its own approval).** After the staging client has been published and has had
   time to replace cached copies. Then every direct upload is refused, and the G3b window and F06 are closed.
3. **Removing the legacy write policies** (`Users write own avatar`, the entity-image policies, the game cover policies,
   `Team owners write team images`, `Org admins write org images`) once the switch has been closed for an adoption
   window. Optional: the closed switch already refuses those writes.

## Open decisions (for the app change)

- **Scan unavailable.** `main` publishes a picture the scanner could not look at as `pending` for review. #268 held it in
  staging instead (fail closed), which blocks every upload wherever the scanner is not configured. The app change keeps
  `main`'s behaviour unless the owner decides otherwise.
- **Abandoned staged files.** A file uploaded to staging whose promotion never runs stays in the private bucket. No
  member can read it, so it costs storage but exposes nothing. A scheduled sweep, and its retention window, are not
  built yet. The same goes for a `_scan/` scratch copy (a large picture's clean bytes, scanned through a signed URL)
  left behind by a crash; the Images tool neither lists nor decides those. The listing's total still counts them
  (it keeps the page count stable), so a page holding one shows one row fewer than the page size.
- **Flagged originals at account deletion.** Account deletion removes a user's files in the destination buckets today,
  flagged ones included; the app change extends that to their staging folder, the same rule. Keeping flagged originals
  for review after deletion would be a separate decision. A child-safety escalation records the original as
  `preserved: true`, yet account deletion and the superadmin "Remove" delete it: whether such evidence must be kept is
  a legal question for the owner.
- **Staging rows in `blocked_image_paths`.** Quarantined staging rows, and `removed` ones whose staged copy could not be
  deleted, are returned to every signed-in client with the rest of the blocklist. They name private files nobody can
  load, so they only cost bandwidth; leaving staging out needs a small migration.
- **Large pictures are scanned through a signed URL.** Above 4 MB the clean bytes are scanned from a short signed URL
  of a server-only copy in staging. Whether the AI gateway can fetch that URL has not been checked on staging; if it
  cannot, those pictures are published as unscanned (`pending`, listed for review), as with any scan failure.

## Staging rehearsal (before production)

Done 2026-12-12 on staging, 42 of 42 checks passed: `docs/release/records/2026-12-12-g3b-staging.md`. On that
Storage version our 42501 messages (`STAGED_IMAGE_FINAL`, `DIRECT_IMAGE_UPLOAD_CLOSED`, `IMAGE_UPLOAD_SIGNED_OUT`) reach
the client unchanged, inside a 403 `AccessDenied`; the app still must not rely on the text.

Recommended before the migration is merged: it rests on hosted Storage behaviour the local suite can only model. On the
staging project, with real HTTP requests as a test member, and recording the HTTP status and body of each refusal
(older Storage versions replace a custom 42501 message with a generic one, so the app must not rely on the message
text: the staging client never writes to the image buckets itself, and an old client refused by the closed switch shows
its generic upload error):

- a staged upload (`upsert: false`) succeeds; downloading it, listing the folder and `createSignedUrl` on it are all
  refused for the member; an upload with `upsert: true`, a signed-upload-URL overwrite and a delete are refused;
- with the service key: writing a new path in a destination bucket and then deleting the staged row works; a move of
  the staged row, or an upsert over it, is refused;
- a normal avatar upload still works with the switch open;
- with the switch closed (set and reopened inside the rehearsal, using the confirmation flag): a direct avatar upload,
  a signed-URL upload and a service-key upsert over a member's avatar are refused; a service-key upload to a new path is
  not;
- the rollback inside `BEGIN ... ROLLBACK` (its `DROP TRIGGER` and `DROP POLICY` on `storage.objects` as `postgres`);
- the function and trigger md5s match the rollback's pins (its PRODUCTION CHECK query), recorded in the release record.
