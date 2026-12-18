# Release record: G3b staging client published and the F06 switch closed, production (2026-12-17)

Step 2 and the switch half of step 3 of `docs/privacy/g3b-image-staging.md` ("Deploy order"). The migration
(`20261211100000_private_image_staging`) was applied on 2026-12-12 (`2026-12-12-g3b-production.md`). Today the app that
stages uploads was merged and published, and the direct-upload switch was closed. No migration, policy, function,
trigger, grant, bucket or auth setting changed: the only database write is the one settings row below.

## Approvals

| Step                | Owner's words                                                                                           |
| ------------------- | ------------------------------------------------------------------------------------------------------- |
| Merge #557          | "Approve all" (merge, and close the switch once the app is published)                                   |
| Publish             | "Publish"                                                                                               |
| Reach the live site | "Allow the host" (`ballacity.lovable.app`, then `ballacity.com`, which it redirects to; read-only GETs) |
| Close the switch    | "Continue as recommended", in answer to "Should I close the direct-upload switch on production now?"    |

## What happened

| Step              | Detail                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Merge             | #557 merged into `main` as `90c8a5cd` (merge commit) at 08:28 UTC. Main CI on `90c8a5cd`: typecheck and build, lint, unit tests, SQL replay, Playwright and E2E smoke all green, Playwright against the staging sandbox (not production)                                                                                                                                                                                     |
| Pre-check         | 13:32 UTC, read-only, through Lovable's database tool. Switch `{"closed": false}`, private; ledger 437, latest `20261211100000`; `image-staging` private, 8 MB, 0 objects; 0 idle transactions, 0 waiting locks, 0 `app_error_events` in 24 h; 0 image-bucket writes in 5 days. The merge adds no environment variable                                                                                                       |
| Publish           | Lovable deploy of `90c8a5cd` started 13:32 UTC (deployment `eaa4c08f-81ee-57eb-b06f-933afd214dc7`); Lovable's project head was `90c8a5cd`                                                                                                                                                                                                                                                                                    |
| Live check        | 19:40 UTC: `ballacity.lovable.app` redirects (301) to `ballacity.com`. Its index and the 445 script chunks reachable from it were fetched; the staging client is live: `image-staging` in 16 chunks (the `image-staging` and `image-upload` chunks among them), `image_direct_uploads` and `IMAGE_UPLOAD_SIGNED_OUT` present. The app registers no service worker, so only tabs opened before the publish ran the old client |
| Code check        | On `90c8a5cd`, the only Storage writes into the eight image buckets are the server's promotion (service key, a new `{uid}/{id}.{ext}` path, `upsert: false`, the case the staging rehearsal showed is allowed with the switch closed) and `finalizeImageUpload`'s strip write-back (an upsert), which the new client no longer calls. No edge function writes into them                                                      |
| Pre-check (close) | 20:10 UTC, read-only: switch open, private; the four triggers enabled; since the publish 0 errors, 0 image-bucket writes, 0 staged files, 0 `image_moderation` rows; 0 idle transactions, 0 waiting locks                                                                                                                                                                                                                    |
| Close             | 23:45:14 UTC, one statement: `UPDATE public.app_settings SET value = '{"closed": true}'` for `image_direct_uploads`, only while the value was `{"closed": false}` and the three switch functions' `md5(prosrc)` equalled the pins below. One row returned: `{"closed": true}`, private                                                                                                                                       |
| Post-check        | 23:47:38 UTC: switch `{"closed": true}`, private; pins unchanged; the four triggers enabled; anon cannot run `direct_image_uploads_closed`; 0 staged files; 0 `app_error_events` since the publish; 0 idle transactions, 0 waiting locks; ledger 437                                                                                                                                                                         |

Pins (`md5(prosrc)`, as in the rollback's guard and the 2026-12-12 records):

| Function                                         | md5                                |
| ------------------------------------------------ | ---------------------------------- |
| `private_sec.direct_image_uploads_closed()`      | `e7a4db802e0a4a835f3cb935eeec1356` |
| `private_sec.guard_direct_image_upload_switch()` | `55af992221d0373eba407b1e79a87bdd` |
| `private_sec.refuse_direct_public_image_write()` | `d4f7a7a42a82487da660f6b507e6ae74` |

## What this changes

- A member's picture is uploaded to the private `image-staging` bucket; the server strips, scans and publishes a clean
  copy to the image bucket. The original is never at a public URL (the G3b window is closed).
- Any untrusted write into `avatars`, `covers`, `org-avatars`, `org-covers`, `team-avatars`, `team-covers`,
  `trainer-avatars` or `game-covers` is refused with `DIRECT_IMAGE_UPLOAD_CLOSED`: a direct upload, a signed upload URL
  minted before the close, and a service-key upsert over a member's file. F06 is closed. A tab still running the old
  client gets "pictures are uploaded through processing. Update the app and try again."
- `finalizeImageUpload` can no longer rewrite a member's file (its upsert is refused); only an old client calls it, and
  that client's upload is refused first.

## Rollback

Re-opening is refused unless the transaction sets `app.confirm_reopen_direct_image_uploads = 'yes'` (a reviewed
migration), by design. If the new client fails in production, the fix is forward (a client fix); re-opening needs its
own approval and a reviewed migration that sets that flag and the row back to `{"closed": false}`.

## Not closed

- **No production upload through the new client has been seen yet**: 0 uploads since the publish. The first real
  upload should leave a published file with no owner and an `image_moderation` row, and nothing in `image-staging`.
  The flow is covered by `e2e/g3b-image-staging.spec.ts` on the staging sandbox, where the switch is still open.
- **Staging sandbox switch is open** (`{"closed": false}` since 2026-12-12), so CI's E2E runs the new client with the
  switch open. Closing it there too would make CI match production; its own approval.
- **Legacy write policies** (step 3 of the design doc) stay; the closed switch already refuses those writes.
- **Idle transactions after the 2026-12-12 apply** were never identified; none remain (0 at each check today) and
  there have been 0 errors.
- Owner decisions still open: CSAM originals and account deletion, staging rows in `blocked_image_paths`, a signed URL
  for the AI gateway on large pictures, the `_scan/` sweep.
  </content>
  </invoke>
