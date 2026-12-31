-- A player's asks to join a game are limited per player and per game on a record the player cannot delete, and the
-- host can let a player ask again (20261207110000_join_request_asks_per_player). Owner decisions 2026-12-06: "Per
-- player per game" (Cancel no longer resets the cap or cooldown), then "Host can let them ask again".
-- 1. Cancel (the app's delete of a pending request) no longer resets the count: each new request is counted, a fourth
--    ask is refused with the cap's sentence, a new request within 15 minutes of the previous ask waits, and the new
--    request shows its ask number (attempt_count).
-- 2. A declined request deleted through the API keeps the host's decline: the new request waits 15 minutes from it.
-- 3. The resend path: the count is seeded from the row's attempt_count, refused at 3 on the record, and not held to a
--    cooldown of the record's own (the row's rule from the decline governs).
-- 4. An approval resets the count: the host's approval, and an accepted invitation.
-- 5. Not counted: the host, a guardian (approve, decline, and guardian_cancel_child_game does not reset), the service
--    role, SECURITY DEFINER code and the table owner. A parent-only ask on an open game is not counted (rule 0); on a
--    game that requires approval, or with no settings row, it is.
-- 6. A removed player: the removal record governs (20261204100000), this record is not counted.
-- 7. The host's "Let them ask again" (host_allow_ask_again): who may call it, what it resets, the exact budget after it,
--    idempotency, a capped player with no request, a removed player (ok false).
-- 8. The host's list of players at the cap with no request (host_ask_limited_players): who may call it, who is listed
--    (not a player with a request, under the cap, removed, blocked either way, or on another game), the order, and that
--    "Let them ask again" takes the player off it.
-- 9. A deleted game or account takes its records with it.
-- 10. RLS and grants: no API role reads or writes the record or runs the trigger functions; the host functions are for
--     authenticated only.
-- 11. The definitions are pinned.
-- 12. The migration file itself (\ir): it applies on the state before it and backfills the record; its guard refuses a
--     second run, a half apply, a changed definition it relies on, a missing block check, a BEFORE INSERT trigger after
--     its own, and a changed write rule.
-- On a database without 20261207110000 the file still runs to the end: the record is read through pg_temp helpers that
-- answer 'no table', and the host functions through EXECUTE, which answer the error's text. Measured on a scratch
-- replay with the rollback applied: 117 of its 197 assertions fail (see the README row).
BEGIN;
SELECT t.person('host', 35), t.person('modr', 40), t.person('ana', 28), t.person('bob', 29), t.person('cal', 30),
       t.person('dee', 31), t.person('eve', 32), t.person('fay', 33), t.person('gus', 34), t.person('hal', 27),
       t.person('ivy', 26), t.person('jon', 25), t.person('kim', 24), t.person('lee', 23), t.person('max', 22),
       t.person('kid', 16), t.person('kidb', 15), t.person('mom', 42), t.person('oli', 21), t.person('pat', 36),
       t.person('quin', 37), t.person('ray', 38), t.person('sam', 39), t.person('tom', 41), t.person('uma', 43),
       t.person('vic', 44), t.person('wes', 45), t.person('xan', 46), t.person('yan', 47);
SELECT t.guardian('mom', 'kid');
SELECT t.guardian('mom', 'kidb');
INSERT INTO public.user_roles (user_id, role) VALUES (t.id('modr'), 'moderator');
SET LOCAL session_replication_role = replica;
INSERT INTO public.hosted_games (id, host_id, sport, title, date, max_players, price) VALUES
  ('gappr', t.id('host'), 'basketball', 'Approval run', now() + interval '3 days', 20, 0),
  ('gopen', t.id('host'), 'basketball', 'Open run',     now() + interval '3 days', 20, 0),
  ('gnoset', t.id('host'), 'basketball', 'No settings', now() + interval '3 days', 20, 0),
  ('gdel',  t.id('host'), 'basketball', 'Deleted run',  now() + interval '3 days', 20, 0);
INSERT INTO public.game_payment_settings (game_id, host_id, entry_fee, requires_approval) VALUES
  ('gappr', t.id('host'), 0, true), ('gopen', t.id('host'), 0, false), ('gdel', t.id('host'), 0, true);
-- Requests from before the migration (no record): dee declined at attempt 2 an hour ago; eve declined at 1 an hour ago.
INSERT INTO public.join_requests (id, game_id, host_id, player_id, status, idempotency_key, attempt_count, reviewed_at,
                                  last_rejected_at, created_at) VALUES
  (t.id('req-dee'), 'gappr', t.id('host'), t.id('dee'), 'rejected', 'join:gappr', 2, now() - interval '1 hour',
   now() - interval '1 hour', now() - interval '3 hours'),
  (t.id('req-eve'), 'gappr', t.id('host'), t.id('eve'), 'rejected', 'join:gappr', 1, now() - interval '1 hour',
   now() - interval '1 hour', now() - interval '3 hours');
-- xan is on gappr's roster through an approved request (the host can remove her; section 6).
INSERT INTO public.join_requests (id, game_id, host_id, player_id, status, idempotency_key, attempt_count, reviewed_at,
                                  created_at) VALUES
  (t.id('req-xan'), 'gappr', t.id('host'), t.id('xan'), 'approved', 'join:gappr', 1, now() - interval '2 hours',
   now() - interval '3 hours');
INSERT INTO public.game_participants (game_id, user_id) VALUES ('gopen', t.id('ivy')), ('gappr', t.id('xan'));
UPDATE public.hosted_games g SET joined = (SELECT count(*) FROM public.game_participants p WHERE p.game_id = g.id);
SET LOCAL session_replication_role = origin;

-- Whether 20261207110000's record is there.
CREATE FUNCTION pg_temp.has_rec() RETURNS boolean LANGUAGE sql AS $$
  SELECT to_regclass('private_sec.join_request_asks') IS NOT NULL $$;
-- The player's record for the game, read as the table owner: 'asks/last ask/last decline', each time 'never', 'now'
-- (this transaction, whose now() is frozen) or 'earlier'; 'none' with no record; 'no table' without the migration.
CREATE FUNCTION pg_temp.rec(game text, who text) RETURNS text LANGUAGE plpgsql AS $$
DECLARE r text;
BEGIN
  IF NOT pg_temp.has_rec() THEN RETURN 'no table'; END IF;
  EXECUTE $q$SELECT asks || '/' || CASE WHEN last_ask_at IS NULL THEN 'never' WHEN last_ask_at = now() THEN 'now' ELSE 'earlier' END
                         || '/' || CASE WHEN last_declined_at IS NULL THEN 'never' WHEN last_declined_at = now() THEN 'now' ELSE 'earlier' END
               FROM private_sec.join_request_asks WHERE game_id = $1 AND player_id = $2$q$ INTO r USING game, t.id(who);
  RETURN coalesce(r, 'none');
END $$;
-- Move the record's stamps back by `ago` (both, or only the last ask), or set its count (setup, as the table owner).
CREATE FUNCTION pg_temp.past_ask(game text, who text, ago interval) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF pg_temp.has_rec() THEN
    EXECUTE 'UPDATE private_sec.join_request_asks SET last_ask_at = now() - $3,
                    last_declined_at = CASE WHEN last_declined_at IS NOT NULL THEN least(last_declined_at, now() - $3) END WHERE game_id = $1 AND player_id = $2'
      USING game, t.id(who), ago;
  END IF;
END $$;
CREATE FUNCTION pg_temp.past_only_ask(game text, who text, ago interval) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF pg_temp.has_rec() THEN
    EXECUTE 'UPDATE private_sec.join_request_asks SET last_ask_at = now() - $3 WHERE game_id = $1 AND player_id = $2'
      USING game, t.id(who), ago;
  END IF;
END $$;
CREATE FUNCTION pg_temp.past_decline(game text, who text, ago interval) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF pg_temp.has_rec() THEN
    EXECUTE 'UPDATE private_sec.join_request_asks SET last_declined_at = now() - $3 WHERE game_id = $1 AND player_id = $2'
      USING game, t.id(who), ago;
  END IF;
END $$;
CREATE FUNCTION pg_temp.set_asks(game text, who text, n int) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF pg_temp.has_rec() THEN
    EXECUTE 'INSERT INTO private_sec.join_request_asks (game_id, player_id, asks) VALUES ($1, $2, $3)
             ON CONFLICT (game_id, player_id) DO UPDATE SET asks = EXCLUDED.asks' USING game, t.id(who), n;
  END IF;
END $$;
-- Move a request's last decline back past the request row's own 15-minute resend cooldown (setup, as the table owner).
CREATE FUNCTION pg_temp.past_cooldown(game text, who text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  SET LOCAL session_replication_role = replica;
  UPDATE public.join_requests SET last_rejected_at = now() - interval '1 hour' WHERE game_id = game AND player_id = t.id(who);
  SET LOCAL session_replication_role = origin;
END $$;
-- The player asks, as the app's createJoinRequest does: a new request; on a unique violation, the declined one sent
-- again (status only), or the existing pending or approved one kept. 'sent', 'resent', 'kept', or the refusal's text.
-- ask_code answers the refusal's SQLSTATE instead.
CREATE FUNCTION pg_temp.ask_key(game text, who text, k text) RETURNS text LANGUAGE plpgsql AS $$
DECLARE n int;
BEGIN
  PERFORM t.as_user(t.id(who));
  BEGIN
    INSERT INTO public.join_requests (game_id, host_id, player_id, idempotency_key)
    VALUES (game, t.id('host'), t.id(who), k);
    PERFORM t.reset();
    RETURN 'sent';
  EXCEPTION
    WHEN unique_violation THEN NULL;
    WHEN OTHERS THEN PERFORM t.reset(); RETURN SQLERRM;
  END;
  BEGIN
    UPDATE public.join_requests SET status = 'pending' WHERE game_id = game AND player_id = t.id(who) AND status = 'rejected';
    GET DIAGNOSTICS n = ROW_COUNT;
  EXCEPTION WHEN OTHERS THEN PERFORM t.reset(); RETURN SQLERRM; END;
  PERFORM t.reset();
  RETURN CASE WHEN n = 1 THEN 'resent' ELSE 'kept' END;
END $$;
CREATE FUNCTION pg_temp.ask(game text, who text) RETURNS text LANGUAGE sql AS $$
  SELECT pg_temp.ask_key(game, who, 'join:' || game) $$;
CREATE FUNCTION pg_temp.ask_code(game text, who text) RETURNS text LANGUAGE plpgsql AS $$
BEGIN
  PERFORM t.as_user(t.id(who));
  BEGIN
    INSERT INTO public.join_requests (game_id, host_id, player_id, idempotency_key)
    VALUES (game, t.id('host'), t.id(who), 'join:' || game);
  EXCEPTION WHEN OTHERS THEN PERFORM t.reset(); RETURN SQLSTATE; END;
  PERFORM t.reset(); RETURN 'sent';
END $$;
-- The player's Cancel (cancelMyJoinRequest: a pending request) or any delete through the API: rows deleted.
CREATE FUNCTION pg_temp.cancel(game text, who text) RETURNS int LANGUAGE plpgsql AS $$
DECLARE n int;
BEGIN
  PERFORM t.as_user(t.id(who));
  n := t.changed(format($q$DELETE FROM public.join_requests WHERE game_id = %L AND player_id = %L AND status = 'pending'$q$,
                        game, t.id(who)));
  PERFORM t.reset();
  RETURN n;
END $$;
CREATE FUNCTION pg_temp.del(game text, who text) RETURNS int LANGUAGE plpgsql AS $$
DECLARE n int;
BEGIN
  PERFORM t.as_user(t.id(who));
  n := t.changed(format($q$DELETE FROM public.join_requests WHERE game_id = %L AND player_id = %L$q$, game, t.id(who)));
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
-- The request's status and count, read as the table owner: 'pending/1', or 'none'.
CREATE FUNCTION pg_temp.att(game text, who text) RETURNS text LANGUAGE sql AS $$
  SELECT coalesce((SELECT status || '/' || attempt_count FROM public.join_requests WHERE game_id = game AND player_id = t.id(who)),
                  'none') $$;
-- How many more asks the player gets on a declined request: the host says no, the row's cooldown passes, the player
-- sends it again, until a resend is refused (at most 10 rounds).
CREATE FUNCTION pg_temp.budget(game text, who text) RETURNS int LANGUAGE plpgsql AS $$
DECLARE n int := 0;
BEGIN
  FOR i IN 1 .. 10 LOOP
    PERFORM pg_temp.decide(game, who, 'rejected');
    PERFORM pg_temp.past_cooldown(game, who);
    IF pg_temp.ask(game, who) <> 'resent' THEN RETURN n; END IF;
    n := n + 1;
  END LOOP;
  RETURN n;
END $$;
-- The host's "Let them ask again", called as `caller` ('' for a signed-out API call, NULL for an anonymous visitor):
-- the answer as text, or the error's text (also when the function does not exist).
CREATE FUNCTION pg_temp.allow(game text, who text, caller text) RETURNS text LANGUAGE plpgsql AS $$
DECLARE r text;
BEGIN
  IF caller IS NULL THEN PERFORM t.as_anon();
  ELSIF caller = '' THEN
    PERFORM set_config('request.jwt.claim.sub', '', true);
    EXECUTE 'SET LOCAL ROLE authenticated';
  ELSIF caller = 'service' THEN PERFORM t.as_service();
  ELSE PERFORM t.as_user(t.id(caller));
  END IF;
  BEGIN
    EXECUTE 'SELECT public.host_allow_ask_again($1, $2)::text' INTO r USING game, t.id(who);
  EXCEPTION WHEN OTHERS THEN PERFORM t.reset(); RETURN SQLERRM; END;
  PERFORM t.reset();
  RETURN r;
END $$;
CREATE FUNCTION pg_temp.invite(game text, who text) RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE i uuid;
BEGIN
  INSERT INTO public.game_invites (game_id, host_id, invitee_id, created_at)
  VALUES (game, t.id('host'), t.id(who), now() + interval '1 second') RETURNING id INTO i;
  RETURN i;
END $$;
CREATE FUNCTION pg_temp.accept(inv uuid, who text) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE r jsonb;
BEGIN PERFORM t.as_user(t.id(who)); r := public.game_respond_invite(inv, true); PERFORM t.reset(); RETURN r; END $$;
CREATE FUNCTION pg_temp.remove(game text, who text) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE r jsonb;
BEGIN PERFORM t.as_user(t.id('host')); r := public.host_remove_player(game, t.id(who)); PERFORM t.reset(); RETURN r; END $$;
CREATE FUNCTION pg_temp.as_service_for(who text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM set_config('request.jwt.claim.sub', t.id(who)::text, true);
  PERFORM set_config('request.jwt.claim.role', 'service_role', true);
  EXECUTE 'SET LOCAL ROLE service_role';
END $$;
-- SECURITY DEFINER code that writes the signed-in player's request, as game_respond_invite does. Rolled back with the
-- test.
CREATE FUNCTION t.ask_as_definer_1001(game text) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $$
BEGIN
  INSERT INTO public.join_requests (game_id, host_id, player_id, idempotency_key)
  SELECT g.id, g.host_id, auth.uid(), 'definer:' || g.id FROM public.hosted_games g WHERE g.id = game;
END $$;

-- ================= 1. Cancel no longer resets the count =================
SELECT t.eq(pg_temp.ask('gappr', 'ana'), 'sent', 'ana asks, as the app does');
SELECT t.eq(pg_temp.rec('gappr', 'ana'), '1/now/never', 'COUNT: the ask is counted and stamped on her record');
SELECT t.eq(pg_temp.att('gappr', 'ana'), 'pending/1', 'SHOWN: her first request is attempt 1');
SELECT t.eq(pg_temp.cancel('gappr', 'ana'), 1, 'CANCEL: she taps Cancel, which deletes her pending request');
SELECT t.eq(pg_temp.rec('gappr', 'ana'), '1/now/never', 'COUNT: the record outlives the deleted request');
SELECT t.eq(pg_temp.ask('gappr', 'ana'), 'Please wait 900 seconds before resubmitting this request.',
  'COOLDOWN: asking again at once waits 15 minutes from her previous ask, in the row''s own sentence');
SELECT t.eq(pg_temp.ask_code('gappr', 'ana'), 'P0001', 'COOLDOWN: refused with P0001, as the row''s cooldown');
SELECT t.eq(pg_temp.att('gappr', 'ana'), 'none', 'and the refused insert left no request behind');
SELECT t.eq(pg_temp.rec('gappr', 'ana'), '1/now/never', 'COUNT: a refused ask is not counted');
SELECT pg_temp.past_ask('gappr', 'ana', interval '10 minutes');
SELECT t.eq(pg_temp.ask('gappr', 'ana'), 'Please wait 300 seconds before resubmitting this request.',
  'COOLDOWN: the wait counts down from the previous ask (5 minutes left: 300 seconds)');
SELECT pg_temp.past_ask('gappr', 'ana', interval '1 hour');
SELECT t.eq(pg_temp.ask('gappr', 'ana'), 'sent', 'after 15 minutes she asks again');
SELECT t.eq(pg_temp.att('gappr', 'ana'), 'pending/2',
  'SHOWN: the new request carries her ask number, 2 (the app reads it as a resubmission)');
SELECT t.eq(pg_temp.rec('gappr', 'ana'), '2/now/never', 'COUNT: the second ask');
SELECT t.eq(pg_temp.cancel('gappr', 'ana'), 1, 'she cancels again');
SELECT pg_temp.past_ask('gappr', 'ana', interval '1 hour');
SELECT t.eq(pg_temp.ask('gappr', 'ana'), 'sent', 'and asks a third time');
SELECT t.eq(pg_temp.att('gappr', 'ana'), 'pending/3', 'SHOWN: attempt 3, so the app''s cap banner reads the cap');
SELECT t.eq(pg_temp.ask('gappr', 'ana'), 'kept', 'a double tap meets her pending request (23505) and is kept, as the app expects');
SELECT t.eq(pg_temp.rec('gappr', 'ana'), '3/now/never', 'COUNT: the double tap is not counted');
SELECT t.eq(pg_temp.cancel('gappr', 'ana'), 1, 'she cancels her third ask');
SELECT pg_temp.past_ask('gappr', 'ana', interval '1 hour');
SELECT t.eq(pg_temp.ask('gappr', 'ana'), 'You have reached the maximum of 3 resubmit attempts for this game.',
  'CAP: a fourth ask after Cancel is refused with the row''s cap sentence (the gap 983 recorded as OPEN is closed)');
SELECT t.eq(pg_temp.ask_code('gappr', 'ana'), 'P0001', 'CAP: refused with P0001');
SELECT t.eq(pg_temp.rec('gappr', 'ana'), '3/earlier/never', 'CAP: the refused asks are not counted or stamped');

-- ================= 2. a declined request deleted through the API keeps the decline =================
SELECT t.eq(pg_temp.ask('gappr', 'bob'), 'sent', 'bob asks');
SELECT t.eq(pg_temp.decide('gappr', 'bob', 'rejected'), 1, 'the host says no');
SELECT t.eq(pg_temp.rec('gappr', 'bob'), '1/now/now', 'DECLINE: the decline is stamped on his record');
SELECT t.eq(pg_temp.del('gappr', 'bob'), 1, 'DELETE: he deletes his declined request through the API (still allowed)');
SELECT pg_temp.past_only_ask('gappr', 'bob', interval '1 hour');
SELECT t.eq(pg_temp.ask('gappr', 'bob'), 'Please wait 900 seconds before resubmitting this request.',
  'DECLINE: his previous ask an hour ago, a new request still waits 15 minutes from the host''s decline');
SELECT pg_temp.past_decline('gappr', 'bob', interval '12 minutes');
SELECT t.eq(pg_temp.ask('gappr', 'bob'), 'Please wait 180 seconds before resubmitting this request.',
  'DECLINE: counting down from the decline (3 minutes left: 180 seconds)');
SELECT pg_temp.past_decline('gappr', 'bob', interval '1 hour');
SELECT t.eq(pg_temp.ask('gappr', 'bob'), 'sent', 'after it he asks again');
SELECT t.eq(pg_temp.att('gappr', 'bob') || ' ' || pg_temp.rec('gappr', 'bob'), 'pending/2 2/now/earlier',
  'COUNT: the new request is his second ask, on the request and the record');

-- ================= 3. the resend path =================
SELECT t.eq(pg_temp.rec('gappr', 'dee'), 'none', 'dee''s declined request (attempt 2) is from before the record');
SELECT t.eq(pg_temp.ask('gappr', 'dee'), 'resent', 'RESEND: she sends it again (the row''s cooldown has passed)');
SELECT t.eq(pg_temp.att('gappr', 'dee') || ' ' || pg_temp.rec('gappr', 'dee'), 'pending/3 3/now/never',
  'SEED: the record starts from the row''s count: this resend is her third ask');
SELECT t.eq(pg_temp.decide('gappr', 'dee', 'rejected'), 1, 'the host says no');
SELECT pg_temp.past_cooldown('gappr', 'dee');
SELECT t.eq(pg_temp.ask('gappr', 'dee'), 'You have reached the maximum of 3 resubmit attempts for this game.',
  'RESEND: a fourth is refused (by the row''s cap, which answers first)');
SELECT pg_temp.set_asks('gappr', 'eve', 3);
SELECT t.eq(pg_temp.att('gappr', 'eve'), 'rejected/1', 'eve''s declined request is at attempt 1, her record at 3 asks');
SELECT t.eq(pg_temp.ask('gappr', 'eve'), 'You have reached the maximum of 3 resubmit attempts for this game.',
  'CAP: a resend is refused when the record is at 3, although the row would allow two more');
SELECT t.eq(pg_temp.att('gappr', 'eve'), 'rejected/1', 'CAP: the request stays declined at 1');
SELECT t.eq(pg_temp.ask('gappr', 'fay'), 'sent', 'fay asks');
SELECT t.eq(pg_temp.decide('gappr', 'fay', 'rejected'), 1, 'the host says no');
SELECT pg_temp.past_cooldown('gappr', 'fay');
SELECT t.eq(pg_temp.ask('gappr', 'fay'), 'resent',
  'RESEND: with the row''s cooldown passed she sends it again; her record''s stamps (this minute) do not hold a resend');
SELECT t.eq(pg_temp.att('gappr', 'fay') || ' ' || pg_temp.rec('gappr', 'fay'), 'pending/2 2/now/now',
  'RESEND: the resend is counted: ask 2 on the request and the record');
SELECT t.eq(pg_temp.decide('gappr', 'fay', 'rejected'), 1, 'the host says no again');
SELECT t.ok(pg_temp.ask('gappr', 'fay') LIKE 'Please wait % seconds before resubmitting this request.',
  'RESEND: a resend straight after a decline still waits for the row''s own cooldown, as before');

-- ================= 4. an approval resets the count =================
SELECT t.eq(pg_temp.ask('gappr', 'gus'), 'sent', 'gus asks');
SELECT t.eq(pg_temp.cancel('gappr', 'gus'), 1, 'cancels');
SELECT pg_temp.past_ask('gappr', 'gus', interval '1 hour');
SELECT t.eq(pg_temp.ask('gappr', 'gus'), 'sent', 'and asks again');
SELECT t.eq(pg_temp.rec('gappr', 'gus'), '2/now/never', 'two asks on his record');
SELECT t.eq(pg_temp.decide('gappr', 'gus', 'approved'), 1, 'the host approves');
SELECT t.eq(pg_temp.rec('gappr', 'gus'), 'none', 'RESET: the host''s approval deletes the record');
SELECT t.eq(pg_temp.del('gappr', 'gus'), 1, 'he leaves (his approved request is deleted)');
SELECT t.eq(pg_temp.ask('gappr', 'gus'), 'sent', 'RESET: and may ask again at once');
SELECT t.eq(pg_temp.att('gappr', 'gus'), 'pending/1', 'RESET: as a first ask');
SELECT pg_temp.set_asks('gappr', 'hal', 3);
SELECT t.eq(pg_temp.ask('gappr', 'hal'), 'You have reached the maximum of 3 resubmit attempts for this game.',
  'hal is at the cap with no request');
SELECT t.eq(pg_temp.accept(pg_temp.invite('gappr', 'hal'), 'hal') ->> 'status', 'accepted', 'INVITE: he accepts the host''s invitation');
SELECT t.eq(pg_temp.att('gappr', 'hal') || ' ' || pg_temp.rec('gappr', 'hal'), 'approved/1 none',
  'INVITE: the accept is not counted, and its approval deletes the record');

-- ================= 5. who is not counted =================
SELECT t.as_user(t.id('host'));
SELECT t.throws($q$INSERT INTO public.join_requests (game_id, host_id, player_id, idempotency_key)
                  VALUES ('gappr', t.id('host'), t.id('jon'), 'host-for-jon')$q$,
  'Cannot create a join request for another player', 'HOST: the host cannot write a request for a player, as before');
SELECT t.reset();
SELECT t.eq(pg_temp.rec('gappr', 'jon'), 'none', 'HOST: and nothing is counted');
SELECT t.eq(pg_temp.rec('gappr', 'bob'), '2/now/earlier', 'HOST: the host''s decline earlier counted no ask (bob)');
-- A guarded minor on a game that needs the host's approval: her own asks count; her guardian's answers do not.
SELECT t.eq(pg_temp.ask('gappr', 'kid'), 'sent', 'kid (16) asks');
SELECT t.eq(pg_temp.rec('gappr', 'kid'), '1/now/never', 'YOUTH: a guarded minor''s own ask is counted');
SELECT t.as_user(t.id('mom'));
SELECT t.lives($q$SELECT public.guardian_approve_join_request(
                    (SELECT id FROM public.join_requests WHERE game_id = 'gappr' AND player_id = t.id('kid')), true)$q$,
  'GUARDIAN: her guardian approves it');
SELECT t.reset();
SELECT t.eq(pg_temp.rec('gappr', 'kid'), '1/now/never', 'GUARDIAN: the guardian''s approval is not an ask');
SELECT t.as_user(t.id('mom'));
SELECT t.lives($q$SELECT public.guardian_cancel_child_game(t.id('kid'), 'gappr')$q$,
  'GUARDIAN: her guardian cancels her request (guardian_cancel_child_game deletes a pending one)');
SELECT t.reset();
SELECT t.eq(pg_temp.att('gappr', 'kid') || ' ' || pg_temp.rec('gappr', 'kid'), 'none 1/now/never',
  'GUARDIAN: the request is gone and the count is not reset');
SELECT t.eq(pg_temp.ask('gappr', 'kid'), 'Please wait 900 seconds before resubmitting this request.',
  'GUARDIAN: so her next ask waits 15 minutes from her previous one');
SELECT pg_temp.past_ask('gappr', 'kid', interval '1 hour');
SELECT t.eq(pg_temp.ask('gappr', 'kid'), 'sent', 'she asks again');
SELECT t.as_user(t.id('mom'));
SELECT t.lives($q$SELECT public.guardian_approve_join_request(
                    (SELECT id FROM public.join_requests WHERE game_id = 'gappr' AND player_id = t.id('kid')), false)$q$,
  'GUARDIAN: her guardian says no');
SELECT t.reset();
SELECT t.eq(pg_temp.rec('gappr', 'kid'), '2/now/now', 'GUARDIAN: the guardian''s no is a decline (stamped), not an ask');
-- The service role, SECURITY DEFINER code and the table owner write the player's request: not counted.
SELECT pg_temp.as_service_for('lee');
SELECT t.lives($q$INSERT INTO public.join_requests (game_id, host_id, player_id, idempotency_key)
                  VALUES ('gappr', t.id('host'), t.id('lee'), 'service:gappr')$q$,
  'SERVICE: the service role writes lee''s request');
SELECT t.reset();
SELECT t.eq(pg_temp.rec('gappr', 'lee'), 'none', 'SERVICE: not counted');
SELECT pg_temp.set_asks('gappr', 'kim', 3);
SELECT t.as_user(t.id('kim'));
SELECT t.lives($q$SELECT t.ask_as_definer_1001('gappr')$q$,
  'DEFINER: SECURITY DEFINER code writes kim''s request although she is at the cap');
SELECT t.reset();
SELECT t.eq(pg_temp.att('gappr', 'kim') || ' ' || pg_temp.rec('gappr', 'kim'), 'pending/1 3/never/never',
  'DEFINER: not refused, not counted, and the request keeps attempt 1');
SELECT set_config('request.jwt.claim.sub', t.id('max')::text, true);
SELECT t.lives($q$INSERT INTO public.join_requests (game_id, host_id, player_id, idempotency_key)
                  VALUES ('gappr', t.id('host'), t.id('max'), 'owner:gappr')$q$,
  'OWNER: the table owner writes max''s request');
SELECT t.reset();
SELECT t.eq(pg_temp.rec('gappr', 'max'), 'none', 'OWNER: not counted');
-- Rule 0: a guarded minor's ask to her parent on an open game is not counted; elsewhere the key exempts nothing.
SELECT t.eq(pg_temp.ask_key('gopen', 'kidb', 'guardian-only:gopen'), 'sent', 'kidb (15) asks her parent on the open game');
SELECT t.eq(pg_temp.att('gopen', 'kidb') || ' ' || pg_temp.rec('gopen', 'kidb'), 'pending/1 none',
  'PARENT: a parent-only ask on an open game is not counted');
SELECT t.eq(pg_temp.del('gopen', 'kidb') || '/' || pg_temp.ask_key('gopen', 'kidb', 'guardian-only:gopen')
            || '/' || pg_temp.del('gopen', 'kidb') || '/' || pg_temp.ask_key('gopen', 'kidb', 'guardian-only:gopen')
            || '/' || pg_temp.del('gopen', 'kidb') || '/' || pg_temp.ask_key('gopen', 'kidb', 'guardian-only:gopen')
            || '/' || pg_temp.del('gopen', 'kidb') || '/' || pg_temp.ask_key('gopen', 'kidb', 'guardian-only:gopen'),
  '1/sent/1/sent/1/sent/1/sent',
  'PARENT: four leave-and-ask-again cycles in a row are never held (Leave deletes the parent-only ask)');
SELECT t.eq(pg_temp.att('gopen', 'kidb') || ' ' || pg_temp.rec('gopen', 'kidb'), 'pending/1 none', 'PARENT: still not counted');
SELECT t.eq(pg_temp.ask_key('gappr', 'kidb', 'guardian-only:gappr'), 'sent', 'the same key on a game that needs approval');
SELECT t.eq(pg_temp.rec('gappr', 'kidb'), '1/now/never', 'PARENT: is counted there (the host sees it)');
SELECT t.eq(pg_temp.ask_key('gnoset', 'kidb', 'guardian-only:gnoset'), 'sent', 'and on a game with no settings row');
SELECT t.eq(pg_temp.rec('gnoset', 'kidb'), '1/now/never', 'PARENT: is counted there too (no row means approval required)');
SELECT t.eq(pg_temp.ask('gopen', 'oli'), 'sent', 'oli (an adult) asks on the open game with the ordinary key');
SELECT t.eq(pg_temp.rec('gopen', 'oli'), '1/now/never', 'PARENT: an ordinary ask on an open game is counted');

-- ================= 6. a removed player: the removal record governs =================
SELECT t.eq(pg_temp.remove('gopen', 'ivy') ->> 'removed', 'true', 'ivy is removed from the open game');
SELECT t.eq(pg_temp.ask('gopen', 'ivy'), 'sent', 'REMOVED: she asks to come back');
SELECT t.eq((SELECT asks FROM public.game_removals WHERE game_id = 'gopen' AND user_id = t.id('ivy')), 1,
  'REMOVED: the removal record counts the ask (20261204100000, unchanged)');
SELECT t.eq(pg_temp.rec('gopen', 'ivy') || ' ' || pg_temp.att('gopen', 'ivy'), 'none pending/1',
  'REMOVED: this record is not written, and her request starts at 1');
SELECT t.eq(pg_temp.allow('gopen', 'ivy', 'host'), '{"ok": false, "reset": false}',
  'ALLOW: the host''s "let them ask again" changes nothing for a removed player (her way back is the invitation)');
-- A removed player with a request: host_remove_player declines it (the decline is stamped on this record, for any
-- role, before the removal record exists), and then the removal record governs.
SELECT t.eq(pg_temp.remove('gappr', 'xan') ->> 'request_declined', 'true', 'xan (approved, seated) is removed: her request is declined');
SELECT t.eq(pg_temp.rec('gappr', 'xan'), '0/never/now',
  'REMOVED: the removal''s decline is stamped on this record (no ask counted); nothing reads it while the removal stands');
SELECT pg_temp.past_cooldown('gappr', 'xan');
SELECT t.eq(pg_temp.ask('gappr', 'xan'), 'resent', 'REMOVED: she sends her declined request again (the row''s cooldown passed)');
SELECT t.eq((SELECT asks FROM public.game_removals WHERE game_id = 'gappr' AND user_id = t.id('xan')) || ' '
            || pg_temp.rec('gappr', 'xan'), '1 0/never/now',
  'REMOVED: counted on the removal record only; this record is not counted (and its decline stamp does not hold her)');
SELECT t.eq(pg_temp.allow('gappr', 'xan', 'host'), '{"ok": false, "reset": false}',
  'ALLOW: no reset for her either, while the removal stands');
SELECT t.eq(pg_temp.decide('gappr', 'xan', 'approved'), 1, 'the host lets her back (approves)');
SELECT t.eq(coalesce((SELECT 'removed' FROM public.game_removals WHERE game_id = 'gappr' AND user_id = t.id('xan')), 'lifted')
            || ' ' || pg_temp.rec('gappr', 'xan'), 'lifted none',
  'RESET: the approval lifts the removal and deletes this record too');

-- ================= 7. let them ask again =================
SELECT t.eq(pg_temp.allow('gappr', 'ana', 'host'), '{"ok": true, "reset": true}',
  'ALLOW: the host lets ana (at the cap, no request) ask again');
SELECT t.eq(pg_temp.rec('gappr', 'ana'), 'none', 'ALLOW: her record is gone');
SELECT t.eq(pg_temp.ask('gappr', 'ana'), 'sent', 'ALLOW: she asks at once');
SELECT t.eq(pg_temp.att('gappr', 'ana'), 'pending/1', 'ALLOW: as a first ask');
-- A declined request at the cap.
SELECT t.eq(pg_temp.ask('gappr', 'pat'), 'sent', 'pat asks');
SELECT t.eq(pg_temp.budget('gappr', 'pat'), 2, 'the host says no three times, between two resends');
SELECT t.eq(pg_temp.att('gappr', 'pat') || ' ' || pg_temp.rec('gappr', 'pat'), 'rejected/3 3/now/now',
  'pat''s declined request is at the cap');
SELECT t.eq(pg_temp.allow('gappr', 'pat', 'pat'), 'NOT_GAME_HOST', 'ALLOW: the player cannot do it');
SELECT t.eq(pg_temp.allow('gappr', 'pat', 'quin'), 'NOT_GAME_HOST', 'ALLOW: nor another member');
SELECT t.eq(pg_temp.allow('nogame', 'pat', 'host'), 'NOT_GAME_HOST', 'ALLOW: a game that does not exist answers the same');
SELECT t.eq(pg_temp.allow('gappr', 'pat', ''), 'AUTH_REQUIRED', 'ALLOW: a signed-out call is refused');
SELECT t.ok(pg_temp.allow('gappr', 'pat', NULL) LIKE 'permission denied%', 'ALLOW: an anonymous visitor cannot call it');
SELECT t.ok(pg_temp.allow('gappr', 'pat', 'service') LIKE 'permission denied%', 'ALLOW: nor the service role (authenticated only)');
SELECT t.eq(pg_temp.att('gappr', 'pat') || ' ' || pg_temp.rec('gappr', 'pat'), 'rejected/3 3/now/now', 'ALLOW: the refusals changed nothing');
SELECT t.eq(pg_temp.allow('gappr', 'pat', 'host'), '{"ok": true, "reset": true}', 'ALLOW: the host lets pat ask again');
SELECT t.eq((SELECT status || '/' || attempt_count || '/' || (last_rejected_at IS NULL)::text FROM public.join_requests
              WHERE game_id = 'gappr' AND player_id = t.id('pat')) || ' ' || pg_temp.rec('gappr', 'pat'),
  'rejected/1/true none',
  'ALLOW: the request stays declined, at attempt 1 with no cooldown, and the record is gone');
SELECT t.eq(pg_temp.allow('gappr', 'pat', 'host'), '{"ok": true, "reset": false}', 'ALLOW: a second call changes nothing');
SELECT t.eq(pg_temp.ask('gappr', 'pat'), 'resent', 'ALLOW: pat sends it again at once');
SELECT t.eq(pg_temp.att('gappr', 'pat') || ' ' || pg_temp.rec('gappr', 'pat'), 'pending/2 2/now/never',
  'ALLOW: as the second ask of a new request''s budget');
SELECT t.eq(pg_temp.budget('gappr', 'pat'), 1, 'ALLOW: so after the reset she has two asks in all (this one and one more)');
SELECT t.eq(pg_temp.allow('gappr', 'pat', 'modr'), '{"ok": true, "reset": true}', 'ALLOW: a moderator may do it too');
SELECT t.eq(pg_temp.att('gappr', 'pat'), 'rejected/1', 'ALLOW: same result');
-- A pending request at the cap (the third ask, not answered yet).
SELECT t.eq(pg_temp.ask('gappr', 'yan'), 'sent', 'yan asks');
SELECT t.eq(pg_temp.decide('gappr', 'yan', 'rejected'), 1, 'the host says no');
SELECT pg_temp.past_cooldown('gappr', 'yan');
SELECT t.eq(pg_temp.ask('gappr', 'yan'), 'resent', 'she sends it again');
SELECT t.eq(pg_temp.decide('gappr', 'yan', 'rejected'), 1, 'the host says no again');
SELECT pg_temp.past_cooldown('gappr', 'yan');
SELECT t.eq(pg_temp.ask('gappr', 'yan'), 'resent', 'she sends it a third time');
SELECT t.eq(pg_temp.att('gappr', 'yan') || ' ' || pg_temp.rec('gappr', 'yan'), 'pending/3 3/now/now', 'her third ask is pending');
SELECT t.eq(pg_temp.allow('gappr', 'yan', 'host'), '{"ok": true, "reset": true}', 'ALLOW: the host resets her pending request');
SELECT t.eq(pg_temp.att('gappr', 'yan') || ' ' || pg_temp.rec('gappr', 'yan'), 'pending/1 none',
  'ALLOW: it stays pending, now at attempt 1, and the record is gone');
SELECT t.eq(pg_temp.decide('gappr', 'yan', 'rejected'), 1, 'the host says no after all');
SELECT pg_temp.past_cooldown('gappr', 'yan');
SELECT t.eq(pg_temp.ask('gappr', 'yan') || ' ' || pg_temp.att('gappr', 'yan'), 'resent pending/2',
  'ALLOW: so she may send it again (without the reset the row''s cap would refuse it)');

-- ================= 8. the host's list of players at the cap with no request =================
-- The host's list (host_ask_limited_players), called as `caller` (as pg_temp.allow): 'name:asks:last ask' in the
-- function's own order ('now', 'earlier' or 'never'), '' for none, or the error's text (also when it does not exist).
CREATE FUNCTION pg_temp.limited(game text, caller text) RETURNS text LANGUAGE plpgsql AS $$
DECLARE r text;
BEGIN
  IF caller IS NULL THEN PERFORM t.as_anon();
  ELSIF caller = '' THEN
    PERFORM set_config('request.jwt.claim.sub', '', true);
    EXECUTE 'SET LOCAL ROLE authenticated';
  ELSIF caller = 'service' THEN PERFORM t.as_service();
  ELSE PERFORM t.as_user(t.id(caller));
  END IF;
  BEGIN
    EXECUTE $q$SELECT coalesce(string_agg(l.player_id::text || ':' || l.asks || ':'
                                          || CASE WHEN l.last_ask_at IS NULL THEN 'never' WHEN l.last_ask_at = now() THEN 'now'
                                                  ELSE 'earlier' END, ',' ORDER BY l.n), '')
                 FROM public.host_ask_limited_players($1) WITH ORDINALITY AS l(player_id, asks, last_ask_at, n)$q$
      INTO r USING game;
  EXCEPTION WHEN OTHERS THEN PERFORM t.reset(); RETURN SQLERRM; END;
  PERFORM t.reset();
  FOREACH caller IN ARRAY ARRAY['ana', 'dee', 'eve', 'kim', 'zed', 'abe', 'bea', 'cid', 'dan', 'fox', 'gil', 'hem', 'ned'] LOOP
    r := replace(r, t.id(caller)::text, caller);
  END LOOP;
  RETURN r;
END $$;
SELECT t.person('zed', 30), t.person('abe', 30), t.person('bea', 30), t.person('cid', 30), t.person('dan', 30),
       t.person('fox', 30), t.person('gil', 30), t.person('hem', 30), t.person('ned', 30);
SELECT t.eq(pg_temp.limited('gappr', 'host'), '',
  'LIST: no one yet: the players at the cap so far all have a request (eve and dee declined, kim pending)');
-- zed asks three times and cancels each, so she has no request for the host to see.
SELECT t.eq(pg_temp.ask('gappr', 'zed') || '/' || pg_temp.cancel('gappr', 'zed'), 'sent/1', 'zed asks and cancels');
SELECT pg_temp.past_ask('gappr', 'zed', interval '1 hour');
SELECT t.eq(pg_temp.ask('gappr', 'zed') || '/' || pg_temp.cancel('gappr', 'zed'), 'sent/1', 'twice');
SELECT pg_temp.past_ask('gappr', 'zed', interval '1 hour');
SELECT t.eq(pg_temp.ask('gappr', 'zed') || '/' || pg_temp.cancel('gappr', 'zed'), 'sent/1', 'three times');
SELECT t.eq(pg_temp.att('gappr', 'zed') || ' ' || pg_temp.rec('gappr', 'zed'), 'none 3/now/never',
  'zed is at the cap with no request');
SELECT t.eq(pg_temp.limited('gappr', 'host'), 'zed:3:now', 'LIST: the host finds her');
-- Setup on the record (as the table owner): fox at the cap, her last ask an hour ago; gil and hem at the cap, never
-- stamped; abe under it; ned removed; bea blocked by the host; cid blocked the host; dan at the cap on another game.
SELECT pg_temp.set_asks('gappr', 'fox', 3), pg_temp.past_only_ask('gappr', 'fox', interval '1 hour'),
       pg_temp.set_asks('gappr', 'gil', 3), pg_temp.set_asks('gappr', 'hem', 3), pg_temp.set_asks('gappr', 'abe', 2),
       pg_temp.set_asks('gappr', 'ned', 3), pg_temp.set_asks('gappr', 'bea', 3), pg_temp.set_asks('gappr', 'cid', 3),
       pg_temp.set_asks('gopen', 'dan', 3);
INSERT INTO public.game_removals (game_id, user_id) VALUES ('gappr', t.id('ned'));
INSERT INTO public.user_blocks (blocker_id, blocked_id) VALUES (t.id('host'), t.id('bea')), (t.id('cid'), t.id('host'));
-- On the other game only: fox has a pending request and gil a removal. Neither is about gappr, so both stay on its list
-- (the request and removal filters are per game). Written with triggers off: only the rows matter here.
SET LOCAL session_replication_role = replica;
INSERT INTO public.join_requests (game_id, player_id, host_id, status, idempotency_key)
  SELECT 'gopen', t.id('fox'), g.host_id, 'pending', 'fox-gopen' FROM public.hosted_games g WHERE g.id = 'gopen';
INSERT INTO public.game_removals (game_id, user_id) VALUES ('gopen', t.id('gil'));
SET LOCAL session_replication_role = origin;
SELECT t.eq((SELECT count(*) FROM public.join_requests WHERE game_id = 'gopen' AND player_id = t.id('fox'))::text || ' '
            || (SELECT count(*) FROM public.game_removals WHERE game_id = 'gopen' AND user_id = t.id('gil'))::text,
  '1 1', 'fixture: fox has a request and gil a removal on the other game');
SELECT t.eq(pg_temp.rec('gappr', 'eve') || ' ' || pg_temp.att('gappr', 'eve') || ' ' || pg_temp.rec('gappr', 'dee') || ' '
            || pg_temp.att('gappr', 'dee') || ' ' || pg_temp.rec('gappr', 'kim') || ' ' || pg_temp.att('gappr', 'kim'),
  '3/never/never rejected/1 3/now/now rejected/3 3/never/never pending/1',
  'eve and dee are at the cap with a declined request, kim with a pending one');
SELECT t.eq(pg_temp.limited('gappr', 'host'),
  'zed:3:now,fox:3:earlier,'
  || CASE WHEN t.id('gil') < t.id('hem') THEN 'gil:3:never,hem:3:never' ELSE 'hem:3:never,gil:3:never' END,
  'LIST: the players at the cap with no request, newest ask first, never-stamped last (then by id); not a player with a '
  || 'declined or pending request (eve, dee, kim: the request list shows them), under the cap (abe), removed (ned), '
  || 'blocked by the host (bea), who blocked the host (cid), or at the cap on another game (dan); a request (fox) or a '
  || 'removal (gil) on another game does not take a player off this one');
SELECT t.eq(pg_temp.limited('gopen', 'host'), 'dan:3:never', 'LIST: dan is on the other game''s list');
SELECT t.eq(pg_temp.limited('gappr', 'modr'),
  'zed:3:now,fox:3:earlier,'
  || CASE WHEN t.id('gil') < t.id('hem') THEN 'gil:3:never,hem:3:never' ELSE 'hem:3:never,gil:3:never' END,
  'LIST: a moderator sees the same list (the host''s blocks count, so bea and cid are not on it)');
SELECT t.eq(pg_temp.limited('gappr', 'zed'), 'NOT_GAME_HOST', 'LIST: a player cannot read it');
SELECT t.eq(pg_temp.limited('gappr', 'quin'), 'NOT_GAME_HOST', 'LIST: nor another member');
SELECT t.eq(pg_temp.limited('nogame', 'host'), 'NOT_GAME_HOST', 'LIST: a game that does not exist answers the same');
SELECT t.eq(pg_temp.limited('gappr', ''), 'AUTH_REQUIRED', 'LIST: a signed-out call is refused');
SELECT t.ok(pg_temp.limited('gappr', NULL) LIKE 'permission denied%', 'LIST: an anonymous visitor cannot call it');
SELECT t.ok(pg_temp.limited('gappr', 'service') LIKE 'permission denied%', 'LIST: nor the service role (authenticated only)');
SELECT t.eq(pg_temp.allow('gappr', 'zed', 'host'), '{"ok": true, "reset": true}', 'ALLOW: the host lets zed ask again');
SELECT t.eq(pg_temp.limited('gappr', 'host'),
  'fox:3:earlier,' || CASE WHEN t.id('gil') < t.id('hem') THEN 'gil:3:never,hem:3:never' ELSE 'hem:3:never,gil:3:never' END,
  'LIST: and she is off the list');
SELECT t.eq(pg_temp.ask('gappr', 'zed') || ' ' || pg_temp.att('gappr', 'zed'), 'sent pending/1', 'ALLOW: she asks at once, as a first ask');

-- ================= 9. a deleted game or account takes its records =================
SELECT t.eq(pg_temp.ask('gdel', 'ray'), 'sent', 'ray asks on a game');
SELECT t.eq(pg_temp.ask('gdel', 'sam'), 'sent', 'sam too');
SELECT t.eq(pg_temp.rec('gdel', 'ray') || ' ' || pg_temp.rec('gdel', 'sam'), '1/now/never 1/now/never', 'both counted');
SELECT t.eq(pg_temp.ask('gappr', 'tom'), 'sent', 'tom asks on another game');
DELETE FROM auth.users WHERE id = t.id('tom');
SELECT t.eq(pg_temp.rec('gappr', 'tom'), 'none', 'CASCADE: a deleted account takes its records');
SELECT t.as_user(t.id('host'));
SELECT t.eq(t.changed($q$DELETE FROM public.hosted_games WHERE id = 'gdel'$q$), 1, 'the host deletes the game');
SELECT t.reset();
SELECT t.eq(pg_temp.rec('gdel', 'ray') || ' ' || pg_temp.rec('gdel', 'sam'), 'none none', 'CASCADE: a deleted game takes its records');

-- ================= 10. RLS and grants =================
CREATE FUNCTION pg_temp.try_as(who text, stmt text) RETURNS text LANGUAGE plpgsql AS $$
BEGIN
  IF who = 'anon' THEN PERFORM t.as_anon(); ELSIF who = 'service' THEN PERFORM t.as_service(); ELSE PERFORM t.as_user(t.id(who)); END IF;
  BEGIN
    EXECUTE stmt;
  EXCEPTION WHEN OTHERS THEN PERFORM t.reset(); RETURN SQLERRM; END;
  PERFORM t.reset(); RETURN 'done';
END $$;
SELECT t.ok(pg_temp.try_as('bob', 'SELECT * FROM private_sec.join_request_asks') LIKE 'permission denied%',
  'RLS: the player cannot read the record');
SELECT t.ok(pg_temp.try_as('bob', $q$UPDATE private_sec.join_request_asks SET asks = 0 WHERE player_id = t.id('bob')$q$) LIKE 'permission denied%',
  'RLS: nor reset it');
SELECT t.ok(pg_temp.try_as('bob', $q$DELETE FROM private_sec.join_request_asks WHERE player_id = t.id('bob')$q$) LIKE 'permission denied%',
  'RLS: nor delete it');
SELECT t.ok(pg_temp.try_as('host', $q$DELETE FROM private_sec.join_request_asks WHERE game_id = 'gappr'$q$) LIKE 'permission denied%',
  'RLS: nor can the host');
SELECT t.ok(pg_temp.try_as('anon', 'SELECT * FROM private_sec.join_request_asks') LIKE 'permission denied%',
  'RLS: nor an anonymous visitor');
SELECT t.ok(pg_temp.try_as('service', 'SELECT * FROM private_sec.join_request_asks') LIKE 'permission denied%',
  'RLS: nor the service role');
SELECT t.eq(pg_temp.rec('gappr', 'bob'), '2/now/earlier', 'RLS: the record is unchanged');

-- ================= 11. the definitions are pinned =================
CREATE FUNCTION pg_temp.fn(sig text) RETURNS text LANGUAGE sql AS $$
  SELECT coalesce((SELECT md5(pg_get_functiondef(p.oid)) || '/' || p.proowner::regrole::text || '/' || p.prosecdef::text || '/'
                    || array_to_string(p.proconfig, ';') || '/'
                    || coalesce((SELECT string_agg(coalesce(r.rolname, 'PUBLIC'), ',' ORDER BY coalesce(r.rolname, 'PUBLIC'))
                                   FROM aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) x
                                   LEFT JOIN pg_roles r ON r.oid = x.grantee
                                  WHERE x.privilege_type = 'EXECUTE'
                                    AND coalesce(r.rolname, 'PUBLIC') IN ('PUBLIC', 'anon', 'authenticated', 'service_role')), '-')
               FROM pg_proc p WHERE p.oid = to_regprocedure(sig)), 'missing') $$;
CREATE FUNCTION pg_temp.trg(name text) RETURNS text LANGUAGE sql AS $$
  SELECT coalesce((SELECT pg_get_triggerdef(t.oid) || ' /' || t.tgenabled::text FROM pg_trigger t
                    WHERE t.tgrelid = 'public.join_requests'::regclass AND t.tgname = name), 'missing') $$;
SELECT t.eq(pg_temp.fn('private_sec.join_request_ask_counted(text,uuid,text)'),
  'ff8081afc6275c09fb860303aba81b71/postgres/false/search_path=""/-',
  'PINNED: join_request_ask_counted: owned by postgres, invoker, empty search_path, no API grant');
SELECT t.eq(pg_temp.fn('private_sec.join_request_asks_count()'),
  'e6c0f19f85d093f1c0a5a3202ddbd6af/postgres/true/search_path=""/-',
  'PINNED: join_request_asks_count: SECURITY DEFINER, empty search_path, no API grant (the rollback guard expects it)');
SELECT t.eq(pg_temp.fn('private_sec.join_request_asks_answered()'),
  '080cb475b7b66d1355365b425c2e9a31/postgres/true/search_path=""/-',
  'PINNED: join_request_asks_answered: SECURITY DEFINER, empty search_path, no API grant');
SELECT t.eq(pg_temp.fn('private_sec.join_request_attempt_from_asks()'),
  '9c68d832edd7bfb44381b367325d51b3/postgres/true/search_path=""/-',
  'PINNED: join_request_attempt_from_asks: SECURITY DEFINER (it reads the private record), empty search_path, no API grant');
SELECT t.eq(pg_temp.fn('public.host_allow_ask_again(text,uuid)'),
  'e8b43b1984dae36536069ecf726bb491/postgres/true/search_path=""/authenticated',
  'PINNED: host_allow_ask_again: SECURITY DEFINER, empty search_path, EXECUTE for authenticated only');
SELECT t.eq(pg_temp.fn('public.host_ask_limited_players(text)'),
  'a46537036d70276fe1d4788d13f2938e/postgres/true/search_path=""/authenticated',
  'PINNED: host_ask_limited_players: SECURITY DEFINER, empty search_path, EXECUTE for authenticated only');
SELECT t.eq(pg_temp.trg('zzz_join_request_attempt_from_asks'),
  'CREATE TRIGGER zzz_join_request_attempt_from_asks BEFORE INSERT ON public.join_requests FOR EACH ROW WHEN '
  || '((CURRENT_USER = ANY (ARRAY[''anon''::name, ''authenticated''::name]))) '
  || 'EXECUTE FUNCTION private_sec.join_request_attempt_from_asks() /O',
  'PINNED: the count on a new request, before each inserted row, for the API roles only, enabled');
SELECT t.eq(pg_temp.trg('trg_join_request_asks_insert'),
  'CREATE TRIGGER trg_join_request_asks_insert AFTER INSERT ON public.join_requests FOR EACH ROW WHEN '
  || '((CURRENT_USER = ANY (ARRAY[''anon''::name, ''authenticated''::name]))) '
  || 'EXECUTE FUNCTION private_sec.join_request_asks_count() /O',
  'PINNED: the insert count runs after the row (so 23505 answers first), for the API roles only');
SELECT t.eq(pg_temp.trg('trg_join_request_asks_resend'),
  'CREATE TRIGGER trg_join_request_asks_resend AFTER UPDATE OF status ON public.join_requests FOR EACH ROW WHEN '
  || '(((old.status = ''rejected''::text) AND (new.status = ''pending''::text) '
  || 'AND (CURRENT_USER = ANY (ARRAY[''anon''::name, ''authenticated''::name])))) '
  || 'EXECUTE FUNCTION private_sec.join_request_asks_count() /O',
  'PINNED: the resend count runs after a rejected -> pending move, for the API roles only');
SELECT t.eq(pg_temp.trg('trg_join_request_asks_declined'),
  'CREATE TRIGGER trg_join_request_asks_declined AFTER UPDATE OF status ON public.join_requests FOR EACH ROW WHEN '
  || '(((old.status IS DISTINCT FROM ''rejected''::text) AND (new.status = ''rejected''::text))) '
  || 'EXECUTE FUNCTION private_sec.join_request_asks_answered() /O',
  'PINNED: every decline is stamped, for any role');
SELECT t.eq(pg_temp.trg('trg_join_request_asks_approved'),
  'CREATE TRIGGER trg_join_request_asks_approved AFTER UPDATE OF status ON public.join_requests FOR EACH ROW WHEN '
  || '(((old.status IS DISTINCT FROM ''approved''::text) AND (new.status = ''approved''::text))) '
  || 'EXECUTE FUNCTION private_sec.join_request_asks_answered() /O',
  'PINNED: every approval resets, for any role');
SELECT t.eq((SELECT string_agg(t.tgname, ',' ORDER BY t.tgname) FROM pg_trigger t
              WHERE t.tgrelid = 'public.join_requests'::regclass AND NOT t.tgisinternal
                AND (t.tgtype & 2) = 2 AND (t.tgtype & 4) = 4),
  'enforce_child_game_participation_requests,enforce_host_block_requests,trg_guard_join_request_guardian_stamp,'
  || 'trg_validate_join_request_ins,zz_join_request_starts_at_attempt_one,zzz_join_request_attempt_from_asks',
  'PINNED: the BEFORE INSERT triggers in firing order: the count on a new request fires last');
SELECT t.eq((SELECT string_agg(t.tgname, ',' ORDER BY t.tgname) FROM pg_trigger t
              WHERE t.tgrelid = 'public.join_requests'::regclass AND NOT t.tgisinternal AND (t.tgtype & 8) = 8),
  'join_requests_late_cancel,join_requests_settle_refund',
  'PINNED: no DELETE trigger is added (985 and 20261206100000 pin the set)');
SELECT t.eq((SELECT string_agg(a.attname || ':' || format_type(a.atttypid, a.atttypmod) || ':' || a.attnotnull::text || ':'
                               || coalesce(pg_get_expr(d.adbin, d.adrelid), ''), ',' ORDER BY a.attnum)
               FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
              WHERE a.attrelid = to_regclass('private_sec.join_request_asks') AND a.attnum > 0 AND NOT a.attisdropped),
  'game_id:text:true:,player_id:uuid:true:,asks:integer:true:0,last_ask_at:timestamp with time zone:false:,'
  || 'last_declined_at:timestamp with time zone:false:',
  'PINNED: the record''s columns');
SELECT t.eq((SELECT string_agg(pg_get_constraintdef(c.oid), ' | ' ORDER BY pg_get_constraintdef(c.oid)) FROM pg_constraint c
              WHERE c.conrelid = to_regclass('private_sec.join_request_asks')),
  'CHECK ((asks >= 0)) | FOREIGN KEY (game_id) REFERENCES hosted_games(id) ON DELETE CASCADE | '
  || 'FOREIGN KEY (player_id) REFERENCES auth.users(id) ON DELETE CASCADE | PRIMARY KEY (game_id, player_id)',
  'PINNED: keyed per game and player, cascading from the game and the account, never pointing at a request');
SELECT t.eq((SELECT string_agg(indexdef, ' | ' ORDER BY indexname COLLATE "C") FROM pg_indexes
              WHERE schemaname = 'private_sec' AND tablename = 'join_request_asks'),
  'CREATE UNIQUE INDEX join_request_asks_pkey ON private_sec.join_request_asks USING btree (game_id, player_id) | '
  || 'CREATE INDEX join_request_asks_player_id_idx ON private_sec.join_request_asks USING btree (player_id)',
  'PINNED: the key and the index on player_id');
SELECT t.eq((SELECT c.relrowsecurity::text || '/' || c.relowner::regrole::text || '/'
                    || coalesce((SELECT string_agg(coalesce(r.rolname, 'PUBLIC') || ':' || x.privilege_type, ',')
                                   FROM aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) x
                                   LEFT JOIN pg_roles r ON r.oid = x.grantee
                                  WHERE coalesce(r.rolname, 'PUBLIC') IN ('PUBLIC', 'anon', 'authenticated', 'service_role')), '-')
                    || '/' || (SELECT count(*) FROM pg_policy WHERE polrelid = c.oid)
               FROM pg_class c WHERE c.oid = to_regclass('private_sec.join_request_asks')),
  'true/postgres/-/0', 'PINNED: row level security on, owned by postgres, no API grant, no policies');
SELECT t.eq((SELECT md5(string_agg(p.policyname || ':' || p.cmd || ':' || array_to_string(p.roles, ',') || ':'
                                   || coalesce(p.qual, '') || ':' || coalesce(p.with_check, ''), E'\n' ORDER BY p.policyname))
               FROM pg_policies p WHERE p.schemaname = 'public' AND p.tablename = 'join_requests' AND p.cmd <> 'SELECT'),
  '8e7631d0756ca7a7573268e3603cce12', 'PINNED: the four write rules on join_requests are unchanged');

-- ================= 12. the migration file itself, and its guard =================
-- Each case starts from the state before 20261207110000 (its objects dropped), makes at most one change and runs the
-- file (\ir). A refused run stops at the guard and is rolled back to the savepoint. Not the rollback file: it commits.
-- Its guard expects validate_join_request from before 20261228180000.
\ir support/before_20261228180000.sql
DO $$ BEGIN EXECUTE pg_temp.before_all_day('public.validate_join_request()'); END $$;
CREATE FUNCTION pg_temp.drop_ours() RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  DROP FUNCTION IF EXISTS public.host_ask_limited_players(text);
  DROP FUNCTION IF EXISTS public.host_allow_ask_again(text, uuid);
  DROP FUNCTION IF EXISTS private_sec.join_request_attempt_from_asks() CASCADE;
  DROP FUNCTION IF EXISTS private_sec.join_request_asks_count() CASCADE;
  DROP FUNCTION IF EXISTS private_sec.join_request_asks_answered() CASCADE;
  DROP FUNCTION IF EXISTS private_sec.join_request_ask_counted(text, uuid, text);
  DROP TABLE IF EXISTS private_sec.join_request_asks;
END $$;
-- Requests that the backfill reads: wes declined at 5, uma pending at 2, vic approved, kidb's parent-only ask (above),
-- ivy removed (above).
SET LOCAL session_replication_role = replica;
INSERT INTO public.join_requests (game_id, host_id, player_id, status, idempotency_key, attempt_count, last_rejected_at) VALUES
  ('gopen', t.id('host'), t.id('wes'), 'rejected', 'join:gopen', 5, now() - interval '5 minutes'),
  ('gopen', t.id('host'), t.id('uma'), 'pending',  'join:gopen', 2, NULL),
  ('gopen', t.id('host'), t.id('vic'), 'approved', 'join:gopen', 2, NULL);
SET LOCAL session_replication_role = origin;
SAVEPOINT g;
SELECT pg_temp.drop_ours();
SELECT t.eq(pg_temp.has_rec()::text, 'false', 'fixture: the state before the migration has no record');
\set ON_ERROR_STOP 0
\ir ../migrations/20261207110000_join_request_asks_per_player.sql
\set ON_ERROR_STOP 1
\set failed :ERROR
\if :failed
ROLLBACK TO SAVEPOINT g;
\endif
SELECT t.eq(:'failed'::text || '/' || pg_temp.fn('private_sec.join_request_asks_count()'),
  'false/e6c0f19f85d093f1c0a5a3202ddbd6af/postgres/true/search_path=""/-',
  'APPLY: on the state before it the file applies and creates the pinned definitions');
SELECT t.eq(pg_temp.fn('public.host_ask_limited_players(text)'),
  'a46537036d70276fe1d4788d13f2938e/postgres/true/search_path=""/authenticated',
  'APPLY: and the host''s list as pinned');
SELECT t.eq(pg_temp.rec('gopen', 'wes') || ' ' || pg_temp.rec('gopen', 'uma') || ' ' || pg_temp.rec('gopen', 'vic'),
  '3/never/earlier 2/never/never none',
  'BACKFILL: a declined request at 5 is kept at 3 with its decline; a pending one at its count; an approved one has none');
SELECT t.eq(pg_temp.rec('gopen', 'kidb') || ' ' || pg_temp.rec('gopen', 'ivy') || ' ' || pg_temp.rec('gappr', 'pat'),
  'none none 1/never/never',
  'BACKFILL: a parent-only ask on an open game and a removed player get none; a declined request reset to 1 gets 1');
SAVEPOINT again;
\set ON_ERROR_STOP 0
\ir ../migrations/20261207110000_join_request_asks_per_player.sql
\set ON_ERROR_STOP 1
\set failed :ERROR
ROLLBACK TO SAVEPOINT again;
SELECT t.eq(:'failed'::text, 'true', 'GUARD: a second run is refused');
DROP TRIGGER IF EXISTS trg_join_request_asks_approved ON public.join_requests;
\set ON_ERROR_STOP 0
\ir ../migrations/20261207110000_join_request_asks_per_player.sql
\set ON_ERROR_STOP 1
\set failed :ERROR
ROLLBACK TO SAVEPOINT g;
SELECT t.eq(:'failed'::text, 'true', 'GUARD: a half apply (one trigger missing) is refused');
SAVEPOINT g;
DROP FUNCTION IF EXISTS public.host_ask_limited_players(text);
\set ON_ERROR_STOP 0
\ir ../migrations/20261207110000_join_request_asks_per_player.sql
\set ON_ERROR_STOP 1
\set failed :ERROR
ROLLBACK TO SAVEPOINT g;
SELECT t.eq(:'failed'::text, 'true', 'GUARD: a half apply (only the host''s list missing) is refused');
SAVEPOINT g;
SELECT pg_temp.drop_ours();
ALTER FUNCTION private_sec.blocks_exist_between(uuid, uuid) RENAME TO blocks_exist_between_probe;
\set ON_ERROR_STOP 0
\ir ../migrations/20261207110000_join_request_asks_per_player.sql
\set ON_ERROR_STOP 1
\set failed :ERROR
ROLLBACK TO SAVEPOINT g;
SELECT t.eq(:'failed'::text, 'true', 'GUARD: refused when the block check (private_sec.blocks_exist_between) is missing');
SAVEPOINT g;
SELECT pg_temp.drop_ours();
ALTER FUNCTION public.enforce_join_request_resubmit_rules() SET work_mem = '64kB';
\set ON_ERROR_STOP 0
\ir ../migrations/20261207110000_join_request_asks_per_player.sql
\set ON_ERROR_STOP 1
\set failed :ERROR
ROLLBACK TO SAVEPOINT g;
SELECT t.eq(:'failed'::text, 'true', 'GUARD: refused when the row cap (enforce_join_request_resubmit_rules) changed');
SAVEPOINT g;
SELECT pg_temp.drop_ours();
ALTER FUNCTION private_sec.removed_player_ask_limits() SET work_mem = '64kB';
\set ON_ERROR_STOP 0
\ir ../migrations/20261207110000_join_request_asks_per_player.sql
\set ON_ERROR_STOP 1
\set failed :ERROR
ROLLBACK TO SAVEPOINT g;
SELECT t.eq(:'failed'::text, 'true', 'GUARD: refused when the removal record''s limits changed');
SAVEPOINT g;
SELECT pg_temp.drop_ours();
ALTER FUNCTION private_sec.lock_closed_relationship() SET work_mem = '64kB';
\set ON_ERROR_STOP 0
\ir ../migrations/20261207110000_join_request_asks_per_player.sql
\set ON_ERROR_STOP 1
\set failed :ERROR
ROLLBACK TO SAVEPOINT g;
SELECT t.eq(:'failed'::text, 'true', 'GUARD: refused when the closed-decision lock changed (the host''s reset relies on it)');
SAVEPOINT g;
SELECT pg_temp.drop_ours();
ALTER TABLE public.join_requests DISABLE TRIGGER zz_join_request_starts_at_attempt_one;
\set ON_ERROR_STOP 0
\ir ../migrations/20261207110000_join_request_asks_per_player.sql
\set ON_ERROR_STOP 1
\set failed :ERROR
ROLLBACK TO SAVEPOINT g;
SELECT t.eq(:'failed'::text, 'true', 'GUARD: refused when 20261206110000''s trigger is disabled');
SAVEPOINT g;
SELECT pg_temp.drop_ours();
CREATE TRIGGER zzzz_probe BEFORE INSERT ON public.join_requests FOR EACH ROW EXECUTE FUNCTION public.validate_join_request();
\set ON_ERROR_STOP 0
\ir ../migrations/20261207110000_join_request_asks_per_player.sql
\set ON_ERROR_STOP 1
\set failed :ERROR
ROLLBACK TO SAVEPOINT g;
SELECT t.eq(:'failed'::text, 'true', 'GUARD: refused when a BEFORE INSERT trigger would fire after its own (zzzz_probe)');
SAVEPOINT g;
SELECT pg_temp.drop_ours();
CREATE POLICY zz_probe ON public.join_requests FOR DELETE TO authenticated USING (true);
\set ON_ERROR_STOP 0
\ir ../migrations/20261207110000_join_request_asks_per_player.sql
\set ON_ERROR_STOP 1
\set failed :ERROR
ROLLBACK TO SAVEPOINT g;
SELECT t.eq(:'failed'::text, 'true', 'GUARD: refused when the table has another write rule');
SAVEPOINT g;
SELECT pg_temp.drop_ours();
ALTER FUNCTION public.game_respond_invite(uuid, boolean) SECURITY INVOKER;
\set ON_ERROR_STOP 0
\ir ../migrations/20261207110000_join_request_asks_per_player.sql
\set ON_ERROR_STOP 1
\set failed :ERROR
ROLLBACK TO SAVEPOINT g;
SELECT t.eq(:'failed'::text, 'true', 'GUARD: refused when an accepted invitation would no longer run as its owner');

ROLLBACK;
