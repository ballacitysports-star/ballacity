-- G3b: a private staging bucket for image uploads, so an unprocessed original is never in a public bucket; and F06: a
-- database switch that, once closed, refuses every user-attributed write into the image buckets.
--
-- OWNER DECISION (docs/product/open-items.md, "Image staging (G3b, F06)"): 2026-11-29, "Rebuild private upload staging
-- and direct uploads on `main`? ... Decided 2026-11-29: yes, migration first." Started 2026-12-11 ("Start G3b staging").
--
-- WHY. The browser uploads the original straight into the destination bucket (avatars, covers, team/org/trainer images,
-- game covers) and then asks the server (finalizeImageUpload) to validate, strip metadata (G3) and scan it. For that
-- interval, and for good if the second step never happens (a dropped connection, a closed tab, a client that skips it),
-- the original, with its GPS and camera data, sits at a public URL (privacy-gap-register: G3 "Not covered", F06).
--
-- WHAT. Additive. No existing bucket, policy, function or trigger changes; one bucket, one settings row, five functions,
-- four policies and four triggers are added. Rebuilt from the reviewed G3b migration on the unmerged branch
-- claude/g3b-private-image-staging (#268, 20261106120000) and the F06 switch of #292 (20261108180000), adapted to main:
-- no dependency on SEC-6 (not on main), and the storage triggers fire only for the buckets they guard (trigger WHEN), so
-- an upload to any other bucket never runs them.
-- 1. BUCKET image-staging: private, 8 MB, JPEG/PNG/WEBP only (the destinations' limit and types).
-- 2. WHO MAY STAGE. A signed-in user may INSERT a plain file directly inside their own folder ({uid}/{file}; not the
--    root, not a sub-folder: a sweep walks {folder}/{file} only). NOBODY BUT THE SERVER READS A STAGED FILE: no permissive
--    SELECT policy names the bucket, and a RESTRICTIVE SELECT policy for anon and authenticated excludes it, so a later,
--    broader permissive SELECT policy (an unscoped "owner = auth.uid()", say) cannot reopen it. A member can neither
--    download, list nor sign a URL for a staged file, their own included (a signed URL is checked only when it is
--    minted, so a URL minted before the scan would outlive a quarantine). Every SELECT policy on storage.objects on
--    staging and production names its own bucket (read 2026-12-11). This works because
--    hosted Storage (storage-api with object versioning; its storage.migrations ledger on staging ends at
--    s3-multipart-uploads-parts-index) checks a non-upsert upload with a plain INSERT as the caller, without RETURNING,
--    and commits the row as the service role. An upsert upload is checked with INSERT ... RETURNING, which needs a
--    SELECT policy, so an upsert into staging is refused outright; the app never upserts here. If a later Storage
--    version checked with RETURNING, uploads into staging would be refused (nothing would leak); the staging rehearsal
--    (docs/privacy/g3b-image-staging.md) checks this over real HTTP before production.
-- 3. NOBODY DELETES OR CHANGES A STAGED FILE THROUGH THE API. RESTRICTIVE DELETE and UPDATE policies for anon and
--    authenticated exclude the bucket, so a later, broader permissive policy cannot reopen it. A quarantined original
--    (possible child-safety evidence) stays for review. The server (service role) promotes, removes and sweeps.
-- 4. NO OVERWRITE OF A STAGED FILE. Storage writes every upload's row as the service role with the uploader as owner
--    (owner = the JWT sub); a write with the service key alone has no sub, and Storage then leaves owner out of the
--    INSERT and out of an upsert's or move's SET, so a service-key write over a member's row keeps the member as owner.
--    image_staging_refuse_overwrite (BEFORE UPDATE, only for rows in or moving into the bucket) refuses any update of a
--    staging row unless the writer is trusted: private_sec.storage_write_is_trusted(owner, owner_id) is true for a
--    superuser (local tests; supabase_admin), for a console or maintenance session (postgres) that set the
--    transaction-local flag ballacity.storage_service_write = on (not honoured for service_role, supabase_storage_admin
--    or sandbox_exec, since any role can set a custom setting), for Storage's own role outside a request (its schema
--    migrations and background jobs; every request sets role, request.jwt.claims and request.jwt.claim.role first:
--    storage-api src/internal/database/postgres/scope.ts), and for the service role or Storage's role writing a row with no end-user owner (the service key itself).
--    False for anon, authenticated, sandbox_exec and every other role. So the server PROMOTES BY WRITING A NEW PATH AND THEN DELETING
--    THE STAGED ROW, never by a move or an overwrite (both refused), and never upserts over a member's existing file.
--    THE HOSTED SQL CONSOLE IS NOT A SUPERUSER (postgres has rolsuper = false there): console maintenance of a staged
--    row, or of an image-bucket row while the switch is closed, needs SET LOCAL ballacity.storage_service_write = 'on'.
-- 5. F06 SWITCH. app_settings 'image_direct_uploads' = {"closed": false} is seeded OPEN: today's app, and every cached
--    copy of it, still uploads directly, so nothing changes until the switch is closed. While CLOSED, any write into
--    avatars, covers, org-avatars, org-covers, team-avatars, team-covers, trainer-avatars or game-covers that is not
--    trusted (4) is refused with DIRECT_IMAGE_UPLOAD_CLOSED (42501): a browser insert or update, and the write Storage
--    performs for a signed upload URL minted for a user, including one minted before the switch closed, and a service-key
--    upsert over a member's existing file (it keeps the member as owner). Anonymous writes into these buckets are refused
--    outright, open or closed, with IMAGE_UPLOAD_SIGNED_OUT (42501): no anon write policy exists (checked on staging and
--    production, 2026-12-11), and if one were added, Storage would commit the anon upload as service_role with no owner,
--    which would read as the server's promotion. The server's promotion (service key, new path, no owner) remains.
--    DELETE is untouched (the server and the existing own-folder policies remove files as before).
--    A missing row reads as CLOSED (fail closed); private_sec.guard_direct_image_upload_switch keeps the row: it cannot
--    be deleted, renamed, made public or set to anything but {"closed": <boolean>}; closing is always allowed;
--    re-opening, and writing the row back as open once it is missing (a TRUNCATE fires no row trigger), needs
--    SET LOCAL app.confirm_reopen_direct_image_uploads = 'yes' (a reviewed migration; the seed below runs before the
--    guard exists), so the
--    superadmin settings screen or a stray console statement cannot reopen it. Closing it is a release cutover with its
--    own approval (docs/privacy/g3b-image-staging.md), after the staging client has been published and adopted.
--
-- GRANTS. Storage checks an upload as the caller (anon, authenticated) and commits it as service_role; its own role
-- (supabase_storage_admin) writes outside requests. sandbox_exec (production only: NOLOGIN, BYPASSRLS, INSERT on
-- storage.objects, postgres is its only member) may write too. The trigger functions are SECURITY INVOKER on purpose (the
-- trust test reads current_user), so each of those roles needs USAGE on private_sec and EXECUTE on the two helpers they
-- call. supabase_storage_admin and sandbox_exec get them here (neither has USAGE on private_sec today); without them, a
-- write of theirs into the eight buckets would fail with "permission denied for schema private_sec" even while the
-- switch is open. sandbox_exec is never trusted (the ballacity.storage_service_write flag is not honoured for it, nor
-- for service_role or supabase_storage_admin), so while the switch is closed its writes are refused, like any untrusted
-- writer. Anon writes into the eight buckets are refused outright (IMAGE_UPLOAD_SIGNED_OUT), open or closed. No private_sec function is executable by PUBLIC (the guard checks this on the target), so USAGE
-- alone opens nothing else.
--
-- LOCKS. lock_timeout is 5 s. CREATE POLICY on storage.objects takes ACCESS EXCLUSIVE and CREATE TRIGGER takes SHARE ROW
-- EXCLUSIVE, on storage.objects and public.app_settings; both are held to the commit, so this file is applied as one
-- transaction and every Storage read and write waits for it (milliseconds). If another session holds a lock on
-- storage.objects (an idle schema dump, batch-24 and batch-26), the apply fails after 5 s, changing nothing, instead of
-- queueing all of Storage behind it.
--
-- RE-APPLY. The rollback cannot delete the bucket (Storage refuses SQL deletes), so the guard accepts an existing
-- image-staging bucket with exactly this configuration when none of the other objects exist.
--
-- ORDER. This migration first (staging, then production), then the app that stages uploads. The new client has no
-- fallback to a direct upload. Closing the switch, and later removing the legacy write policies, are separate steps.
-- Rollback: docs/rollbacks/20261211100000_private_image_staging.down.sql. Tests: supabase/tests/1002, 1003.

DO $guard$
BEGIN
  IF to_regprocedure('private_sec.image_staging_refuse_overwrite()') IS NOT NULL
     OR to_regprocedure('private_sec.storage_write_is_trusted(uuid,text)') IS NOT NULL
     OR to_regprocedure('private_sec.refuse_direct_public_image_write()') IS NOT NULL
     OR to_regprocedure('private_sec.direct_image_uploads_closed()') IS NOT NULL
     OR to_regprocedure('private_sec.guard_direct_image_upload_switch()') IS NOT NULL
     OR EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'storage' AND tablename = 'objects' AND policyname LIKE 'image\_staging\_%')
     OR EXISTS (SELECT 1 FROM public.app_settings WHERE key = 'image_direct_uploads') THEN
    RAISE EXCEPTION '20261211100000: already applied (or half applied); see docs/rollbacks/20261211100000_private_image_staging.down.sql';
  END IF;
  -- a bucket left by a rollback is accepted only with exactly this configuration
  IF EXISTS (SELECT 1 FROM storage.buckets b WHERE b.id = 'image-staging'
              AND (b.name IS DISTINCT FROM 'image-staging' OR b.public IS DISTINCT FROM false
                   OR b.file_size_limit IS DISTINCT FROM 8388608
                   OR b.allowed_mime_types IS DISTINCT FROM ARRAY['image/jpeg', 'image/png', 'image/webp'])) THEN
    RAISE EXCEPTION '20261211100000: an image-staging bucket exists with another configuration; a person must look first';
  END IF;
  IF to_regclass('public.image_moderation') IS NULL
     OR (SELECT count(*) FROM pg_attribute WHERE attrelid = 'public.image_moderation'::regclass AND NOT attisdropped
          AND attname IN ('bucket', 'path', 'status')) <> 3
     OR (SELECT count(*) FROM pg_attribute WHERE attrelid = 'storage.objects'::regclass AND NOT attisdropped
          AND attname IN ('bucket_id', 'name', 'owner', 'owner_id', 'created_at')) <> 5
     OR (SELECT count(*) FROM pg_attribute WHERE attrelid = 'public.app_settings'::regclass AND NOT attisdropped
          AND attname IN ('key', 'value', 'is_public')) <> 3 THEN
    RAISE EXCEPTION '20261211100000: image_moderation, storage.objects or app_settings is not in the expected shape';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_proc p WHERE p.pronamespace = 'private_sec'::regnamespace
              AND (p.proacl IS NULL OR EXISTS (SELECT 1 FROM aclexplode(p.proacl) a WHERE a.grantee = 0 AND a.privilege_type = 'EXECUTE'))) THEN
    RAISE EXCEPTION '20261211100000: a private_sec function is executable by PUBLIC; granting USAGE on private_sec to supabase_storage_admin would expose it';
  END IF;
END
$guard$;

SET lock_timeout = '5s';

-- 1. the bucket (one a rollback left behind is reused; the guard checked its configuration)
INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES ('image-staging', 'image-staging', false, 8388608, ARRAY['image/jpeg', 'image/png', 'image/webp'])
ON CONFLICT (id) DO NOTHING;

-- 2. who may stage (and nobody reads back, whatever other policies say)
CREATE POLICY "image_staging_insert_own_folder" ON storage.objects FOR INSERT TO authenticated
  WITH CHECK (bucket_id = 'image-staging' AND (auth.uid())::text = (storage.foldername(name))[1]
              AND array_length(storage.foldername(name), 1) = 1);
CREATE POLICY "image_staging_no_api_select" ON storage.objects AS RESTRICTIVE FOR SELECT TO anon, authenticated
  USING (bucket_id IS DISTINCT FROM 'image-staging');

-- 3. no API delete or update in staging, whatever other policies say
CREATE POLICY "image_staging_no_api_delete" ON storage.objects AS RESTRICTIVE FOR DELETE TO anon, authenticated
  USING (bucket_id IS DISTINCT FROM 'image-staging');
CREATE POLICY "image_staging_no_api_update" ON storage.objects AS RESTRICTIVE FOR UPDATE TO anon, authenticated
  USING (bucket_id IS DISTINCT FROM 'image-staging') WITH CHECK (bucket_id IS DISTINCT FROM 'image-staging');

-- 4. trusted writers, and no overwrite of a staged file
CREATE FUNCTION private_sec.storage_write_is_trusted(_owner uuid, _owner_id text)
 RETURNS boolean
 LANGUAGE sql
 STABLE
 SET search_path TO ''
AS $function$
  SELECT CASE
    WHEN current_user IN ('anon', 'authenticated', 'sandbox_exec') THEN false
    WHEN coalesce((SELECT r.rolsuper FROM pg_catalog.pg_roles r WHERE r.rolname = current_user), false) THEN true
    -- the flag is for the console and maintenance sessions (postgres); a role that only Storage, the service key or the
    -- sandbox uses cannot assert it (any role can set a custom setting)
    WHEN current_user NOT IN ('service_role', 'supabase_storage_admin')
         AND coalesce(current_setting('ballacity.storage_service_write', true), '') = 'on' THEN true
    WHEN current_user = 'supabase_storage_admin' AND nullif(current_setting('request.jwt.claims', true), '') IS NULL
         AND nullif(current_setting('request.jwt.claim.role', true), '') IS NULL THEN true
    WHEN current_user IN ('service_role', 'supabase_storage_admin') THEN _owner IS NULL AND nullif(_owner_id, '') IS NULL
    ELSE false
  END
$function$;
COMMENT ON FUNCTION private_sec.storage_write_is_trusted(uuid, text) IS
  'SECURITY INVOKER on purpose (it reads current_user). True for a superuser, for a console or maintenance session that set ballacity.storage_service_write = on (not honoured for service_role, supabase_storage_admin or sandbox_exec), for Storage''s own role outside a request, and for the service role or Storage writing a row with no end-user owner; false for anon, authenticated, sandbox_exec, every other role, and a write Storage performs for a member (owner = the member) (20261211100000).';
REVOKE ALL ON FUNCTION private_sec.storage_write_is_trusted(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private_sec.storage_write_is_trusted(uuid, text) TO anon, authenticated, service_role;

CREATE FUNCTION private_sec.image_staging_refuse_overwrite()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
BEGIN
  -- the trigger's WHEN already limits this to rows in, or moving into, image-staging
  IF NOT private_sec.storage_write_is_trusted(NEW.owner, NEW.owner_id) THEN
    RAISE EXCEPTION 'STAGED_IMAGE_FINAL: a staged image cannot be replaced, moved or changed.'
      USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END
$function$;
REVOKE ALL ON FUNCTION private_sec.image_staging_refuse_overwrite() FROM PUBLIC;

CREATE TRIGGER image_staging_refuse_overwrite BEFORE UPDATE ON storage.objects
  FOR EACH ROW WHEN (OLD.bucket_id = 'image-staging' OR NEW.bucket_id = 'image-staging')
  EXECUTE FUNCTION private_sec.image_staging_refuse_overwrite();

-- 5. the F06 switch
INSERT INTO public.app_settings (key, value, is_public, description)
VALUES ('image_direct_uploads', '{"closed": false}'::jsonb, false,
        'G3b/F06 (20261211100000): while closed, only the server''s promotion may write into the image buckets. Closing is a release cutover; re-opening needs a reviewed migration.');

CREATE FUNCTION private_sec.direct_image_uploads_closed()
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  -- a missing row reads as CLOSED (fail closed); the guard below keeps the row
  SELECT COALESCE((SELECT (value ->> 'closed')::boolean FROM public.app_settings WHERE key = 'image_direct_uploads'), true)
$function$;
REVOKE ALL ON FUNCTION private_sec.direct_image_uploads_closed() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION private_sec.direct_image_uploads_closed() TO authenticated, service_role;

CREATE FUNCTION private_sec.refuse_direct_public_image_write()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
BEGIN
  -- the triggers' WHEN already limits this to rows in, or moving out of, the eight image buckets
  IF current_user = 'anon' THEN
    -- refused outright, open or closed: no anon write policy names these buckets today, and if one were added, Storage
    -- would commit the anon upload as service_role with no owner, which reads as the server's promotion
    RAISE EXCEPTION 'IMAGE_UPLOAD_SIGNED_OUT: sign in to upload a picture.'
      USING ERRCODE = '42501';
  END IF;
  IF private_sec.storage_write_is_trusted(NEW.owner, NEW.owner_id) THEN
    RETURN NEW;                       -- the server's promotion (no end-user owner), a superuser, a flagged console session
  END IF;
  IF private_sec.direct_image_uploads_closed() THEN
    RAISE EXCEPTION 'DIRECT_IMAGE_UPLOAD_CLOSED: pictures are uploaded through processing. Update the app and try again.'
      USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END
$function$;
REVOKE ALL ON FUNCTION private_sec.refuse_direct_public_image_write() FROM PUBLIC;

CREATE FUNCTION private_sec.guard_direct_image_upload_switch()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
BEGIN
  IF (CASE WHEN TG_OP = 'DELETE' THEN OLD.key ELSE NEW.key END) IS DISTINCT FROM 'image_direct_uploads'
     AND (TG_OP <> 'UPDATE' OR OLD.key IS DISTINCT FROM 'image_direct_uploads') THEN
    RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;   -- every other setting is untouched
  END IF;
  IF TG_OP = 'DELETE' OR (TG_OP = 'UPDATE' AND NEW.key IS DISTINCT FROM OLD.key) THEN
    RAISE EXCEPTION 'DIRECT_UPLOAD_SWITCH_GUARDED: the image_direct_uploads setting cannot be removed or renamed.'
      USING ERRCODE = '42501';
  END IF;
  IF NEW.is_public OR jsonb_typeof(NEW.value) IS DISTINCT FROM 'object'
     OR jsonb_typeof(NEW.value -> 'closed') IS DISTINCT FROM 'boolean'
     OR (NEW.value - 'closed') <> '{}'::jsonb THEN
    RAISE EXCEPTION 'DIRECT_UPLOAD_SWITCH_GUARDED: image_direct_uploads must be a private {"closed": <boolean>} setting.'
      USING ERRCODE = '42501';
  END IF;
  -- re-opening, or writing the row as open after it went missing (TRUNCATE fires no row trigger; missing reads closed)
  IF NOT (NEW.value ->> 'closed')::boolean
     AND (TG_OP = 'INSERT' OR COALESCE((OLD.value ->> 'closed')::boolean, true))
     AND COALESCE(current_setting('app.confirm_reopen_direct_image_uploads', true), '') <> 'yes' THEN
    RAISE EXCEPTION 'DIRECT_UPLOAD_SWITCH_GUARDED: re-opening direct image uploads needs app.confirm_reopen_direct_image_uploads = yes (a reviewed migration).'
      USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END
$function$;
REVOKE ALL ON FUNCTION private_sec.guard_direct_image_upload_switch() FROM PUBLIC;

CREATE TRIGGER a_guard_direct_image_upload_switch BEFORE INSERT OR UPDATE OR DELETE ON public.app_settings
  FOR EACH ROW EXECUTE FUNCTION private_sec.guard_direct_image_upload_switch();

CREATE TRIGGER a_refuse_direct_public_image_insert BEFORE INSERT ON storage.objects
  FOR EACH ROW WHEN (NEW.bucket_id = ANY (ARRAY['avatars', 'covers', 'org-avatars', 'org-covers', 'team-avatars',
                                                'team-covers', 'trainer-avatars', 'game-covers']))
  EXECUTE FUNCTION private_sec.refuse_direct_public_image_write();
CREATE TRIGGER a_refuse_direct_public_image_update BEFORE UPDATE ON storage.objects
  FOR EACH ROW WHEN (NEW.bucket_id = ANY (ARRAY['avatars', 'covers', 'org-avatars', 'org-covers', 'team-avatars',
                                                'team-covers', 'trainer-avatars', 'game-covers'])
                     OR OLD.bucket_id = ANY (ARRAY['avatars', 'covers', 'org-avatars', 'org-covers', 'team-avatars',
                                                   'team-covers', 'trainer-avatars', 'game-covers']))
  EXECUTE FUNCTION private_sec.refuse_direct_public_image_write();

-- Storage's own role and the production-only sandbox_exec, when they write, run the two helpers through the trigger
-- functions (GRANTS). A GRANT that grants nothing only warns, so each is checked.
DO $grant$
DECLARE
  _role text;
BEGIN
  FOREACH _role IN ARRAY ARRAY['supabase_storage_admin', 'sandbox_exec'] LOOP
    CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = _role);
    EXECUTE format('GRANT USAGE ON SCHEMA private_sec TO %I', _role);
    EXECUTE format('GRANT EXECUTE ON FUNCTION private_sec.storage_write_is_trusted(uuid, text) TO %I', _role);
    EXECUTE format('GRANT EXECUTE ON FUNCTION private_sec.direct_image_uploads_closed() TO %I', _role);
    IF NOT has_schema_privilege(_role, 'private_sec', 'USAGE')
       OR NOT has_function_privilege(_role, 'private_sec.storage_write_is_trusted(uuid,text)', 'EXECUTE')
       OR NOT has_function_privilege(_role, 'private_sec.direct_image_uploads_closed()', 'EXECUTE') THEN
      RAISE EXCEPTION '20261211100000: could not grant % the private_sec helpers; its writes into the image buckets would fail', _role;
    END IF;
  END LOOP;
END
$grant$;

RESET lock_timeout;
