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
-- WHAT. Additive. No existing bucket, policy, function or trigger changes; one bucket, one settings row, six functions,
-- four policies and four triggers are added. Rebuilt from the reviewed G3b migration on the unmerged branch
-- claude/g3b-private-image-staging (#268, 20261106120000) and the F06 switch of #292 (20261108180000), adapted to main:
-- no dependency on SEC-6 (not on main), and the storage triggers fire only for the buckets they guard (trigger WHEN), so
-- an upload to any other bucket never runs them.
-- 1. BUCKET image-staging: private, 8 MB, JPEG/PNG/WEBP only (the destinations' limit and types).
-- 2. WHO MAY STAGE. A signed-in user may INSERT a plain file directly inside their own folder ({uid}/{file}; not the
--    root, not a sub-folder: a sweep walks {folder}/{file} only). They may read back only their own staged file, only
--    for five minutes after it was written, and never one the server has recorded in image_moderation for this bucket
--    (pending = held, quarantined, removed). The SELECT policy is required, not optional: Storage inserts with
--    INSERT ... RETURNING, and Postgres checks a new row against the SELECT policy on the way out (20261020130000), so a
--    bucket with no SELECT policy refuses every upload. The time and flag limits keep the uploader from reading, or
--    minting signed URLs for, an original the scan quarantined.
-- 3. NOBODY DELETES OR CHANGES A STAGED FILE THROUGH THE API. RESTRICTIVE DELETE and UPDATE policies for anon and
--    authenticated exclude the bucket, so a later, broader permissive policy cannot reopen it. A quarantined original
--    (possible child-safety evidence) stays for review. The server (service role) promotes, removes and sweeps.
-- 4. SIGNED UPLOAD URLS. RLS is checked when Storage SIGNS an upload URL; the PUT to that URL is written by Storage
--    itself as the service role (or its own role), with the signer stamped as the row's owner, and with upsert in the
--    token it is INSERT ... ON CONFLICT DO UPDATE. image_staging_refuse_overwrite (BEFORE UPDATE, only for rows in or
--    moving into the bucket) refuses any update of a staging row unless the writer is trusted:
--    private_sec.storage_write_is_trusted(owner, owner_id) is true for a superuser, for service code that set the
--    transaction-local flag ballacity.storage_service_write = on (never an API role), and for the service role or
--    Storage's role writing a row with no end-user owner (the service key itself). False for anon and authenticated.
-- 5. F06 SWITCH. app_settings 'image_direct_uploads' = {"closed": false} is seeded OPEN: today's app, and every cached
--    copy of it, still uploads directly, so nothing changes until the switch is closed. While CLOSED, any write into
--    avatars, covers, org-avatars, org-covers, team-avatars, team-covers, trainer-avatars or game-covers that is not
--    trusted (4) is refused with DIRECT_IMAGE_UPLOAD_CLOSED (42501): a browser insert or update, and the write Storage
--    performs for a signed upload URL minted for a user, including one minted before the switch closed. Anonymous
--    writes are left to RLS (no anon write policy exists). The server's promotion (service key, no owner) remains.
--    DELETE is untouched (the server and the existing own-folder policies remove files as before).
--    A missing row reads as CLOSED (fail closed); private_sec.guard_direct_image_upload_switch keeps the row: it cannot
--    be deleted, renamed, made public or set to anything but {"closed": <boolean>}; closing is always allowed;
--    re-opening needs SET LOCAL app.confirm_reopen_direct_image_uploads = 'yes' (a reviewed migration), so the
--    superadmin settings screen or a stray console statement cannot reopen it. Closing it is a release cutover with its
--    own approval (docs/privacy/g3b-image-staging.md), after the staging client has been published and adopted.
--
-- GRANTS. Storage writes as the API role it was called with (anon, authenticated, service_role) and, for some writes,
-- as supabase_storage_admin. The trigger functions are SECURITY INVOKER on purpose (the trust test reads current_user),
-- so each of those roles needs USAGE on private_sec and EXECUTE on the two helpers they call. supabase_storage_admin
-- gets USAGE on private_sec here (it has none today); no private_sec function is executable by PUBLIC (checked on
-- staging and production before this change), so USAGE alone opens nothing else.
--
-- ORDER. This migration first (staging, then production), then the app that stages uploads. The new client has no
-- fallback to a direct upload. Closing the switch, and later removing the legacy write policies, are separate steps.
-- Rollback: docs/rollbacks/20261211100000_private_image_staging.down.sql. Tests: supabase/tests/1002, 1003.

DO $guard$
BEGIN
  IF EXISTS (SELECT 1 FROM storage.buckets WHERE id = 'image-staging')
     OR to_regprocedure('private_sec.image_staging_refuse_overwrite()') IS NOT NULL
     OR to_regprocedure('private_sec.storage_write_is_trusted(uuid,text)') IS NOT NULL
     OR to_regprocedure('private_sec.refuse_direct_public_image_write()') IS NOT NULL
     OR EXISTS (SELECT 1 FROM public.app_settings WHERE key = 'image_direct_uploads') THEN
    RAISE EXCEPTION '20261211100000: already applied (or half applied); see docs/rollbacks/20261211100000_private_image_staging.down.sql';
  END IF;
  IF to_regclass('public.image_moderation') IS NULL
     OR (SELECT count(*) FROM information_schema.columns
          WHERE table_schema = 'public' AND table_name = 'image_moderation' AND column_name IN ('bucket', 'path', 'status')) <> 3
     OR (SELECT count(*) FROM information_schema.columns
          WHERE table_schema = 'storage' AND table_name = 'objects' AND column_name IN ('owner', 'owner_id', 'created_at')) <> 3
     OR (SELECT count(*) FROM information_schema.columns
          WHERE table_schema = 'public' AND table_name = 'app_settings' AND column_name IN ('key', 'value', 'is_public')) <> 3 THEN
    RAISE EXCEPTION '20261211100000: image_moderation, storage.objects or app_settings is not in the expected shape';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_proc p WHERE p.pronamespace = 'private_sec'::regnamespace
              AND (p.proacl IS NULL OR EXISTS (SELECT 1 FROM aclexplode(p.proacl) a WHERE a.grantee = 0 AND a.privilege_type = 'EXECUTE'))) THEN
    RAISE EXCEPTION '20261211100000: a private_sec function is executable by PUBLIC; granting USAGE on private_sec to supabase_storage_admin would expose it';
  END IF;
END
$guard$;

-- 1. the bucket
INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES ('image-staging', 'image-staging', false, 8388608, ARRAY['image/jpeg', 'image/png', 'image/webp']);

-- 2. who may stage, and read back for a moment
CREATE FUNCTION private_sec.image_staging_flagged(_path text)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  SELECT EXISTS (SELECT 1 FROM public.image_moderation m
                  WHERE m.bucket = 'image-staging' AND m.path = _path
                    AND m.status IN ('pending', 'quarantined', 'removed'))
$function$;
REVOKE ALL ON FUNCTION private_sec.image_staging_flagged(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION private_sec.image_staging_flagged(text) TO authenticated, service_role;

CREATE POLICY "image_staging_insert_own_folder" ON storage.objects FOR INSERT TO authenticated
  WITH CHECK (bucket_id = 'image-staging' AND (auth.uid())::text = (storage.foldername(name))[1]
              AND array_length(storage.foldername(name), 1) = 1);

CREATE POLICY "image_staging_select_own_folder" ON storage.objects FOR SELECT TO authenticated
  USING (bucket_id = 'image-staging' AND (auth.uid())::text = (storage.foldername(name))[1]
         AND created_at > now() - interval '5 minutes'
         AND NOT private_sec.image_staging_flagged(name));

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
    WHEN current_user IN ('anon', 'authenticated') THEN false
    WHEN coalesce((SELECT r.rolsuper FROM pg_catalog.pg_roles r WHERE r.rolname = current_user), false) THEN true
    WHEN coalesce(current_setting('ballacity.storage_service_write', true), '') = 'on' THEN true
    WHEN current_user IN ('service_role', 'supabase_storage_admin') THEN _owner IS NULL AND nullif(_owner_id, '') IS NULL
    ELSE false
  END
$function$;
COMMENT ON FUNCTION private_sec.storage_write_is_trusted(uuid, text) IS
  'SECURITY INVOKER on purpose (it reads current_user). True for a superuser, for non-API service code that set ballacity.storage_service_write = on, and for the service role or Storage writing a row with no end-user owner; false for anon, authenticated, and a write Storage performs for a user''s signed upload URL (20261211100000).';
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
  IF private_sec.storage_write_is_trusted(NEW.owner, NEW.owner_id) THEN
    RETURN NEW;                       -- the server's promotion (no end-user owner), a superuser, flagged service code
  END IF;
  IF current_user = 'anon' THEN
    RETURN NEW;                       -- row level security refuses every anonymous write into storage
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
  IF TG_OP = 'UPDATE' AND COALESCE((OLD.value ->> 'closed')::boolean, true) AND NOT (NEW.value ->> 'closed')::boolean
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

-- Storage's own role, when it is the writer, runs the two helpers through the trigger functions.
DO $grant$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'supabase_storage_admin') THEN
    GRANT USAGE ON SCHEMA private_sec TO supabase_storage_admin;
    GRANT EXECUTE ON FUNCTION private_sec.storage_write_is_trusted(uuid, text) TO supabase_storage_admin;
    GRANT EXECUTE ON FUNCTION private_sec.direct_image_uploads_closed() TO supabase_storage_admin;
  END IF;
END
$grant$;
