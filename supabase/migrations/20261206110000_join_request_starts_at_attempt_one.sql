-- A player's own new join request starts at attempt 1, whatever the client sends. Register item "Request caps for
-- players not removed" (docs/product/open-items.md), whose default is yes. Built for the owner to decide whether to
-- apply; nothing here has been applied outside a local replay.
--
-- WHY. The resend cooldown (15 minutes) and the attempt cap (3) of a request for a player who was not removed live on
-- the request row. enforce_join_request_resubmit_rules (20260715205904) refuses a resend (declined -> pending) once
-- attempt_count >= 3, and adds one to the count on each resend it allows. attempt_count is an ordinary column with
-- DEFAULT 1. The player's insert rule ("Players create own join requests") checks only player_id, and
-- validate_join_request resets status, reviewer_notes and reviewed_at on insert but not attempt_count. So a player who
-- writes the insert themselves through the API could start a request below 1. The app never sends the column
-- (src/lib/payments.ts). At 0 they get three resends instead of two, at -100 a hundred and three, and each resend puts a
-- notice in front of the host. A removed player is also limited on the removal record (20261204100000), which this
-- does not change. For everyone else the request row is the only limit, and this closes one of its two holes
-- (20261204100000:86-88, "a player may INSERT their own request with any attempt_count"). The other, that a deleted
-- request starts over, stays open (below).
--
-- WHAT. One function and one trigger. No existing function, policy, grant or trigger changes, and no stored row is
-- rewritten.
--   private_sec.join_request_starts_at_attempt_one(): plpgsql, not SECURITY DEFINER (it reads no table and writes
--   only the row being inserted), empty search_path, no EXECUTE for any API role (a trigger does not need it). It sets
--   NEW.attempt_count := 1.
--   zz_join_request_starts_at_attempt_one: BEFORE INSERT ON public.join_requests, FOR EACH ROW,
--   WHEN (CURRENT_USER = ANY (ARRAY['anon', 'authenticated'])), so only a write made through the API roles reaches it.
--   Every such insert is the player's own, because validate_join_request refuses one for another player (unchanged;
--   the guard checks its md5). Inside SECURITY DEFINER code CURRENT_USER is the function's owner, so these keep what
--   they write: game_respond_invite's insert (an accepted invitation), any other definer path, the service role and
--   the table owner. Today none of them sets the column, so they take the default, 1. The WHEN is the one
--   20261204100000's triggers use. The name starts with zz_ so it fires last of the BEFORE INSERT triggers, and nothing
--   after it can change the value. A value the client sends is replaced, not refused, so an insert that names the
--   column still succeeds. An explicit NULL, refused by NOT NULL before, now starts at 1 too.
--
-- THE OTHER WAYS A PLAYER COULD SET OR RESET attempt_count. Checked on the local replay of main;
-- supabase/tests/983_join_request_starts_at_attempt_one.test.sql asserts each.
--   - UPDATE. The player's only update rule is "Players resubmit rejected requests" (USING status = 'rejected', WITH
--     CHECK status = 'pending'). On that move enforce_join_request_resubmit_rules writes OLD.attempt_count + 1 over
--     whatever was sent. Any other update of the player's own row changes nothing (pending, approved) or is refused (a
--     declined row kept declined fails the WITH CHECK). Unchanged.
--   - INSERT ... ON CONFLICT DO UPDATE (PostgREST's upsert). The insert half passes through the new trigger. The update
--     half meets the same update rule and the same resend trigger. Unchanged.
--   - DELETE, then INSERT again. "Players withdraw own join requests" lets a player delete their own request in any
--     status, and the app does so itself: Cancel deletes a pending request (cancelMyJoinRequest in src/lib/payments.ts,
--     from the game page, the profile list and LeaveFlowButton) and Leave deletes an approved one
--     (withdrawMyApprovedJoinRequest). A guardian's cancel for their child deletes a pending or approved one too
--     (20261130110000 keeps a declined one). Of the player's own writes, only a direct API call deletes a declined one.
--     The next request is a new row, so it starts over: from now on always at 1, with no cooldown, and a deleted
--     declined row takes the host's decline (last_rejected_at, reviewer_notes) with it. So the cap of 3 and the
--     15-minute cooldown limit one request, not a player. With the app alone a player can ask, resend twice, tap
--     Cancel and ask again, as often as they like; through the API they can also delete a declined request and ask
--     again at once, inside the cooldown. 983 records both as OPEN. Both were so before this migration, and neither is
--     closed here. The register's alternative (stop players deleting a declined request) would end only the second
--     (the cooldown skip and the lost decline), not the reset through Cancel. For the cap to hold for a player, the
--     count has to outlive the row, for example in a record per game and player that the player cannot delete, as
--     game_removals is for removed players (20261204100000). That is an owner decision. Until then the release record
--     should call the cap and the cooldown advisory: they limit one request, not how often a player can ask. A removed
--     player's new request is still counted on the removal record (20261204100000).
--   - last_rejected_at sent on insert cannot shorten a cooldown. A request becomes declined only through an update,
--     and every move to declined stamps last_rejected_at := now() (enforce_join_request_resubmit_rules).
--
-- WHAT IT DOES NOT DO:
--   - stored rows keep their attempt_count. Before applying, count the rows below 1 (read-only; keep the answer in the
--     release record, expected 0):
--         SELECT count(*) FROM public.join_requests WHERE attempt_count < 1;
--     Whether to raise any such row to 1 is an owner decision;
--   - the host's update rule ("Hosts review join requests") still lets a host write attempt_count on their own games'
--     requests, as before (the app never does). A host can only widen or end a budget on their own game. Owner item;
--   - deleting a request and asking again starts over (above), through the app's Cancel as well as through the API.
--     Owner decision;
--   - no CHECK constraint, so server and definer paths may still set any value on purpose.
--
-- HASHES THAT CHANGE. None. No function or trigger that a test or rollback pins is replaced. 998's pin on the BEFORE
-- UPDATE triggers and their firing order does not move, because this trigger is INSERT only. The rollbacks of
-- 20261202100000 and 20261204100000 still pass their guards: this function's source names neither game_removals nor
-- its columns, and it runs on no trigger of theirs.
--
-- PREREQUISITE (enforced). The guard below stops, changing nothing, unless: neither the trigger nor the function exists
-- yet (the trigger is "already applied"; the function alone is "half applied", below); the column is integer NOT NULL
-- DEFAULT 1; enforce_join_request_resubmit_rules and validate_join_request have the md5 recorded here (the resend's
-- increment and the own-request check this relies on); their triggers trg_enforce_join_request_resubmit_rules and
-- trg_validate_join_request_ins are the ones on main, enabled; no BEFORE INSERT row trigger on the table has a name
-- that sorts after zz_join_request_starts_at_attempt_one (it would fire after this one and could change the count
-- again); row level security is on for the table; and the table's write rules are the four on main (the update and
-- delete paths above depend on them). 983 runs this file (\ir) on main's state, where it applies, and on copies with
-- each of these changed, where it is refused.
--
-- APPLY IT AS ONE TRANSACTION (Lovable's tool and the Management API do; by hand, psql -X -v ON_ERROR_STOP=1
-- --single-transaction), as 20261204100000 does. Then a refusal or a lock timeout leaves nothing behind and the file can
-- be run again. Run outside one transaction, a lock timeout on CREATE TRIGGER leaves the function without its trigger.
-- It does nothing alone, but the guard then refuses ("half applied") and so does the rollback. Drop it by hand
-- (DROP FUNCTION private_sec.join_request_starts_at_attempt_one();) and run the file again as one transaction.
--
-- LOCKS. CREATE TRIGGER takes SHARE ROW EXCLUSIVE on public.join_requests until the commit. Requests sent, decided or
-- withdrawn wait for that long (milliseconds); reads do not wait. lock_timeout is 5 s, so a busy table makes the apply
-- fail instead of queueing every writer behind it. As one transaction that leaves nothing behind; run it again.
--
-- Release order: independent of 20261204110000 and of the open 20261205100000 and 20261205110000 (none pins the
-- others' definitions), and of 20261206100000 (built on another branch; with both applied locally, 983, its 985, 996,
-- 998 and 989 pass). No app change is needed: the app never sends attempt_count.
--
-- Rollback: docs/rollbacks/20261206110000_join_request_starts_at_attempt_one.down.sql (guarded; drops the trigger and
-- the function, and a player's own insert can again set attempt_count).

DO $guard$
DECLARE
  _want CONSTANT text[][] := ARRAY[
    -- not replaced. The resend adds one to the row's count and refuses at 3; this makes the count start at 1.
    ['public.enforce_join_request_resubmit_rules()', 'fdb952aee7902dcfc719ff3728914839'],
    -- not replaced. On insert it refuses a request for another player, so an API-role insert is the player's own.
    ['public.validate_join_request()',               '360371fe6b5b898d64af524f45ca563c']];
  _got text;
BEGIN
  -- A second run is the ledger's to stop; a hand replay over a database that has it stops here, changing nothing.
  IF EXISTS (SELECT 1 FROM pg_trigger t
              WHERE (t.tgrelid = 'public.join_requests'::regclass AND t.tgname = 'zz_join_request_starts_at_attempt_one')
                 OR t.tgfoid = to_regprocedure('private_sec.join_request_starts_at_attempt_one()')) THEN
    RAISE EXCEPTION '20261206110000: already applied (the trigger zz_join_request_starts_at_attempt_one, or a trigger that runs its function, exists); nothing changed';
  END IF;
  -- The function without its trigger: an apply outside one transaction that stopped after the function (see APPLY).
  IF to_regprocedure('private_sec.join_request_starts_at_attempt_one()') IS NOT NULL THEN
    RAISE EXCEPTION '20261206110000: half applied: private_sec.join_request_starts_at_attempt_one() exists without its trigger (an apply outside one transaction that stopped after the function); nothing changed. It does nothing alone: drop it by hand (DROP FUNCTION private_sec.join_request_starts_at_attempt_one();) and run this file again as one transaction.';
  END IF;
  SELECT format_type(a.atttypid, a.atttypmod) || ':' || a.attnotnull::text || ':' || coalesce(pg_get_expr(d.adbin, d.adrelid), '')
    INTO _got
    FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
   WHERE a.attrelid = 'public.join_requests'::regclass AND a.attname = 'attempt_count' AND NOT a.attisdropped;
  IF _got IS DISTINCT FROM 'integer:true:1' THEN
    RAISE EXCEPTION '20261206110000: public.join_requests.attempt_count is not integer NOT NULL DEFAULT 1 (%). A later change needs a person to look first.',
      coalesce(_got, 'missing');
  END IF;
  FOR i IN 1 .. array_length(_want, 1) LOOP
    SELECT md5(pg_get_functiondef(p.oid)) INTO _got FROM pg_proc p WHERE p.oid = to_regprocedure(_want[i][1]);
    IF _got IS DISTINCT FROM _want[i][2] THEN
      RAISE EXCEPTION '20261206110000: % is not the definition this migration was written against (md5 %, expected %). A later change needs a person to look first.',
        _want[i][1], coalesce(_got, 'missing'), _want[i][2];
    END IF;
  END LOOP;
  SELECT string_agg(t.tgname || '=' || md5(pg_get_triggerdef(t.oid)) || '/' || t.tgenabled::text, ', ' ORDER BY t.tgname)
    INTO _got FROM pg_trigger t
   WHERE t.tgrelid = 'public.join_requests'::regclass
     AND t.tgname IN ('trg_enforce_join_request_resubmit_rules', 'trg_validate_join_request_ins');
  IF _got IS DISTINCT FROM 'trg_enforce_join_request_resubmit_rules=67391efe1b24c69bee15fe4723c8da21/O, '
                           'trg_validate_join_request_ins=6f84bd37a5a0478cf589a1de8266e583/O' THEN
    RAISE EXCEPTION '20261206110000: the resend and insert checks on public.join_requests are missing, changed or disabled (%). A later change needs a person to look first.',
      coalesce(_got, 'missing');
  END IF;
  -- BEFORE INSERT row triggers fire in name order (byte order); one named after this one could change the count again.
  SELECT string_agg(t.tgname, ', ' ORDER BY t.tgname) INTO _got FROM pg_trigger t
   WHERE t.tgrelid = 'public.join_requests'::regclass AND NOT t.tgisinternal
     AND (t.tgtype & 7) = 7  -- row, before, insert
     AND t.tgname::text COLLATE "C" > 'zz_join_request_starts_at_attempt_one';
  IF _got IS NOT NULL THEN
    RAISE EXCEPTION '20261206110000: a BEFORE INSERT row trigger on public.join_requests fires after zz_join_request_starts_at_attempt_one (%) and could change the count again. A later change needs a person to look first.',
      _got;
  END IF;
  IF NOT (SELECT c.relrowsecurity FROM pg_class c WHERE c.oid = 'public.join_requests'::regclass) THEN
    RAISE EXCEPTION '20261206110000: row level security is off on public.join_requests. A person needs to look first.';
  END IF;
  -- The four write rules on main: the player's insert, resend and delete, and the host's review.
  SELECT md5(string_agg(p.policyname || ':' || p.cmd || ':' || array_to_string(p.roles, ',') || ':'
                        || coalesce(p.qual, '') || ':' || coalesce(p.with_check, ''), E'\n' ORDER BY p.policyname))
    INTO _got FROM pg_policies p
   WHERE p.schemaname = 'public' AND p.tablename = 'join_requests' AND p.cmd <> 'SELECT';
  IF _got IS DISTINCT FROM '8e7631d0756ca7a7573268e3603cce12' THEN
    RAISE EXCEPTION '20261206110000: the write rules on public.join_requests are not the ones this migration was written against (md5 %, expected 8e7631d0756ca7a7573268e3603cce12). A later change needs a person to look first.',
      coalesce(_got, 'missing');
  END IF;
END
$guard$;

-- ============================================================ the rule
CREATE FUNCTION private_sec.join_request_starts_at_attempt_one()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO ''
AS $$
BEGIN
  -- Only the API roles reach this (the trigger's WHEN): the player's own new request. Its resend budget starts full.
  NEW.attempt_count := 1;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION private_sec.join_request_starts_at_attempt_one() FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON FUNCTION private_sec.join_request_starts_at_attempt_one() IS
  'A player''s own new join request starts at attempt 1, whatever the client sent, so the resend cap (3) cannot be widened. Run by zz_join_request_starts_at_attempt_one for the API roles only (20261206110000).';

SET lock_timeout = '5s';
CREATE TRIGGER zz_join_request_starts_at_attempt_one
  BEFORE INSERT ON public.join_requests
  FOR EACH ROW
  WHEN (CURRENT_USER = ANY (ARRAY['anon'::name, 'authenticated'::name]))
  EXECUTE FUNCTION private_sec.join_request_starts_at_attempt_one();
RESET lock_timeout;
