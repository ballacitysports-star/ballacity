-- ROLLBACK for supabase/migrations/20261207100000_removal_allows_reinvite.sql (a host may invite back an adult they
-- removed from that game: a removal record counts as a relationship in game_invite_player).
-- NOT a migration. It puts back, verbatim, the one definition the migration replaced:
--   - public.game_invite_player(text, uuid, uuid, text) as 20261123100000 created it: a removed adult with no open post
--     and no past game with this host can no longer be invited (INVITE_NOT_AVAILABLE), so after their third ask they
--     have no way back again.
-- Nothing else changes, because the migration changed nothing else (no grant, owner, table, policy, trigger or other
-- function).
--
-- WHAT IT CANNOT UNDO (and does not need to): invitations sent through a removal record while the migration was applied
-- stay as they are. A pending one can still be accepted after the rollback (game_respond_invite does not ask how the
-- player was found), and its accept lifts the removal as before; the host can cancel it. Say so in the release record.
-- The app copes with either version: it maps INVITE_NOT_AVAILABLE as before.
-- It stops, changing nothing, unless game_invite_player is exactly what 20261207100000 created (md5 below), owned by
-- postgres, SECURITY DEFINER with search_path '' and with the same API-role grants (EXECUTE for authenticated and
-- service_role; none for PUBLIC or anon): a later change needs a person to look first (CREATE OR REPLACE would keep a
-- changed owner on this SECURITY DEFINER function). After restoring, it checks the function is exactly what it was
-- before the migration (md5 955ca0a1686c3ce0474bc1777d99918b) with the same owner, settings and grants and, if not,
-- undoes itself.
-- It refuses to run unless the session sets the confirmation first:
--     SET app.confirm_removal_allows_reinvite_rollback = 'yes';
--     (or PGOPTIONS="-c app.confirm_removal_allows_reinvite_rollback=yes")
-- ORDER: run this before docs/rollbacks/20261123100000_regular_invites.down.sql (that one's guard expects
-- game_invite_player as 20261123100000 left it, which this file restores) and before
-- docs/rollbacks/20261202100000_removal_sticks.down.sql (that one refuses while another function's source names
-- game_removals, which the migrated game_invite_player does). It is independent of the rollback of 20261204100000.
-- LEDGER: this file does not touch supabase_migrations.schema_migrations. After a successful rollback, delete the ledger
-- row for 20261207100000 by hand (as the earlier release records do), or the ledger says applied while the definition is
-- the old one, and a later re-apply hits a primary-key conflict.
-- PRODUCTION CHECK: the md5 values here were computed on the local Postgres 16; production runs 17 and
-- pg_get_functiondef text may differ between versions. The guard fails closed (it refuses, changing nothing), but do not
-- find that out in an emergency: after applying the migration, run this read-only query in production and record the
-- result in the release record. It must equal 16d6c569332d023af87d431c55fe1e40/postgres/true/{"search_path=\"\""} and
-- authenticated:EXECUTE,service_role:EXECUTE; if not, the guard values here need a person to look first.
--     SELECT md5(pg_get_functiondef(p.oid)) || '/' || p.proowner::regrole::text || '/' || p.prosecdef::text || '/'
--            || p.proconfig::text FROM pg_proc p WHERE p.oid = 'public.game_invite_player(text,uuid,uuid,text)'::regprocedure;
--     SELECT coalesce(string_agg(coalesce(r.rolname, 'PUBLIC') || ':' || x.privilege_type, ',' ORDER BY coalesce(r.rolname, 'PUBLIC')), '')
--       FROM pg_proc p CROSS JOIN LATERAL aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) x
--       LEFT JOIN pg_roles r ON r.oid = x.grantee
--      WHERE p.oid = 'public.game_invite_player(text,uuid,uuid,text)'::regprocedure
--        AND coalesce(r.rolname, 'PUBLIC') IN ('PUBLIC', 'anon', 'authenticated', 'service_role');
-- Locks: CREATE OR REPLACE FUNCTION takes a brief lock on the function only, until the commit. The wait is limited to
-- 5 s.
BEGIN;
DO $guard$
DECLARE
  _gip CONSTANT regprocedure := to_regprocedure('public.game_invite_player(text,uuid,uuid,text)');
  _got text;
BEGIN
  IF current_setting('app.confirm_removal_allows_reinvite_rollback', true) IS DISTINCT FROM 'yes' THEN
    RAISE EXCEPTION 'Refusing to run: a host could no longer invite back an adult they removed who has no open post and no past game with them, so after the third ask that player would have no way back. Set app.confirm_removal_allows_reinvite_rollback=yes for the session to proceed deliberately.';
  END IF;
  SELECT md5(pg_get_functiondef(p.oid)) INTO _got FROM pg_proc p WHERE p.oid = _gip;
  IF _gip IS NULL OR _got IS DISTINCT FROM '16d6c569332d023af87d431c55fe1e40' THEN
    RAISE EXCEPTION 'Refusing to run: public.game_invite_player(text,uuid,uuid,text) is not the definition 20261207100000 created (md5 %, expected 16d6c569332d023af87d431c55fe1e40). A later change needs a person to look first.', coalesce(_got, 'missing');
  END IF;
  SELECT p.proowner::regrole::text || '/' || p.prosecdef::text || '/' || p.proconfig::text INTO _got FROM pg_proc p WHERE p.oid = _gip;
  IF _got IS DISTINCT FROM 'postgres/true/{"search_path=\"\""}' THEN
    RAISE EXCEPTION 'Refusing to run: public.game_invite_player(text,uuid,uuid,text) has owner/SECURITY DEFINER/settings %, not postgres/true/{"search_path=\"\""}. A later change needs a person to look first.', _got;
  END IF;
  SELECT coalesce(string_agg(coalesce(r.rolname, 'PUBLIC') || ':' || x.privilege_type, ',' ORDER BY coalesce(r.rolname, 'PUBLIC')), '')
    INTO _got
    FROM pg_proc p
    CROSS JOIN LATERAL aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) x
    LEFT JOIN pg_roles r ON r.oid = x.grantee
   WHERE p.oid = _gip AND coalesce(r.rolname, 'PUBLIC') IN ('PUBLIC', 'anon', 'authenticated', 'service_role');
  IF _got IS DISTINCT FROM 'authenticated:EXECUTE,service_role:EXECUTE' THEN
    RAISE EXCEPTION 'Refusing to run: the grants on public.game_invite_player(text,uuid,uuid,text) are not the ones 20261207100000 left (%). A later change needs a person to look first.', _got;
  END IF;
END
$guard$;

SET LOCAL lock_timeout = '5s';

-- 20261123100000_regular_invites.sql:44-143, the definition as it was.
CREATE OR REPLACE FUNCTION public.game_invite_player(
  _game text, _invitee uuid, _availability uuid DEFAULT NULL, _message text DEFAULT NULL)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  _me      uuid := auth.uid();
  _g       record;
  _post    uuid;
  _mode    text;
  _block   text;
  _id      uuid;
  _msg     text := NULLIF(btrim(COALESCE(_message, '')), '');
  _when    text;
  _regular boolean := false;
BEGIN
  IF _me IS NULL THEN RAISE EXCEPTION 'AUTH_REQUIRED' USING ERRCODE = '28000'; END IF;
  SELECT id, host_id, title, date INTO _g FROM public.hosted_games WHERE id = _game FOR NO KEY UPDATE;
  IF _g.id IS NULL OR _g.host_id IS DISTINCT FROM _me THEN
    RAISE EXCEPTION 'NOT_GAME_HOST: only the game''s host can invite players to it.' USING ERRCODE = '42501';
  END IF;
  IF _invitee IS NULL OR _invitee = _me THEN RAISE EXCEPTION 'SELF_INVITE'; END IF;
  IF _msg IS NOT NULL AND length(_msg) > 500 THEN RAISE EXCEPTION 'Message too long (max 500 characters).'; END IF;
  IF NOT private_sec.game_open_for_invites(_game) THEN
    RAISE EXCEPTION 'GAME_NOT_OPEN: this game is not taking players now.';
  END IF;
  IF (SELECT count(*) FROM public.game_participants p WHERE p.game_id = _game)
     >= (SELECT max_players FROM public.hosted_games WHERE id = _game) THEN
    RAISE EXCEPTION 'GAME_FULL: this game has no free places.';
  END IF;
  IF private_sec.is_game_participant(_game, _invitee)
     OR EXISTS (SELECT 1 FROM public.join_requests jr
                 WHERE jr.game_id = _game AND jr.player_id = _invitee AND jr.status = 'approved') THEN
    RAISE EXCEPTION 'ALREADY_IN_GAME: this player already has a place.';
  END IF;

  -- A pending invitation answers a second one (no second notification).
  SELECT id INTO _id FROM public.game_invites WHERE game_id = _game AND invitee_id = _invitee AND status = 'pending';
  IF _id IS NOT NULL THEN RETURN _id; END IF;

  -- The player: one of their open posts the host can see (blocks either way, suspended accounts, minors and unknown ages
  -- under the read policy's rule), their invitation setting, the messaging rules for minors, a guardian's permission for
  -- games, the game's age range. One answer for all of them.
  SELECT a.id INTO _post
    FROM public.player_availabilities a
   WHERE a.user_id = _invitee
     AND (_availability IS NULL OR a.id = _availability)
     AND a.status = 'open' AND a.hidden_at IS NULL
     AND COALESCE(private_sec.availability_expires_at(a.time_slots, a.timezone, a.starts_on, a.ends_on, a.last_confirmed_at) > now(), true)
     AND private_sec.availability_post_visible(a.user_id)
   ORDER BY (a.id = _availability) DESC NULLS LAST, a.created_at DESC
   LIMIT 1;
  -- No open post: a regular (WP 3.2a) may still be invited: an adult who held a place in one of this host's games in the last
  -- 90 days, no block either way, not suspended, and who has not turned "hosts I've played with can invite me" off.
  IF _post IS NULL AND _availability IS NULL THEN
    _regular := private_sec.regular_invitable(_me, _invitee);
  END IF;
  _mode := COALESCE(public.privacy_text(_invitee, 'allow_invites'), 'everyone');
  _block := public.minor_messaging_block(_me, _invitee);
  IF _block LIKE '%:self' THEN
    RAISE EXCEPTION 'MINOR_MESSAGING_BLOCKED:%', _block USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF (_post IS NULL AND NOT _regular)
     OR _mode = 'nobody'
     OR (_mode = 'shared' AND NOT public.shares_game_or_chat(_me, _invitee))
     OR _block IS NOT NULL
     OR (private_sec.is_minor(_invitee) AND NOT private_sec.child_game_participation_allowed(_invitee))
     OR NOT COALESCE(private_sec.game_age_fits(_game, _invitee), false) THEN
    RAISE EXCEPTION 'INVITE_NOT_AVAILABLE: this player can''t be invited to this game.' USING ERRCODE = 'insufficient_privilege';
  END IF;

  IF EXISTS (SELECT 1 FROM public.game_invites
              WHERE game_id = _game AND invitee_id = _invitee AND status = 'declined'
                AND responded_at > now() - interval '7 days') THEN
    RAISE EXCEPTION 'INVITE_DECLINED_RECENTLY: this player declined an invitation to this game in the last 7 days.';
  END IF;
  IF (SELECT count(*) FROM public.game_invites WHERE game_id = _game AND status = 'pending') >= 50 THEN
    RAISE EXCEPTION 'INVITE_LIMIT: a game can have at most 50 invitations waiting for an answer.';
  END IF;
  IF (SELECT count(*) FROM public.game_invites WHERE host_id = _me AND created_at > now() - interval '1 day') >= 100 THEN
    RAISE EXCEPTION 'INVITE_LIMIT: at most 100 invitations a day.';
  END IF;

  INSERT INTO public.game_invites (game_id, host_id, invitee_id, availability_id, message)
  VALUES (_game, _me, _invitee, _post, _msg)
  RETURNING id INTO _id;

  _when := private_sec.game_invite_when(_game);
  INSERT INTO public.notifications (user_id, type, title, body, link)
  VALUES (_invitee, 'game_invite', left('You''re invited to ' || _g.title, 200), _when,
          '/games/' || _game || '?invite=1&from=' || _me || '&inv=' || _id
            || '&exp=' || floor(extract(epoch FROM _g.date) * 1000)::bigint);
  IF private_sec.is_minor(_invitee) THEN
    PERFORM public.notify_guardians(_invitee, 'game_invite', 'Game invitation for your player',
                                    left(_g.title || ' · ' || COALESCE(_when, ''), 300), '/parent');
  END IF;
  RETURN _id;
END $$;

DO $check$
DECLARE
  _gip CONSTANT regprocedure := 'public.game_invite_player(text,uuid,uuid,text)'::regprocedure;
  _got text;
BEGIN
  SELECT md5(pg_get_functiondef(_gip)) INTO _got;
  IF _got IS DISTINCT FROM '955ca0a1686c3ce0474bc1777d99918b' THEN
    RAISE EXCEPTION 'Rolled back nothing: the restored public.game_invite_player(text,uuid,uuid,text) has md5 %, not the 20261123100000 definition 955ca0a1686c3ce0474bc1777d99918b.', _got;
  END IF;
  SELECT p.proowner::regrole::text || '/' || p.prosecdef::text || '/' || p.proconfig::text INTO _got FROM pg_proc p WHERE p.oid = _gip;
  IF _got IS DISTINCT FROM 'postgres/true/{"search_path=\"\""}' THEN
    RAISE EXCEPTION 'Rolled back nothing: the restored game_invite_player has owner/SECURITY DEFINER/settings %, not postgres/true/{"search_path=\"\""}.', _got;
  END IF;
  SELECT coalesce(string_agg(coalesce(r.rolname, 'PUBLIC') || ':' || x.privilege_type, ',' ORDER BY coalesce(r.rolname, 'PUBLIC')), '')
    INTO _got
    FROM pg_proc p
    CROSS JOIN LATERAL aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) x
    LEFT JOIN pg_roles r ON r.oid = x.grantee
   WHERE p.oid = _gip AND coalesce(r.rolname, 'PUBLIC') IN ('PUBLIC', 'anon', 'authenticated', 'service_role');
  IF _got IS DISTINCT FROM 'authenticated:EXECUTE,service_role:EXECUTE' THEN
    RAISE EXCEPTION 'Rolled back nothing: the restored game_invite_player''s grants are %, not authenticated:EXECUTE,service_role:EXECUTE.', _got;
  END IF;
END
$check$;
COMMIT;
