-- ROLLBACK for supabase/migrations/20261207110000_join_request_asks_per_player.sql (a player's asks to join a game are
-- limited per player and per game on a record the player cannot delete; the host can find a player at the cap and let
-- them ask again).
-- NOT a migration. The migration replaced no definition, so nothing is put back: it drops what the migration added, the
-- five triggers on public.join_requests (zzz_join_request_attempt_from_asks, trg_join_request_asks_insert,
-- trg_join_request_asks_resend, trg_join_request_asks_declined, trg_join_request_asks_approved), the functions
-- private_sec.join_request_attempt_from_asks(), private_sec.join_request_asks_count(),
-- private_sec.join_request_asks_answered(), private_sec.join_request_ask_counted(text,uuid,text),
-- public.host_allow_ask_again(text,uuid) and public.host_ask_limited_players(text), and the table
-- private_sec.join_request_asks.
--
-- WHAT IT CANNOT UNDO: the ask counts and the stamps of the last ask and the last decline are dropped with the table and
-- are not kept anywhere. After the rollback a deleted request starts over again (the app's Cancel, Leave, a guardian's
-- cancel, or a declined request deleted through the API), so the cap of 3 and the 15-minute cooldown limit one request,
-- not a player: 983's section 4 CLOSED lines and 998's SCOPE line fail again, as do most of 1001's. The host's "Let them
-- ask again" button then answers the catalog's generic sentence (the function is gone) and the host's list of players at
-- the cap shows nothing (the app reads a missing function as an empty list); publish an app without them, or accept that. Requests keep the attempt_count they were given (a re-ask
-- after Cancel shows 2 or 3). Say so in the release record.
--
-- It stops, changing nothing, unless: each function is exactly what 20261207110000 created (md5 below), owned by
-- postgres, with SECURITY DEFINER as it gave them (all but join_request_ask_counted) and no API-role grant except
-- EXECUTE for authenticated on host_allow_ask_again and host_ask_limited_players; the five triggers are the ones it
-- created, on public.join_requests, enabled (tgenabled 'O', which pg_get_triggerdef does not show), and no other trigger
-- runs its functions; no other function's source names join_request_asks, join_request_ask_counted,
-- host_allow_ask_again or host_ask_limited_players (a later change that reads them would break when they go); and the
-- table has the columns it created. A later change to any of them needs a person to look first. After dropping, it
-- checks that everything is gone and that the definitions this migration relied on are unchanged, and if not, undoes
-- itself.
-- HALF APPLIED. The migration run outside one transaction can stop part way (its APPLY note). This rollback refuses
-- that state too, since it cannot tell it from a later change; drop the pieces by hand in the order below.
-- It refuses to run unless the session sets the confirmation first:
--     SET app.confirm_join_request_asks_per_player_rollback = 'yes';
--     (or PGOPTIONS="-c app.confirm_join_request_asks_per_player_rollback=yes")
-- ORDER: run this rollback FIRST, before any of these. All three refuse while 20261207110000 is applied (their source
-- scans find this migration's functions; checked on the local replay):
--     docs/rollbacks/20261206110000_join_request_starts_at_attempt_one.down.sql (a function's source names
--       join_request_starts_at_attempt_one: join_request_attempt_from_asks fires after it);
--     docs/rollbacks/20261202100000_removal_sticks.down.sql (a function's source names game_removals);
--     docs/rollbacks/20261204100000_removal_ask_limits.down.sql (host_ask_limited_players names game_removals together
--       with asks and last_ask_at, the pair its scan looks for).
-- LEDGER: this file does not touch supabase_migrations.schema_migrations. After a successful rollback, delete the ledger
-- row for 20261207110000 by hand (as the earlier release records do), or the ledger says applied while the objects are
-- gone, and a later re-apply hits a primary-key conflict.
-- PRODUCTION CHECK: the md5 values here were computed on the local Postgres 16.15; production runs 17 and
-- pg_get_functiondef and pg_get_triggerdef text may differ between versions. The guard fails closed (it refuses,
-- changing nothing), but do not find that out in an emergency: after applying the migration, run this read-only query
-- in production and record the result in the release record. It must list exactly the values in the guard below; if
-- not, the guard values here need a person to look first.
--     SELECT p.oid::regprocedure, md5(pg_get_functiondef(p.oid)) FROM pg_proc p
--      WHERE p.oid IN ('private_sec.join_request_ask_counted(text,uuid,text)'::regprocedure,
--                      'private_sec.join_request_asks_count()'::regprocedure,
--                      'private_sec.join_request_asks_answered()'::regprocedure,
--                      'private_sec.join_request_attempt_from_asks()'::regprocedure,
--                      'public.host_allow_ask_again(text,uuid)'::regprocedure,
--                      'public.host_ask_limited_players(text)'::regprocedure) ORDER BY 1::text;
--   (expected host_allow_ask_again(text,uuid) e8b43b1984dae36536069ecf726bb491,
--    host_ask_limited_players(text) a46537036d70276fe1d4788d13f2938e,
--    private_sec.join_request_ask_counted(text,uuid,text) ff8081afc6275c09fb860303aba81b71,
--    private_sec.join_request_asks_answered() 080cb475b7b66d1355365b425c2e9a31,
--    private_sec.join_request_asks_count() e6c0f19f85d093f1c0a5a3202ddbd6af,
--    private_sec.join_request_attempt_from_asks() 9c68d832edd7bfb44381b367325d51b3)
--     SELECT t.tgname, md5(pg_get_triggerdef(t.oid)) || '/' || t.tgenabled::text FROM pg_trigger t
--      WHERE t.tgrelid = 'public.join_requests'::regclass
--        AND t.tgname IN ('zzz_join_request_attempt_from_asks', 'trg_join_request_asks_insert', 'trg_join_request_asks_resend',
--                         'trg_join_request_asks_declined', 'trg_join_request_asks_approved') ORDER BY 1;
--   (expected trg_join_request_asks_approved d83b808576498bdf49c966b69c018966/O,
--    trg_join_request_asks_declined a19361805c41fde05cffd4f94e0331a5/O,
--    trg_join_request_asks_insert 96b824aa1187bc09ec76ff19cf5b17ca/O,
--    trg_join_request_asks_resend 453196dc54fb7e4ac609df4e803946ba/O,
--    zzz_join_request_attempt_from_asks 2bc241d122a607b2882d4a8179eb2570/O)
--     SELECT count(*) FROM private_sec.join_request_asks;   -- the records the rollback drops (record the number)
-- Locks: DROP TRIGGER takes ACCESS EXCLUSIVE on public.join_requests until the commit, so requests sent, decided,
-- withdrawn or read wait for that long (milliseconds); DROP TABLE takes it on private_sec.join_request_asks (only these
-- triggers use it). The wait for each lock is limited to 5 s, so a busy table makes the rollback fail, changing
-- nothing, instead of queueing every request behind it. Run it again.
BEGIN;
DO $guard$
DECLARE
  _want CONSTANT text[][] := ARRAY[
    ['private_sec.join_request_ask_counted(text,uuid,text)', 'ff8081afc6275c09fb860303aba81b71/postgres/false', ''],
    ['private_sec.join_request_asks_count()',                'e6c0f19f85d093f1c0a5a3202ddbd6af/postgres/true', ''],
    ['private_sec.join_request_asks_answered()',             '080cb475b7b66d1355365b425c2e9a31/postgres/true', ''],
    ['private_sec.join_request_attempt_from_asks()',         '9c68d832edd7bfb44381b367325d51b3/postgres/true', ''],
    ['public.host_allow_ask_again(text,uuid)',               'e8b43b1984dae36536069ecf726bb491/postgres/true', 'authenticated:EXECUTE'],
    ['public.host_ask_limited_players(text)',                'a46537036d70276fe1d4788d13f2938e/postgres/true', 'authenticated:EXECUTE']];
  _got text;
BEGIN
  IF current_setting('app.confirm_join_request_asks_per_player_rollback', true) IS DISTINCT FROM 'yes' THEN
    RAISE EXCEPTION 'Refusing to run: every player''s ask count for every game would be dropped, a deleted request would start over again (Cancel would reset the cap and the cooldown), and the host''s "Let them ask again" would stop working. Set app.confirm_join_request_asks_per_player_rollback=yes for the session to proceed deliberately.';
  END IF;
  FOR i IN 1 .. array_length(_want, 1) LOOP
    SELECT md5(pg_get_functiondef(p.oid)) || '/' || p.proowner::regrole::text || '/' || p.prosecdef::text INTO _got
      FROM pg_proc p WHERE p.oid = to_regprocedure(_want[i][1]);
    IF _got IS DISTINCT FROM _want[i][2] THEN
      RAISE EXCEPTION 'Refusing to run: % is not the definition 20261207110000 created (%, expected %). A later change needs a person to look first.',
        _want[i][1], coalesce(_got, 'missing'), _want[i][2];
    END IF;
    SELECT coalesce(string_agg(coalesce(r.rolname, 'PUBLIC') || ':' || x.privilege_type, ',' ORDER BY coalesce(r.rolname, 'PUBLIC')), '')
      INTO _got
      FROM pg_proc p
      CROSS JOIN LATERAL aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) x
      LEFT JOIN pg_roles r ON r.oid = x.grantee
     WHERE p.oid = to_regprocedure(_want[i][1]) AND coalesce(r.rolname, 'PUBLIC') IN ('PUBLIC', 'anon', 'authenticated', 'service_role');
    IF _got IS DISTINCT FROM _want[i][3] THEN
      RAISE EXCEPTION 'Refusing to run: % has API-role grants 20261207110000 did not leave (%, expected %). A later change needs a person to look first.',
        _want[i][1], _got, coalesce(nullif(_want[i][3], ''), 'none');
    END IF;
  END LOOP;
  -- The five triggers it created, on public.join_requests, enabled; and nothing else runs its trigger functions.
  SELECT string_agg(n.nspname || '.' || c.relname || '.' || t.tgname || '=' || md5(pg_get_triggerdef(t.oid)) || '/' || t.tgenabled::text,
                    ', ' ORDER BY t.tgname)
    INTO _got FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE (t.tgname IN ('zzz_join_request_attempt_from_asks', 'trg_join_request_asks_insert', 'trg_join_request_asks_resend',
                       'trg_join_request_asks_declined', 'trg_join_request_asks_approved')
          OR t.tgfoid IN (to_regprocedure('private_sec.join_request_attempt_from_asks()'),
                          to_regprocedure('private_sec.join_request_asks_count()'),
                          to_regprocedure('private_sec.join_request_asks_answered()')))
     AND NOT t.tgisinternal;
  IF _got IS DISTINCT FROM 'public.join_requests.trg_join_request_asks_approved=d83b808576498bdf49c966b69c018966/O, '
                           'public.join_requests.trg_join_request_asks_declined=a19361805c41fde05cffd4f94e0331a5/O, '
                           'public.join_requests.trg_join_request_asks_insert=96b824aa1187bc09ec76ff19cf5b17ca/O, '
                           'public.join_requests.trg_join_request_asks_resend=453196dc54fb7e4ac609df4e803946ba/O, '
                           'public.join_requests.zzz_join_request_attempt_from_asks=2bc241d122a607b2882d4a8179eb2570/O' THEN
    RAISE EXCEPTION 'Refusing to run: the triggers 20261207110000 created are not as it left them, enabled, or another trigger runs its functions (%). A later change needs a person to look first.', coalesce(_got, 'none');
  END IF;
  -- No other function reads the record or calls these functions.
  SELECT string_agg(p.oid::regprocedure::text, ', ' ORDER BY 1) INTO _got FROM pg_proc p
   WHERE (p.prosrc LIKE '%join_request_asks%' OR p.prosrc LIKE '%join_request_ask_counted%'
          OR p.prosrc LIKE '%host_allow_ask_again%' OR p.prosrc LIKE '%host_ask_limited_players%')
     AND p.oid <> ALL (ARRAY(SELECT to_regprocedure(_want[s.n][1]) FROM generate_subscripts(_want, 1) AS s(n)));
  IF _got IS NOT NULL THEN
    RAISE EXCEPTION 'Refusing to run: other functions read private_sec.join_request_asks or call this migration''s functions (%), which this rollback drops. A later change needs a person to look first.', _got;
  END IF;
  -- The table, as it created it.
  SELECT string_agg(a.attname || ':' || format_type(a.atttypid, a.atttypmod) || ':' || a.attnotnull::text, ',' ORDER BY a.attnum)
    INTO _got FROM pg_attribute a
   WHERE a.attrelid = to_regclass('private_sec.join_request_asks') AND a.attnum > 0 AND NOT a.attisdropped;
  IF _got IS DISTINCT FROM 'game_id:text:true,player_id:uuid:true,asks:integer:true,'
                           'last_ask_at:timestamp with time zone:false,last_declined_at:timestamp with time zone:false' THEN
    RAISE EXCEPTION 'Refusing to run: private_sec.join_request_asks is not as 20261207110000 created it (%). A later change needs a person to look first.', coalesce(_got, 'missing');
  END IF;
END
$guard$;

SET LOCAL lock_timeout = '5s';

DROP TRIGGER trg_join_request_asks_approved ON public.join_requests;
DROP TRIGGER trg_join_request_asks_declined ON public.join_requests;
DROP TRIGGER trg_join_request_asks_resend ON public.join_requests;
DROP TRIGGER trg_join_request_asks_insert ON public.join_requests;
DROP TRIGGER zzz_join_request_attempt_from_asks ON public.join_requests;
DROP FUNCTION public.host_ask_limited_players(text);
DROP FUNCTION public.host_allow_ask_again(text, uuid);
DROP FUNCTION private_sec.join_request_attempt_from_asks();
DROP FUNCTION private_sec.join_request_asks_answered();
DROP FUNCTION private_sec.join_request_asks_count();
DROP FUNCTION private_sec.join_request_ask_counted(text, uuid, text);
DROP TABLE private_sec.join_request_asks;

DO $check$
DECLARE
  _kept CONSTANT text[][] := ARRAY[
    ['public.enforce_join_request_resubmit_rules()',      'fdb952aee7902dcfc719ff3728914839'],
    ['public.validate_join_request()',                    '360371fe6b5b898d64af524f45ca563c'],
    ['private_sec.removed_player_ask_limits()',           '546985774379162ec78158745a071138'],
    ['private_sec.join_request_approval_lifts_removal()', 'b755c4e40e0ca5d6ef8ae90de73d4b5e'],
    ['private_sec.join_request_starts_at_attempt_one()',  '6e8e1c9e5f812139b926f16d4bb99892']];
  _got text;
BEGIN
  IF to_regclass('private_sec.join_request_asks') IS NOT NULL
     OR to_regprocedure('public.host_allow_ask_again(text,uuid)') IS NOT NULL
     OR to_regprocedure('public.host_ask_limited_players(text)') IS NOT NULL
     OR to_regprocedure('private_sec.join_request_attempt_from_asks()') IS NOT NULL
     OR to_regprocedure('private_sec.join_request_asks_count()') IS NOT NULL
     OR to_regprocedure('private_sec.join_request_asks_answered()') IS NOT NULL
     OR to_regprocedure('private_sec.join_request_ask_counted(text,uuid,text)') IS NOT NULL
     OR EXISTS (SELECT 1 FROM pg_trigger t
                 WHERE t.tgname IN ('zzz_join_request_attempt_from_asks', 'trg_join_request_asks_insert',
                                    'trg_join_request_asks_resend', 'trg_join_request_asks_declined',
                                    'trg_join_request_asks_approved')) THEN
    RAISE EXCEPTION 'Rolled back nothing: a trigger, a function or the table 20261207110000 added is still there.';
  END IF;
  FOR i IN 1 .. array_length(_kept, 1) LOOP
    SELECT md5(pg_get_functiondef(p.oid)) INTO _got FROM pg_proc p WHERE p.oid = to_regprocedure(_kept[i][1]);
    IF _got IS DISTINCT FROM _kept[i][2] THEN
      RAISE EXCEPTION 'Rolled back nothing: % (kept) has md5 %, not %.', _kept[i][1], coalesce(_got, 'missing'), _kept[i][2];
    END IF;
  END LOOP;
  SELECT string_agg(t.tgname, ',' ORDER BY t.tgname) INTO _got FROM pg_trigger t
   WHERE t.tgrelid = 'public.join_requests'::regclass AND NOT t.tgisinternal AND (t.tgtype & 7) = 7;
  IF _got IS DISTINCT FROM 'enforce_child_game_participation_requests,enforce_host_block_requests,'
                           'trg_guard_join_request_guardian_stamp,trg_validate_join_request_ins,'
                           'zz_join_request_starts_at_attempt_one' THEN
    RAISE EXCEPTION 'Rolled back nothing: the BEFORE INSERT triggers on public.join_requests are not the ones before 20261207110000 (%).', coalesce(_got, 'none');
  END IF;
END
$check$;
COMMIT;
