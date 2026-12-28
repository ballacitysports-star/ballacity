-- 20261228180000_all_day_games: by the clock an all-day game takes players until its last day is over, also one that was
-- switched to all day and still has its old times. Before that its host can close it: started, joining closed, cutoff, full.
-- A timed game goes by its start and its end as before.
BEGIN;

-- ---- 1. when a game is over (the cases of src/lib/all-day-games.test.ts) ------------------------------------------------------
SELECT t.eq(private_sec.game_ends_at(v.starts::timestamptz, v.ends::timestamptz, v.duration, v.all_day, v.zone), v.want::timestamptz, 'END: ' || v.name)
  FROM (VALUES
    ('created all day',                       '2026-12-19 05:00Z', '2026-12-20 05:00Z', '1440 min', true, 'America/New_York',    '2026-12-20 05:00Z'),
    ('created all day, two days',             '2026-12-19 05:00Z', '2026-12-21 05:00Z', '2880 min', true, 'America/New_York',    '2026-12-21 05:00Z'),
    ('created all day, no stored end',        '2026-12-19 05:00Z', NULL,                '1440 min', true, 'America/New_York',    '2026-12-20 05:00Z'),
    ('created all day over a clock change',   '2026-10-31 04:00Z', '2026-11-02 04:00Z', '2880 min', true, 'America/New_York',    '2026-11-02 04:00Z'),
    ('switched, 6 to 7 PM',                   '2026-12-19 23:00Z', '2026-12-20 00:00Z', '60 min',   true, 'America/New_York',    '2026-12-20 05:00Z'),
    ('switched, 6 PM, no stored end',         '2026-12-19 23:00Z', NULL,                '1.5 hours', true, 'America/New_York',   '2026-12-20 05:00Z'),
    ('switched, 6 PM, an end before it',      '2026-12-19 23:00Z', '2026-12-19 22:00Z', NULL,       true, 'America/New_York',    '2026-12-20 05:00Z'),
    ('switched, 6 PM to 1 AM',                '2026-12-19 23:00Z', '2026-12-20 06:00Z', '420 min',  true, 'America/New_York',    '2026-12-20 05:00Z'),
    ('switched, 6 PM to 6 AM',                '2026-12-19 23:00Z', '2026-12-20 11:00Z', '720 min',  true, 'America/New_York',    '2026-12-20 05:00Z'),
    ('switched, 6 PM to 7 AM',                '2026-12-19 23:00Z', '2026-12-20 12:00Z', '780 min',  true, 'America/New_York',    '2026-12-21 05:00Z'),
    ('switched, to Monday 5 PM',              '2026-12-19 23:00Z', '2026-12-21 22:00Z', '2820 min', true, 'America/New_York',    '2026-12-22 05:00Z'),
    ('switched, 6 PM for exactly 24 hours',   '2026-12-19 23:00Z', '2026-12-20 23:00Z', '1440 min', true, 'America/New_York',    '2026-12-20 05:00Z'),
    ('switched, 6 PM for exactly 48 hours',   '2026-12-19 23:00Z', '2026-12-21 23:00Z', '2880 min', true, 'America/New_York',    '2026-12-21 05:00Z'),
    ('switched, from midnight for an hour',   '2026-12-19 05:00Z', '2026-12-19 06:00Z', '60 min',   true, 'America/New_York',    '2026-12-20 05:00Z'),
    ('switched, in Los Angeles',              '2026-12-19 23:00Z', '2026-12-20 00:00Z', '60 min',   true, 'America/Los_Angeles', '2026-12-20 08:00Z'),
    ('switched, with a zone nobody knows',    '2026-12-19 23:00Z', '2026-12-20 00:00Z', '60 min',   true, 'Not/AZone',           '2026-12-20 05:00Z'),
    ('switched, without a zone',              '2026-12-19 23:00Z', '2026-12-20 00:00Z', '60 min',   true, NULL,                  '2026-12-20 05:00Z'),
    ('switched, on a day of 25 hours',        '2026-11-01 23:00Z', NULL,                '60 min',   true, 'America/New_York',    '2026-11-02 05:00Z'),
    ('switched, the day before one of 23',    '2026-03-07 22:00Z', NULL,                '60 min',   true, 'America/New_York',    '2026-03-08 05:00Z'),
    ('switched, on a day of 23 hours',        '2026-03-08 22:00Z', NULL,                '60 min',   true, 'America/New_York',    '2026-03-09 04:00Z'),
    ('all day, an end that is not finite',    '2026-12-19 05:00Z', 'infinity',          '1440 min', true, 'America/New_York',    'infinity'),
    ('all day, a date that is not finite',    '-infinity',         NULL,                '1440 min', true, 'America/New_York',    '-infinity'),
    ('all day, no finite date but an end',    '-infinity',         '2026-12-20 05:00Z', '1440 min', true, 'America/New_York',    '2026-12-20 05:00Z'),
    ('timed, with an end',                    '2026-12-19 23:00Z', '2026-12-20 00:30Z', '60 min',   false, 'America/New_York',   '2026-12-20 00:30Z'),
    ('timed, no end',                         '2026-12-19 23:00Z', NULL,                '2 hours',  false, 'America/New_York',   '2026-12-20 01:00Z'),
    ('timed, an end before its start',        '2026-12-19 23:00Z', '2026-12-19 22:00Z', '60 min',   false, NULL,                 '2026-12-20 00:00Z'),
    ('timed, no length',                      '2026-12-19 23:00Z', NULL,                NULL,       false, NULL,                 '2026-12-20 00:30Z')
  ) v (name, starts, ends, duration, all_day, zone, want);
SELECT t.eq(private_sec.game_takes_players_until(d, d + interval '1 day', '1440 min', a, 'America/New_York'), w,
            'UNTIL: ' || CASE WHEN a THEN 'an all-day game until its end' ELSE 'a timed game until its start' END)
  FROM (VALUES (true, timestamptz '2026-12-19 05:00Z', timestamptz '2026-12-20 05:00Z'),
               (false, '2026-12-19 05:00Z', '2026-12-19 05:00Z')) v (a, d, w);

-- ---- 2. the games (with no status, as the app stores them) --------------------------------------------------------------------------------------------------------------
SELECT t.person('host', 35), t.person('ann', 28), t.person('bob', 30), t.person('wai', 31), t.person('hol', 32), t.person('ana', 27),
       t.person('mom', 45), t.person('kid', 14), t.person('sis', 14), t.person('bro', 14);
SELECT t.guardian('mom', 'kid'), t.guardian('mom', 'sis'), t.guardian('mom', 'bro');

-- A zone without clock changes in which it is the afternoon now, whenever the test runs.
CREATE FUNCTION pg_temp.zone() RETURNS text LANGUAGE sql AS $$
  SELECT 'Etc/GMT' || CASE WHEN o > 0 THEN '-' || o ELSE '+' || -o END
    FROM (SELECT least(15 - extract(hour FROM now() AT TIME ZONE 'UTC')::int, 14)) x (o)
$$;
CREATE FUNCTION pg_temp.today() RETURNS timestamptz LANGUAGE sql AS $$
  SELECT date_trunc('day', now() AT TIME ZONE pg_temp.zone()) AT TIME ZONE pg_temp.zone()
$$;
SET LOCAL session_replication_role = replica;
INSERT INTO public.hosted_games (id, host_id, sport, title, date, ends_at, all_day, timezone, max_players, status, joins_closed, signup_cutoff_min)
SELECT v.id, t.id('host'), 'Basketball', v.id, v.starts, v.ends, v.id NOT LIKE 'timed%', pg_temp.zone(),
       CASE v.id WHEN 'full' THEN 1 ELSE 10 END, CASE v.id WHEN 'started' THEN 'in_progress' END, v.id = 'closed',
       CASE v.id WHEN 'cutoff' THEN 60 ELSE 0 END
  FROM (SELECT pg_temp.today()) d (m), LATERAL (VALUES
    ('today',          m,                       m + interval '24 hours'),
    ('second day',     m - interval '24 hours', m + interval '24 hours'),
    ('switched',       m + interval '9 hours',  m + interval '10 hours'),
    ('tomorrow',       m + interval '24 hours', m + interval '48 hours'),
    ('over',           m - interval '24 hours', m),
    ('switched, over', m - interval '15 hours', m - interval '14 hours'),
    ('started',        m,                       m + interval '24 hours'),
    ('closed',         m,                       m + interval '24 hours'),
    ('cutoff',         m,                       m + interval '24 hours'),
    ('full',           m,                       m + interval '24 hours'),
    ('timed, soon',    now() + interval '1 second', now() + interval '1 hour'),
    ('timed, now',     now() - interval '1 second', now() + interval '1 second'),
    ('timed, over',    now() - interval '1 hour', now())
  ) v (id, starts, ends);
INSERT INTO public.game_payment_settings (game_id, host_id, entry_fee, requires_approval) SELECT id, host_id, 0, false FROM public.hosted_games;
INSERT INTO public.game_participants (game_id, user_id) SELECT id, t.id('bob') FROM public.hosted_games;
INSERT INTO public.game_position_waitlist (game_id, user_id, position) SELECT id, t.id('wai'), 'Guard' FROM public.hosted_games;
INSERT INTO public.join_requests (game_id, host_id, player_id, status, idempotency_key, reviewed_at)
  SELECT id, host_id, t.id('hol'), 'approved', 'join:' || id, now() - interval '2 hours' FROM public.hosted_games;
INSERT INTO public.player_availabilities (user_id, sports, skill_level, status, time_slots, timezone, last_confirmed_at)
  VALUES (t.id('ana'), ARRAY['Basketball'], 'All Levels', 'open', '[{"weekday":2,"start":"18:00","end":"20:00"}]', 'America/New_York', now());
SET LOCAL session_replication_role = origin;

-- What a member's statement answers: 'accepted', or the refusal with its code. Nothing it does stays.
CREATE FUNCTION pg_temp.answer(_who text, _stmt text) RETURNS text LANGUAGE plpgsql AS $$
DECLARE _said text;
BEGIN
  PERFORM t.as_user(t.id(_who));
  BEGIN
    EXECUTE _stmt;
    RAISE EXCEPTION 'accepted';
  EXCEPTION WHEN OTHERS THEN
    _said := CASE WHEN SQLERRM = 'accepted' THEN SQLERRM ELSE SQLSTATE || ' ' || SQLERRM END;
  END;
  PERFORM t.reset();
  RETURN _said;
END $$;

-- ---- 3. joining, paying, asking, inviting ----------------------------------------------------------------------------------------
CREATE TEMP TABLE want (n serial, game text, joining text, paying text, asking text, inviting boolean, told boolean, released boolean, taken_out text);
INSERT INTO want (game, joining, paying, asking, inviting, told, released, taken_out) VALUES
  ('today',          NULL,                 NULL,                NULL,                                         true,  true,  true,  NULL),
  ('second day',     NULL,                 NULL,                NULL,                                         true,  true,  true,  NULL),
  ('switched',       NULL,                 NULL,                NULL,                                         true,  true,  true,  NULL),
  ('tomorrow',       NULL,                 NULL,                NULL,                                         true,  true,  true,  NULL),
  ('over',           'GAME_COMPLETED: this game has already ended.', 'GAME_COMPLETED', 'This game has ended.', false, false, false, 'This game is no longer on.'),
  ('switched, over', 'GAME_COMPLETED: this game has already ended.', 'GAME_COMPLETED', 'This game has ended.', false, false, false, 'This game is no longer on.'),
  ('started',        NULL,                 NULL,                'This game has already started.',             false, false, false, 'This game has already started.'),
  ('closed',         'GAME_JOINS_CLOSED: the host has closed joining for this game.', 'GAME_JOINS_CLOSED',
                                           'The host has closed joining for this game.',                      false, false, true,  NULL),
  ('cutoff',         'GAME_SIGNUP_CLOSED: signups closed before start time.', 'GAME_JOINS_CLOSED',
                                           'Signups are closed for this game.',                               false, false, true,  NULL),
  ('full',           'GAME_FULL: the roster is full.', 'GAME_FULL', NULL,                                     true,  true,  true,  NULL),
  ('timed, soon',    NULL,                 NULL,                NULL,                                         true,  true,  true,  NULL),
  ('timed, now',     NULL,                 NULL,                'This game has already started.',             false, false, false, 'This game has already started.'),
  ('timed, over',    'GAME_COMPLETED: this game has already ended.', 'GAME_COMPLETED', 'This game has already started.', false, false, false, 'This game has already started.');

SELECT t.eq(pg_temp.answer('ann', format('INSERT INTO public.game_participants (game_id, user_id) VALUES (%L, %L)', game, t.id('ann'))),
            coalesce('P0001 ' || joining, 'accepted'), 'JOIN: ' || game) FROM want ORDER BY n;
SELECT t.eq(private_sec.payment_claim_block(game, t.id('ann')), paying, 'PAY: ' || game) FROM want ORDER BY n;
SELECT t.eq(pg_temp.answer('ann', format('INSERT INTO public.join_requests (game_id, host_id, player_id, idempotency_key) VALUES (%L, %L, %L, %L)',
                                         game, t.id('host'), t.id('ann'), 'join:' || game)),
            coalesce('P0001 ' || asking, 'accepted'), 'ASK: ' || game) FROM want ORDER BY n;
SELECT t.eq(private_sec.game_open_for_invites(game), inviting, 'INVITE: ' || game) FROM want ORDER BY n;

-- ---- 4. an invitation on the day -----------------------------------------------------------------------------------------------------
SELECT t.as_user(t.id('host'));
SELECT t.lives(format('SELECT public.game_invite_player(%L, %L::uuid)', g, t.id('ana')), 'the host invites to: ' || g)
  FROM unnest(ARRAY['today', 'switched', 'timed, soon']) g;
SELECT t.reset();
CREATE FUNCTION pg_temp.notice(_game text) RETURNS public.notifications LANGUAGE sql AS $$
  SELECT n FROM public.notifications n WHERE n.user_id = t.id('ana') AND n.type = 'game_invite' AND n.link LIKE '/games/' || _game || '?%'
$$;
SELECT t.eq((pg_temp.notice(g.id)).body,
            'Basketball · ' || CASE WHEN g.all_day THEN to_char(g.date AT TIME ZONE 'America/New_York', 'Dy, Mon FMDD') || ' (all day)'
                                    ELSE to_char(g.date AT TIME ZONE g.timezone, 'Dy, Mon FMDD "at" FMHH12:MI AM') END,
            'NOTICE: ' || g.id || CASE WHEN g.all_day THEN ': its day, no clock time' ELSE ': its time' END)
  FROM public.hosted_games g WHERE g.id IN ('today', 'switched', 'timed, soon');
SELECT t.eq(substring((pg_temp.notice(g.id)).link FROM 'exp=(\d+)')::bigint, floor(extract(epoch FROM w.at) * 1000)::bigint,
            'LINK: ' || g.id || ': good until ' || w.says)
  FROM public.hosted_games g
  JOIN (VALUES ('today', pg_temp.today() + interval '24 hours', 'its day is over'), ('switched', pg_temp.today() + interval '24 hours', 'its day is over'),
               ('timed, soon', now() + interval '1 second', 'its start')) w (id, at, says) ON w.id = g.id;
UPDATE public.hosted_games SET date = '2026-12-19 05:00Z', ends_at = '2026-12-20 05:00Z', timezone = 'America/New_York' WHERE id = 'tomorrow';
SELECT t.eq(private_sec.game_invite_when('tomorrow'), 'Basketball · Sat, Dec 19 (all day)', 'NOTICE: the words of the app''s formatDatedWhen');
UPDATE public.hosted_games SET date = '2026-12-20 06:00Z', ends_at = NULL, timezone = 'America/Los_Angeles' WHERE id = 'tomorrow';
SELECT t.eq(private_sec.game_invite_when('tomorrow'), 'Basketball · Sun, Dec 20 (all day)', 'NOTICE: the day the app shows, which is New York''s');
UPDATE public.hosted_games SET date = pg_temp.today() + interval '24 hours', ends_at = pg_temp.today() + interval '48 hours', timezone = pg_temp.zone()
 WHERE id = 'tomorrow';
SELECT t.as_user(t.id('ana'));
SELECT t.eq((SELECT public.game_respond_invite(i.id, true) - 'join_request_id' FROM public.game_invites i WHERE i.game_id = 'switched'),
  '{"status": "accepted", "on_roster": true}'::jsonb, 'ACCEPT: on the day, and the player is on the roster');
SELECT t.reset();

-- ---- 5. a freed place, a payment hold -------------------------------------------------------------------------------------------------
DELETE FROM public.game_participants WHERE user_id = t.id('bob');
SELECT t.eq(EXISTS (SELECT 1 FROM public.notifications n WHERE n.user_id = t.id('wai') AND n.type = 'waitlist_spot_open' AND n.link = '/games/' || game),
            told, 'WAITLIST: ' || game || CASE WHEN told THEN ': told' ELSE ': not told' END) FROM want ORDER BY n;
SET LOCAL session_replication_role = replica;
UPDATE public.game_payment_settings SET entry_fee = 5, payment_hold_minutes = 60 WHERE host_id = t.id('host');
-- Two games the app cannot store, with a date or an end that can't be counted with. The run must not stop at them.
INSERT INTO public.hosted_games (id, host_id, sport, title, date, ends_at, all_day, timezone, max_players)
VALUES ('no end', t.id('host'), 'Basketball', 'no end', pg_temp.today(), 'infinity', true, pg_temp.zone(), 10),
       ('no start', t.id('host'), 'Basketball', 'no start', '-infinity', NULL, true, pg_temp.zone(), 10);
INSERT INTO public.game_payment_settings (game_id, host_id, entry_fee, requires_approval, payment_hold_minutes)
  SELECT id, host_id, 5, false, 60 FROM public.hosted_games WHERE id IN ('no end', 'no start');
INSERT INTO public.join_requests (game_id, host_id, player_id, status, idempotency_key, reviewed_at)
  SELECT id, host_id, t.id('hol'), 'approved', 'join:' || id, now() - interval '2 hours' FROM public.hosted_games WHERE id IN ('no end', 'no start');
SET LOCAL session_replication_role = origin;
SELECT t.eq(public.release_expired_payment_holds(), (SELECT count(*)::int FROM want WHERE released) + 1,
            'HOLD: the run releases the unpaid places, also with a game in the table whose date or end is not finite');
SELECT t.eq((SELECT jr.status FROM public.join_requests jr WHERE jr.game_id = w.game AND jr.player_id = t.id('hol')),
            CASE WHEN released THEN 'rejected' ELSE 'approved' END, 'HOLD: ' || game) FROM want w ORDER BY n;
SELECT t.eq((SELECT jr.status FROM public.join_requests jr WHERE jr.game_id = v.game AND jr.player_id = t.id('hol')), v.want, 'HOLD: ' || v.says)
  FROM (VALUES ('no end', 'rejected', 'a game with no finite end is on'), ('no start', 'approved', 'a game with no finite date is over')) v (game, want, says);

-- ---- 6. the parent -----------------------------------------------------------------------------------------------------------------------
SET LOCAL session_replication_role = replica;
INSERT INTO public.game_participants (game_id, user_id) SELECT game, t.id('kid') FROM want;
INSERT INTO public.game_participants (game_id, user_id) VALUES
  ('timed, soon', t.id('sis')), ('timed, now', t.id('sis')), ('over', t.id('bro')), ('switched, over', t.id('bro')), ('timed, over', t.id('bro'));
SET LOCAL session_replication_role = origin;
SELECT t.as_user(t.id('mom'));
CREATE TEMP TABLE kids AS SELECT * FROM public.guardian_children_overview();
SELECT t.reset();
SELECT t.eq((SELECT row(upcoming_games, next_game_title, next_game_at)::text FROM kids WHERE child_user_id = t.id('kid')),
            row(9, 'second day', now())::text, 'OVERVIEW: all-day games that are on count, and the next one reads as today');
SELECT t.eq((SELECT row(upcoming_games, next_game_title, next_game_at)::text FROM kids WHERE child_user_id = t.id('sis')),
            row(1, 'timed, soon', now() + interval '1 second')::text, 'OVERVIEW: a timed game until it starts, with its own time');
SELECT t.eq((SELECT row(upcoming_games, next_game_title, next_game_at)::text FROM kids WHERE child_user_id = t.id('bro')),
            row(0, NULL::text, NULL::timestamptz)::text, 'OVERVIEW: games that are over are gone');
SELECT t.eq(pg_temp.answer('mom', format('SELECT public.guardian_cancel_child_game(%L, %L)', t.id('kid'), game)),
            coalesce('P0001 ' || taken_out, 'accepted'), 'TAKEN OUT: ' || game) FROM want ORDER BY n;
UPDATE public.hosted_games SET status = 'completed' WHERE id = 'today';
SELECT t.eq(pg_temp.answer('mom', format('SELECT public.guardian_cancel_child_game(%L, ''today'')', t.id('kid'))), 'P0001 This game is no longer on.',
            'TAKEN OUT: not of a game its host completed');

-- ---- 7. the definitions ----------------------------------------------------------------------------------------------------------------
SELECT t.eq((SELECT string_agg(r || ': ' || f, ', ')
               FROM unnest(ARRAY['anon', 'authenticated', 'service_role']) r
              CROSS JOIN unnest(ARRAY['private_sec.game_ends_at(timestamptz,timestamptz,text,boolean,text)',
                                      'private_sec.game_takes_players_until(timestamptz,timestamptz,text,boolean,text)',
                                      'private_sec.payment_claim_block(text,uuid)', 'private_sec.game_open_for_invites(text)',
                                      'private_sec.game_invite_when(text)']) f
              WHERE has_function_privilege(r, f, 'EXECUTE')), NULL, 'no API role may run the helpers');
SELECT t.as_user(t.id('ann'));
SELECT t.throws($q$SELECT private_sec.game_ends_at(now(), NULL, NULL, true, NULL)$q$, 'permission denied', 'a member is refused');
SELECT t.reset();
\ir support/before_20261228180000.sql
SELECT t.eq(p.proowner::regrole::text || '/' || p.prosecdef::text || '/' || p.provolatile::text || '/' || array_to_string(p.proconfig, ',') || '/'
            || coalesce((SELECT string_agg(coalesce(r.rolname, 'PUBLIC'), ',' ORDER BY r.rolname) FROM aclexplode(p.proacl) x
                           LEFT JOIN pg_roles r ON r.oid = x.grantee WHERE x.grantee <> p.proowner), '-'),
            w.want, 'KEPT: owner, SECURITY DEFINER, volatility, search_path and grants of ' || w.fn)
  FROM (VALUES
    ('public.enforce_game_join_gate()',                 'postgres/true/v/search_path=public/service_role'),
    ('private_sec.payment_claim_block(text,uuid)',      'postgres/true/s/search_path=""/-'),
    ('public.validate_join_request()',                  'postgres/true/v/search_path=public/service_role'),
    ('public.notify_waitlist_on_spot_open()',           'postgres/true/v/search_path=public/service_role'),
    ('private_sec.game_open_for_invites(text)',         'postgres/true/s/search_path=""/-'),
    ('private_sec.game_invite_when(text)',              'postgres/true/s/search_path=""/-'),
    ('public.game_invite_player(text,uuid,uuid,text)',  'postgres/true/v/search_path=""/authenticated,service_role'),
    ('public.release_expired_payment_holds(text)',      'postgres/true/v/search_path=public/authenticated,service_role'),
    ('public.guardian_children_overview()',             'postgres/true/s/search_path=public/authenticated,service_role'),
    ('public.guardian_cancel_child_game(uuid,text)',    'postgres/true/v/search_path=public/authenticated,service_role')
  ) w (fn, want) JOIN pg_proc p ON p.oid = to_regprocedure(w.fn);
SELECT t.eq(md5(pg_temp.before_all_day(w.fn)) || ' then ' || md5(pg_get_functiondef(to_regprocedure(w.fn))), w.was || ' then ' || w.now_,
            'PINNED: ' || w.fn || ': only the clock rule changed, and it is the one 20261228180000 created (the rollback guard expects it)')
  FROM (VALUES
    ('public.enforce_game_join_gate()',                '2bdfe7df2e0abbedc2dd5045e8099165', '495d17812f0f8b335cf0a92f71c0cea6'),
    ('private_sec.payment_claim_block(text,uuid)',     'd2e6c529f15a03003261b677ff68d8fb', '1cb8e95a52b259e154fd477ffc360e45'),
    ('public.validate_join_request()',                 '360371fe6b5b898d64af524f45ca563c', '67b88ec3feb6f20f52cf561e0922082d'),
    ('public.notify_waitlist_on_spot_open()',          'b036830532749c978470516b36ce40c5', 'f6d2958b902b758b6e2f18350d489e3f'),
    ('private_sec.game_open_for_invites(text)',        '4afdb22c5a96c90aa84d32bc5f0c0e86', 'b4f13e1d20db96daee1aebc9503e19b4'),
    ('private_sec.game_invite_when(text)',             '210b0753a3f96b26b7fe3c8d3ce53cad', 'cfe5684b553743405444c3a109bf47cc'),
    ('public.game_invite_player(text,uuid,uuid,text)', '16d6c569332d023af87d431c55fe1e40', '1a42a3dfdd0634b233ff4040af877b30'),
    ('public.release_expired_payment_holds(text)',     '84331f438d4dde5a3a0b312e8007a7e6', 'c6453f01078111fd3692584d780b598b'),
    ('public.guardian_children_overview()',            '45fa65eae905e1728a9955daf156136f', 'd51a520bd1de49e79f9e78480e340ac7'),
    ('public.guardian_cancel_child_game(uuid,text)',   '791f8fe8e4412acd7fe80b34a516809a', '37fccab36e9b6354913b688fb6b6e9c9')
  ) w (fn, was, now_);
SELECT t.eq(md5(pg_get_functiondef(to_regprocedure(w.fn))), w.now_,
            'PINNED: ' || w.fn || ': the one 20261228180000 created (the rollback guard expects it)')
  FROM (VALUES
    ('private_sec.game_ends_at(timestamptz,timestamptz,text,boolean,text)',             '9ce573622b0d08f2a81040d5ead24252'),
    ('private_sec.game_takes_players_until(timestamptz,timestamptz,text,boolean,text)', '814c0ab079d821fcab1cb3d1c9a051f7')
  ) w (fn, now_);
ROLLBACK;
