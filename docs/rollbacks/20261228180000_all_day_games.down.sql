-- ROLLBACK for supabase/migrations/20261228180000_all_day_games.sql (an all-day game takes players until its last day is over).
-- NOT a migration. It puts back the ten functions that migration restated, each as the migration named above it left it, and
-- drops the two helpers private_sec.game_ends_at and private_sec.game_takes_players_until. No stored row changes.
-- Afterwards the database again closes an all-day game to requests, invitations and the waitlist when its day begins, and one
-- switched to all day to everybody at its old end; the notice of an invitation says 12:00 AM; and requests to a game with no
-- status are not checked against its start, its cutoff or a host who closed joining.
-- ORDER: publish the app from before this change first. The app that goes with the migration offers a request on the day,
-- which this makes the database refuse. Run it before the rollback of any earlier migration that restated one of the ten.
-- It stops, changing nothing, unless the twelve functions are as 20261228180000 left them and no other function uses the two
-- it drops (a later change needs a person to look first), and refuses to run unless the session sets the confirmation first:
--     SET app.confirm_all_day_games_rollback = 'yes';
-- LEDGER: after running this, delete the row for 20261228180000 from supabase_migrations.schema_migrations by hand.
-- PRODUCTION CHECK: the md5 values were computed on the local Postgres 16, production runs 17. If the text of a definition
-- differs there, this file refuses and changes nothing. After applying the migration, check that this read-only query lists
-- the values in the guard below:
--     SELECT p.oid::regprocedure, md5(pg_get_functiondef(p.oid)) FROM pg_proc p
--      WHERE p.pronamespace IN ('public'::regnamespace, 'private_sec'::regnamespace)
--        AND p.proname IN ('game_ends_at', 'game_takes_players_until', 'enforce_game_join_gate', 'payment_claim_block', 'validate_join_request', 'notify_waitlist_on_spot_open', 'game_open_for_invites', 'game_invite_when', 'game_invite_player', 'release_expired_payment_holds', 'guardian_children_overview', 'guardian_cancel_child_game');
-- Locks: only the functions are locked, briefly, until the commit. The wait is limited to 5 s.
BEGIN;
SET LOCAL lock_timeout = '5s';
DO $guard$
DECLARE
  _want CONSTANT text[][] := ARRAY[
    ['private_sec.game_ends_at(timestamptz,timestamptz,text,boolean,text)',             '320a93a4aef2a2aa66c024651bb586bc'],
    ['private_sec.game_takes_players_until(timestamptz,timestamptz,text,boolean,text)', '814c0ab079d821fcab1cb3d1c9a051f7'],
    ['public.enforce_game_join_gate()',                                                 '495d17812f0f8b335cf0a92f71c0cea6'],
    ['private_sec.payment_claim_block(text,uuid)',                                      '1cb8e95a52b259e154fd477ffc360e45'],
    ['public.validate_join_request()',                                                  '67b88ec3feb6f20f52cf561e0922082d'],
    ['public.notify_waitlist_on_spot_open()',                                           'f6d2958b902b758b6e2f18350d489e3f'],
    ['private_sec.game_open_for_invites(text)',                                         'b4f13e1d20db96daee1aebc9503e19b4'],
    ['private_sec.game_invite_when(text)',                                              'cfe5684b553743405444c3a109bf47cc'],
    ['public.game_invite_player(text,uuid,uuid,text)',                                  '1a42a3dfdd0634b233ff4040af877b30'],
    ['public.release_expired_payment_holds(text)',                                      'c6453f01078111fd3692584d780b598b'],
    ['public.guardian_children_overview()',                                             'd51a520bd1de49e79f9e78480e340ac7'],
    ['public.guardian_cancel_child_game(uuid,text)',                                    '37fccab36e9b6354913b688fb6b6e9c9']];
  _got text;
BEGIN
  IF current_setting('app.confirm_all_day_games_rollback', true) IS DISTINCT FROM 'yes' THEN
    RAISE EXCEPTION 'Refusing to run: an all-day game would again take nobody new once its day begins. Set app.confirm_all_day_games_rollback=yes for the session to proceed deliberately.';
  END IF;
  FOR i IN 1 .. array_length(_want, 1) LOOP
    SELECT md5(pg_get_functiondef(p.oid)) INTO _got FROM pg_proc p WHERE p.oid = to_regprocedure(_want[i][1]);
    IF _got IS DISTINCT FROM _want[i][2] THEN
      RAISE EXCEPTION 'Refusing to run: % is not the definition 20261228180000 created (md5 %). A later change needs a person to look first.',
        _want[i][1], coalesce(_got, 'missing');
    END IF;
  END LOOP;
  SELECT string_agg(p.oid::regprocedure::text, ', ') INTO _got FROM pg_proc p
   WHERE p.prosrc ~ '\m(game_ends_at|game_takes_players_until)\M'
     AND p.oid <> ALL (ARRAY(SELECT to_regprocedure(_want[s.n][1]) FROM generate_subscripts(_want, 1) AS s(n)));
  IF _got IS NOT NULL THEN
    RAISE EXCEPTION 'Refusing to run: % uses a function this drops. A later change needs a person to look first.', _got;
  END IF;
END
$guard$;

-- As 20261202100000 left it.
CREATE OR REPLACE FUNCTION public.enforce_game_join_gate()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  g record;
  _count int;
  _is_host boolean;
  _self boolean;
  _approved boolean;
  _requires_approval boolean;
  _fee numeric;
  _ends timestamptz;
BEGIN
  -- Lock the game while its roster is checked, so two joins for the last spot
  -- queue up instead of both counting an empty seat. NO KEY UPDATE does not
  -- conflict with the key-share lock the roster row's foreign key takes, so it
  -- cannot deadlock against other writes that reference the game.
  SELECT id, host_id, status, cancelled_at, completed_at, joins_closed,
         signup_cutoff_min, max_players, date, ends_at, duration, price
    INTO g
  FROM public.hosted_games WHERE id = NEW.game_id
  FOR NO KEY UPDATE;

  IF NOT FOUND THEN
    RETURN NEW;
  END IF;

  _is_host := (g.host_id = auth.uid()) OR (g.host_id = NEW.user_id);
  _self := auth.uid() IS NOT NULL AND auth.uid() = NEW.user_id;

  IF g.cancelled_at IS NOT NULL OR g.status = 'cancelled' THEN
    RAISE EXCEPTION 'GAME_CANCELLED: this game was cancelled by the host.'
      USING ERRCODE = 'P0001';
  END IF;

  IF g.completed_at IS NOT NULL OR g.status = 'completed' THEN
    RAISE EXCEPTION 'GAME_COMPLETED: this game has already ended.'
      USING ERRCODE = 'P0001';
  END IF;

  -- Host roster management bypasses the soft gates below.
  IF _is_host OR public.is_moderator(auth.uid()) THEN
    RETURN NEW;
  END IF;

  -- Over by the clock, whether or not anyone marked it completed.
  IF _self THEN
    _ends := CASE
      WHEN g.ends_at IS NOT NULL AND g.ends_at > g.date THEN g.ends_at
      ELSE g.date + make_interval(mins => public.game_duration_minutes(g.duration))
    END;
    IF now() >= _ends THEN
      RAISE EXCEPTION 'GAME_COMPLETED: this game has already ended.'
        USING ERRCODE = 'P0001';
    END IF;
  END IF;

  SELECT EXISTS (
    SELECT 1 FROM public.join_requests jr
     WHERE jr.game_id = NEW.game_id
       AND jr.player_id = NEW.user_id
       AND jr.status = 'approved'
  ) INTO _approved;

  -- Closing joining, or the signup cutoff, stops new players. A player the host
  -- has already approved keeps their place in line to pay and be rostered.
  IF NOT _approved THEN
    IF g.joins_closed THEN
      RAISE EXCEPTION 'GAME_JOINS_CLOSED: the host has closed joining for this game.'
        USING ERRCODE = 'P0001';
    END IF;

    IF COALESCE(g.signup_cutoff_min, 0) > 0
       AND now() >= g.date - make_interval(mins => g.signup_cutoff_min) THEN
      RAISE EXCEPTION 'GAME_SIGNUP_CLOSED: signups closed before start time.'
        USING ERRCODE = 'P0001';
    END IF;
  END IF;

  -- What the join screen requires of a player joining for themselves. With no
  -- settings row the screen treats the game as request-to-join, so this does.
  IF _self THEN
    SELECT s.requires_approval, s.entry_fee
      INTO _requires_approval, _fee
    FROM public.game_payment_settings s
    WHERE s.game_id = NEW.game_id
      AND s.host_id = private_sec.game_payee(s.game_id)
    ORDER BY s.created_at DESC
    LIMIT 1;
    IF NOT FOUND THEN
      _requires_approval := true;
      _fee := g.price;
    END IF;

    IF COALESCE(_requires_approval, true) AND NOT _approved THEN
      RAISE EXCEPTION 'GAME_APPROVAL_REQUIRED: the host has to approve your request to join first.'
        USING ERRCODE = 'P0001';
    END IF;

    IF COALESCE(_fee, 0) > 0 AND NOT EXISTS (
      SELECT 1 FROM public.payment_submissions ps
       WHERE ps.game_id = NEW.game_id
         AND ps.player_id = NEW.user_id
         AND ps.status = 'verified'
    ) THEN
      RAISE EXCEPTION 'GAME_PAYMENT_REQUIRED: the entry fee has to be confirmed by the host first.'
        USING ERRCODE = 'P0001';
    END IF;
  END IF;

  -- A player the host removed from this game (public.game_removals, written by host_remove_player; 20261202100000) is
  -- refused until the host lets them back: an approved request for the game (an accepted invitation, or the host's
  -- approval) deletes the record. Asked for the player's own join and for a write with no signed-in user (the server's
  -- place after a payment), as enforce_host_block scopes its check: anyone else's insert for that player is refused by
  -- the roster's row-level rule after this trigger, so it cannot tell whether the player was removed. The host's and
  -- a moderator's own writes returned above.
  IF (auth.uid() IS NULL OR _self)
     AND EXISTS (SELECT 1 FROM public.game_removals rm WHERE rm.game_id = NEW.game_id AND rm.user_id = NEW.user_id) THEN
    RAISE EXCEPTION 'REMOVED_BY_HOST: the host removed you from this game.'
      USING ERRCODE = 'P0001';
  END IF;

  SELECT COUNT(*) INTO _count FROM public.game_participants WHERE game_id = NEW.game_id;
  IF _count >= GREATEST(g.max_players, 1) THEN
    RAISE EXCEPTION 'GAME_FULL: the roster is full.'
      USING ERRCODE = 'P0001';
  END IF;

  RETURN NEW;
END;
$function$;

-- As 20261202100000 left it.
CREATE OR REPLACE FUNCTION private_sec.payment_claim_block(_game_id text, _player uuid)
 RETURNS text
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  g record;
  _approved boolean;
  _age int;
  _ends timestamptz;
BEGIN
  SELECT id, host_id, status, cancelled_at, completed_at, joins_closed, signup_cutoff_min, max_players, date, ends_at,
         duration, min_age, max_age
    INTO g
    FROM public.hosted_games WHERE id = _game_id;
  -- No such game: nothing to say here (the caller, or the row's foreign key, answers that).
  IF NOT FOUND OR _player IS NULL THEN
    RETURN NULL;
  END IF;

  -- The join gate refuses any roster place in a cancelled or completed game, the server's included.
  IF g.cancelled_at IS NOT NULL OR g.status = 'cancelled' THEN
    RETURN 'GAME_CANCELLED';
  END IF;
  IF g.completed_at IS NOT NULL OR g.status = 'completed' THEN
    RETURN 'GAME_COMPLETED';
  END IF;
  -- enforce_child_game_participation: the paid place could not be given.
  IF NOT public.child_game_participation_allowed(_player) THEN
    RETURN 'GAME_PARTICIPATION_BLOCKED';
  END IF;
  -- enforce_host_block (one direction: the host blocked the player).
  IF EXISTS (SELECT 1 FROM public.user_blocks b WHERE b.blocker_id = g.host_id AND b.blocked_id = _player) THEN
    RETURN 'BLOCKED_BY_HOST';
  END IF;

  -- The rest decide whether the paid place can be given. A player already on the roster keeps it.
  IF public.is_game_participant(_game_id, _player) THEN
    RETURN NULL;
  END IF;
  -- The join gate: a player the host removed from this game, until the host lets them back (20261202100000).
  IF EXISTS (SELECT 1 FROM public.game_removals rm WHERE rm.game_id = _game_id AND rm.user_id = _player) THEN
    RETURN 'REMOVED_BY_HOST';
  END IF;
  _approved := EXISTS (SELECT 1 FROM public.join_requests jr
                        WHERE jr.game_id = _game_id AND jr.player_id = _player AND jr.status = 'approved');
  -- enforce_game_age_requirement: an age range needs a known age inside it, or the host's approval.
  IF (g.min_age IS NOT NULL OR g.max_age IS NOT NULL) AND NOT _approved THEN
    SELECT date_part('year', age(pb.birthday))::int INTO _age
      FROM public.profile_birthdays pb WHERE pb.user_id = _player AND pb.birthday IS NOT NULL;
    IF _age IS NULL OR (g.min_age IS NOT NULL AND _age < g.min_age) OR (g.max_age IS NOT NULL AND _age > g.max_age) THEN
      RETURN 'AGE_REQUIREMENT_NOT_MET';
    END IF;
  END IF;
  -- The join gate's own check for a player joining themselves: over by the clock.
  _ends := CASE
             WHEN g.ends_at IS NOT NULL AND g.ends_at > g.date THEN g.ends_at
             ELSE g.date + make_interval(mins => public.game_duration_minutes(g.duration))
           END;
  IF now() >= _ends THEN
    RETURN 'GAME_COMPLETED';
  END IF;
  -- The join gate: closed joining or the signup cutoff stops a player the host has not approved.
  IF NOT _approved AND (g.joins_closed OR (COALESCE(g.signup_cutoff_min, 0) > 0
                                           AND now() >= g.date - make_interval(mins => g.signup_cutoff_min))) THEN
    RETURN 'GAME_JOINS_CLOSED';
  END IF;
  -- The join gate: a free seat.
  IF (SELECT count(*) FROM public.game_participants gp WHERE gp.game_id = _game_id) >= GREATEST(g.max_players, 1) THEN
    RETURN 'GAME_FULL';
  END IF;

  RETURN NULL;
END
$function$;

-- As 20261103140000 left it.
CREATE OR REPLACE FUNCTION public.validate_join_request()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  _expected_host uuid;
  _g record;
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.status := 'pending';
    NEW.reviewer_notes := NULL;
    NEW.reviewed_at := NULL;

    IF auth.uid() IS NULL THEN
      RAISE EXCEPTION 'Must be signed in to request to join.' USING ERRCODE = '28000';
    END IF;
    IF NEW.player_id <> auth.uid() THEN
      RAISE EXCEPTION 'Cannot create a join request for another player.' USING ERRCODE = '42501';
    END IF;
    IF NEW.player_id = NEW.host_id THEN
      RAISE EXCEPTION 'Hosts cannot request to join their own game.';
    END IF;

    SELECT host_id INTO _expected_host
    FROM public.hosted_games
    WHERE id = NEW.game_id;
    IF _expected_host IS NOT NULL AND _expected_host <> NEW.host_id THEN
      RAISE EXCEPTION 'host_id does not match the game host.' USING ERRCODE = '42501';
    END IF;

    -- Signup window enforcement (only for real hosted games).
    SELECT date, status, joins_closed, signup_cutoff_min
      INTO _g
      FROM public.hosted_games
     WHERE id = NEW.game_id
     LIMIT 1;
    IF _g IS NOT NULL THEN
      IF _g.status = 'completed' THEN
        RAISE EXCEPTION 'This game has ended.';
      END IF;
      IF _g.status = 'in_progress' OR now() >= _g.date THEN
        RAISE EXCEPTION 'This game has already started.';
      END IF;
      IF _g.joins_closed THEN
        RAISE EXCEPTION 'The host has closed joining for this game.';
      END IF;
      IF coalesce(_g.signup_cutoff_min, 0) > 0
         AND now() >= _g.date - make_interval(mins => _g.signup_cutoff_min) THEN
        RAISE EXCEPTION 'Signups are closed for this game.';
      END IF;
    END IF;

    IF NEW.message IS NOT NULL AND length(NEW.message) > 500 THEN
      RAISE EXCEPTION 'Message too long (max 500 characters).';
    END IF;

    IF NEW.idempotency_key IS NULL OR length(NEW.idempotency_key) = 0 THEN
      RAISE EXCEPTION 'idempotency_key is required.';
    END IF;
    IF length(NEW.idempotency_key) > 200 THEN
      RAISE EXCEPTION 'idempotency_key too long (max 200 characters).';
    END IF;
  ELSIF TG_OP = 'UPDATE' THEN
    IF NEW.player_id <> OLD.player_id
       OR NEW.host_id   <> OLD.host_id
       OR NEW.game_id   <> OLD.game_id
       OR NEW.idempotency_key <> OLD.idempotency_key THEN
      RAISE EXCEPTION 'player_id, host_id, game_id, and idempotency_key are immutable.' USING ERRCODE = '42501';
    END IF;
    IF NEW.status NOT IN ('pending','approved','rejected') THEN
      RAISE EXCEPTION 'Invalid status: %', NEW.status;
    END IF;
    IF NEW.reviewer_notes IS NOT NULL AND length(NEW.reviewer_notes) > 1000 THEN
      RAISE EXCEPTION 'Reviewer notes too long (max 1000 characters).';
    END IF;
  END IF;
  RETURN NEW;
END;
$function$;

-- As 20261202100000 left it.
CREATE OR REPLACE FUNCTION public.notify_waitlist_on_spot_open()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  g record;
  _taken int;
  _next uuid;
BEGIN
  -- An unpaid spot hold being released tells the waitlist itself.
  IF COALESCE(current_setting('ballacity.system_release', true), '') = 'on' THEN
    RETURN OLD;
  END IF;

  SELECT id, title, date, max_players, joins_closed, signup_cutoff_min,
         cancelled_at, completed_at, status
    INTO g
  FROM public.hosted_games WHERE id = OLD.game_id;

  -- The game itself is going away, or is not taking players any more.
  IF NOT FOUND THEN RETURN OLD; END IF;
  IF g.cancelled_at IS NOT NULL OR g.completed_at IS NOT NULL
     OR COALESCE(g.status, '') IN ('cancelled', 'completed') THEN
    RETURN OLD;
  END IF;
  IF g.joins_closed OR now() >= g.date THEN RETURN OLD; END IF;
  IF COALESCE(g.signup_cutoff_min, 0) > 0
     AND now() >= g.date - make_interval(mins => g.signup_cutoff_min) THEN
    RETURN OLD;
  END IF;

  SELECT COUNT(*) INTO _taken FROM public.game_participants WHERE game_id = OLD.game_id;
  IF _taken >= GREATEST(g.max_players, 1) THEN RETURN OLD; END IF;

  SELECT w.user_id INTO _next
    FROM public.game_position_waitlist w
   WHERE w.game_id = OLD.game_id
     AND w.status = 'waiting'
     AND w.user_id <> OLD.user_id
     AND NOT EXISTS (SELECT 1 FROM public.game_removals rm WHERE rm.game_id = w.game_id AND rm.user_id = w.user_id)
     AND NOT EXISTS (SELECT 1 FROM public.game_participants gp
                      WHERE gp.game_id = w.game_id AND gp.user_id = w.user_id)
     AND NOT EXISTS (SELECT 1 FROM public.notifications n
                      WHERE n.user_id = w.user_id
                        AND n.type = 'waitlist_spot_open'
                        AND n.link = '/games/' || OLD.game_id
                        AND n.created_at > now() - interval '30 minutes')
   ORDER BY (w.position IS NOT DISTINCT FROM OLD.position) DESC, w.created_at ASC
   LIMIT 1;
  IF _next IS NULL THEN RETURN OLD; END IF;

  INSERT INTO public.notifications (user_id, type, title, body, link)
  VALUES (
    _next,
    'waitlist_spot_open',
    left('A spot opened up · ' || g.title, 200),
    'You''re next on the waitlist. Grab it before someone else does.',
    '/games/' || OLD.game_id
  );
  RETURN OLD;
END;
$function$;

-- As 20261119100000 left it.
CREATE OR REPLACE FUNCTION private_sec.game_open_for_invites(_game text)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO '' AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.hosted_games g
     WHERE g.id = _game
       AND g.cancelled_at IS NULL AND g.completed_at IS NULL
       AND COALESCE(g.status, '') NOT IN ('completed', 'in_progress', 'cancelled')
       AND g.hidden_at IS NULL AND g.moderator_hidden_at IS NULL AND g.org_hidden_at IS NULL
       AND NOT g.joins_closed
       AND now() < g.date
       AND (COALESCE(g.signup_cutoff_min, 0) <= 0 OR now() < g.date - make_interval(mins => g.signup_cutoff_min))
  )
$$;

-- As 20261119100000 left it.
CREATE OR REPLACE FUNCTION private_sec.game_invite_when(_game text)
RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO '' AS $$
  SELECT g.sport || ' · ' || to_char(g.date AT TIME ZONE private_sec.safe_timezone(g.timezone), 'Dy, Mon FMDD "at" FMHH12:MI AM')
    FROM public.hosted_games g WHERE g.id = _game
$$;

-- As 20261207100000 left it.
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
  -- Not a regular either: an adult this host removed from this game (public.game_removals; 20261207100000) may still be
  -- invited back, so a removed player whose third ask was refused has a way back. Only host_remove_player writes a record
  -- and only the game's host gets this far, so the record is this host's. Not after an invitation-only removal: with an
  -- invitation to this game sent by the time of the removal (created_at at or before removed_at), none accepted, and no
  -- request for it, the record may come from the removal cancelling that invitation alone, so it opens no way in. A
  -- later invitation (this way back's own, declined or cancelled) does not change that. An accepted one counts on its
  -- own because the player may delete the request its accept wrote. The regular rule's adult cohort, no block either way
  -- and not suspended; minors keep the post-based path and its guardian rules.
  IF _post IS NULL AND _availability IS NULL AND NOT _regular THEN
    _regular := EXISTS (SELECT 1 FROM public.game_removals rm
                         WHERE rm.game_id = _game AND rm.user_id = _invitee
                           AND (EXISTS (SELECT 1 FROM public.join_requests jr
                                         WHERE jr.game_id = _game AND jr.player_id = _invitee)
                                OR NOT EXISTS (SELECT 1 FROM public.game_invites gi
                                                WHERE gi.game_id = _game AND gi.invitee_id = _invitee
                                                  AND gi.created_at <= rm.removed_at)
                                OR EXISTS (SELECT 1 FROM public.game_invites gi
                                            WHERE gi.game_id = _game AND gi.invitee_id = _invitee
                                              AND gi.status = 'accepted')))
                AND public.age_cohort_of(_invitee) IS NOT DISTINCT FROM 'adult'
                AND NOT private_sec.blocks_exist_between(_me, _invitee)
                AND NOT EXISTS (SELECT 1 FROM public.profiles pr
                                 WHERE pr.id = _invitee
                                   AND (pr.suspended_at IS NOT NULL OR pr.moderation_state IN ('suspended', 'banned')));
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

-- As 20261202100000 left it.
CREATE OR REPLACE FUNCTION public.release_expired_payment_holds(_game_id text DEFAULT NULL::text)
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  r record;
  _next uuid;
  _offered uuid[] := '{}';
  _released integer := 0;
BEGIN
  IF _game_id IS NULL AND auth.uid() IS NOT NULL THEN
    RAISE EXCEPTION 'A game id is required.' USING ERRCODE = '42501';
  END IF;

  PERFORM set_config('ballacity.system_release', 'on', true);

  FOR r IN
    SELECT jr.id, jr.game_id, jr.player_id, jr.host_id, g.title
      FROM public.join_requests jr
      JOIN public.game_payment_settings s ON s.game_id = jr.game_id
                                         AND s.host_id = private_sec.game_payee(s.game_id)
      JOIN public.hosted_games g ON g.id = jr.game_id
     WHERE jr.status = 'approved'
       AND (_game_id IS NULL OR jr.game_id = _game_id)
       AND jr.reviewed_at IS NOT NULL
       AND s.entry_fee > 0
       AND s.payment_hold_minutes IS NOT NULL
       AND jr.reviewed_at + make_interval(mins => s.payment_hold_minutes) <= now()
       AND now() < g.date
       AND g.cancelled_at IS NULL
       AND g.completed_at IS NULL
       AND COALESCE(g.status, '') NOT IN ('cancelled', 'completed', 'in_progress')
       AND NOT EXISTS (
         SELECT 1 FROM public.payment_submissions ps
          WHERE ps.game_id = jr.game_id
            AND ps.player_id = jr.player_id
            AND ps.status IN ('pending', 'verified')
       )
     FOR UPDATE OF jr SKIP LOCKED
  LOOP
    UPDATE public.join_requests
       SET status = 'rejected',
           reviewer_notes = 'Payment window expired — your spot was released.',
           reviewed_at = now()
     WHERE id = r.id
       AND status = 'approved';
    IF NOT FOUND THEN
      CONTINUE;
    END IF;

    DELETE FROM public.game_participants
     WHERE game_id = r.game_id
       AND user_id = r.player_id;

    INSERT INTO public.notifications (user_id, type, title, body, link)
    VALUES (
      r.player_id,
      'payment_hold_expired',
      left('Spot released · ' || r.title, 200),
      'Your payment window ran out, so your spot was released. You can request a spot again if any are open.',
      '/games/' || r.game_id
    );

    INSERT INTO public.notifications (user_id, type, title, body, link)
    VALUES (
      r.host_id,
      'payment_hold_expired',
      left('Unpaid spot released · ' || r.title, 200),
      'A player didn''t pay within the hold window, so their spot is open again.',
      '/games/' || r.game_id
    );

    _next := NULL;
    SELECT w.user_id INTO _next
      FROM public.game_position_waitlist w
     WHERE w.game_id = r.game_id
       AND w.status = 'waiting'
       AND w.user_id <> r.player_id
       AND NOT EXISTS (SELECT 1 FROM public.game_removals rm WHERE rm.game_id = w.game_id AND rm.user_id = w.user_id)
       AND NOT (w.user_id = ANY (_offered))
     ORDER BY w.created_at ASC
     LIMIT 1;
    IF _next IS NOT NULL THEN
      _offered := _offered || _next;
      INSERT INTO public.notifications (user_id, type, title, body, link)
      VALUES (
        _next,
        'waitlist_spot_open',
        left('A spot opened up · ' || r.title, 200),
        'You''re next on the waitlist. Grab it before someone else does.',
        '/games/' || r.game_id
      );
    END IF;

    _released := _released + 1;
  END LOOP;

  RETURN _released;
END;
$function$;

-- As 20261125200000 left it.
CREATE OR REPLACE FUNCTION public.guardian_children_overview()
 RETURNS TABLE(child_user_id uuid, display_name text, username text, avatar_url text, age_cohort text, age_review_required boolean, consent_status text, consent_method text, consent_requested_at timestamp with time zone, consent_approved_at timestamp with time zone, consent_revoked_at timestamp with time zone, consent_reverify_at timestamp with time zone, consent_parent_email text, relationship text, linked_at timestamp with time zone, upcoming_games integer, next_game_title text, next_game_at timestamp with time zone, team_count integer)
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  WITH kids AS (
    SELECT gl.child_user_id, gl.relationship, gl.created_at AS linked_at
    FROM public.guardian_links gl
    WHERE gl.parent_user_id = auth.uid()
      AND private_sec.guardian_link_in_force(gl.child_user_id, gl.status)
  ),
  games AS (
    SELECT gp.user_id,
           count(*)::int AS upcoming_games,
           (array_agg(hg.title ORDER BY hg.date))[1] AS next_game_title,
           min(hg.date) AS next_game_at
    FROM public.game_participants gp
    JOIN public.hosted_games hg ON hg.id = gp.game_id
    WHERE gp.user_id IN (SELECT child_user_id FROM kids)
      AND hg.date >= now()
      AND coalesce(hg.status, 'scheduled') NOT IN ('cancelled', 'completed')
    GROUP BY gp.user_id
  ),
  teams AS (
    SELECT tm.user_id, count(*)::int AS team_count
    FROM public.team_members tm
    WHERE tm.user_id IN (SELECT child_user_id FROM kids)
    GROUP BY tm.user_id
  )
  SELECT
    k.child_user_id,
    coalesce(p.display_name, 'Child account'),
    p.username,
    p.avatar_url,
    coalesce(p.age_cohort, 'unknown'),
    coalesce(p.age_review_required, false),
    pc.status,
    pc.method,
    pc.requested_at,
    pc.approved_at,
    pc.revoked_at,
    pc.reverify_at,
    pc.parent_email,
    k.relationship,
    k.linked_at,
    coalesce(g.upcoming_games, 0),
    g.next_game_title,
    g.next_game_at,
    coalesce(t.team_count, 0)
  FROM kids k
  LEFT JOIN public.profiles p ON p.id = k.child_user_id
  LEFT JOIN public.parental_consents pc ON pc.child_user_id = k.child_user_id
  LEFT JOIN games g ON g.user_id = k.child_user_id
  LEFT JOIN teams t ON t.user_id = k.child_user_id
  ORDER BY coalesce(p.display_name, 'Child account');
$function$;

-- As 20261130110000 left it.
CREATE OR REPLACE FUNCTION public.guardian_cancel_child_game(_child uuid, _game text)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  g record;
  _had_spot boolean;
  _had_request boolean;
  _was_late boolean;
  _who text;
BEGIN
  IF auth.uid() IS NULL OR NOT public.is_guardian_of(auth.uid(), _child) THEN
    RAISE EXCEPTION 'You can only cancel for a child linked to your account.' USING ERRCODE = '42501';
  END IF;

  SELECT id, title, date, host_id, cancelled_at, completed_at INTO g
    FROM public.hosted_games WHERE id = _game;
  IF g.id IS NULL THEN RAISE EXCEPTION 'Game not found.' USING ERRCODE = 'P0001'; END IF;
  IF g.cancelled_at IS NOT NULL OR g.completed_at IS NOT NULL THEN
    RAISE EXCEPTION 'This game is no longer on.' USING ERRCODE = 'P0001';
  END IF;
  IF now() >= g.date THEN
    RAISE EXCEPTION 'This game has already started.' USING ERRCODE = 'P0001';
  END IF;

  _had_spot := EXISTS (SELECT 1 FROM public.game_participants WHERE game_id = _game AND user_id = _child)
            OR EXISTS (SELECT 1 FROM public.join_requests WHERE game_id = _game AND player_id = _child AND status = 'approved');
  _had_request := EXISTS (SELECT 1 FROM public.join_requests WHERE game_id = _game AND player_id = _child);
  IF NOT _had_spot AND NOT _had_request THEN RETURN 'nothing'; END IF;

  DELETE FROM public.payment_submissions
   WHERE game_id = _game AND player_id = _child AND status = 'pending';
  DELETE FROM public.join_requests WHERE game_id = _game AND player_id = _child AND status <> 'rejected';
  UPDATE public.join_requests SET guardian_approved_at = NULL, guardian_approved_by = NULL
   WHERE game_id = _game AND player_id = _child AND status = 'rejected'
     AND (guardian_approved_at IS NOT NULL OR guardian_approved_by IS NOT NULL);
  DELETE FROM public.game_participants WHERE game_id = _game AND user_id = _child;

  IF _had_spot AND g.host_id IS NOT NULL AND g.host_id <> _child THEN
    _was_late := EXISTS (
      SELECT 1 FROM public.late_cancellations
       WHERE user_id = _child AND kind = 'game' AND ref_id = _game AND created_at >= now() - interval '1 minute');
    -- A late cancel already sent the host its own notice.
    IF NOT _was_late THEN
      SELECT display_name INTO _who FROM public.profiles WHERE id = _child;
      INSERT INTO public.notifications (user_id, type, title, body, link)
      VALUES (
        g.host_id, 'participant_left',
        left(COALESCE(_who, 'A player') || ' left ' || g.title, 200),
        'Their parent or guardian cancelled for them. Their spot is open again.',
        '/games/' || g.id
      );
    END IF;
  END IF;
  RETURN CASE WHEN _had_spot THEN 'cancelled' ELSE 'withdrawn' END;
END;
$$;

DROP FUNCTION private_sec.game_takes_players_until(timestamptz, timestamptz, text, boolean, text);
DROP FUNCTION private_sec.game_ends_at(timestamptz, timestamptz, text, boolean, text);

COMMIT;
