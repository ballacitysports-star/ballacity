-- G3b (20261211100000): the staging bucket is private; a signed-in user may write a plain file in their own folder and
-- nothing else through the API: no read-back (so no listing, download or signed URL), no delete, no change. Nobody, the
-- uploader included, can replace or move a staged file (a quarantined original is evidence), not even through the write
-- Storage performs for them or a service-key write over their row. Ported from #268's 440 (reviewed), adapted to main and
-- to hosted Storage as it is (storage-api with object versioning, read 2026-12-11).
BEGIN;
-- The platform stub gives API roles no grants on storage.objects; Supabase gives them all and leaves the rest to RLS.
-- Mirror that (rolled back with the test).
GRANT SELECT, INSERT, UPDATE, DELETE ON storage.objects TO authenticated, anon, service_role;
SELECT t.person('alice', 30), t.person('bob', 31);

-- ---- the bucket
SELECT t.ok((SELECT NOT public FROM storage.buckets WHERE id = 'image-staging'), 'BUCKET: the staging bucket exists and is private');
SELECT t.eq((SELECT file_size_limit FROM storage.buckets WHERE id = 'image-staging'), 8388608::bigint, 'BUCKET: with the destinations'' 8 MB limit');
SELECT t.eq((SELECT allowed_mime_types FROM storage.buckets WHERE id = 'image-staging'), ARRAY['image/jpeg', 'image/png', 'image/webp'],
  'BUCKET: and only JPEG, PNG and WEBP');

-- ---- who may stage (Storage checks a non-upsert upload with a plain INSERT as the caller, without RETURNING)
SELECT t.as_user(t.id('alice'));
SELECT t.lives(format($q$INSERT INTO storage.objects (bucket_id, name, owner) VALUES ('image-staging', %L, auth.uid())$q$, t.id('alice') || '/a.jpg'),
  'STAGE: a user can stage a file in their own folder');
SELECT t.lives(format($q$INSERT INTO storage.objects (bucket_id, name, owner) VALUES ('image-staging', %L, auth.uid())$q$, t.id('alice') || '/b.jpg'),
  'STAGE: and another');
SELECT t.throws(format($q$INSERT INTO storage.objects (bucket_id, name, owner) VALUES ('image-staging', %L, auth.uid())$q$, t.id('bob') || '/b.jpg'),
  'row-level security', 'STAGE: but not in someone else''s folder');
SELECT t.throws($q$INSERT INTO storage.objects (bucket_id, name, owner) VALUES ('image-staging', 'loose.jpg', auth.uid())$q$,
  'row-level security', 'STAGE: nor at the root');
SELECT t.throws(format($q$INSERT INTO storage.objects (bucket_id, name, owner) VALUES ('image-staging', %L, auth.uid())$q$, t.id('alice') || '/sub/nested.jpg'),
  'row-level security', 'STAGE: nor in a sub-folder of their own folder');
SELECT t.throws(format($q$INSERT INTO storage.objects (bucket_id, name, owner) VALUES ('image-staging', %L, auth.uid())$q$, t.id('alice') || '/a/b/c.jpg'),
  'row-level security', 'STAGE: nor deeper');
SELECT t.throws(format($q$INSERT INTO storage.objects (bucket_id, name, owner) VALUES ('image-staging', %L, auth.uid()) RETURNING id$q$, t.id('alice') || '/returning.jpg'),
  'row-level security', 'STAGE: an insert that returns the row is refused (no SELECT policy; Storage''s upsert check returns rows, so an upsert into staging is refused)');

-- ---- nobody but the server reads a staged file
SELECT t.eq(t.count($$SELECT 1 FROM storage.objects WHERE bucket_id = 'image-staging'$$), 0,
  'READ: the uploader cannot read back their own fresh staged file (so cannot list, download or sign a URL for it)');
SELECT t.eq(t.changed(format($q$UPDATE storage.objects SET name = %L WHERE bucket_id = 'image-staging'$q$, t.id('alice') || '/c.jpg')), 0,
  'FINAL: nor rename or replace it');
SELECT t.reset();
SELECT t.eq((SELECT count(*)::int FROM storage.objects WHERE bucket_id = 'image-staging'), 2, 'the staged files exist');

SELECT t.as_user(t.id('bob'));
SELECT t.eq(t.count($$SELECT 1 FROM storage.objects WHERE bucket_id = 'image-staging'$$), 0, 'READ: another user sees nothing');
SELECT t.eq(t.changed($$DELETE FROM storage.objects WHERE bucket_id = 'image-staging'$$), 0, 'FINAL: and cannot delete them');
SELECT t.as_user(t.id('alice'));
SELECT t.eq(t.changed($$DELETE FROM storage.objects WHERE bucket_id = 'image-staging'$$), 0,
  'FINAL: the owner cannot delete their own staged files either (no DELETE for API roles)');
SELECT t.reset();

-- the scan quarantined one of alice's staged originals (possible child-safety evidence)
INSERT INTO public.image_moderation (bucket, path, owner_id, status, reason)
VALUES ('image-staging', t.id('alice') || '/a.jpg', t.id('alice'), 'quarantined', 'flagged');
-- a later, broad permissive policy cannot reopen reading, deletion or moves in staging. The overwrite trigger is
-- disabled here so that 0 rows means the RESTRICTIVE policy, not the trigger's refusal (42501 also reads as 0 rows).
CREATE POLICY "t1002 broad select" ON storage.objects FOR SELECT TO authenticated USING (owner = auth.uid());
CREATE POLICY "t1002 broad delete" ON storage.objects FOR DELETE TO authenticated USING (owner = auth.uid());
CREATE POLICY "t1002 broad update" ON storage.objects FOR UPDATE TO authenticated USING (owner = auth.uid()) WITH CHECK (true);
ALTER TABLE storage.objects DISABLE TRIGGER image_staging_refuse_overwrite;
SELECT t.as_user(t.id('alice'));
SELECT t.eq(t.count($$SELECT 1 FROM storage.objects WHERE bucket_id = 'image-staging'$$), 0, 'RESTRICTIVE: a broad permissive SELECT policy still cannot read a staged file (so no signed URL)');
SELECT t.reset();
-- An UPDATE or DELETE only reaches rows its user can SELECT, so with the RESTRICTIVE SELECT policy in place the DELETE
-- and UPDATE policies would never be exercised. Drop it for these checks (rolled back below); each check is undone
-- before the next, so that each acts on both staged rows.
SAVEPOINT no_select;
DROP POLICY "image_staging_no_api_select" ON storage.objects;
SELECT t.as_user(t.id('alice'));
SELECT t.eq(t.count($$SELECT 1 FROM storage.objects WHERE bucket_id = 'image-staging'$$), 2,
  'CONTROL: without the RESTRICTIVE SELECT policy the broad SELECT reads both staged files (so the checks below reach them)');
SAVEPOINT each;
SELECT t.eq(t.changed($$UPDATE storage.objects SET bucket_id = 'avatars' WHERE bucket_id = 'image-staging'$$), 0, 'RESTRICTIVE: a broad UPDATE cannot move a staged file out of staging');
ROLLBACK TO SAVEPOINT each;
SELECT t.eq(t.changed(format($q$UPDATE storage.objects SET metadata = '{"x":1}' WHERE bucket_id = 'image-staging' AND name = %L$q$, t.id('alice') || '/a.jpg')), 0,
  'RESTRICTIVE: nor change a QUARANTINED original in place');
ROLLBACK TO SAVEPOINT each;
SELECT t.eq(t.changed($$DELETE FROM storage.objects WHERE bucket_id = 'image-staging'$$), 0, 'RESTRICTIVE: a broad permissive DELETE policy still cannot delete a staged file');
ROLLBACK TO SAVEPOINT each;
SELECT t.reset();
ROLLBACK TO SAVEPOINT no_select;
ALTER TABLE storage.objects ENABLE TRIGGER image_staging_refuse_overwrite;
DROP POLICY "t1002 broad select" ON storage.objects;
DROP POLICY "t1002 broad delete" ON storage.objects;
DROP POLICY "t1002 broad update" ON storage.objects;
SELECT t.eq((SELECT count(*)::int FROM storage.objects WHERE bucket_id = 'image-staging'), 2, 'both staged files, the quarantined one included, are still there for review');

-- ---- hosted Storage writes every upload's row as the service role. For a member it stamps the member as owner (and
--      sets owner in an upsert's SET); for the service key alone (no JWT sub) it leaves owner out of the INSERT and out
--      of an upsert's or move's SET, so a service-key write over a member's row keeps the member as owner.
CREATE FUNCTION pg_temp.storage_put_member(_bucket text, _path text, _owner uuid, _version text) RETURNS void LANGUAGE sql AS $f$
  INSERT INTO storage.objects (bucket_id, name, owner, owner_id, version, metadata)
  VALUES (_bucket, _path, _owner, _owner::text, _version, '{"size": 2}')
  ON CONFLICT (bucket_id, name) DO UPDATE
    SET version = EXCLUDED.version, owner = EXCLUDED.owner, owner_id = EXCLUDED.owner_id, metadata = EXCLUDED.metadata
$f$;
CREATE FUNCTION pg_temp.storage_put_key(_bucket text, _path text, _version text) RETURNS void LANGUAGE sql AS $f$
  INSERT INTO storage.objects (bucket_id, name, version, metadata)
  VALUES (_bucket, _path, _version, '{"size": 2}')
  ON CONFLICT (bucket_id, name) DO UPDATE SET version = EXCLUDED.version, metadata = EXCLUDED.metadata
$f$;
GRANT EXECUTE ON FUNCTION pg_temp.storage_put_member(text, text, uuid, text), pg_temp.storage_put_key(text, text, text) TO PUBLIC;
UPDATE storage.objects SET version = 'v1', owner_id = owner::text WHERE bucket_id = 'image-staging';
SELECT t.as_service();
SELECT t.throws(format($q$SELECT pg_temp.storage_put_member('image-staging', %L, %L, 'v2')$q$, t.id('alice') || '/a.jpg', t.id('alice')),
  'STAGED_IMAGE_FINAL', 'MEMBER: Storage''s upsert for the uploader (a signed URL, or upsert: true) cannot overwrite a QUARANTINED staged original');
SELECT t.throws(format($q$SELECT pg_temp.storage_put_member('image-staging', %L, %L, 'v2')$q$, t.id('alice') || '/b.jpg', t.id('alice')),
  'STAGED_IMAGE_FINAL', 'MEMBER: nor any other staged file');
SELECT t.lives(format($q$SELECT pg_temp.storage_put_member('image-staging', %L, %L, 'v1')$q$, t.id('alice') || '/fresh.jpg', t.id('alice')),
  'MEMBER: an upload to a NEW staging path is committed (an insert, no conflict)');
SELECT t.throws(format($q$SELECT pg_temp.storage_put_key('image-staging', %L, 'v2')$q$, t.id('alice') || '/b.jpg'),
  'STAGED_IMAGE_FINAL', 'KEY: a service-key upsert over a member''s staged file is refused too (the member stays owner)');
SELECT t.throws(format($q$UPDATE storage.objects SET bucket_id = 'avatars', name = %L, version = 'v9' WHERE bucket_id = 'image-staging' AND name = %L$q$,
    t.id('alice') || '/moved.jpg', t.id('alice') || '/b.jpg'),
  'STAGED_IMAGE_FINAL', 'KEY: and a service-key move of a member''s staged file out of staging (so promotion never moves)');
SELECT t.lives(format($q$SELECT pg_temp.storage_put_key('avatars', %L, 'v1')$q$, t.id('alice') || '/promoted.jpg'),
  'KEY: promotion writes a NEW path with the service key (no owner)');
SELECT t.eq(t.changed(format($q$DELETE FROM storage.objects WHERE bucket_id = 'image-staging' AND name = %L$q$, t.id('alice') || '/b.jpg')), 1,
  'KEY: and then deletes the staged file');
SELECT t.lives($q$SELECT pg_temp.storage_put_key('image-staging', '_scan/x.jpg', 'v1'), pg_temp.storage_put_key('image-staging', '_scan/x.jpg', 'v2')$q$,
  'KEY: the service key can write and overwrite its own scratch copy in staging (no owner)');
SELECT t.lives($q$UPDATE storage.objects SET metadata = '{}' WHERE bucket_id = 'image-staging' AND name = '_scan/x.jpg'$q$,
  'KEY: and update a row it wrote itself');
SELECT t.throws(format($q$SELECT set_config('ballacity.storage_service_write', 'on', true), pg_temp.storage_put_key('image-staging', %L, 'v3')$q$, t.id('alice') || '/fresh.jpg'),
  'STAGED_IMAGE_FINAL', 'KEY: the service role cannot make itself trusted with the console flag (any role can set a custom setting)');
SELECT set_config('ballacity.storage_service_write', '', true);
SELECT t.reset();

-- ---- Storage's own role. supabase_storage_admin owns storage.objects on Supabase, so row level security does not apply
--      to it. Every Storage request runs as anon, authenticated or service_role after setting request.jwt.claims and
--      request.jwt.claim.role; Storage's own role writes only outside a request (its migrations and background jobs).
GRANT USAGE ON SCHEMA storage TO supabase_storage_admin;
ALTER TABLE storage.objects OWNER TO supabase_storage_admin;
SELECT set_config('request.jwt.claim.role', 'authenticated', true), set_config('request.jwt.claims', '{"role":"authenticated"}', true);
SET LOCAL ROLE supabase_storage_admin;
SELECT t.throws(format($q$SELECT pg_temp.storage_put_member('image-staging', %L, %L, 'v9')$q$, t.id('alice') || '/a.jpg', t.id('alice')),
  'STAGED_IMAGE_FINAL', 'STORAGE ROLE: inside a request scope it is refused like anyone else (the migration granted it the helper)');
SELECT t.throws(format($q$SELECT set_config('ballacity.storage_service_write', 'on', true), pg_temp.storage_put_member('image-staging', %L, %L, 'v9')$q$, t.id('alice') || '/a.jpg', t.id('alice')),
  'STAGED_IMAGE_FINAL', 'STORAGE ROLE: and cannot make itself trusted with the console flag');
SELECT set_config('ballacity.storage_service_write', '', true);
RESET ROLE;
SELECT set_config('request.jwt.claim.role', '', true), set_config('request.jwt.claims', '', true);
SET LOCAL ROLE supabase_storage_admin;
SELECT t.lives(format($q$UPDATE storage.objects SET last_accessed_at = now() WHERE bucket_id = 'image-staging' AND name = %L$q$, t.id('alice') || '/fresh.jpg'),
  'STORAGE ROLE: outside a request (a Storage migration or background job) it may update a staged row');
RESET ROLE;
SELECT t.eq((SELECT version FROM storage.objects WHERE bucket_id = 'image-staging' AND name = t.id('alice') || '/a.jpg'), 'v1',
  'the quarantined original is unchanged');

-- ---- the hosted SQL console is not a superuser (postgres has rolsuper = false there): a role like it
CREATE ROLE t1002_console NOSUPERUSER BYPASSRLS;
GRANT USAGE ON SCHEMA storage, private_sec TO t1002_console;
GRANT ALL ON storage.objects TO t1002_console;
GRANT EXECUTE ON FUNCTION private_sec.storage_write_is_trusted(uuid, text) TO t1002_console;
SET LOCAL ROLE t1002_console;
SELECT t.throws(format($q$UPDATE storage.objects SET metadata = '{}' WHERE bucket_id = 'image-staging' AND name = %L$q$, t.id('alice') || '/a.jpg'),
  'STAGED_IMAGE_FINAL', 'CONSOLE: on hosted, console maintenance of a staged row is refused without the flag');
SELECT set_config('ballacity.storage_service_write', 'on', true);
SELECT t.lives(format($q$UPDATE storage.objects SET metadata = '{}' WHERE bucket_id = 'image-staging' AND name = %L$q$, t.id('alice') || '/a.jpg'),
  'CONSOLE: and allowed with SET LOCAL ballacity.storage_service_write = on');
SELECT set_config('ballacity.storage_service_write', '', true);
RESET ROLE;
SELECT t.lives(format($q$UPDATE storage.objects SET metadata = '{}' WHERE bucket_id = 'image-staging' AND name = %L$q$, t.id('alice') || '/a.jpg'),
  'a real superuser (local, supabase_admin) still can');
ALTER TABLE storage.objects OWNER TO postgres;

SELECT t.as_anon();
SELECT t.eq(t.count($$SELECT 1 FROM storage.objects WHERE bucket_id = 'image-staging'$$), 0, 'ANON: anonymous sees nothing');
SELECT t.throws($q$INSERT INTO storage.objects (bucket_id, name) VALUES ('image-staging', 'x/y.jpg')$q$, 'row-level security', 'ANON: and cannot stage a file');
SELECT t.reset();

-- ---- other buckets are untouched: the overwrite trigger never fires for them
SELECT t.as_user(t.id('alice'));
SELECT t.lives(format($q$INSERT INTO storage.objects (bucket_id, name, owner) VALUES ('avatars', %L, auth.uid())$q$, t.id('alice') || '/me.jpg'),
  'OTHERS: an avatar upload works as before (the switch ships open; 1003)');
SELECT t.eq(t.changed(format($q$UPDATE storage.objects SET metadata = '{"x":1}' WHERE bucket_id = 'avatars' AND name = %L$q$, t.id('alice') || '/me.jpg')), 1,
  'OTHERS: and its owner can still update it while the switch is open');
SELECT t.reset();
SELECT t.as_service();
SELECT t.lives(format($q$SELECT pg_temp.storage_put_member('payment-proofs', %L, %L, 'v1'), pg_temp.storage_put_member('payment-proofs', %L, %L, 'v2')$q$,
  t.id('alice') || '/p.png', t.id('alice'), t.id('alice') || '/p.png', t.id('alice')),
  'OTHERS: a member''s upsert into another bucket (payment proofs) is not refused');
SELECT t.reset();

-- ---- pins
SELECT t.eq((SELECT string_agg(policyname || ':' || cmd || ':' || permissive || ':' || array_to_string(roles, ','), ' ' ORDER BY policyname)
               FROM pg_policies WHERE schemaname = 'storage' AND tablename = 'objects' AND policyname LIKE 'image\_staging\_%'),
  'image_staging_insert_own_folder:INSERT:PERMISSIVE:authenticated image_staging_no_api_delete:DELETE:RESTRICTIVE:anon,authenticated image_staging_no_api_select:SELECT:RESTRICTIVE:anon,authenticated image_staging_no_api_update:UPDATE:RESTRICTIVE:anon,authenticated',
  'PINNED: the four staging policies (no permissive SELECT)');
SELECT t.eq((SELECT string_agg(policyname || ' USING ' || coalesce(qual, '-') || ' CHECK ' || coalesce(with_check, '-'), ' | ' ORDER BY policyname)
               FROM pg_policies WHERE schemaname = 'storage' AND tablename = 'objects' AND policyname LIKE 'image\_staging\_%'),
  'image_staging_insert_own_folder USING - CHECK ((bucket_id = ''image-staging''::text) AND ((auth.uid())::text = (storage.foldername(name))[1]) AND (array_length(storage.foldername(name), 1) = 1))'
  || ' | image_staging_no_api_delete USING (bucket_id IS DISTINCT FROM ''image-staging''::text) CHECK -'
  || ' | image_staging_no_api_select USING (bucket_id IS DISTINCT FROM ''image-staging''::text) CHECK -'
  || ' | image_staging_no_api_update USING (bucket_id IS DISTINCT FROM ''image-staging''::text) CHECK (bucket_id IS DISTINCT FROM ''image-staging''::text)',
  'PINNED: and their conditions');
SELECT t.eq((SELECT count(*)::int FROM pg_policies WHERE schemaname = 'storage' AND tablename = 'objects' AND permissive = 'PERMISSIVE'
              AND cmd IN ('SELECT', 'DELETE', 'UPDATE', 'ALL') AND coalesce(qual, '') || coalesce(with_check, '') LIKE '%image-staging%'), 0,
  'PINNED: no permissive SELECT/DELETE/UPDATE policy names the staging bucket');
SELECT t.eq((SELECT pg_get_triggerdef(oid) FROM pg_trigger WHERE tgrelid = 'storage.objects'::regclass AND tgname = 'image_staging_refuse_overwrite'),
  'CREATE TRIGGER image_staging_refuse_overwrite BEFORE UPDATE ON storage.objects FOR EACH ROW WHEN (((old.bucket_id = ''image-staging''::text) OR (new.bucket_id = ''image-staging''::text))) EXECUTE FUNCTION private_sec.image_staging_refuse_overwrite()',
  'PINNED: the overwrite trigger fires only for staging rows');
SELECT t.ok((SELECT bool_and(public) FROM storage.buckets WHERE id IN ('avatars', 'covers', 'org-avatars', 'org-covers', 'team-avatars', 'team-covers', 'trainer-avatars'))
            AND (SELECT NOT public FROM storage.buckets WHERE id = 'game-covers'),
  'the destination buckets are unchanged');
ROLLBACK;
