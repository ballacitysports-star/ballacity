# G3b: private staging for image uploads, and the F06 direct-upload switch

Status: **migration `20261211100000_private_image_staging.sql` built on `main` (2026-12-11). Not merged, not applied to
staging or production, not verified anywhere but the local SQL suite.** The app that uses it is a separate, later
change (below). Owner decision: open-items "Image staging (G3b, F06)", 2026-11-29, "yes, migration first".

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

| Piece                                                        | What it does                                                                                                                                                                                                                                                                                                                                             |
| ------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Bucket `image-staging`                                       | Private, 8 MB, JPEG/PNG/WEBP only (the destinations' limits).                                                                                                                                                                                                                                                                                            |
| `image_staging_insert_own_folder`                            | A signed-in user may write a plain file directly in their own folder, `{uid}/{file}`: not the root, not a sub-folder.                                                                                                                                                                                                                                    |
| `image_staging_select_own_folder`                            | The uploader may read back their own staged file for five minutes after writing it, never one the server has recorded for this bucket as pending (held), quarantined or removed. Storage inserts with `INSERT ... RETURNING`, which needs a SELECT policy; the limits keep the uploader from reading, or signing URLs for, an original the scan flagged. |
| `image_staging_no_api_delete`, `image_staging_no_api_update` | RESTRICTIVE: no API role deletes, renames, moves or overwrites a staged file, whatever later permissive policies say. A quarantined original is possible child-safety evidence.                                                                                                                                                                          |
| `image_staging_refuse_overwrite` (trigger)                   | Refuses an UPDATE of a staging row unless the writer is trusted. RLS is checked when Storage signs an upload URL, but the PUT is written by Storage itself (service role or its own role) with the signer stamped as owner, and with upsert it is `INSERT ... ON CONFLICT DO UPDATE`.                                                                    |
| `private_sec.storage_write_is_trusted(owner, owner_id)`      | True for a superuser, for service code that set `ballacity.storage_service_write = on`, and for the service role or Storage writing a row with no end-user owner (the service key). False for anon, authenticated, and a write for a user's signed URL.                                                                                                  |
| Settings row `image_direct_uploads` = `{"closed": false}`    | The F06 switch, seeded **open**.                                                                                                                                                                                                                                                                                                                         |
| `a_refuse_direct_public_image_insert` / `_update` (triggers) | While the switch is closed, any untrusted write into the eight image buckets is refused with `DIRECT_IMAGE_UPLOAD_CLOSED` (42501), signed-URL writes minted before closing included. The server's promotion (service key, no owner) still writes. DELETE is untouched. Anonymous writes are left to RLS.                                                 |
| `a_guard_direct_image_upload_switch` (trigger)               | The row cannot be deleted, renamed, made public or set to anything but `{"closed": <boolean>}`. Closing is always allowed. Re-opening needs `SET LOCAL app.confirm_reopen_direct_image_uploads = 'yes'` (a reviewed migration), so neither the superadmin settings screen nor a stray console statement can do it. A missing row reads as closed.        |

The storage triggers carry a `WHEN` on the bucket, so a write into any other bucket (payment proofs, message
attachments, highlight videos, data exports) never runs them. `supabase_storage_admin` gets USAGE on `private_sec` and
EXECUTE on the two helpers; no `private_sec` function is executable by PUBLIC (the migration's guard checks this before
granting).

Tests: `supabase/tests/1002_image_staging_bucket.test.sql` (49 assertions), `1003_image_direct_upload_switch.test.sql`
(54, including the migration file's guard and the rollback). Rollback:
`docs/rollbacks/20261211100000_private_image_staging.down.sql` (it cannot delete the bucket: Storage refuses SQL
deletes; empty and delete it through Storage once nothing in it is needed for review).

## What it does not do yet

With the migration alone nothing changes for members: today's app keeps uploading directly, the switch is open, and the
bucket is unused. The exposure window closes only when all three later steps are done.

1. **The staging client (app change, next pull request).** Upload to `image-staging/{uid}/{uuid}.{ext}`; a server
   function validates, strips (G3), scans the clean bytes and only then writes them to the destination under a path the
   server chooses, and removes the staged copy. A flagged file stays in staging for review and is never copied out.
   Includes the game cover upload in `EditGameModal`; the superadmin Images tab learning to list and act on
   `image-staging` rows; account deletion removing the user's staging folder; and an E2E spec that uploads a GPS-tagged
   picture through staging and checks the published bytes. `finalizeImageUpload` stays for cached copies of the old app
   while the switch is open. Deploy order: this migration on staging, the app's CI green against staging, this
   migration on production, then merge and publish the app.
2. **Closing the switch (a release cutover, its own approval).** After the staging client has been published and has had
   time to replace cached copies. Then every direct upload is refused, and the G3b window and F06 are closed.
3. **Removing the legacy write policies** (`Users write own avatar`, the entity-image policies, the game cover policies,
   `Team owners write team images`, `Org admins write org images`) once the switch has been closed for an adoption
   window. Optional: the closed switch already refuses those writes.

## Open decisions (for the app change)

- **Scan unavailable.** `main` publishes a picture the scanner could not look at as `pending` for review. #268 held it in
  staging instead (fail closed), which blocks every upload wherever the scanner is not configured. The app change keeps
  `main`'s behaviour unless the owner decides otherwise.
- **Abandoned staged files.** A file uploaded to staging whose promotion never runs stays in the private bucket (no
  member can read it after five minutes). A scheduled sweep, and its retention window, are not built yet.
- **Flagged originals at account deletion.** Account deletion removes a user's files in the destination buckets today,
  flagged ones included; the app change extends that to their staging folder, the same rule. Keeping flagged originals
  for review after deletion would be a separate decision.

## Staging rehearsal (before production)

On the staging project, with real HTTP requests as a test member: a staged upload succeeds and can be read back once; an
upsert over it, a signed-upload-URL overwrite and a delete are refused; a normal avatar upload still works with the
switch open; with the switch closed (set and reopened inside the rehearsal, using the confirmation flag) a direct avatar
upload and a signed-URL upload are refused and a service-key upload is not. The function and trigger md5s match the
rollback's pins.
