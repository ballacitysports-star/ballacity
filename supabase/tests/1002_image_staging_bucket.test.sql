-- G3b (20261211100000): the staging bucket is private; a signed-in user may write a plain file in their own folder and
-- read it back for a few minutes (never once flagged), nothing else through the API. Nobody, the uploader included, can
-- delete or replace a staged file (a quarantined original is evidence), not even through the write Storage performs for
-- a signed upload URL. Ported from #268's 440 (reviewed), adapted to main.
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

-- ---- who may stage
SELECT t.as_user(t.id('alice'));
SELECT t.lives(format($q$INSERT INTO storage.objects (bucket_id, name, owner) VALUES ('image-staging', %L, auth.uid())$q$, t.id('alice') || '/a.jpg'),
  'STAGE: a user can stage a file in their own folder');
SELECT t.throws(format($q$INSERT INTO storage.objects (bucket_id, name, owner) VALUES ('image-staging', %L, auth.uid())$q$, t.id('bob') || '/b.jpg'),
  'row-level security', 'STAGE: but not in someone else''s folder');
SELECT t.throws($q$INSERT INTO storage.objects (bucket_id, name, owner) VALUES ('image-staging', 'loose.jpg', auth.uid())$q$,
  'row-level security', 'STAGE: nor at the root');
SELECT t.throws(format($q$INSERT INTO storage.objects (bucket_id, name, owner) VALUES ('image-staging', %L, auth.uid())$q$, t.id('alice') || '/sub/nested.jpg'),
  'row-level security', 'STAGE: nor in a sub-folder of their own folder');
SELECT t.throws(format($q$INSERT INTO storage.objects (bucket_id, name, owner) VALUES ('image-staging', %L, auth.uid())$q$, t.id('alice') || '/a/b/c.jpg'),
  'row-level security', 'STAGE: nor deeper');
CREATE TEMP TABLE r1002(n int); GRANT ALL ON r1002 TO PUBLIC;
WITH i AS (INSERT INTO storage.objects (bucket_id, name, owner) VALUES ('image-staging', t.id('alice') || '/returning.jpg', auth.uid()) RETURNING id)
INSERT INTO r1002 SELECT count(*) FROM i;
SELECT t.eq((SELECT n FROM r1002), 1, 'STAGE: an insert that returns the new row works (this is how Storage inserts)');
SELECT t.eq(t.count($$SELECT 1 FROM storage.objects WHERE bucket_id = 'image-staging'$$), 2, 'READ: the owner reads back their own fresh staged files');
SELECT t.eq(t.changed(format($q$UPDATE storage.objects SET name = %L WHERE bucket_id = 'image-staging'$q$, t.id('alice') || '/c.jpg')), 0,
  'FINAL: and cannot rename or replace them');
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
SELECT t.as_user(t.id('alice'));
SELECT t.eq(t.changed(format($q$DELETE FROM storage.objects WHERE bucket_id = 'image-staging' AND name = %L$q$, t.id('alice') || '/a.jpg')), 0,
  'FINAL: the uploader cannot delete a QUARANTINED staged original');
SELECT t.eq(t.changed(format($q$UPDATE storage.objects SET name = %L WHERE bucket_id = 'image-staging' AND name = %L$q$, t.id('alice') || '/renamed.jpg', t.id('alice') || '/a.jpg')), 0,
  'FINAL: nor rename or overwrite it');
SELECT t.reset();
-- a later, broad permissive policy cannot reopen deletion or moves in staging (the RESTRICTIVE policies still apply)
CREATE POLICY "t1002 broad delete" ON storage.objects FOR DELETE TO authenticated USING (owner = auth.uid());
CREATE POLICY "t1002 broad update" ON storage.objects FOR UPDATE TO authenticated USING (owner = auth.uid()) WITH CHECK (true);
SELECT t.as_user(t.id('alice'));
SELECT t.eq(t.changed($$DELETE FROM storage.objects WHERE bucket_id = 'image-staging'$$), 0, 'RESTRICTIVE: a broad permissive DELETE policy still cannot delete a staged file');
SELECT t.eq(t.changed($$UPDATE storage.objects SET bucket_id = 'avatars' WHERE bucket_id = 'image-staging'$$), 0, 'RESTRICTIVE: nor a broad UPDATE move it out of staging');
SELECT t.reset();
DROP POLICY "t1002 broad delete" ON storage.objects;
DROP POLICY "t1002 broad update" ON storage.objects;
SELECT t.eq((SELECT count(*)::int FROM storage.objects WHERE bucket_id = 'image-staging'), 2, 'both staged files, the quarantined one included, are still there for review');

-- ---- the uploader cannot keep reading (or minting signed URLs for) a staged original
SELECT t.as_user(t.id('alice'));
SELECT t.eq(t.count(format($q$SELECT 1 FROM storage.objects WHERE bucket_id = 'image-staging' AND name = %L$q$, t.id('alice') || '/a.jpg')), 0,
  'READ: the uploader cannot read their own QUARANTINED staged original');
SELECT t.eq(t.count(format($q$SELECT 1 FROM storage.objects WHERE bucket_id = 'image-staging' AND name = %L$q$, t.id('alice') || '/returning.jpg')), 1,
  'READ: but still reads a fresh, unflagged one (Storage''s INSERT ... RETURNING needs this)');
SELECT t.reset();
INSERT INTO storage.objects (bucket_id, name, owner, created_at) VALUES ('image-staging', t.id('alice') || '/old.jpg', t.id('alice'), now() - interval '10 minutes');
INSERT INTO storage.objects (bucket_id, name, owner) VALUES ('image-staging', t.id('alice') || '/held.jpg', t.id('alice'));
INSERT INTO storage.objects (bucket_id, name, owner) VALUES ('image-staging', t.id('alice') || '/removed.jpg', t.id('alice'));
INSERT INTO storage.objects (bucket_id, name, owner) VALUES ('image-staging', t.id('alice') || '/kept.jpg', t.id('alice'));
INSERT INTO public.image_moderation (bucket, path, owner_id, status, reason) VALUES
  ('image-staging', t.id('alice') || '/held.jpg', t.id('alice'), 'pending', 'Safety scan unavailable'),
  ('image-staging', t.id('alice') || '/removed.jpg', t.id('alice'), 'removed', 'not an image'),
  ('image-staging', t.id('alice') || '/kept.jpg', t.id('alice'), 'kept', NULL);
SELECT t.as_user(t.id('alice'));
SELECT t.eq(t.count(format($q$SELECT 1 FROM storage.objects WHERE bucket_id = 'image-staging' AND name = %L$q$, t.id('alice') || '/old.jpg')), 0,
  'READ: nor one staged more than five minutes ago');
SELECT t.eq(t.count(format($q$SELECT 1 FROM storage.objects WHERE bucket_id = 'image-staging' AND name = %L$q$, t.id('alice') || '/held.jpg')), 0,
  'READ: nor one held (pending in staging)');
SELECT t.eq(t.count(format($q$SELECT 1 FROM storage.objects WHERE bucket_id = 'image-staging' AND name = %L$q$, t.id('alice') || '/removed.jpg')), 0,
  'READ: nor one the server removed');
SELECT t.eq(t.count(format($q$SELECT 1 FROM storage.objects WHERE bucket_id = 'image-staging' AND name = %L$q$, t.id('alice') || '/kept.jpg')), 1,
  'READ: a reviewer''s Keep on a fresh one does not hide it (only pending, quarantined, removed do)');
SELECT t.reset();
SELECT t.ok(NOT has_function_privilege('anon', 'private_sec.image_staging_flagged(text)', 'EXECUTE'), 'GRANTS: anonymous cannot call the flag helper');
SELECT t.ok((SELECT prosecdef FROM pg_proc WHERE oid = 'private_sec.image_staging_flagged(text)'::regprocedure),
  'GRANTS: the flag helper is SECURITY DEFINER (users cannot read image_moderation)');

-- ---- Storage writes a signed upload URL's PUT itself, as the service role (or its own role), outside RLS, stamping the
--      signer as owner; with upsert in the token it is INSERT ... ON CONFLICT (bucket_id, name) DO UPDATE.
CREATE FUNCTION pg_temp.storage_put(_bucket text, _path text, _owner uuid, _version text) RETURNS void LANGUAGE sql AS $f$
  INSERT INTO storage.objects (bucket_id, name, owner, owner_id, version, metadata)
  VALUES (_bucket, _path, _owner, _owner::text, _version, '{"size": 2}')
  ON CONFLICT (bucket_id, name) DO UPDATE
    SET version = EXCLUDED.version, owner = EXCLUDED.owner, owner_id = EXCLUDED.owner_id, metadata = EXCLUDED.metadata
$f$;
GRANT EXECUTE ON FUNCTION pg_temp.storage_put(text, text, uuid, text) TO PUBLIC;
UPDATE storage.objects SET version = 'v1' WHERE bucket_id = 'image-staging';
SELECT t.as_service();
SELECT t.throws(format($q$SELECT pg_temp.storage_put('image-staging', %L, %L, 'v2')$q$, t.id('alice') || '/a.jpg', t.id('alice')),
  'STAGED_IMAGE_FINAL', 'SIGNED: Storage''s upsert for the uploader''s signed URL cannot overwrite a QUARANTINED staged original');
SELECT t.throws(format($q$SELECT pg_temp.storage_put('image-staging', %L, %L, 'v2')$q$, t.id('alice') || '/returning.jpg', t.id('alice')),
  'STAGED_IMAGE_FINAL', 'SIGNED: nor any other staged file');
SELECT t.throws(format($q$UPDATE storage.objects SET name = %L WHERE bucket_id = 'image-staging' AND name = %L$q$, t.id('alice') || '/moved.jpg', t.id('alice') || '/a.jpg'),
  'STAGED_IMAGE_FINAL', 'SIGNED: nor can a privileged write on a user-owned staged row move it');
SELECT t.lives(format($q$SELECT pg_temp.storage_put('image-staging', %L, %L, 'v1')$q$, t.id('alice') || '/fresh.jpg', t.id('alice')),
  'SIGNED: a signed upload to a NEW staging path still works (an insert, no conflict)');
SELECT t.lives($q$SELECT pg_temp.storage_put('image-staging', '_scan/x.jpg', NULL, 'v1'), pg_temp.storage_put('image-staging', '_scan/x.jpg', NULL, 'v2')$q$,
  'SIGNED: the service key itself (no end-user owner) can still write and overwrite in staging');
SELECT t.lives(format($q$SELECT set_config('ballacity.storage_service_write', 'on', true), pg_temp.storage_put('image-staging', %L, %L, 'v3')$q$, t.id('alice') || '/returning.jpg', t.id('alice')),
  'SIGNED: service code that sets the transaction flag can (maintenance)');
SELECT set_config('ballacity.storage_service_write', '', true);
SELECT t.reset();
-- Storage's own role (some Storage versions write as supabase_storage_admin, the table's owner on Supabase, so row level
-- security does not apply to it): the same rule
GRANT USAGE ON SCHEMA storage TO supabase_storage_admin;
ALTER TABLE storage.objects OWNER TO supabase_storage_admin;
SET LOCAL ROLE supabase_storage_admin;
SELECT t.throws(format($q$SELECT pg_temp.storage_put('image-staging', %L, %L, 'v9')$q$, t.id('alice') || '/a.jpg', t.id('alice')),
  'STAGED_IMAGE_FINAL', 'SIGNED: nor when Storage writes as supabase_storage_admin for the user (the migration granted it the helper)');
RESET ROLE;
SELECT t.eq((SELECT version FROM storage.objects WHERE bucket_id = 'image-staging' AND name = t.id('alice') || '/a.jpg'), 'v1',
  'SIGNED: the quarantined original is unchanged');
SELECT t.lives(format($q$UPDATE storage.objects SET metadata = '{}' WHERE bucket_id = 'image-staging' AND name = %L$q$, t.id('alice') || '/a.jpg'),
  'a superuser (SQL console maintenance) still can');
SELECT t.as_service();
SELECT t.eq(t.changed($$DELETE FROM storage.objects WHERE bucket_id = 'image-staging' AND name LIKE '%/returning.jpg'$$), 1,
  'SERVER: the service role (promotion, cleanup) can still remove a staged file');
SELECT t.lives($q$UPDATE storage.objects SET metadata = '{}' WHERE bucket_id = 'image-staging' AND name = '_scan/x.jpg'$q$,
  'SERVER: and update a row it wrote itself');
SELECT t.reset();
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
SELECT t.lives(format($q$SELECT pg_temp.storage_put('payment-proofs', %L, %L, 'v1'), pg_temp.storage_put('payment-proofs', %L, %L, 'v2')$q$,
  t.id('alice') || '/p.png', t.id('alice'), t.id('alice') || '/p.png', t.id('alice')),
  'OTHERS: a signed upsert into another bucket (payment proofs) is not refused');
SELECT t.reset();

-- ---- pins
SELECT t.eq((SELECT string_agg(policyname || ':' || cmd || ':' || permissive || ':' || array_to_string(roles, ','), ' ' ORDER BY policyname)
               FROM pg_policies WHERE schemaname = 'storage' AND tablename = 'objects' AND policyname LIKE 'image_staging_%'),
  'image_staging_insert_own_folder:INSERT:PERMISSIVE:authenticated image_staging_no_api_delete:DELETE:RESTRICTIVE:anon,authenticated image_staging_no_api_update:UPDATE:RESTRICTIVE:anon,authenticated image_staging_select_own_folder:SELECT:PERMISSIVE:authenticated',
  'PINNED: the four staging policies');
SELECT t.ok((SELECT qual FROM pg_policies WHERE schemaname = 'storage' AND tablename = 'objects' AND policyname = 'image_staging_select_own_folder') ~ 'created_at > \(now\(\) - ''00:05:00''::interval\)',
  'PINNED: the read-back is limited to rows created in the last five minutes');
SELECT t.eq((SELECT count(*)::int FROM pg_policies WHERE schemaname = 'storage' AND tablename = 'objects' AND permissive = 'PERMISSIVE'
              AND cmd IN ('DELETE', 'UPDATE', 'ALL') AND coalesce(qual, '') || coalesce(with_check, '') LIKE '%image-staging%'), 0,
  'PINNED: no permissive DELETE/UPDATE policy names the staging bucket');
SELECT t.eq((SELECT pg_get_triggerdef(oid) FROM pg_trigger WHERE tgrelid = 'storage.objects'::regclass AND tgname = 'image_staging_refuse_overwrite'),
  'CREATE TRIGGER image_staging_refuse_overwrite BEFORE UPDATE ON storage.objects FOR EACH ROW WHEN (((old.bucket_id = ''image-staging''::text) OR (new.bucket_id = ''image-staging''::text))) EXECUTE FUNCTION private_sec.image_staging_refuse_overwrite()',
  'PINNED: the overwrite trigger fires only for staging rows');
SELECT t.ok((SELECT bool_and(public) FROM storage.buckets WHERE id IN ('avatars', 'covers', 'org-avatars', 'org-covers', 'team-avatars', 'team-covers', 'trainer-avatars'))
            AND (SELECT NOT public FROM storage.buckets WHERE id = 'game-covers'),
  'the destination buckets are unchanged');
ROLLBACK;
