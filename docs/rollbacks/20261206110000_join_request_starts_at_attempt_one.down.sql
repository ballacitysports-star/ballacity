-- ROLLBACK for supabase/migrations/20261206110000_join_request_starts_at_attempt_one.sql (a player's own new join
-- request starts at attempt 1, whatever the client sends).
-- NOT a migration. The migration replaced no definition, so nothing is put back. This drops what the migration added:
-- the trigger zz_join_request_starts_at_attempt_one on public.join_requests and its function
-- private_sec.join_request_starts_at_attempt_one().
--
-- WHAT IT CANNOT UNDO: nothing is lost, because the migration stored nothing. After the rollback, a player who writes
-- their own insert through the API can again start a request at any attempt_count, and a count below 1 widens their
-- resend budget. The register line "Request caps for players not removed" is then open again, and 983's FORCED,
-- BUDGET, YOUTH and REMOVED lines fail. Requests already sent keep their count. Say so in the release record. The
-- app copes with either version, because it never sends the column. What the migration left open stays open either
-- way: a deleted request starts over (the app's Cancel, or a declined request deleted through the API), so the cap and
-- the cooldown limit one request, not a player (983's OPEN lines; an owner decision).
--
-- It stops, changing nothing, unless all of these hold:
--   - the function is exactly what 20261206110000 created (md5 below): owned by postgres, not SECURITY DEFINER, with
--     no API-role grant;
--   - the trigger is the one it created, on public.join_requests, enabled (tgenabled 'O', which pg_get_triggerdef
--     does not show), and no other trigger runs the function;
--   - nothing else depends on the function (pg_depend), and no other function's source names it;
--   - enforce_join_request_resubmit_rules and validate_join_request are still the definitions the migration checked.
--     A later change to either may count on requests starting at 1;
--   - public.join_requests.attempt_count is still integer NOT NULL DEFAULT 1, as the migration's guard required. A
--     later change that moved the default (say to 0) may count on this trigger to start API inserts at 1; dropping it
--     then would start every ordinary app insert (the app never sends the column) at that default.
-- A later change to any of them needs a person to look first. After dropping, it checks that the trigger and the
-- function are gone and that those two definitions and the column are unchanged, and if not, undoes itself.
-- HALF APPLIED. The migration run outside one transaction can stop after the function, without the trigger (its APPLY
-- note). This rollback refuses that state too, saying so, since it cannot tell it from a later change that dropped the
-- trigger. If it is the half apply, the function does nothing alone: drop it by hand
-- (DROP FUNCTION private_sec.join_request_starts_at_attempt_one();). A failed apply leaves no ledger row to delete.
-- It refuses to run unless the session sets the confirmation first:
--     SET app.confirm_join_request_attempt_one_rollback = 'yes';
--     (or PGOPTIONS="-c app.confirm_join_request_attempt_one_rollback=yes")
-- ORDER: no other rollback refuses because of this migration, and this one has no order of its own against them.
-- LEDGER: this file does not touch supabase_migrations.schema_migrations. After a successful rollback, delete the ledger
-- row for 20261206110000 by hand (as the earlier release records do). Otherwise the ledger says applied while the
-- objects are gone, and a later re-apply hits a primary-key conflict.
-- PRODUCTION CHECK: the md5 values here were computed on the local Postgres 16, and production runs 17.
-- pg_get_functiondef and pg_get_triggerdef text may differ between versions. The guard fails closed (it refuses,
-- changing nothing), but do not find that out in an emergency. After applying the migration, run this read-only query
-- in production and record the result in the release record. It must list exactly the values in the guard below; if
-- not, the guard values here need a person to look first.
--     SELECT md5(pg_get_functiondef('private_sec.join_request_starts_at_attempt_one()'::regprocedure)),
--            (SELECT md5(pg_get_triggerdef(t.oid)) || '/' || t.tgenabled::text FROM pg_trigger t
--              WHERE t.tgrelid = 'public.join_requests'::regclass AND t.tgname = 'zz_join_request_starts_at_attempt_one');
--   (expected 6e8e1c9e5f812139b926f16d4bb99892 | bad98d65428769178c0364257842c9a1/O)
-- Locks: DROP TRIGGER takes ACCESS EXCLUSIVE on public.join_requests until the commit, so requests sent, decided,
-- withdrawn or read wait for that long (milliseconds). The wait for the lock is limited to 5 s, so a busy table makes
-- the rollback fail, changing nothing, instead of queueing every request behind it. Run it again.
BEGIN;
DO $guard$
DECLARE
  _fn CONSTANT text := 'private_sec.join_request_starts_at_attempt_one()';
  _trg oid;
  _got text;
BEGIN
  IF current_setting('app.confirm_join_request_attempt_one_rollback', true) IS DISTINCT FROM 'yes' THEN
    RAISE EXCEPTION 'Refusing to run: a player who writes their own join request through the API could again start it at any attempt_count, and a count below 1 widens their resend budget. Set app.confirm_join_request_attempt_one_rollback=yes for the session to proceed deliberately.';
  END IF;
  SELECT md5(pg_get_functiondef(p.oid)) || '/' || p.proowner::regrole::text || '/' || p.prosecdef::text INTO _got
    FROM pg_proc p WHERE p.oid = to_regprocedure(_fn);
  IF _got IS DISTINCT FROM '6e8e1c9e5f812139b926f16d4bb99892/postgres/false' THEN
    RAISE EXCEPTION 'Refusing to run: % is not the definition 20261206110000 created, owned by postgres and not SECURITY DEFINER (%, expected 6e8e1c9e5f812139b926f16d4bb99892/postgres/false). A later change needs a person to look first.',
      _fn, coalesce(_got, 'missing');
  END IF;
  SELECT string_agg(coalesce(r.rolname, 'PUBLIC') || ':' || x.privilege_type, ',' ORDER BY coalesce(r.rolname, 'PUBLIC'))
    INTO _got
    FROM pg_proc p
    CROSS JOIN LATERAL aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) x
    LEFT JOIN pg_roles r ON r.oid = x.grantee
   WHERE p.oid = to_regprocedure(_fn) AND coalesce(r.rolname, 'PUBLIC') IN ('PUBLIC', 'anon', 'authenticated', 'service_role');
  IF _got IS NOT NULL THEN
    RAISE EXCEPTION 'Refusing to run: % has API-role grants 20261206110000 did not give (%). A later change needs a person to look first.', _fn, _got;
  END IF;
  -- The trigger it created, on public.join_requests, enabled; and nothing else runs the function.
  SELECT string_agg(n.nspname || '.' || c.relname || '.' || t.tgname || '=' || md5(pg_get_triggerdef(t.oid)) || '/' || t.tgenabled::text,
                    ', ' ORDER BY t.tgname),
         min(t.oid::text)::oid
    INTO _got, _trg
    FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE (t.tgname = 'zz_join_request_starts_at_attempt_one' OR t.tgfoid = to_regprocedure(_fn))
     AND NOT t.tgisinternal;
  IF _got IS NULL THEN
    RAISE EXCEPTION 'Refusing to run: % exists without the trigger 20261206110000 created (half applied: an apply outside one transaction that stopped after the function, or a later change dropped the trigger). A person needs to look first; for the half apply, drop the function by hand (DROP FUNCTION %;).', _fn, _fn;
  END IF;
  IF _got IS DISTINCT FROM 'public.join_requests.zz_join_request_starts_at_attempt_one=bad98d65428769178c0364257842c9a1/O' THEN
    RAISE EXCEPTION 'Refusing to run: the trigger 20261206110000 created is not as it left it, enabled, or another trigger runs its function (%). A later change needs a person to look first.', coalesce(_got, 'none');
  END IF;
  -- Nothing but that trigger depends on the function, and no other function's source names it.
  SELECT string_agg(pg_describe_object(d.classid, d.objid, d.objsubid), ', ') INTO _got
    FROM pg_depend d
   WHERE d.refclassid = 'pg_proc'::regclass AND d.refobjid = to_regprocedure(_fn)
     AND NOT (d.classid = 'pg_trigger'::regclass AND d.objid = _trg);
  IF _got IS NOT NULL THEN
    RAISE EXCEPTION 'Refusing to run: % depends on %. A later change needs a person to look first.', _got, _fn;
  END IF;
  SELECT string_agg(p.oid::regprocedure::text, ', ' ORDER BY 1) INTO _got
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
     AND p.prosrc LIKE '%join_request_starts_at_attempt_one%'
     AND p.oid IS DISTINCT FROM to_regprocedure(_fn);
  IF _got IS NOT NULL THEN
    RAISE EXCEPTION 'Refusing to run: % names %. A later change needs a person to look first.', _got, _fn;
  END IF;
  -- The two definitions the migration was written against.
  SELECT string_agg(md5(pg_get_functiondef(p.oid)), ',' ORDER BY p.proname) INTO _got
    FROM pg_proc p
   WHERE p.oid IN (to_regprocedure('public.enforce_join_request_resubmit_rules()'), to_regprocedure('public.validate_join_request()'));
  IF _got IS DISTINCT FROM 'fdb952aee7902dcfc719ff3728914839,360371fe6b5b898d64af524f45ca563c' THEN
    RAISE EXCEPTION 'Refusing to run: public.enforce_join_request_resubmit_rules() or public.validate_join_request() is not the definition 20261206110000 checked (%, expected fdb952aee7902dcfc719ff3728914839,360371fe6b5b898d64af524f45ca563c). A later change may count on requests starting at 1; a person needs to look first.',
      coalesce(_got, 'missing');
  END IF;
  -- The column the migration's guard required. A moved default may count on the trigger to start API inserts at 1.
  SELECT format_type(a.atttypid, a.atttypmod) || ':' || a.attnotnull::text || ':' || coalesce(pg_get_expr(d.adbin, d.adrelid), '')
    INTO _got
    FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
   WHERE a.attrelid = 'public.join_requests'::regclass AND a.attname = 'attempt_count' AND NOT a.attisdropped;
  IF _got IS DISTINCT FROM 'integer:true:1' THEN
    RAISE EXCEPTION 'Refusing to run: public.join_requests.attempt_count is not integer NOT NULL DEFAULT 1 (%), as 20261206110000 required. A later change may count on this trigger to start API inserts at 1; a later change needs a person to look first.',
      coalesce(_got, 'missing');
  END IF;
END
$guard$;

SET LOCAL lock_timeout = '5s';

DROP TRIGGER zz_join_request_starts_at_attempt_one ON public.join_requests;
DROP FUNCTION private_sec.join_request_starts_at_attempt_one();

DO $check$
DECLARE
  _got text;
BEGIN
  IF to_regprocedure('private_sec.join_request_starts_at_attempt_one()') IS NOT NULL
     OR EXISTS (SELECT 1 FROM pg_trigger t WHERE t.tgname = 'zz_join_request_starts_at_attempt_one') THEN
    RAISE EXCEPTION 'Rolled back nothing: the trigger or the function 20261206110000 added is still there.';
  END IF;
  SELECT string_agg(md5(pg_get_functiondef(p.oid)), ',' ORDER BY p.proname) INTO _got
    FROM pg_proc p
   WHERE p.oid IN (to_regprocedure('public.enforce_join_request_resubmit_rules()'), to_regprocedure('public.validate_join_request()'));
  IF _got IS DISTINCT FROM 'fdb952aee7902dcfc719ff3728914839,360371fe6b5b898d64af524f45ca563c' THEN
    RAISE EXCEPTION 'Rolled back nothing: the resend and insert checks (kept) changed (%).', coalesce(_got, 'missing');
  END IF;
  SELECT format_type(a.atttypid, a.atttypmod) || ':' || a.attnotnull::text || ':' || coalesce(pg_get_expr(d.adbin, d.adrelid), '')
    INTO _got
    FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
   WHERE a.attrelid = 'public.join_requests'::regclass AND a.attname = 'attempt_count' AND NOT a.attisdropped;
  IF _got IS DISTINCT FROM 'integer:true:1' THEN
    RAISE EXCEPTION 'Rolled back nothing: public.join_requests.attempt_count (kept) is not integer NOT NULL DEFAULT 1 (%).', coalesce(_got, 'missing');
  END IF;
END
$check$;
COMMIT;
