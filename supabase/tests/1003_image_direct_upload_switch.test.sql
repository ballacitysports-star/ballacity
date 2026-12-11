-- F06 (20261211100000): a database switch for direct uploads into the eight image buckets. It ships OPEN (today's app
-- and every cached copy keep working). While CLOSED, every user-attributed write into those buckets is refused, the
-- write Storage performs for a signed upload URL minted for a user included; only the server's promotion (service key,
-- no end-user owner) remains. Other buckets never run the check. The switch row is guarded. The migration file itself
-- applies on the state before it, and its guard refuses a second or half run. Ported from #292's 547, adapted to main
-- (no SEC-6).
BEGIN;
GRANT SELECT, INSERT, UPDATE, DELETE ON storage.objects TO anon, authenticated, service_role;
SELECT t.person('alice', 30), t.person('sam', 40);
INSERT INTO public.user_roles (user_id, role) VALUES (t.id('sam'), 'superadmin');
CREATE FUNCTION t.like(got text, pattern text, name text) RETURNS void LANGUAGE plpgsql AS $f$
BEGIN
  PERFORM t.ok(got LIKE pattern, name || CASE WHEN got LIKE pattern THEN '' ELSE ' (got ' || coalesce(got, 'NULL') || ')' END);
END $f$;
-- Storage's write for a signed upload URL: as the given role, the user it was minted for stamped as owner
CREATE FUNCTION t.signed_upload(bucket text, path text, who uuid, as_role text) RETURNS text LANGUAGE plpgsql AS $f$
BEGIN
  EXECUTE format('SET LOCAL ROLE %I', as_role);
  INSERT INTO storage.objects (bucket_id, name, owner, owner_id) VALUES (bucket, path, who, who::text);
  RESET ROLE;
  RETURN 'written';
EXCEPTION WHEN OTHERS THEN
  RESET ROLE;
  RETURN 'ERROR: ' || SQLERRM;
END $f$;
GRANT USAGE ON SCHEMA storage TO supabase_storage_admin;
GRANT SELECT, INSERT, UPDATE, DELETE ON storage.objects TO supabase_storage_admin;

-- ================= 1. the switch ships open: nothing changes for today's app
SELECT t.eq((SELECT value::text || '/' || is_public::text FROM public.app_settings WHERE key = 'image_direct_uploads'), '{"closed": false}/false',
  'OPEN: the switch ships open and private');
SELECT t.as_user(t.id('alice'));
SELECT t.lives(format($q$INSERT INTO storage.objects (bucket_id, name, owner) VALUES ('avatars', %L, auth.uid())$q$, t.id('alice') || '/open-fresh.jpg'),
  'OPEN: the current app can still upload directly');
SELECT t.lives(format($q$INSERT INTO storage.objects (bucket_id, name, owner) VALUES ('game-covers', %L, auth.uid())$q$, t.id('alice') || '/open-cover.jpg'),
  'OPEN: a game cover too');
SELECT t.eq(t.changed(format($q$UPDATE storage.objects SET metadata = '{"x":1}' WHERE bucket_id = 'avatars' AND name = %L$q$, t.id('alice') || '/open-fresh.jpg')), 1,
  'OPEN: and update its own file');
SELECT t.reset();
SELECT t.eq(t.signed_upload('covers', t.id('alice') || '/open-token.jpg', t.id('alice'), 'service_role'), 'written',
  'OPEN: a signed upload URL minted for the user still writes');

-- ================= 2. closed
UPDATE public.app_settings SET value = '{"closed": true}'::jsonb WHERE key = 'image_direct_uploads';
SELECT t.as_user(t.id('alice'));
SELECT t.throws(format($q$INSERT INTO storage.objects (bucket_id, name, owner) VALUES ('avatars', %L, auth.uid())$q$, t.id('alice') || '/fresh.jpg'),
  'DIRECT_IMAGE_UPLOAD_CLOSED', 'CLOSED: a brand-new path in a public bucket is refused');
SELECT t.throws(format($q$INSERT INTO storage.objects (bucket_id, name, owner) VALUES ('game-covers', %L, auth.uid())$q$, t.id('alice') || '/fresh-cover.jpg'),
  'DIRECT_IMAGE_UPLOAD_CLOSED', 'CLOSED: and in the private game covers bucket');
SELECT t.throws(format($q$UPDATE storage.objects SET metadata = '{"x":2}'::jsonb WHERE bucket_id = 'avatars' AND name = %L$q$, t.id('alice') || '/open-fresh.jpg'),
  'DIRECT_IMAGE_UPLOAD_CLOSED', 'CLOSED: an existing unprocessed object cannot be rewritten either');
SELECT t.eq(t.changed(format($q$DELETE FROM storage.objects WHERE bucket_id = 'avatars' AND name = %L$q$, t.id('alice') || '/open-fresh.jpg')), 1,
  'CLOSED: deleting one''s own file still works (DELETE is not guarded)');
SELECT t.reset();
SELECT t.like(t.signed_upload('avatars', t.id('alice') || '/token-fresh.jpg', t.id('alice'), 'service_role'), 'ERROR:%DIRECT_IMAGE_UPLOAD_CLOSED%',
  'CLOSED: a signed upload URL minted for the user (even before the switch closed) cannot place an object');
SELECT t.like(t.signed_upload('game-covers', t.id('alice') || '/token-cover.jpg', t.id('alice'), 'service_role'), 'ERROR:%DIRECT_IMAGE_UPLOAD_CLOSED%',
  'CLOSED: nor a game cover');
ALTER TABLE storage.objects OWNER TO supabase_storage_admin;   -- as on Supabase: Storage's own role owns the table
SELECT t.like(t.signed_upload('avatars', t.id('alice') || '/token-admin.jpg', t.id('alice'), 'supabase_storage_admin'), 'ERROR:%DIRECT_IMAGE_UPLOAD_CLOSED%',
  'CLOSED: nor when Storage writes as supabase_storage_admin');
SELECT t.eq(t.signed_upload('avatars', t.id('alice') || '/admin-promoted.jpg', NULL, 'supabase_storage_admin'), 'written',
  'CLOSED: Storage''s own role with no end-user owner (the service key) still writes');
ALTER TABLE storage.objects OWNER TO postgres;
SELECT t.as_service();
SELECT t.lives(format($q$INSERT INTO storage.objects (bucket_id, name) VALUES ('avatars', %L)$q$, t.id('alice') || '/promoted.jpg'),
  'CLOSED: the server''s promotion (no end-user owner) still publishes');
SELECT t.lives(format($q$UPDATE storage.objects SET metadata = '{"y":1}' WHERE bucket_id = 'avatars' AND name = %L$q$, t.id('alice') || '/promoted.jpg'),
  'CLOSED: and may update what it wrote');
SELECT t.reset();
SELECT t.as_anon();
SELECT t.throws($q$INSERT INTO storage.objects (bucket_id, name) VALUES ('avatars', 'nobody/anon.jpg')$q$,
  'row-level security', 'CLOSED: an anonymous visitor is refused by row level security, as before');
SELECT t.reset();

-- ================= 3. other buckets never run the check, open or closed
SELECT t.as_user(t.id('alice'));
SELECT t.lives(format($q$INSERT INTO storage.objects (bucket_id, name, owner) VALUES ('image-staging', %L, auth.uid())$q$, t.id('alice') || '/stage-1.jpg'),
  'OTHERS: uploading into private staging works while closed (the new client''s path)');
SELECT t.lives(format($q$INSERT INTO storage.objects (bucket_id, name, owner) VALUES ('payment-proofs', %L, auth.uid())$q$, t.id('alice') || '/proof.png'),
  'OTHERS: a payment proof too');
SELECT t.reset();
-- Even with no access to private_sec at all, writes to other buckets work: the triggers' WHEN keeps the function out.
REVOKE USAGE ON SCHEMA private_sec FROM authenticated;
SELECT t.as_user(t.id('alice'));
SELECT t.lives(format($q$INSERT INTO storage.objects (bucket_id, name, owner) VALUES ('payment-proofs', %L, auth.uid())$q$, t.id('alice') || '/proof-2.png'),
  'OTHERS: an upload to another bucket never calls into private_sec (trigger WHEN)');
SELECT t.reset();
GRANT USAGE ON SCHEMA private_sec TO authenticated;

-- ================= 4. the switch row is guarded
SELECT t.as_user(t.id('alice'));
SELECT t.eq(t.changed($q$UPDATE public.app_settings SET value = '{"closed": false}'::jsonb WHERE key = 'image_direct_uploads'$q$), 0,
  'GUARD: a member cannot reopen it');
SELECT t.reset();
SELECT t.as_user(t.id('sam'));
SELECT t.eq(t.count($q$SELECT 1 FROM public.app_settings WHERE key = 'image_direct_uploads'$q$), 1, 'GUARD: a superadmin reads the switch');
SELECT t.eq(t.changed($q$UPDATE public.app_settings SET value = '{"closed": false}'::jsonb WHERE key = 'image_direct_uploads'$q$), 0,
  'GUARD: but cannot change it through the API (no write rule on app_settings)');
SELECT t.reset();
SELECT t.as_service();
SELECT t.throws($q$UPDATE public.app_settings SET value = '{"closed": false}'::jsonb WHERE key = 'image_direct_uploads'$q$,
  'DIRECT_UPLOAD_SWITCH_GUARDED', 'GUARD: nor the service key (the superadmin settings screen)');
SELECT t.throws($q$UPDATE public.app_settings SET is_public = true WHERE key = 'image_direct_uploads'$q$,
  'DIRECT_UPLOAD_SWITCH_GUARDED', 'GUARD: nor make it public');
SELECT t.throws($q$UPDATE public.app_settings SET value = '{"closed": true, "note": "x"}'::jsonb WHERE key = 'image_direct_uploads'$q$,
  'DIRECT_UPLOAD_SWITCH_GUARDED', 'GUARD: nor store anything but {"closed": <boolean>}');
SELECT t.throws($q$UPDATE public.app_settings SET value = '{"closed": "false"}'::jsonb WHERE key = 'image_direct_uploads'$q$,
  'DIRECT_UPLOAD_SWITCH_GUARDED', 'GUARD: nor a string for the boolean');
SELECT t.throws($q$DELETE FROM public.app_settings WHERE key = 'image_direct_uploads'$q$,
  'DIRECT_UPLOAD_SWITCH_GUARDED', 'GUARD: nor delete it');
SELECT t.throws($q$UPDATE public.app_settings SET key = 'image_direct_uploads_old' WHERE key = 'image_direct_uploads'$q$,
  'DIRECT_UPLOAD_SWITCH_GUARDED', 'GUARD: nor rename it');
SELECT t.reset();
SELECT t.throws($q$UPDATE public.app_settings SET value = '{"closed": false}'::jsonb WHERE key = 'image_direct_uploads'$q$,
  'DIRECT_UPLOAD_SWITCH_GUARDED', 'GUARD: nor a console statement as the table owner');
SELECT t.eq((SELECT value ->> 'closed' FROM public.app_settings WHERE key = 'image_direct_uploads'), 'true', 'GUARD: it is still closed');
SELECT t.lives($q$UPDATE public.app_settings SET value = value WHERE key <> 'image_direct_uploads'$q$, 'GUARD: other settings are untouched');
-- a missing row reads as closed
SET LOCAL session_replication_role = replica;
DELETE FROM public.app_settings WHERE key = 'image_direct_uploads';
SET LOCAL session_replication_role = origin;
SELECT t.ok(private_sec.direct_image_uploads_closed(), 'FAIL CLOSED: a missing row reads as closed');
INSERT INTO public.app_settings (key, value, is_public) VALUES ('image_direct_uploads', '{"closed": true}'::jsonb, false);
SELECT t.throws($q$INSERT INTO public.app_settings (key, value, is_public) VALUES ('image_direct_uploads', '{"closed": false}'::jsonb, true) ON CONFLICT (key) DO UPDATE SET is_public = true$q$,
  'DIRECT_UPLOAD_SWITCH_GUARDED', 'GUARD: an upsert cannot make it public either');
-- re-opening is possible only on purpose, in a reviewed migration
SELECT set_config('app.confirm_reopen_direct_image_uploads', 'yes', true);
SELECT t.lives($q$UPDATE public.app_settings SET value = '{"closed": false}'::jsonb WHERE key = 'image_direct_uploads'$q$,
  'GUARD: a migration that confirms on purpose can reopen it');
SELECT set_config('app.confirm_reopen_direct_image_uploads', '', true);
SELECT t.lives($q$UPDATE public.app_settings SET value = '{"closed": true}'::jsonb WHERE key = 'image_direct_uploads'$q$,
  'GUARD: closing never needs a confirmation');
UPDATE public.app_settings SET value = '{"closed": false}'::jsonb WHERE key = 'image_direct_uploads' AND set_config('app.confirm_reopen_direct_image_uploads', 'yes', true) = 'yes';
SELECT set_config('app.confirm_reopen_direct_image_uploads', '', true);

-- ================= 5. pins
CREATE FUNCTION pg_temp.fn(sig text) RETURNS text LANGUAGE sql AS $$
  SELECT pg_get_userbyid(p.proowner) || '/' || p.prosecdef || '/' || coalesce(array_to_string(p.proconfig, ','), '-') || '/'
         || coalesce((SELECT string_agg(r.rolname, ',' ORDER BY r.rolname) FROM aclexplode(p.proacl) a JOIN pg_roles r ON r.oid = a.grantee
                       WHERE a.privilege_type = 'EXECUTE' AND r.rolname <> pg_get_userbyid(p.proowner)), '-')
  FROM pg_proc p WHERE p.oid = sig::regprocedure
$$;
SELECT t.eq(pg_temp.fn('private_sec.storage_write_is_trusted(uuid,text)'), 'postgres/false/search_path=""/anon,authenticated,service_role,supabase_storage_admin',
  'PINNED: the trust test is SECURITY INVOKER, for the roles Storage writes as');
SELECT t.eq(pg_temp.fn('private_sec.direct_image_uploads_closed()'), 'postgres/true/search_path=""/authenticated,service_role,supabase_storage_admin',
  'PINNED: the switch reader is SECURITY DEFINER, not for anon');
SELECT t.eq(pg_temp.fn('private_sec.image_staging_flagged(text)'), 'postgres/true/search_path=""/authenticated,service_role',
  'PINNED: the staging flag helper');
SELECT t.eq(pg_temp.fn('private_sec.refuse_direct_public_image_write()') || ' ' || pg_temp.fn('private_sec.image_staging_refuse_overwrite()') || ' '
            || pg_temp.fn('private_sec.guard_direct_image_upload_switch()'),
  'postgres/false/search_path=""/- postgres/false/search_path=""/- postgres/false/search_path=""/-',
  'PINNED: the trigger functions are SECURITY INVOKER with no API grant');
SELECT t.ok(has_schema_privilege('supabase_storage_admin', 'private_sec', 'USAGE'), 'PINNED: Storage''s role may reach the helpers');
SELECT t.eq((SELECT string_agg(tgname, ' ' ORDER BY tgname) FROM pg_trigger
              WHERE tgrelid = 'storage.objects'::regclass AND NOT tgisinternal AND tgfoid IN ('private_sec.refuse_direct_public_image_write()'::regprocedure, 'private_sec.image_staging_refuse_overwrite()'::regprocedure)),
  'a_refuse_direct_public_image_insert a_refuse_direct_public_image_update image_staging_refuse_overwrite', 'PINNED: three storage triggers');
SELECT t.ok((SELECT pg_get_triggerdef(oid) FROM pg_trigger WHERE tgrelid = 'storage.objects'::regclass AND tgname = 'a_refuse_direct_public_image_insert')
            = 'CREATE TRIGGER a_refuse_direct_public_image_insert BEFORE INSERT ON storage.objects FOR EACH ROW WHEN ((new.bucket_id = ANY (ARRAY[''avatars''::text, ''covers''::text, ''org-avatars''::text, ''org-covers''::text, ''team-avatars''::text, ''team-covers''::text, ''trainer-avatars''::text, ''game-covers''::text]))) EXECUTE FUNCTION private_sec.refuse_direct_public_image_write()',
  'PINNED: the insert trigger names exactly the eight buckets');
SELECT t.ok((SELECT pg_get_triggerdef(oid) FROM pg_trigger WHERE tgrelid = 'storage.objects'::regclass AND tgname = 'a_refuse_direct_public_image_update')
            = 'CREATE TRIGGER a_refuse_direct_public_image_update BEFORE UPDATE ON storage.objects FOR EACH ROW WHEN (((new.bucket_id = ANY (ARRAY[''avatars''::text, ''covers''::text, ''org-avatars''::text, ''org-covers''::text, ''team-avatars''::text, ''team-covers''::text, ''trainer-avatars''::text, ''game-covers''::text])) OR (old.bucket_id = ANY (ARRAY[''avatars''::text, ''covers''::text, ''org-avatars''::text, ''org-covers''::text, ''team-avatars''::text, ''team-covers''::text, ''trainer-avatars''::text, ''game-covers''::text])))) EXECUTE FUNCTION private_sec.refuse_direct_public_image_write()',
  'PINNED: the update trigger checks the row''s old and new bucket');
SELECT t.eq((SELECT pg_get_triggerdef(oid) FROM pg_trigger WHERE tgrelid = 'public.app_settings'::regclass AND tgname = 'a_guard_direct_image_upload_switch'),
  'CREATE TRIGGER a_guard_direct_image_upload_switch BEFORE INSERT OR DELETE OR UPDATE ON public.app_settings FOR EACH ROW EXECUTE FUNCTION private_sec.guard_direct_image_upload_switch()',
  'PINNED: the switch guard');

-- ================= 6. the migration file itself, and its guard
-- Each case starts from the state before 20261211100000 (its objects dropped), makes at most one change and runs the
-- file (\ir). A refused run stops at the guard and is rolled back to the savepoint.
CREATE FUNCTION pg_temp.drop_ours() RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  DROP TRIGGER IF EXISTS a_refuse_direct_public_image_insert ON storage.objects;
  DROP TRIGGER IF EXISTS a_refuse_direct_public_image_update ON storage.objects;
  DROP TRIGGER IF EXISTS image_staging_refuse_overwrite ON storage.objects;
  DROP TRIGGER IF EXISTS a_guard_direct_image_upload_switch ON public.app_settings;
  DELETE FROM public.app_settings WHERE key = 'image_direct_uploads';
  DROP POLICY IF EXISTS "image_staging_insert_own_folder" ON storage.objects;
  DROP POLICY IF EXISTS "image_staging_select_own_folder" ON storage.objects;
  DROP POLICY IF EXISTS "image_staging_no_api_delete" ON storage.objects;
  DROP POLICY IF EXISTS "image_staging_no_api_update" ON storage.objects;
  DROP FUNCTION IF EXISTS private_sec.refuse_direct_public_image_write();
  DROP FUNCTION IF EXISTS private_sec.image_staging_refuse_overwrite();
  DROP FUNCTION IF EXISTS private_sec.guard_direct_image_upload_switch();
  DROP FUNCTION IF EXISTS private_sec.direct_image_uploads_closed();
  DROP FUNCTION IF EXISTS private_sec.storage_write_is_trusted(uuid, text);
  DROP FUNCTION IF EXISTS private_sec.image_staging_flagged(text);
  DELETE FROM storage.objects WHERE bucket_id = 'image-staging';
  DELETE FROM storage.buckets WHERE id = 'image-staging';
  REVOKE USAGE ON SCHEMA private_sec FROM supabase_storage_admin;
END $$;
SAVEPOINT g;
SELECT pg_temp.drop_ours();
SELECT t.ok(NOT EXISTS (SELECT 1 FROM storage.buckets WHERE id = 'image-staging'), 'fixture: the state before the migration has no staging bucket');
\set ON_ERROR_STOP 0
\ir ../migrations/20261211100000_private_image_staging.sql
\set ON_ERROR_STOP 1
\set failed :ERROR
\if :failed
ROLLBACK TO SAVEPOINT g;
\endif
SELECT t.eq(:'failed'::text || '/' || (SELECT value::text FROM public.app_settings WHERE key = 'image_direct_uploads') || '/'
            || (SELECT count(*) FROM pg_trigger WHERE tgrelid = 'storage.objects'::regclass AND tgname IN ('a_refuse_direct_public_image_insert', 'a_refuse_direct_public_image_update', 'image_staging_refuse_overwrite'))::text,
  'false/{"closed": false}/3', 'APPLY: on the state before it the file applies, seeds the switch open and adds the three storage triggers');
SAVEPOINT again;
\set ON_ERROR_STOP 0
\ir ../migrations/20261211100000_private_image_staging.sql
\set ON_ERROR_STOP 1
\set failed :ERROR
ROLLBACK TO SAVEPOINT again;
SELECT t.eq(:'failed'::text, 'true', 'GUARD: a second run is refused');
ROLLBACK TO SAVEPOINT g;
SAVEPOINT g;
SELECT pg_temp.drop_ours();
INSERT INTO public.app_settings (key, value, is_public) VALUES ('image_direct_uploads', '{"closed": true}'::jsonb, false);
\set ON_ERROR_STOP 0
\ir ../migrations/20261211100000_private_image_staging.sql
\set ON_ERROR_STOP 1
\set failed :ERROR
ROLLBACK TO SAVEPOINT g;
SELECT t.eq(:'failed'::text, 'true', 'GUARD: a half apply (the switch row left behind) is refused, never reset to open');
SAVEPOINT g;
SELECT pg_temp.drop_ours();
CREATE FUNCTION private_sec.t1003_probe() RETURNS int LANGUAGE sql AS 'SELECT 1';
\set ON_ERROR_STOP 0
\ir ../migrations/20261211100000_private_image_staging.sql
\set ON_ERROR_STOP 1
\set failed :ERROR
ROLLBACK TO SAVEPOINT g;
SELECT t.eq(:'failed'::text, 'true', 'GUARD: refused while a private_sec function is executable by PUBLIC (USAGE for Storage''s role would expose it)');
-- ================= 7. the rollback (docs/rollbacks/20261211100000_private_image_staging.down.sql)
SAVEPOINT rb;
\set ON_ERROR_STOP 0
\ir ../../docs/rollbacks/20261211100000_private_image_staging.down.sql
\set ON_ERROR_STOP 1
\set failed :ERROR
SELECT t.eq(:'failed'::text || '/' || (SELECT count(*) FROM pg_trigger WHERE tgname IN ('a_refuse_direct_public_image_insert', 'a_refuse_direct_public_image_update', 'image_staging_refuse_overwrite', 'a_guard_direct_image_upload_switch'))::text
            || '/' || (SELECT count(*) FROM public.app_settings WHERE key = 'image_direct_uploads')::text
            || '/' || has_schema_privilege('supabase_storage_admin', 'private_sec', 'USAGE')::text
            || '/' || (SELECT count(*) FROM storage.buckets WHERE id = 'image-staging')::text,
  'false/0/0/false/1', 'ROLLBACK: drops the triggers, the switch row, the grant; the bucket stays (Storage refuses SQL deletes)');
SELECT t.as_user(t.id('alice'));
SELECT t.lives(format($q$INSERT INTO storage.objects (bucket_id, name, owner) VALUES ('avatars', %L, auth.uid())$q$, t.id('alice') || '/after-rollback.jpg'),
  'ROLLBACK: direct uploads work as before the migration');
SELECT t.throws(format($q$INSERT INTO storage.objects (bucket_id, name, owner) VALUES ('image-staging', %L, auth.uid())$q$, t.id('alice') || '/after-rollback.jpg'),
  'row-level security', 'ROLLBACK: and nobody can stage into the left-over bucket');
SELECT t.reset();
ROLLBACK TO SAVEPOINT rb;
CREATE OR REPLACE FUNCTION private_sec.direct_image_uploads_closed() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO '' AS $f$ SELECT false $f$;
\set ON_ERROR_STOP 0
\ir ../../docs/rollbacks/20261211100000_private_image_staging.down.sql
\set ON_ERROR_STOP 1
\set failed :ERROR
ROLLBACK TO SAVEPOINT rb;
SELECT t.eq(:'failed'::text || '/' || (SELECT count(*) FROM pg_trigger WHERE tgname = 'a_refuse_direct_public_image_insert')::text, 'true/1',
  'ROLLBACK: refused, changing nothing, when a function is not as the migration created it');
DROP TRIGGER image_staging_refuse_overwrite ON storage.objects;
\set ON_ERROR_STOP 0
\ir ../../docs/rollbacks/20261211100000_private_image_staging.down.sql
\set ON_ERROR_STOP 1
\set failed :ERROR
ROLLBACK TO SAVEPOINT rb;
SELECT t.eq(:'failed'::text, 'true', 'ROLLBACK: refused when a trigger is missing (half applied or changed)');
ROLLBACK;
