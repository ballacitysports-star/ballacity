-- A player's own new join request starts at attempt 1, whatever the client sends
-- (20261206110000_join_request_starts_at_attempt_one).
-- 1. A request the player inserts through the API (as authenticated) starts at attempt_count 1, whether they send 0,
--    a negative number, a higher number, an explicit NULL or nothing (the app), on every row of the insert.
-- 2. So the resend budget cannot be widened: two resends after the first ask, then the cap's sentence, as the app
--    expects.
-- 3. The player's other ways to set the count are as before: an update of their own row changes nothing or is refused,
--    except the resend, where the resend trigger writes the count; an upsert is an insert or a resend.
-- 4. A deleted request no longer starts over: CLOSED by 20261207110000 (owner decision 2026-12-06, "Per player per
--    game"; this section's lines were OPEN until then and were renamed CLOSED when their meaning changed). After a
--    player resends twice and taps Cancel (a pending request's delete), the next ask is refused with the cap's sentence;
--    a declined request deleted through the API, at the cap or inside its cooldown, leaves the count and the host's
--    decline on the player's ask record, so the next ask waits or is refused. Deleting a declined request is still
--    allowed (the register's alternative is not taken). A removed player's new request is still counted on the
--    removal record. 1001 covers the record itself.
-- 5. The host, a guardian, an accepted invitation, other SECURITY DEFINER code, the service role and the table owner
--    work as before; the last four keep a count they set on purpose. Anonymous visitors still write nothing.
-- 6. The definitions are pinned.
-- 7. The migration file itself (\ir) on main's state: it applies; and its guard refuses a second run, a half apply, and
--    copies with the column, the two definitions it relies on, their triggers, the trigger order, row level security or
--    the write rules changed.
-- On a database without 20261206110000 the file still runs to the end (every write goes through a helper that answers
-- the error's text), and 26 of its 101 assertions failed, among them the FORCED, BUDGET, YOUTH, REMOVED and PINNED
-- ones (measured before 20261207110000). With 20261207110000 the section 4 lines and the BEFORE INSERT list read
-- CLOSED. Measured on a replay with both rollbacks applied (20261207110000's, then 20261206110000's): 33 of the 101
-- fail; with only 20261207110000's rollback applied, 9 fail (the CLOSED lines, the FORCED ask number and the list).
BEGIN;
SELECT t.person('host', 35), t.person('ana', 28), t.person('bob', 29), t.person('cal', 30), t.person('dee', 31),
       t.person('eve', 32), t.person('fay', 33), t.person('gus', 34), t.person('hal', 27), t.person('ivy', 26),
       t.person('jon', 25), t.person('kim', 24), t.person('lee', 23), t.person('max', 22), t.person('kid', 16),
       t.person('mom', 42), t.person('nia', 21);
SELECT t.guardian('mom', 'kid');
SET LOCAL session_replication_role = replica;
INSERT INTO public.hosted_games (id, host_id, sport, title, date, max_players, price) VALUES
  ('gappr', t.id('host'), 'basketball', 'Approval run',   now() + interval '3 days', 20, 0),
  ('gtwo',  t.id('host'), 'basketball', 'Second run',     now() + interval '3 days', 20, 0),
  ('gopen', t.id('host'), 'basketball', 'Open run',       now() + interval '3 days', 20, 0);
INSERT INTO public.game_payment_settings (game_id, host_id, entry_fee, requires_approval) VALUES
  ('gappr', t.id('host'), 0, true), ('gtwo', t.id('host'), 0, true), ('gopen', t.id('host'), 0, false);
INSERT INTO public.game_participants (game_id, user_id) VALUES ('gopen', t.id('ivy'));
UPDATE public.hosted_games g SET joined = (SELECT count(*) FROM public.game_participants p WHERE p.game_id = g.id);
SET LOCAL session_replication_role = origin;

-- The player inserts their own request with attempt_count n (NULL: an explicit NULL), as a direct API call would:
-- 'sent', or the error's text.
CREATE FUNCTION pg_temp.send(game text, who text, n int) RETURNS text LANGUAGE plpgsql AS $$
BEGIN
  PERFORM t.as_user(t.id(who));
  BEGIN
    INSERT INTO public.join_requests (game_id, host_id, player_id, idempotency_key, attempt_count)
    VALUES (game, t.id('host'), t.id(who), 'join:' || game, n);
  EXCEPTION WHEN OTHERS THEN PERFORM t.reset(); RETURN SQLERRM; END;
  PERFORM t.reset(); RETURN 'sent';
END $$;
-- The player's request as the app's createJoinRequest writes it: the column left out.
CREATE FUNCTION pg_temp.send_default(game text, who text) RETURNS text LANGUAGE plpgsql AS $$
BEGIN
  PERFORM t.as_user(t.id(who));
  BEGIN
    INSERT INTO public.join_requests (game_id, host_id, player_id, idempotency_key)
    VALUES (game, t.id('host'), t.id(who), 'join:' || game);
  EXCEPTION WHEN OTHERS THEN PERFORM t.reset(); RETURN SQLERRM; END;
  PERFORM t.reset(); RETURN 'sent';
END $$;
-- The player sends a statement of their own: 'done', or the error's text.
CREATE FUNCTION pg_temp.player_runs(who text, stmt text) RETURNS text LANGUAGE plpgsql AS $$
BEGIN
  PERFORM t.as_user(t.id(who));
  BEGIN
    EXECUTE stmt;
  EXCEPTION WHEN OTHERS THEN PERFORM t.reset(); RETURN SQLERRM; END;
  PERFORM t.reset(); RETURN 'done';
END $$;
-- The player sends their declined request again, as the app does (status only): 'sent', 'no row' or the error's text.
CREATE FUNCTION pg_temp.resend(game text, who text) RETURNS text LANGUAGE plpgsql AS $$
DECLARE n int;
BEGIN
  PERFORM t.as_user(t.id(who));
  BEGIN
    UPDATE public.join_requests SET status = 'pending' WHERE game_id = game AND player_id = t.id(who) AND status = 'rejected';
    GET DIAGNOSTICS n = ROW_COUNT;
  EXCEPTION WHEN OTHERS THEN PERFORM t.reset(); RETURN SQLERRM; END;
  PERFORM t.reset();
  RETURN CASE WHEN n = 1 THEN 'sent' ELSE 'no row' END;
END $$;
-- The player's rows changed by a statement (row level security that hides a row shows as 0).
CREATE FUNCTION pg_temp.player_changed(who text, stmt text) RETURNS int LANGUAGE plpgsql AS $$
DECLARE n int;
BEGIN
  PERFORM t.as_user(t.id(who));
  BEGIN
    n := t.changed(stmt);
  EXCEPTION WHEN OTHERS THEN PERFORM t.reset(); RETURN -1; END;
  PERFORM t.reset();
  RETURN n;
END $$;
-- The host's answer (reviewJoinRequest, through the host's rule): rows changed.
CREATE FUNCTION pg_temp.decide(game text, who text, st text) RETURNS int LANGUAGE plpgsql AS $$
DECLARE n int;
BEGIN
  PERFORM t.as_user(t.id('host'));
  n := t.changed(format($q$UPDATE public.join_requests SET status = %L, reviewed_at = now()
                           WHERE game_id = %L AND player_id = %L$q$, st, game, t.id(who)));
  PERFORM t.reset();
  RETURN n;
END $$;
-- Move a request's last decline back past the 15-minute resend cooldown (setup, as the table owner).
CREATE FUNCTION pg_temp.past_cooldown(game text, who text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  SET LOCAL session_replication_role = replica;
  UPDATE public.join_requests SET last_rejected_at = now() - interval '1 hour' WHERE game_id = game AND player_id = t.id(who);
  SET LOCAL session_replication_role = origin;
END $$;
-- The request's status and count, read as the table owner: 'pending/1', or 'none'.
CREATE FUNCTION pg_temp.att(game text, who text) RETURNS text LANGUAGE sql AS $$
  SELECT coalesce((SELECT status || '/' || attempt_count FROM public.join_requests WHERE game_id = game AND player_id = t.id(who)),
                  'none') $$;
-- How many times the player can send the request again after it was declined: the host says no, the cooldown passes,
-- the player resends, until a resend is refused (at most 10 rounds).
CREATE FUNCTION pg_temp.budget(game text, who text) RETURNS int LANGUAGE plpgsql AS $$
DECLARE n int := 0;
BEGIN
  FOR i IN 1 .. 10 LOOP
    PERFORM pg_temp.decide(game, who, 'rejected');
    PERFORM pg_temp.past_cooldown(game, who);
    IF pg_temp.resend(game, who) <> 'sent' THEN RETURN n; END IF;
    n := n + 1;
  END LOOP;
  RETURN n;
END $$;
-- The host says no and the player sends it again after the cooldown, twice; then the request's status and count.
CREATE FUNCTION pg_temp.two_resends(game text, who text) RETURNS text LANGUAGE plpgsql AS $$
BEGIN
  FOR i IN 1 .. 2 LOOP
    PERFORM pg_temp.decide(game, who, 'rejected');
    PERFORM pg_temp.past_cooldown(game, who);
    PERFORM pg_temp.resend(game, who);
  END LOOP;
  RETURN pg_temp.att(game, who);
END $$;
-- The removed player's asks on the removal record (20261204100000), read as the table owner; -1 with no record.
CREATE FUNCTION pg_temp.asks(game text, who text) RETURNS int LANGUAGE sql AS $$
  SELECT coalesce((SELECT asks FROM public.game_removals WHERE game_id = game AND user_id = t.id(who)), -1) $$;
-- The service role acting with a player's id in the token (an edge function on the player's behalf).
CREATE FUNCTION pg_temp.as_service_for(who text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM set_config('request.jwt.claim.sub', t.id(who)::text, true);
  PERFORM set_config('request.jwt.claim.role', 'service_role', true);
  EXECUTE 'SET LOCAL ROLE service_role';
END $$;
-- SECURITY DEFINER code that writes the signed-in player's request with a count it chose. Rolled back with the test.
CREATE FUNCTION t.ask_as_definer_983(game text, n int) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $$
BEGIN
  INSERT INTO public.join_requests (game_id, host_id, player_id, idempotency_key, attempt_count)
  SELECT g.id, g.host_id, auth.uid(), 'definer:' || g.id, n FROM public.hosted_games g WHERE g.id = game;
END $$;
-- An invitation written straight into the table (created_at after now(), which a test transaction freezes).
CREATE FUNCTION pg_temp.invite(game text, who text) RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE i uuid;
BEGIN
  INSERT INTO public.game_invites (game_id, host_id, invitee_id, created_at)
  VALUES (game, t.id('host'), t.id(who), now() + interval '1 second') RETURNING id INTO i;
  RETURN i;
END $$;

-- ================= 1. the player's own new request starts at attempt 1 =================
SELECT t.eq(pg_temp.send('gappr', 'ana', 0), 'sent', 'ana inserts her request with attempt_count 0');
SELECT t.eq(pg_temp.att('gappr', 'ana'), 'pending/1', 'FORCED: an insert sent with 0 starts at 1');
SELECT t.eq(pg_temp.send('gappr', 'bob', -100), 'sent', 'bob inserts his with -100');
SELECT t.eq(pg_temp.att('gappr', 'bob'), 'pending/1', 'FORCED: an insert sent with -100 starts at 1');
SELECT t.eq(pg_temp.send('gappr', 'cal', 3), 'sent', 'cal inserts his with 3');
SELECT t.eq(pg_temp.att('gappr', 'cal'), 'pending/1', 'FORCED: an insert sent with 3 starts at 1 too (whatever the client sends)');
SELECT t.eq(pg_temp.send('gappr', 'dee', NULL), 'sent',
  'FORCED: an insert sent with an explicit NULL goes through (it failed NOT NULL before)');
SELECT t.eq(pg_temp.att('gappr', 'dee'), 'pending/1', 'FORCED: and starts at 1');
SELECT t.eq(pg_temp.send_default('gappr', 'eve'), 'sent', 'APP: eve sends hers as the app does, without the column');
SELECT t.eq(pg_temp.att('gappr', 'eve'), 'pending/1', 'APP: it starts at 1, as before');
SELECT t.eq(pg_temp.player_runs('fay', $q$INSERT INTO public.join_requests (game_id, host_id, player_id, idempotency_key, attempt_count)
                                          VALUES ('gappr', t.id('host'), t.id('fay'), 'join:gappr', 0),
                                                 ('gtwo', t.id('host'), t.id('fay'), 'join:gtwo', -7)$q$), 'done',
  'fay inserts two requests in one statement, with 0 and -7');
SELECT t.eq(pg_temp.att('gappr', 'fay') || ',' || pg_temp.att('gtwo', 'fay'), 'pending/1,pending/1',
  'FORCED: every row of the insert starts at 1');

-- ================= 2. so the resend budget cannot be widened =================
SELECT t.eq(pg_temp.decide('gappr', 'ana', 'rejected'), 1, 'the host says no to ana');
SELECT pg_temp.past_cooldown('gappr', 'ana');
SELECT t.eq(pg_temp.resend('gappr', 'ana'), 'sent', 'she sends it again');
SELECT t.eq(pg_temp.att('gappr', 'ana'), 'pending/2', 'BUDGET: her first resend is attempt 2');
SELECT t.eq(pg_temp.decide('gappr', 'ana', 'rejected'), 1, 'the host says no again');
SELECT pg_temp.past_cooldown('gappr', 'ana');
SELECT t.eq(pg_temp.resend('gappr', 'ana'), 'sent', 'she sends it again');
SELECT t.eq(pg_temp.att('gappr', 'ana'), 'pending/3', 'BUDGET: her second resend is attempt 3');
SELECT t.eq(pg_temp.decide('gappr', 'ana', 'rejected'), 1, 'the host says no a third time');
SELECT pg_temp.past_cooldown('gappr', 'ana');
SELECT t.eq(pg_temp.resend('gappr', 'ana'), 'You have reached the maximum of 3 resubmit attempts for this game.',
  'BUDGET: inserted with 0, she still gets two resends, not three, and reads the cap''s sentence the app shows');
SELECT t.eq(pg_temp.att('gappr', 'ana'), 'rejected/3', 'and the request stays declined at 3');
SELECT t.eq(pg_temp.budget('gappr', 'bob'), 2, 'BUDGET: inserted with -100, bob gets two resends, not 103');
SELECT t.eq(pg_temp.budget('gappr', 'cal'), 2, 'BUDGET: inserted with 3, cal still gets his two resends');

-- ================= 3. the player's other writes to the count, as before =================
SELECT t.eq(pg_temp.player_changed('fay', $q$UPDATE public.join_requests SET attempt_count = -5
                                              WHERE game_id = 'gappr' AND player_id = t.id('fay')$q$), 0,
  'UPDATE: the player cannot edit her pending request (no rule lets her), as before');
SELECT t.eq(pg_temp.att('gappr', 'fay'), 'pending/1', 'UPDATE: its count stays 1');
SELECT t.eq(pg_temp.decide('gappr', 'fay', 'rejected'), 1, 'the host says no to fay');
SELECT t.ok(pg_temp.player_runs('fay', $q$UPDATE public.join_requests SET attempt_count = -5
                                          WHERE game_id = 'gappr' AND player_id = t.id('fay')$q$) LIKE '%row-level security%',
  'UPDATE: changing the count of her declined request without sending it fails the resend rule''s check, as before');
SELECT pg_temp.past_cooldown('gappr', 'fay');
SELECT t.eq(pg_temp.player_changed('fay', $q$UPDATE public.join_requests SET status = 'pending', attempt_count = -5
                                              WHERE game_id = 'gappr' AND player_id = t.id('fay')$q$), 1,
  'RESEND: she sends it again with attempt_count -5 in the same update');
SELECT t.eq(pg_temp.att('gappr', 'fay'), 'pending/2', 'RESEND: the resend trigger writes her count plus one, 2, over the -5 she sent, as before');
SELECT t.eq(pg_temp.decide('gappr', 'fay', 'approved'), 1, 'the host approves her');
SELECT t.eq(pg_temp.player_changed('fay', $q$UPDATE public.join_requests SET attempt_count = -5
                                              WHERE game_id = 'gappr' AND player_id = t.id('fay')$q$), 0,
  'UPDATE: nor can she edit her approved request, as before');
SELECT t.eq(pg_temp.att('gappr', 'fay'), 'approved/2', 'UPDATE: it stays approved at 2');
-- The upsert PostgREST sends for Prefer: resolution=merge-duplicates.
SELECT t.eq(pg_temp.send('gappr', 'gus', 0), 'sent', 'gus asks');
SELECT t.eq(pg_temp.decide('gappr', 'gus', 'rejected'), 1, 'the host says no');
SELECT pg_temp.past_cooldown('gappr', 'gus');
SELECT t.eq(pg_temp.player_runs('gus', $q$INSERT INTO public.join_requests (game_id, host_id, player_id, idempotency_key, status, attempt_count)
                                          VALUES ('gappr', t.id('host'), t.id('gus'), 'upsert:gappr', 'pending', -50)
                                          ON CONFLICT (game_id, player_id)
                                          DO UPDATE SET status = EXCLUDED.status, attempt_count = EXCLUDED.attempt_count$q$), 'done',
  'UPSERT: an upsert onto his declined request, sending -50, goes through');
SELECT t.eq(pg_temp.att('gappr', 'gus'), 'pending/2', 'UPSERT: it is a resend: attempt 2, not -50');
SELECT t.ok(pg_temp.player_runs('gus', $q$INSERT INTO public.join_requests (game_id, host_id, player_id, idempotency_key, attempt_count)
                                          VALUES ('gappr', t.id('host'), t.id('gus'), 'upsert:gappr', 1)
                                          ON CONFLICT (game_id, player_id) DO UPDATE SET attempt_count = -50$q$) LIKE '%row-level security%',
  'UPSERT: an upsert that sets the count on his pending request is refused by the update rule, as before');
SELECT t.eq(pg_temp.att('gappr', 'gus'), 'pending/2', 'UPSERT: the count stays 2');

-- ================= 4. delete and ask again: CLOSED by 20261207110000 (the count outlives the row) =================
-- These lines read OPEN (owner decision) before 20261207110000; the owner decided on 2026-12-06 that the count is kept
-- per player and game, so each now asserts the refusal and is tagged CLOSED.
-- Move the player's ask record (20261207110000) back past its 15-minute cooldown; nothing without it.
CREATE FUNCTION pg_temp.past_asks(game text, who text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF to_regclass('private_sec.join_request_asks') IS NOT NULL THEN
    EXECUTE 'UPDATE private_sec.join_request_asks SET last_ask_at = now() - interval ''1 hour'',
                    last_declined_at = now() - interval ''1 hour'' WHERE game_id = $1 AND player_id = $2'
      USING game, t.id(who);
  END IF;
END $$;
-- Through the app alone: createJoinRequest's insert, its status-only resend, and cancelMyJoinRequest's delete of a
-- pending request (the Cancel on the game page, the profile list and LeaveFlowButton).
SELECT t.eq(pg_temp.send_default('gappr', 'nia'), 'sent', 'nia asks, as the app does');
SELECT t.eq(pg_temp.two_resends('gappr', 'nia'), 'pending/3',
  'the host says no twice and she sends it again twice: her request is pending at attempt 3, the last the cap allows');
SELECT t.eq(pg_temp.player_changed('nia', $q$DELETE FROM public.join_requests
                                             WHERE game_id = 'gappr' AND player_id = t.id('nia') AND status = 'pending'$q$), 1,
  'CANCEL: she taps Cancel, which deletes her pending request, as the app allows');
SELECT t.eq(pg_temp.send_default('gappr', 'nia'), 'You have reached the maximum of 3 resubmit attempts for this game.',
  'CLOSED (20261207110000): asking again through the app after Cancel is refused with the cap''s sentence');
SELECT t.eq(pg_temp.att('gappr', 'nia'), 'none',
  'CLOSED (20261207110000): no new request starts over, so with the app alone the cap of 3 binds');
SELECT t.eq(pg_temp.budget('gappr', 'nia'), 0,
  'CLOSED (20261207110000): no resends either: three asks reached the host, not six, and she cannot repeat it');
-- Through the API: a declined request deleted inside its cooldown.
SELECT t.eq(pg_temp.send('gappr', 'hal', 0), 'sent', 'hal asks');
SELECT t.as_user(t.id('host'));
SELECT t.eq(t.changed($q$UPDATE public.join_requests SET status = 'rejected', reviewed_at = now(), reviewer_notes = 'Full, sorry'
                         WHERE game_id = 'gappr' AND player_id = t.id('hal')$q$), 1, 'the host says no, with a note');
SELECT t.reset();
SELECT t.ok(pg_temp.resend('gappr', 'hal') LIKE 'Please wait % before resubmitting this request.',
  'COOLDOWN: his resend straight after is refused by the cooldown, as before');
SELECT t.eq(pg_temp.player_changed('hal', $q$DELETE FROM public.join_requests WHERE game_id = 'gappr' AND player_id = t.id('hal')$q$), 1,
  'DELETE: he may delete his declined request through the API, as before (the register''s alternative is not taken)');
SELECT t.eq(pg_temp.send('gappr', 'hal', -3), 'Please wait 900 seconds before resubmitting this request.',
  'CLOSED (20261207110000): a new one at once, inside the cooldown of the decline he deleted, is refused');
SELECT pg_temp.past_asks('gappr', 'hal');
SELECT t.eq(pg_temp.send('gappr', 'hal', -3) || ' ' || pg_temp.att('gappr', 'hal'), 'sent pending/2',
  'FORCED: after the cooldown the new request starts at his ask number (2, since 20261207110000; 1 before), not at the -3 he sent');
SELECT t.eq((SELECT count(*)::int FROM public.join_requests
              WHERE game_id = 'gappr' AND player_id = t.id('hal')
                AND (last_rejected_at IS NOT NULL OR reviewer_notes IS NOT NULL OR status = 'rejected')), 0,
  'CLOSED (20261207110000): the row''s decline (last_rejected_at, the note) went with the deleted row, but his ask record kept it (he waited)');
-- Through the API: a declined request at the cap. ana's (section 2) is declined at attempt 3.
SELECT t.eq(pg_temp.player_changed('ana', $q$DELETE FROM public.join_requests WHERE game_id = 'gappr' AND player_id = t.id('ana')$q$), 1,
  'DELETE: ana deletes her declined request, which reached the cap');
SELECT t.eq(pg_temp.send_default('gappr', 'ana'), 'You have reached the maximum of 3 resubmit attempts for this game.',
  'CLOSED (20261207110000): asking again is refused with the cap''s sentence');
SELECT t.eq(pg_temp.att('gappr', 'ana'), 'none', 'CLOSED (20261207110000): no new request starts over');
SELECT t.eq(pg_temp.budget('gappr', 'ana'), 0,
  'CLOSED (20261207110000): and no budget comes back: the cap of 3 limits the player, not one request');
-- A removed player: the removal record still counts the ask (20261204100000, unchanged).
CREATE FUNCTION pg_temp.remove(game text, who text) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE r jsonb;
BEGIN PERFORM t.as_user(t.id('host')); r := public.host_remove_player(game, t.id(who)); PERFORM t.reset(); RETURN r; END $$;
SELECT t.eq(pg_temp.remove('gopen', 'ivy') ->> 'removed', 'true', 'ivy is removed from the open game');
SELECT t.eq(pg_temp.send('gopen', 'ivy', 0), 'sent', 'REMOVED: she asks to come back, sending 0');
SELECT t.eq(pg_temp.att('gopen', 'ivy'), 'pending/1', 'REMOVED: her new request starts at 1 too');
SELECT t.eq(pg_temp.asks('gopen', 'ivy'), 1, 'REMOVED: and the removal record counts the ask, as before');

-- ================= 5. the host, a guardian and the server, as before =================
SELECT t.as_user(t.id('host'));
SELECT t.throws($q$INSERT INTO public.join_requests (game_id, host_id, player_id, idempotency_key, attempt_count)
                  VALUES ('gappr', t.id('host'), t.id('jon'), 'host-for-jon', 1)$q$,
  'Cannot create a join request for another player', 'HOST: the host cannot write a request for a player, as before');
SELECT t.eq(t.changed($q$UPDATE public.join_requests SET attempt_count = 0 WHERE game_id = 'gappr' AND player_id = t.id('cal')$q$), 1,
  'HOST (owner item): the host''s review rule still lets the host write the count on their own game''s request');
SELECT t.reset();
SELECT t.eq(pg_temp.att('gappr', 'cal'), 'rejected/0', 'HOST (owner item): stored as the host wrote it (the app never does)');
-- A guarded minor's own request, and her guardian's answers.
SELECT t.eq(pg_temp.send('gappr', 'kid', 0), 'sent', 'kid (16) asks, sending 0');
SELECT t.eq(pg_temp.att('gappr', 'kid'), 'pending/1', 'YOUTH: a guarded minor''s own request starts at 1');
SELECT t.as_user(t.id('mom'));
SELECT t.lives($q$SELECT public.guardian_approve_join_request(
                    (SELECT id FROM public.join_requests WHERE game_id = 'gappr' AND player_id = t.id('kid')), true)$q$,
  'GUARDIAN: her guardian approves it, as before');
SELECT t.reset();
SELECT t.eq((SELECT attempt_count || '/' || (guardian_approved_by = t.id('mom'))::text FROM public.join_requests
              WHERE game_id = 'gappr' AND player_id = t.id('kid')), '1/true',
  'GUARDIAN: the approval is stamped and the count stays 1');
SELECT t.as_user(t.id('mom'));
SELECT t.lives($q$SELECT public.guardian_approve_join_request(
                    (SELECT id FROM public.join_requests WHERE game_id = 'gappr' AND player_id = t.id('kid')), false)$q$,
  'GUARDIAN: then says no, as before');
SELECT t.reset();
SELECT pg_temp.past_cooldown('gappr', 'kid');
SELECT t.eq(pg_temp.resend('gappr', 'kid'), 'sent', 'the child sends it again');
SELECT t.eq(pg_temp.att('gappr', 'kid'), 'pending/2', 'YOUTH: her resend counts from 1: attempt 2');
-- An accepted invitation: game_respond_invite writes the request as its owner.
CREATE FUNCTION pg_temp.accept(inv uuid, who text) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE r jsonb;
BEGIN PERFORM t.as_user(t.id(who)); r := public.game_respond_invite(inv, true); PERFORM t.reset(); RETURN r; END $$;
SELECT t.eq(pg_temp.accept(pg_temp.invite('gappr', 'jon'), 'jon') ->> 'status', 'accepted',
  'INVITE: jon accepts the host''s invitation, as before');
SELECT t.eq(pg_temp.att('gappr', 'jon'), 'approved/1', 'INVITE: the request it writes is approved at 1, as before');
-- Code that sets the count on purpose keeps it.
SELECT t.as_user(t.id('kim'));
SELECT t.lives($q$SELECT t.ask_as_definer_983('gappr', 2)$q$,
  'DEFINER: SECURITY DEFINER code writes kim''s request with attempt_count 2');
SELECT t.reset();
SELECT t.eq(pg_temp.att('gappr', 'kim'), 'pending/2', 'DEFINER: it keeps the 2 (CURRENT_USER is its owner, so the trigger skips it)');
SELECT pg_temp.as_service_for('lee');
SELECT t.lives($q$INSERT INTO public.join_requests (game_id, host_id, player_id, idempotency_key, attempt_count)
                  VALUES ('gappr', t.id('host'), t.id('lee'), 'service:gappr', 2)$q$,
  'SERVICE: the service role writes lee''s request with attempt_count 2');
SELECT t.reset();
SELECT t.eq(pg_temp.att('gappr', 'lee'), 'pending/2', 'SERVICE: it keeps the 2');
SELECT set_config('request.jwt.claim.sub', t.id('max')::text, true);
SELECT t.lives($q$INSERT INTO public.join_requests (game_id, host_id, player_id, idempotency_key, attempt_count)
                  VALUES ('gappr', t.id('host'), t.id('max'), 'owner:gappr', 3)$q$,
  'OWNER: the table owner writes max''s request with attempt_count 3');
SELECT t.reset();
SELECT t.eq(pg_temp.att('gappr', 'max'), 'pending/3', 'OWNER: it keeps the 3');
SELECT t.as_anon();
SELECT t.throws($q$INSERT INTO public.join_requests (game_id, host_id, player_id, idempotency_key, attempt_count)
                  VALUES ('gappr', t.id('host'), t.id('max'), 'anon:gappr', 0)$q$,
  'permission denied', 'ANON: an anonymous visitor still cannot write a request');
SELECT t.reset();

-- ================= 6. the definitions are pinned =================
SELECT t.eq((SELECT md5(pg_get_functiondef(p.oid)) || '/' || p.proowner::regrole::text || '/' || p.prosecdef::text || '/'
                    || array_to_string(p.proconfig, ';') || '/'
                    || coalesce((SELECT string_agg(coalesce(r.rolname, 'PUBLIC'), ',' ORDER BY coalesce(r.rolname, 'PUBLIC'))
                                   FROM aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) x
                                   LEFT JOIN pg_roles r ON r.oid = x.grantee
                                  WHERE x.privilege_type = 'EXECUTE'
                                    AND coalesce(r.rolname, 'PUBLIC') IN ('PUBLIC', 'anon', 'authenticated', 'service_role')), '-')
               FROM pg_proc p WHERE p.oid = to_regprocedure('private_sec.join_request_starts_at_attempt_one()')),
  '6e8e1c9e5f812139b926f16d4bb99892/postgres/false/search_path=""/-',
  'PINNED: private_sec.join_request_starts_at_attempt_one() is the one 20261206110000 created: owned by postgres, not SECURITY DEFINER, empty search_path, no API grant (the rollback guard expects it)');
SELECT t.eq((SELECT pg_get_triggerdef(t.oid) FROM pg_trigger t
              WHERE t.tgrelid = 'public.join_requests'::regclass AND t.tgname = 'zz_join_request_starts_at_attempt_one'),
  'CREATE TRIGGER zz_join_request_starts_at_attempt_one BEFORE INSERT ON public.join_requests FOR EACH ROW WHEN '
  || '((CURRENT_USER = ANY (ARRAY[''anon''::name, ''authenticated''::name]))) '
  || 'EXECUTE FUNCTION private_sec.join_request_starts_at_attempt_one()',
  'PINNED: the trigger runs before each inserted row, for the API roles only, and never on an update');
SELECT t.eq((SELECT string_agg(c.relname || '.' || t.tgname || '=' || md5(pg_get_triggerdef(t.oid)) || '/' || t.tgenabled::text, ', ' ORDER BY t.tgname)
               FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
              WHERE (t.tgname = 'zz_join_request_starts_at_attempt_one'
                     OR t.tgfoid = to_regprocedure('private_sec.join_request_starts_at_attempt_one()'))
                AND NOT t.tgisinternal),
  'join_requests.zz_join_request_starts_at_attempt_one=bad98d65428769178c0364257842c9a1/O',
  'PINNED: it is the only trigger that runs the function, enabled (the rollback guard expects it)');
SELECT t.eq((SELECT string_agg(t.tgname, ',' ORDER BY t.tgname) FROM pg_trigger t
              WHERE t.tgrelid = 'public.join_requests'::regclass AND NOT t.tgisinternal
                AND (t.tgtype & 2) = 2 AND (t.tgtype & 4) = 4),
  'enforce_child_game_participation_requests,enforce_host_block_requests,trg_guard_join_request_guardian_stamp,'
  || 'trg_validate_join_request_ins,zz_join_request_starts_at_attempt_one,zzz_join_request_attempt_from_asks',
  'PINNED (changed by 20261207110000): the BEFORE INSERT triggers in firing order: it fires after the others, and only '
  || 'zzz_join_request_attempt_from_asks after it, which sets a counted ask''s number from the player''s ask record');
SELECT t.eq((SELECT md5(pg_get_functiondef('public.enforce_join_request_resubmit_rules()'::regprocedure))),
  'fdb952aee7902dcfc719ff3728914839', 'PINNED: the resend''s count and cap, which this relies on, are unchanged');
-- 20261228180000 changed only its signup window; before_all_day undoes that first.
\ir support/before_20261228180000.sql
SELECT t.eq(md5(pg_temp.before_all_day('public.validate_join_request()')),
  '360371fe6b5b898d64af524f45ca563c', 'PINNED: the insert''s own-request check, which this relies on, is unchanged');
SELECT t.eq((SELECT md5(string_agg(p.policyname || ':' || p.cmd || ':' || array_to_string(p.roles, ',') || ':'
                                   || coalesce(p.qual, '') || ':' || coalesce(p.with_check, ''), E'\n' ORDER BY p.policyname))
               FROM pg_policies p WHERE p.schemaname = 'public' AND p.tablename = 'join_requests' AND p.cmd <> 'SELECT'),
  '8e7631d0756ca7a7573268e3603cce12',
  'PINNED: the four write rules (the player''s insert, resend and delete, the host''s review) are unchanged');
SELECT t.eq((SELECT format_type(a.atttypid, a.atttypmod) || ':' || a.attnotnull::text || ':' || coalesce(pg_get_expr(d.adbin, d.adrelid), '')
               FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
              WHERE a.attrelid = 'public.join_requests'::regclass AND a.attname = 'attempt_count'),
  'integer:true:1', 'PINNED: the column is unchanged: integer, not null, default 1');

-- ================= 7. the migration file itself, on main's state, and its guard =================
-- Each case starts from main's state (this migration's function dropped, with its trigger), makes at most one change
-- and runs the file itself (\ir). A refused run stops at its first error, the guard, before it creates anything, and is
-- rolled back to the savepoint; applied as one transaction (its APPLY note) a refusal changes nothing. Without the
-- guard every changed copy below would apply, except the second run and the half apply (CREATE FUNCTION would fail on
-- the existing function), so a refusal there is the guard's.
-- 20261207110000 adds a BEFORE INSERT trigger named after this migration's, which this migration's guard refuses (it
-- could change the count again; it does, on purpose). Main's state before this migration had no such trigger, so it is
-- dropped here for the rest of the file (it is the last section, and the file rolls back).
DROP TRIGGER IF EXISTS zzz_join_request_attempt_from_asks ON public.join_requests;
-- Its guard also expects the own-request check from before 20261228180000.
DO $$ BEGIN EXECUTE pg_temp.before_all_day('public.validate_join_request()'); END $$;
-- This migration's function and trigger, as md5s: 'function/trigger/enabled', or 'none'.
CREATE FUNCTION pg_temp.ours() RETURNS text LANGUAGE sql AS $$
  SELECT coalesce((SELECT md5(pg_get_functiondef(p.oid)) FROM pg_proc p
                    WHERE p.oid = to_regprocedure('private_sec.join_request_starts_at_attempt_one()')), 'none') || '/'
         || coalesce((SELECT string_agg(md5(pg_get_triggerdef(t.oid)) || '/' || t.tgenabled::text, ',') FROM pg_trigger t
                       WHERE t.tgrelid = 'public.join_requests'::regclass AND NOT t.tgisinternal
                         AND (t.tgname = 'zz_join_request_starts_at_attempt_one'
                              OR t.tgfoid = to_regprocedure('private_sec.join_request_starts_at_attempt_one()'))), 'none') $$;
SAVEPOINT g;
DROP FUNCTION IF EXISTS private_sec.join_request_starts_at_attempt_one() CASCADE;
SELECT t.eq(pg_temp.ours(), 'none/none', 'fixture: main''s state has neither the function nor the trigger');
\set ON_ERROR_STOP 0
\ir ../migrations/20261206110000_join_request_starts_at_attempt_one.sql
\set ON_ERROR_STOP 1
\set failed :ERROR
\if :failed
ROLLBACK TO SAVEPOINT g;
\endif
SELECT t.eq(:'failed'::text || '/' || pg_temp.ours(), 'false/6e8e1c9e5f812139b926f16d4bb99892/bad98d65428769178c0364257842c9a1/O',
  'APPLY: on main''s state the file applies and creates the pinned function and trigger, enabled');
SAVEPOINT again;
\set ON_ERROR_STOP 0
\ir ../migrations/20261206110000_join_request_starts_at_attempt_one.sql
\set ON_ERROR_STOP 1
\set failed :ERROR
ROLLBACK TO SAVEPOINT again;
SELECT t.eq(:'failed'::text, 'true', 'GUARD: a second run is refused');
DROP TRIGGER IF EXISTS zz_join_request_starts_at_attempt_one ON public.join_requests;
\set ON_ERROR_STOP 0
\ir ../migrations/20261206110000_join_request_starts_at_attempt_one.sql
\set ON_ERROR_STOP 1
\set failed :ERROR
ROLLBACK TO SAVEPOINT g;
SELECT t.eq(:'failed'::text, 'true', 'GUARD: a half apply (the function without its trigger) is refused');
SAVEPOINT g;
DROP FUNCTION IF EXISTS private_sec.join_request_starts_at_attempt_one() CASCADE;
ALTER TABLE public.join_requests ALTER COLUMN attempt_count SET DEFAULT 0;
\set ON_ERROR_STOP 0
\ir ../migrations/20261206110000_join_request_starts_at_attempt_one.sql
\set ON_ERROR_STOP 1
\set failed :ERROR
ROLLBACK TO SAVEPOINT g;
SELECT t.eq(:'failed'::text, 'true', 'GUARD: refused when the column''s default is no longer 1 (the app''s inserts would start there)');
SAVEPOINT g;
DROP FUNCTION IF EXISTS private_sec.join_request_starts_at_attempt_one() CASCADE;
ALTER TABLE public.join_requests ALTER COLUMN attempt_count DROP NOT NULL;
\set ON_ERROR_STOP 0
\ir ../migrations/20261206110000_join_request_starts_at_attempt_one.sql
\set ON_ERROR_STOP 1
\set failed :ERROR
ROLLBACK TO SAVEPOINT g;
SELECT t.eq(:'failed'::text, 'true', 'GUARD: refused when the column takes NULL');
SAVEPOINT g;
DROP FUNCTION IF EXISTS private_sec.join_request_starts_at_attempt_one() CASCADE;
ALTER FUNCTION public.enforce_join_request_resubmit_rules() SET work_mem = '64kB';
\set ON_ERROR_STOP 0
\ir ../migrations/20261206110000_join_request_starts_at_attempt_one.sql
\set ON_ERROR_STOP 1
\set failed :ERROR
ROLLBACK TO SAVEPOINT g;
SELECT t.eq(:'failed'::text, 'true', 'GUARD: refused when the resend''s count and cap (enforce_join_request_resubmit_rules) changed');
SAVEPOINT g;
DROP FUNCTION IF EXISTS private_sec.join_request_starts_at_attempt_one() CASCADE;
ALTER FUNCTION public.validate_join_request() SET work_mem = '64kB';
\set ON_ERROR_STOP 0
\ir ../migrations/20261206110000_join_request_starts_at_attempt_one.sql
\set ON_ERROR_STOP 1
\set failed :ERROR
ROLLBACK TO SAVEPOINT g;
SELECT t.eq(:'failed'::text, 'true', 'GUARD: refused when the insert''s own-request check (validate_join_request) changed');
SAVEPOINT g;
DROP FUNCTION IF EXISTS private_sec.join_request_starts_at_attempt_one() CASCADE;
ALTER TABLE public.join_requests DISABLE TRIGGER trg_validate_join_request_ins;
\set ON_ERROR_STOP 0
\ir ../migrations/20261206110000_join_request_starts_at_attempt_one.sql
\set ON_ERROR_STOP 1
\set failed :ERROR
ROLLBACK TO SAVEPOINT g;
SELECT t.eq(:'failed'::text, 'true', 'GUARD: refused when the insert''s own-request check is disabled');
SAVEPOINT g;
DROP FUNCTION IF EXISTS private_sec.join_request_starts_at_attempt_one() CASCADE;
DROP TRIGGER trg_enforce_join_request_resubmit_rules ON public.join_requests;
\set ON_ERROR_STOP 0
\ir ../migrations/20261206110000_join_request_starts_at_attempt_one.sql
\set ON_ERROR_STOP 1
\set failed :ERROR
ROLLBACK TO SAVEPOINT g;
SELECT t.eq(:'failed'::text, 'true', 'GUARD: refused when the resend''s trigger is gone');
SAVEPOINT g;
DROP FUNCTION IF EXISTS private_sec.join_request_starts_at_attempt_one() CASCADE;
CREATE TRIGGER zzz_probe BEFORE INSERT ON public.join_requests FOR EACH ROW EXECUTE FUNCTION public.validate_join_request();
\set ON_ERROR_STOP 0
\ir ../migrations/20261206110000_join_request_starts_at_attempt_one.sql
\set ON_ERROR_STOP 1
\set failed :ERROR
ROLLBACK TO SAVEPOINT g;
SELECT t.eq(:'failed'::text, 'true', 'GUARD: refused when a BEFORE INSERT row trigger would fire after it (zzz_probe) and could change the count again');
SAVEPOINT g;
DROP FUNCTION IF EXISTS private_sec.join_request_starts_at_attempt_one() CASCADE;
CREATE TRIGGER yy_probe BEFORE INSERT ON public.join_requests FOR EACH ROW EXECUTE FUNCTION public.validate_join_request();
\set ON_ERROR_STOP 0
\ir ../migrations/20261206110000_join_request_starts_at_attempt_one.sql
\set ON_ERROR_STOP 1
\set failed :ERROR
ROLLBACK TO SAVEPOINT g;
SELECT t.eq(:'failed'::text, 'false', 'GUARD: a BEFORE INSERT trigger that fires before it (yy_probe) does not stop the apply');
SAVEPOINT g;
DROP FUNCTION IF EXISTS private_sec.join_request_starts_at_attempt_one() CASCADE;
ALTER TABLE public.join_requests DISABLE ROW LEVEL SECURITY;
\set ON_ERROR_STOP 0
\ir ../migrations/20261206110000_join_request_starts_at_attempt_one.sql
\set ON_ERROR_STOP 1
\set failed :ERROR
ROLLBACK TO SAVEPOINT g;
SELECT t.eq(:'failed'::text, 'true', 'GUARD: refused when row level security is off');
SAVEPOINT g;
DROP FUNCTION IF EXISTS private_sec.join_request_starts_at_attempt_one() CASCADE;
CREATE POLICY zz_probe ON public.join_requests FOR INSERT TO authenticated WITH CHECK (true);
\set ON_ERROR_STOP 0
\ir ../migrations/20261206110000_join_request_starts_at_attempt_one.sql
\set ON_ERROR_STOP 1
\set failed :ERROR
ROLLBACK TO SAVEPOINT g;
SELECT t.eq(:'failed'::text, 'true', 'GUARD: refused when the table has another write rule');
SAVEPOINT g;
DROP FUNCTION IF EXISTS private_sec.join_request_starts_at_attempt_one() CASCADE;
ALTER POLICY "Players withdraw own join requests" ON public.join_requests
  USING (player_id = auth.uid() AND status <> 'rejected');
\set ON_ERROR_STOP 0
\ir ../migrations/20261206110000_join_request_starts_at_attempt_one.sql
\set ON_ERROR_STOP 1
\set failed :ERROR
ROLLBACK TO SAVEPOINT g;
SELECT t.eq(:'failed'::text, 'true', 'GUARD: refused when the player''s delete rule changed (the header''s delete paths depend on it)');

ROLLBACK;
