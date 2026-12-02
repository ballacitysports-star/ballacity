-- ROLLBACK for supabase/migrations/20261206100000_deleted_account_join_requests.sql (a deleted account's join requests
-- are deleted with it).
-- NOT a migration. The migration replaced no definition and added one object, so nothing is put back: it drops the
-- foreign key join_requests_player_id_fkey (public.join_requests.player_id -> auth.users(id) ON DELETE CASCADE) and its
-- comment. No function, policy, grant or trigger changes; the key's own internal triggers go with it.
--
-- WHAT IT CANNOT UNDO: the requests the migration deleted (those of accounts already deleted when it was applied, counted
-- in its NOTICE and in the release record) and the requests deleted with accounts while it was applied are gone for
-- good; they were deleted accounts' data and no copy was kept. After the rollback, deleting an account by any path other
-- than the app's purge (the Supabase dashboard, SQL) leaves its requests behind again, and an approved one again holds a
-- paid game's place (20261204110000's count) and shows in the host's list. The app's purge (src/lib/account-purge.server.ts)
-- still deletes the account's own requests itself. supabase/tests/985_deleted_account_join_requests.test.sql fails on
-- the rolled-back database (its KEY, CASCADE, PLACE and STALE assertions); 996's leftover-request case runs either way.
-- Say so in the release record.
--
-- It stops, changing nothing, unless the key is exactly what 20261206100000 created: that name on public.join_requests,
-- 'FOREIGN KEY (player_id) REFERENCES auth.users(id) ON DELETE CASCADE', validated, not deferrable; and nothing depends on
-- it: no object in pg_depend other than the key's own internal triggers, and no function whose source names the key or
-- the migration's version (a later change that relies on requests going with the account would break when it goes). A
-- later change needs a person to look first. After dropping, it checks that the key and its triggers are gone, that no
-- foreign key is left on player_id and that the table's other keys are the two it had before (game_id, and
-- guardian_approved_by), and if not, undoes itself.
-- It refuses to run unless the session sets the confirmation first:
--     SET app.confirm_deleted_account_join_requests_rollback = 'yes';
--     (or PGOPTIONS="-c app.confirm_deleted_account_join_requests_rollback=yes")
-- ORDER: independent of every other rollback (none checks this key, and this checks no other migration's objects).
-- LEDGER: this file does not touch supabase_migrations.schema_migrations. After a successful rollback, delete the ledger
-- row for 20261206100000 by hand (as the earlier release records do), or the ledger says applied while the key is gone,
-- and a later re-apply hits a primary-key conflict. A re-apply deletes the requests deleted accounts left behind since.
-- PRODUCTION CHECK: the text below was read on the local Postgres 16; production runs 17 and pg_get_constraintdef text
-- may differ between versions. The guard fails closed (it refuses, changing nothing), but do not find that out in an
-- emergency: after applying the migration, run this read-only query in production and record the result in the release
-- record. It must return FOREIGN KEY (player_id) REFERENCES auth.users(id) ON DELETE CASCADE/true/false; if not, the
-- guard text here needs a person to look first.
--     SELECT pg_get_constraintdef(c.oid) || '/' || c.convalidated::text || '/' || c.condeferrable::text
--       FROM pg_constraint c WHERE c.conrelid = 'public.join_requests'::regclass AND c.conname = 'join_requests_player_id_fkey';
-- Locks: ALTER TABLE ... DROP CONSTRAINT takes ACCESS EXCLUSIVE on public.join_requests and on auth.users until the
-- commit, so request reads and writes, sign-ups, sign-ins and account deletions wait, briefly. The wait for the locks is
-- limited to 5 s, so a busy table makes it fail instead of queueing sign-ins behind it.
BEGIN;
DO $guard$
DECLARE
  _key oid;
  _got text;
BEGIN
  IF current_setting('app.confirm_deleted_account_join_requests_rollback', true) IS DISTINCT FROM 'yes' THEN
    RAISE EXCEPTION 'Refusing to run: deleting an account by any path but the app''s purge would again leave its join requests behind, holding paid places and showing to hosts. The requests already deleted cannot be restored. Set app.confirm_deleted_account_join_requests_rollback=yes for the session to proceed deliberately.';
  END IF;
  SELECT c.oid, pg_get_constraintdef(c.oid) || '/' || c.convalidated::text || '/' || c.condeferrable::text
    INTO _key, _got
    FROM pg_constraint c WHERE c.conrelid = 'public.join_requests'::regclass AND c.conname = 'join_requests_player_id_fkey';
  IF _got IS DISTINCT FROM 'FOREIGN KEY (player_id) REFERENCES auth.users(id) ON DELETE CASCADE/true/false' THEN
    RAISE EXCEPTION 'Refusing to run: public.join_requests.join_requests_player_id_fkey is not the key 20261206100000 created (%, expected FOREIGN KEY (player_id) REFERENCES auth.users(id) ON DELETE CASCADE/true/false). A later change needs a person to look first.',
      coalesce(_got, 'missing');
  END IF;
  -- Nothing but the key's own internal triggers depends on it.
  SELECT string_agg(pg_describe_object(d.classid, d.objid, d.objsubid) || ' (' || d.deptype::text || ')', ', ' ORDER BY 1)
    INTO _got
    FROM pg_depend d
   WHERE d.refclassid = 'pg_constraint'::regclass AND d.refobjid = _key
     AND NOT (d.classid = 'pg_trigger'::regclass AND d.deptype = 'i'
              AND EXISTS (SELECT 1 FROM pg_trigger t WHERE t.oid = d.objid AND t.tgisinternal AND t.tgconstraint = _key));
  IF _got IS NOT NULL THEN
    RAISE EXCEPTION 'Refusing to run: other objects depend on join_requests_player_id_fkey (%). A later change needs a person to look first.', _got;
  END IF;
  -- No function relies on it by name or by the migration that added it.
  SELECT string_agg(p.oid::regprocedure::text, ', ' ORDER BY 1) INTO _got FROM pg_proc p
   WHERE p.prosrc LIKE '%join_requests_player_id_fkey%' OR p.prosrc LIKE '%20261206100000%';
  IF _got IS NOT NULL THEN
    RAISE EXCEPTION 'Refusing to run: functions name join_requests_player_id_fkey or 20261206100000 (%), so they may rely on requests going with the account. A later change needs a person to look first.', _got;
  END IF;
END
$guard$;

SET LOCAL lock_timeout = '5s';

ALTER TABLE public.join_requests DROP CONSTRAINT join_requests_player_id_fkey;

DO $check$
DECLARE
  _got text;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_constraint c
              WHERE c.conrelid = 'public.join_requests'::regclass AND c.conname = 'join_requests_player_id_fkey')
     OR EXISTS (SELECT 1 FROM pg_constraint c
                 WHERE c.conrelid = 'public.join_requests'::regclass AND c.contype = 'f'
                   AND (SELECT a.attnum FROM pg_attribute a WHERE a.attrelid = c.conrelid AND a.attname = 'player_id') = ANY (c.conkey)) THEN
    RAISE EXCEPTION 'Rolled back nothing: public.join_requests still has a foreign key on player_id.';
  END IF;
  SELECT string_agg(c.conname || ': ' || pg_get_constraintdef(c.oid), '; ' ORDER BY c.conname) INTO _got FROM pg_constraint c
   WHERE c.conrelid = 'public.join_requests'::regclass AND c.contype = 'f';
  IF _got IS DISTINCT FROM 'join_requests_game_id_fkey: FOREIGN KEY (game_id) REFERENCES hosted_games(id) ON DELETE CASCADE; '
                           'join_requests_guardian_approved_by_fkey: FOREIGN KEY (guardian_approved_by) REFERENCES auth.users(id) ON DELETE SET NULL' THEN
    RAISE EXCEPTION 'Rolled back nothing: the other keys on public.join_requests are not the two it had before 20261206100000 (%).', coalesce(_got, 'none');
  END IF;
  IF EXISTS (SELECT 1 FROM pg_trigger t
              WHERE t.tgisinternal AND t.tgrelid IN ('public.join_requests'::regclass, 'auth.users'::regclass)
                AND t.tgconstraint <> 0
                AND NOT EXISTS (SELECT 1 FROM pg_constraint c WHERE c.oid = t.tgconstraint)) THEN
    RAISE EXCEPTION 'Rolled back nothing: a key trigger with no key is left on public.join_requests or auth.users.';
  END IF;
END
$check$;
COMMIT;
