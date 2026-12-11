-- ROLLBACK for supabase/migrations/20261211100000_private_image_staging.sql (G3b private staging bucket for image uploads,
-- and the F06 direct-upload switch).
-- NOT a migration. The migration replaced no definition, so nothing is put back: it drops what the migration added, in
-- this order: the three triggers on storage.objects (a_refuse_direct_public_image_insert,
-- a_refuse_direct_public_image_update, image_staging_refuse_overwrite) FIRST, so that no write into an image bucket can
-- read the switch while it is being removed (a missing row reads as closed); then the guard trigger on
-- public.app_settings (a_guard_direct_image_upload_switch) and the 'image_direct_uploads' row; then the four staging
-- policies on storage.objects; then the five private_sec functions; then supabase_storage_admin's and sandbox_exec's
-- USAGE on private_sec (neither had it before; checked on staging and production, 2026-12-11).
--
-- It refuses to run unless the session sets the confirmation first:
--     SET app.confirm_private_image_staging_rollback = 'yes';
--     (or PGOPTIONS="-c app.confirm_private_image_staging_rollback=yes")
-- IF THE SWITCH IS CLOSED, it also refuses unless app.confirm_reopen_direct_image_uploads = 'yes' is set: dropping the
-- triggers reopens direct uploads of unprocessed originals into the image buckets, which is the same decision as
-- reopening the switch (the migration's guard asks for the same setting).
-- PRIVILEGES. On hosted, postgres does not own storage.objects. DROP TRIGGER and DROP POLICY on it are allowed through
-- supautils.drop_trigger_grants and supautils.policy_grants, which list storage.objects for postgres (read on staging,
-- 2026-12-11). Rehearse it on staging inside BEGIN ... ROLLBACK after the staging apply, and record the result.
-- LOCKS. lock_timeout is 5 s (set inside the DO block, so it holds however the file is run): DROP POLICY on storage.objects takes ACCESS EXCLUSIVE, held to the commit.
-- LEDGER: this file does not touch supabase_migrations.schema_migrations. After a successful rollback, delete the ledger
-- row for 20261211100000 by hand (as the earlier release records do), or the ledger says applied while the objects are
-- gone. RE-APPLY: the migration accepts the bucket this leaves behind (same configuration) and adds everything else again.
-- PRODUCTION CHECK: the trigger md5 values here hash pg_get_triggerdef text computed on the local Postgres 16.15;
-- production runs 17 (the function md5 values hash prosrc, stored verbatim). The guard fails closed, but do not find a
-- mismatch in an emergency: after each apply, run this read-only query and record the result in the release record. It
-- must list exactly the values in the guard below.
--     SELECT p.oid::regprocedure::text, md5(p.prosrc) FROM pg_proc p
--      WHERE p.pronamespace = 'private_sec'::regnamespace
--        AND p.proname IN ('direct_image_uploads_closed', 'guard_direct_image_upload_switch', 'image_staging_refuse_overwrite',
--                          'refuse_direct_public_image_write', 'storage_write_is_trusted')
--     UNION ALL
--     SELECT t.tgname::text, md5(pg_get_triggerdef(t.oid)) || '/' || t.tgenabled::text FROM pg_trigger t
--      WHERE NOT t.tgisinternal AND t.tgname IN ('a_guard_direct_image_upload_switch', 'a_refuse_direct_public_image_insert',
--                                                'a_refuse_direct_public_image_update', 'image_staging_refuse_overwrite')
--      ORDER BY 1;
--   (expected, local 16.15: a_guard_direct_image_upload_switch a992933a57dfbb60cdef443a2fbc5aa1/O,
--    a_refuse_direct_public_image_insert 7437fad628a681989dc9df2ade43929b/O,
--    a_refuse_direct_public_image_update 48166d96fe24143ba4bb09f0a066e500/O,
--    image_staging_refuse_overwrite 52e943ff2d6a8381cda04caa61e5b416/O,
--    private_sec.direct_image_uploads_closed() e7a4db802e0a4a835f3cb935eeec1356,
--    private_sec.guard_direct_image_upload_switch() 55af992221d0373eba407b1e79a87bdd,
--    private_sec.image_staging_refuse_overwrite() 1ffe25e4326dcedb7ed89ddee5b273f0,
--    private_sec.refuse_direct_public_image_write() d4f7a7a42a82487da660f6b507e6ae74,
--    private_sec.storage_write_is_trusted(uuid,text) 50a7ef7819cc22248f6fdf88dfbf9690)
--
-- WHAT IT CANNOT UNDO:
--   * THE BUCKET. Storage refuses deletes of storage.objects and storage.buckets rows from SQL (storage.protect_delete,
--     protect_buckets_delete), so the image-staging bucket and any files in it stay. With its policies gone no API role
--     can read or write it; only the service role can. Empty and delete it through the Storage API or the dashboard
--     once nothing in it is needed for review (a quarantined staged original is possible child-safety evidence: check
--     image_moderation rows with bucket = 'image-staging' and status = 'quarantined' first, and keep those).
--   * THE APP. An app that stages uploads (the G3b client) fails every image upload once the bucket's policies are gone
--     ("new row violates row-level security policy"). Publish an app without staging first, or accept that.
--   * IF THE SWITCH WAS CLOSED, this reopens direct uploads into the image buckets (the pre-migration behaviour).
--     Say so in the release record.
--
-- It stops, changing nothing, unless: each function is exactly what 20261211100000 created (md5 of its source below),
-- owned by postgres, with SECURITY DEFINER only on direct_image_uploads_closed; the four
-- triggers are the ones it created and no other trigger runs its trigger functions; and no other function's source
-- names one of its functions. A later change to any of them needs a person to look first. After dropping, it checks that
-- everything is gone, and if not, undoes itself (the whole DO block is one statement).
DO $rollback$
DECLARE
  _expected constant jsonb := jsonb_build_object(
    'private_sec.direct_image_uploads_closed()', 'e7a4db802e0a4a835f3cb935eeec1356',
    'private_sec.guard_direct_image_upload_switch()', '55af992221d0373eba407b1e79a87bdd',
    'private_sec.image_staging_refuse_overwrite()', '1ffe25e4326dcedb7ed89ddee5b273f0',
    'private_sec.refuse_direct_public_image_write()', 'd4f7a7a42a82487da660f6b507e6ae74',
    'private_sec.storage_write_is_trusted(uuid,text)', '50a7ef7819cc22248f6fdf88dfbf9690');
  _triggers constant jsonb := jsonb_build_object(
    'a_guard_direct_image_upload_switch', 'a992933a57dfbb60cdef443a2fbc5aa1',
    'a_refuse_direct_public_image_insert', '7437fad628a681989dc9df2ade43929b',
    'a_refuse_direct_public_image_update', '48166d96fe24143ba4bb09f0a066e500',
    'image_staging_refuse_overwrite', '52e943ff2d6a8381cda04caa61e5b416');
  _sig text;
  _row record;
BEGIN
  -- set here, not with SET LOCAL before the block: run with psql -f in autocommit, a SET LOCAL outside a transaction
  -- block is ignored with a warning, while this lasts for the DO block's own transaction (or the caller's, if any)
  PERFORM pg_catalog.set_config('lock_timeout', '5s', true);
  IF current_setting('app.confirm_private_image_staging_rollback', true) IS DISTINCT FROM 'yes' THEN
    RAISE EXCEPTION 'Refusing to run: the image-staging bucket''s policies and the F06 direct-upload triggers would be dropped, so an app that stages uploads stops working. Set app.confirm_private_image_staging_rollback=yes for the session to proceed deliberately.';
  END IF;
  IF COALESCE((SELECT (value ->> 'closed')::boolean FROM public.app_settings WHERE key = 'image_direct_uploads'), true)
     AND current_setting('app.confirm_reopen_direct_image_uploads', true) IS DISTINCT FROM 'yes' THEN
    RAISE EXCEPTION 'Refusing to run: direct image uploads are closed, and this rollback reopens them (unprocessed originals, with location data, at public URLs). Set app.confirm_reopen_direct_image_uploads=yes as well to proceed deliberately.';
  END IF;
  FOR _sig IN SELECT jsonb_object_keys(_expected) LOOP
    SELECT p.oid, md5(p.prosrc) AS m, pg_get_userbyid(p.proowner) AS owner, p.prosecdef INTO _row
      FROM pg_proc p WHERE p.oid = to_regprocedure(_sig);
    IF _row.oid IS NULL OR _row.m <> _expected ->> _sig OR _row.owner <> 'postgres'
       OR _row.prosecdef <> (_sig = 'private_sec.direct_image_uploads_closed()') THEN
      RAISE EXCEPTION 'rollback 20261211100000: % is missing or not as the migration created it (md5 %); a person must look first', _sig, _row.m;
    END IF;
  END LOOP;
  IF (SELECT count(*) FROM pg_trigger t
       WHERE NOT t.tgisinternal AND t.tgname = ANY (ARRAY(SELECT jsonb_object_keys(_triggers)))
         AND md5(pg_get_triggerdef(t.oid)) = _triggers ->> t.tgname AND t.tgenabled = 'O') <> 4
     OR EXISTS (SELECT 1 FROM pg_trigger t
                 WHERE NOT t.tgisinternal
                   AND t.tgfoid IN ('private_sec.refuse_direct_public_image_write()'::regprocedure,
                                    'private_sec.image_staging_refuse_overwrite()'::regprocedure,
                                    'private_sec.guard_direct_image_upload_switch()'::regprocedure)
                   AND NOT (t.tgname = ANY (ARRAY(SELECT jsonb_object_keys(_triggers))))) THEN
    RAISE EXCEPTION 'rollback 20261211100000: the triggers are not the four the migration created (or another trigger runs its functions)';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_proc p
              WHERE NOT (p.oid::regprocedure::text = ANY (ARRAY(SELECT jsonb_object_keys(_expected))))
                AND p.pronamespace NOT IN (SELECT oid FROM pg_namespace WHERE nspname LIKE 'pg\_temp\_%')
                AND p.prosrc ~ '(storage_write_is_trusted|direct_image_uploads_closed|refuse_direct_public_image_write|image_staging_refuse_overwrite|guard_direct_image_upload_switch)') THEN
    RAISE EXCEPTION 'rollback 20261211100000: another function names one of the migration''s functions; a person must look first';
  END IF;

  DROP TRIGGER a_refuse_direct_public_image_insert ON storage.objects;
  DROP TRIGGER a_refuse_direct_public_image_update ON storage.objects;
  DROP TRIGGER image_staging_refuse_overwrite ON storage.objects;
  DROP TRIGGER a_guard_direct_image_upload_switch ON public.app_settings;
  DELETE FROM public.app_settings WHERE key = 'image_direct_uploads';
  DROP POLICY "image_staging_insert_own_folder" ON storage.objects;
  DROP POLICY "image_staging_no_api_select" ON storage.objects;
  DROP POLICY "image_staging_no_api_delete" ON storage.objects;
  DROP POLICY "image_staging_no_api_update" ON storage.objects;
  DROP FUNCTION private_sec.refuse_direct_public_image_write();
  DROP FUNCTION private_sec.image_staging_refuse_overwrite();
  DROP FUNCTION private_sec.guard_direct_image_upload_switch();
  DROP FUNCTION private_sec.direct_image_uploads_closed();
  DROP FUNCTION private_sec.storage_write_is_trusted(uuid, text);
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'supabase_storage_admin') THEN
    REVOKE USAGE ON SCHEMA private_sec FROM supabase_storage_admin;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'sandbox_exec') THEN
    REVOKE USAGE ON SCHEMA private_sec FROM sandbox_exec;
  END IF;

  IF EXISTS (SELECT 1 FROM pg_trigger WHERE tgname IN ('a_refuse_direct_public_image_insert', 'a_refuse_direct_public_image_update',
                                                       'image_staging_refuse_overwrite', 'a_guard_direct_image_upload_switch'))
     OR EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'storage' AND tablename = 'objects' AND policyname LIKE 'image_staging_%')
     OR EXISTS (SELECT 1 FROM public.app_settings WHERE key = 'image_direct_uploads')
     OR EXISTS (SELECT 1 FROM pg_proc WHERE pronamespace = 'private_sec'::regnamespace
                 AND proname IN ('storage_write_is_trusted', 'direct_image_uploads_closed',
                                 'refuse_direct_public_image_write', 'image_staging_refuse_overwrite', 'guard_direct_image_upload_switch')) THEN
    RAISE EXCEPTION 'rollback 20261211100000: something the migration added is still there; nothing was changed';
  END IF;
END
$rollback$;
