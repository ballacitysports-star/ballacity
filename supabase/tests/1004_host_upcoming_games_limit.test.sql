-- 20261227120000_host_upcoming_games_limit: a host can have at most 50 upcoming games at once, whatever team they are posted
-- for and whoever writes them. Upcoming: not started, not cancelled, not completed; hidden games count. A game that already
-- counts can always be changed; one that becomes upcoming again (a later date, brought back, a new host) is checked like a
-- new one. A repeating game gets the dates that fit, the others follow once there is room, and the limit never ends a series.
BEGIN;
SELECT t.person('host', 36), t.person('other', 33), t.person('boss', 45), t.person('mix', 30), t.person('over', 41),
       t.person('back', 29), t.person('rep', 38), t.person('gap', 34), t.person('owner', 44);
SELECT t.team('t1004', 'owner'), t.member('t1004', 'host', 'manager');
INSERT INTO public.trainer_orgs (id, owner_id, name, handle) VALUES (t.id('gym'), t.id('owner'), 'Test Gym', 'gym1004');
INSERT INTO public.user_roles (user_id, role) VALUES (t.id('boss'), 'superadmin');

-- The statement that saves one game, and one that saves several.
CREATE FUNCTION t.game(_id text, _host text, _at timestamptz, _team text DEFAULT NULL, _org uuid DEFAULT NULL)
RETURNS text LANGUAGE sql AS $f$
  SELECT format($q$INSERT INTO public.hosted_games (id, host_id, sport, title, date, max_players, timezone, team_id, org_id)
                   VALUES (%L, %L, 'Basketball', 'Run', %L, 10, 'America/New_York', %L, %L)$q$, _id, t.id(_host), _at, _team, _org)
$f$;
CREATE FUNCTION t.games(_prefix text, _host text, _n int) RETURNS text LANGUAGE sql AS $f$
  SELECT format($q$INSERT INTO public.hosted_games (id, host_id, sport, title, date, max_players)
                   SELECT %L || i, %L, 'Basketball', 'Run', now() + (39 + i) * interval '1 day', 10 FROM generate_series(1, %s) i$q$,
                _prefix, t.id(_host), _n)
$f$;
-- 'accepted', or what the refused statement answered: SQLSTATE, HINT and message.
CREATE FUNCTION t.answer(_stmt text) RETURNS text LANGUAGE plpgsql AS $f$
DECLARE _hint text;
BEGIN
  EXECUTE _stmt;
  RETURN 'accepted';
EXCEPTION WHEN OTHERS THEN
  GET STACKED DIAGNOSTICS _hint = PG_EXCEPTION_HINT;
  RETURN concat_ws(' ', SQLSTATE, NULLIF(_hint, ''), SQLERRM);
END $f$;
CREATE FUNCTION t.at_limit() RETURNS text LANGUAGE sql AS $f$
  SELECT '22023 HOST_GAME_LIMIT You can have up to 50 upcoming games at a time. Cancel one, or wait until one has been played.'::text
$f$;
CREATE FUNCTION t.series_of(_game text) RETURNS uuid LANGUAGE sql AS $f$ SELECT series_id FROM public.hosted_games WHERE id = _game $f$;

-- ---- the helpers -------------------------------------------------------------------------------------------------------------
SELECT t.eq(private_sec.host_upcoming_games_limit(), 50, 'the limit is 50');
SELECT t.eq((SELECT string_agg(r || ': ' || f, ', ')
               FROM unnest(ARRAY['anon', 'authenticated', 'service_role']) r
              CROSS JOIN unnest(ARRAY['private_sec.hosted_game_upcoming(timestamptz,timestamptz,text,timestamptz)',
                                      'private_sec.host_upcoming_games(uuid)', 'private_sec.host_upcoming_games_limit()',
                                      'private_sec.limit_host_upcoming_games()',
                                      'private_sec.extend_game_series(uuid,timestamptz)']) f
              WHERE has_function_privilege(r, f, 'EXECUTE')), NULL, 'no API role may run the helpers or the series generator');
SELECT t.eq((SELECT count(*)::int FROM pg_proc p
              WHERE p.oid IN ('private_sec.host_upcoming_games(uuid)'::regprocedure,
                              'private_sec.limit_host_upcoming_games()'::regprocedure,
                              'private_sec.extend_game_series(uuid,timestamptz)'::regprocedure)
                AND p.prosecdef AND 'search_path=""' = ANY (p.proconfig)), 3,
  'the functions that read games are SECURITY DEFINER with an empty search_path');
SELECT t.as_user(t.id('host'));
SELECT t.throws(format('SELECT private_sec.host_upcoming_games(%L)', t.id('other')), 'permission denied',
  'a member cannot count a host''s games');
SELECT t.as_anon();
SELECT t.throws(format('SELECT private_sec.host_upcoming_games(%L)', t.id('other')), 'permission denied', 'nor can a visitor');
SELECT t.reset();

-- ---- 50, not 51 --------------------------------------------------------------------------------------------------------------
SELECT t.as_user(t.id('host'));
SELECT t.eq(t.changed(t.games('h', 'host', 49)), 49, 'a host publishes 49 games');
SELECT t.eq(t.answer(t.games('two', 'host', 2)), t.at_limit(), 'two games in one statement do not fit the last place');
SELECT t.eq(t.count($q$SELECT 1 FROM public.hosted_games WHERE id LIKE 'two%'$q$), 0, 'and neither of them is saved');
SELECT t.eq(t.answer(t.game('h50', 'host', now() + interval '2 days', 't1004', t.id('gym'))), 'accepted',
  'the 50th game, for a team and at a gym, is accepted');
SELECT t.eq(t.answer(t.game('h51', 'host', now() + interval '1 day')), t.at_limit(),
  'the 51st is refused, with a sentence for the host and a code in HINT');
SELECT t.eq(t.answer(t.game('h51', 'host', now() + interval '1 day', 't1004')), t.at_limit(),
  'also when it is posted for a team: the limit is per host');
SELECT t.eq(t.answer(t.game('h51', 'host', now() + interval '1 day', NULL, t.id('gym'))), t.at_limit(), 'or at a gym');
SELECT t.eq(t.count($q$SELECT 1 FROM public.hosted_games WHERE id = 'h51'$q$), 0, 'and it is not saved');
SELECT t.as_user(t.id('other'));
SELECT t.eq(t.answer(t.game('o1', 'other', now() + interval '3 days')), 'accepted', 'another host is not affected');
SELECT t.as_service();
SELECT t.eq(t.answer(t.game('h51', 'host', now() + interval '1 day')), t.at_limit(), 'the server is held to the limit too');
SELECT t.as_user(t.id('boss'));
SELECT t.eq(t.answer(t.games('s', 'boss', 50)), 'accepted', 'a superadmin hosts 50 games');
SELECT t.eq(t.answer(t.game('s51', 'boss', now() + interval '1 day')), t.at_limit(), 'and has the same limit');
SELECT t.as_user(t.id('owner'));
SELECT t.eq(t.answer(t.games('g', 'owner', 50)), 'accepted', 'the owner of the team and the gym hosts 50 games');
SELECT t.eq(t.answer(t.game('g51', 'owner', now() + interval '1 day', 't1004', t.id('gym'))), t.at_limit(), 'and has the same limit');

SELECT t.as_user(t.id('host'));
SELECT t.eq(t.answer($q$SELECT public.host_cancel_game('h1', 'Rain')$q$), 'accepted', 'at the limit a game can be cancelled');
SELECT t.eq(t.answer(t.game('h51', 'host', now() + interval '1 day')), 'accepted', 'which makes room for one more');
SELECT t.eq(t.answer(t.game('h52', 'host', now() + interval '1 day')), t.at_limit(), 'and only one');
SELECT t.reset();

-- ---- which games count ---------------------------------------------------------------------------------------------------------
SET LOCAL session_replication_role = replica;
INSERT INTO public.hosted_games (id, host_id, sport, title, date, max_players, ends_at, all_day, is_private, status, cancelled_at,
                                 completed_at, hidden_at, owner_hidden_at, moderator_hidden_at)
SELECT 'mix-' || v.name, t.id('mix'), 'Basketball', v.name, now() + v.starts, 10, now() + v.ends, v.all_day, v.private, v.status,
       CASE WHEN v.cancelled THEN now() END, CASE WHEN v.completed THEN now() END,
       CASE WHEN v.hidden THEN now() END, CASE WHEN v.hidden THEN now() END, CASE WHEN v.hidden THEN now() END
  FROM (VALUES
    ('counts: starts in a minute',              interval '1 minute', NULL::interval,      false, false, NULL,          false, false, false),
    ('counts: starts in a year',                interval '1 year',   NULL,                false, false, NULL,          false, false, false),
    ('counts: has an end time',                 interval '1 day',    interval '26 hours', false, false, 'scheduled',   false, false, false),
    ('counts: lasts all day',                   interval '1 day',    interval '2 days',   true,  false, NULL,          false, false, false),
    ('counts: is private',                      interval '1 day',    NULL,                false, true,  NULL,          false, false, false),
    ('counts: is hidden',                       interval '1 day',    NULL,                false, false, NULL,          false, false, true),
    ('counts: was started early',               interval '1 hour',   NULL,                false, false, 'in_progress', false, false, false),
    ('does not count: started an hour ago',     interval '-1 hour',  interval '1 hour',   false, false, NULL,          false, false, false),
    ('does not count: an all-day game today',   interval '-1 hour',  interval '23 hours', true,  false, NULL,          false, false, false),
    ('does not count: is past',                 interval '-9 days',  interval '-8 days',  false, false, NULL,          false, false, false),
    ('does not count: is cancelled',            interval '1 day',    NULL,                false, false, NULL,          true,  false, false),
    ('does not count: has the status cancelled', interval '1 day',   NULL,                false, false, 'cancelled',   false, false, false),
    ('does not count: is completed',            interval '1 day',    NULL,                false, false, NULL,          false, true,  false),
    ('does not count: has the status completed', interval '1 day',   NULL,                false, false, 'completed',   false, false, false)
  ) v (name, starts, ends, all_day, private, status, cancelled, completed, hidden);
SET LOCAL session_replication_role = origin;
SELECT t.eq(private_sec.hosted_game_upcoming(g.cancelled_at, g.completed_at, g.status, g.date), g.title LIKE 'counts:%', 'a game that ' || g.title)
  FROM public.hosted_games g WHERE g.host_id = t.id('mix') ORDER BY g.title;
SELECT t.eq(private_sec.host_upcoming_games(t.id('mix')), 7, 'the host''s count is those seven');
SELECT t.as_user(t.id('mix'));
SELECT t.eq(t.answer(t.games('mix', 'mix', 43)), 'accepted', 'so cancelled, completed and past games leave room for 43 more');
SELECT t.eq(t.answer(t.game('mix-last', 'mix', now() + interval '1 day')), t.at_limit(), 'and not for 44');
SELECT t.reset();

-- ---- changing a game that counts already -----------------------------------------------------------------------------------------
SELECT t.eq(t.answer(t.games('over', 'over', 50)), 'accepted', 'fixture: a host at the limit');
SELECT t.as_user(t.id('over'));
SELECT t.eq(t.answer($q$UPDATE public.hosted_games SET title = 'Evening run', location = 'North court', max_players = 12 WHERE id = 'over1'$q$),
  'accepted', 'at the limit a game''s details can be edited');
SELECT t.eq(t.answer($q$UPDATE public.hosted_games SET date = now() + interval '1 day', ends_at = now() + interval '26 hours' WHERE id = 'over1'$q$),
  'accepted', 'it can move to another day');
SELECT t.eq(t.answer($q$UPDATE public.hosted_games SET status = 'in_progress', joins_closed = true WHERE id = 'over1'$q$),
  'accepted', 'and be started');
SELECT t.reset();
SET LOCAL session_replication_role = replica;
INSERT INTO public.hosted_games (id, host_id, sport, title, date, max_players)
  SELECT 'extra' || i, t.id('over'), 'Basketball', 'Run', now() + i * interval '1 day', 10 FROM generate_series(1, 2) i;
SET LOCAL session_replication_role = origin;
SELECT t.as_user(t.id('over'));
SELECT t.eq(t.answer($q$UPDATE public.hosted_games SET title = 'Late run', date = now() + interval '5 days' WHERE id = 'extra1'$q$),
  'accepted', 'over the limit, with 52 games, a game can still be edited and moved');
SELECT t.eq(t.answer($q$SELECT public.host_cancel_game('over' || i, 'Rain') FROM generate_series(2, 3) i$q$), 'accepted', 'two are cancelled');
SELECT t.eq(t.answer(t.game('over-new', 'over', now() + interval '1 day')), t.at_limit(), 'with 50 left there is no room yet');
SELECT t.eq(t.answer($q$SELECT public.host_cancel_game('over4', 'Rain')$q$), 'accepted', 'a third is cancelled');
SELECT t.eq(t.answer(t.game('over-new', 'over', now() + interval '1 day')), 'accepted', 'and the host can add a game again');
SELECT t.reset();

-- ---- a game that becomes upcoming --------------------------------------------------------------------------------------------------
SELECT t.eq(t.answer(t.games('back', 'back', 50)), 'accepted', 'fixture: another host at the limit');
SET LOCAL session_replication_role = replica;
INSERT INTO public.hosted_games (id, host_id, sport, title, date, max_players, status, cancelled_at, completed_at) VALUES
  ('b-played',    t.id('back'), 'Basketball', 'Run', now() - interval '1 day',  10, NULL,        NULL,  NULL),
  ('b-cancelled', t.id('back'), 'Basketball', 'Run', now() + interval '5 days', 10, 'cancelled', now(), NULL),
  ('b-completed', t.id('back'), 'Basketball', 'Run', now() + interval '6 days', 10, 'completed', NULL,  now());
SET LOCAL session_replication_role = origin;
SELECT t.as_user(t.id('back'));
SELECT t.eq(t.answer($q$UPDATE public.hosted_games SET date = now() + interval '7 days' WHERE id = 'b-played'$q$), t.at_limit(),
  'at the limit a played game cannot move to a later day');
SELECT t.eq(t.answer($q$UPDATE public.hosted_games SET title = 'Good run' WHERE id = 'b-played'$q$), 'accepted', 'its details can still change');
SELECT t.throws($q$UPDATE public.hosted_games SET status = NULL, cancelled_at = NULL WHERE id = 'b-cancelled'$q$, 'GAME_CLOSED',
  'a host cannot reopen a cancelled game themselves, as before');
SELECT t.as_service();
SELECT t.eq(t.answer($q$UPDATE public.hosted_games SET status = NULL, cancelled_at = NULL WHERE id = 'b-cancelled'$q$), t.at_limit(),
  'the server cannot bring back a cancelled game of a host at the limit');
SELECT t.eq(t.answer($q$UPDATE public.hosted_games SET status = NULL, completed_at = NULL WHERE id = 'b-completed'$q$), t.at_limit(),
  'nor a completed one that has not started');
SELECT t.eq(t.answer(format($q$UPDATE public.hosted_games SET host_id = %L WHERE id = 'o1'$q$, t.id('back'))), t.at_limit(),
  'nor give them another host''s game');
SELECT t.reset();
SELECT t.eq((SELECT string_agg(concat_ws(' ', g.id, g.status, g.date > now(), g.host_id = t.id('back')), ', ' ORDER BY g.id)
               FROM public.hosted_games g WHERE g.id IN ('b-played', 'b-cancelled', 'b-completed', 'o1')),
  'b-cancelled cancelled t t, b-completed completed t t, b-played f t, o1 t f', 'and those games stay as they were');
SELECT t.as_user(t.id('back'));
SELECT t.eq(t.answer($q$SELECT public.host_cancel_game('back' || i, 'Rain') FROM generate_series(1, 2) i$q$), 'accepted', 'with two places free');
SELECT t.eq(t.answer($q$UPDATE public.hosted_games SET date = now() + interval '7 days' WHERE id = 'b-played'$q$), 'accepted',
  'the played game can move to a later day');
SELECT t.as_service();
SELECT t.eq(t.answer($q$UPDATE public.hosted_games SET status = NULL, cancelled_at = NULL WHERE id = 'b-cancelled'$q$), 'accepted',
  'the cancelled one can come back');
SELECT t.eq(t.answer($q$UPDATE public.hosted_games SET status = NULL, completed_at = NULL WHERE id = 'b-completed'$q$), t.at_limit(),
  'and the third has no place left');
SELECT t.reset();

-- ---- starting a series -----------------------------------------------------------------------------------------------------------
SELECT t.eq(t.answer(t.games('rep', 'rep', 48)), 'accepted', 'fixture: a host with 48 games');
SELECT t.as_user(t.id('rep'));
SELECT t.eq(t.answer(t.game('r1', 'rep', now() + interval '3 days')), 'accepted', 'publishes one in 3 days');
SELECT t.eq(t.answer(t.game('r2', 'rep', now() + interval '20 days')), 'accepted', 'and one in 20 days, their 50th');
INSERT INTO public.game_payment_settings (game_id, host_id, entry_fee, requires_approval) VALUES ('r1', t.id('rep'), 5, true);
SELECT t.eq(t.answer($q$SELECT public.game_series_start('r1', 'weekly')$q$), t.at_limit(),
  'at the limit a start that needs a new date now is refused, and the host reads why');
SELECT t.eq((SELECT g.series_id IS NULL AND g.rrule IS NULL FROM public.hosted_games g WHERE g.id = 'r1'), true, 'the game does not repeat');
SELECT t.eq(t.count('SELECT 1 FROM public.game_series') + t.count($q$SELECT 1 FROM public.hosted_games WHERE id LIKE 'series-%'$q$), 0,
  'and no series or date is left behind');
SELECT t.eq((public.game_series_start('r2', 'biweekly') ->> 'created')::int, 0, 'a start whose next date is more than 4 weeks away works');
SELECT t.eq(t.answer($q$SELECT public.host_cancel_game('rep' || i, 'Rain') FROM generate_series(1, 2) i$q$), 'accepted', 'with two places free');
SELECT t.eq((public.game_series_start('r1', 'weekly') ->> 'created')::int, 2, 'a start that needs three dates creates two');
SELECT t.reset();
SELECT t.eq((SELECT array_agg(round(extract(epoch FROM g.date - now()) / 86400)::int ORDER BY g.date) FROM public.hosted_games g
              WHERE g.series_id = t.series_of('r1')), ARRAY[3, 10, 17], 'the nearest ones');
SELECT t.eq((SELECT count(*)::int FROM public.game_payment_settings ps JOIN public.hosted_games g ON g.id = ps.game_id
              WHERE g.series_id = t.series_of('r1') AND ps.entry_fee = 5), 3, 'with their payment settings');
SELECT t.eq((SELECT active FROM public.game_series WHERE id = t.series_of('r1')), true, 'and the series runs');

-- ---- the daily run ---------------------------------------------------------------------------------------------------------------
SELECT t.as_user(t.id('other'));
SELECT t.eq((public.game_series_start('o1', 'weekly') ->> 'created')::int, 3, 'fixture: another host''s weekly series');
SELECT t.reset();
UPDATE public.game_series SET created_at = now() - interval '1 day' WHERE host_id = t.id('rep'); -- the run takes these first
SELECT t.eq(private_sec.extend_all_game_series(now() + interval '7 days'), '{"created": 1, "failed": 2}'::jsonb,
  'the two series of the host at the limit get no date, the other host''s series gets its next one');
SELECT t.eq((SELECT count(*)::int FROM public.game_series WHERE host_id = t.id('rep') AND active AND ended_at IS NULL), 2,
  'a series at the limit keeps running');
SELECT t.as_user(t.id('rep'));
SELECT t.eq(t.answer($q$SELECT public.host_cancel_game('rep3', 'Rain')$q$), 'accepted', 'once there is one place');
SELECT t.reset();
SELECT t.eq(private_sec.extend_game_series(t.series_of('r1')), 1, 'the next run creates one more date');
SELECT t.eq((SELECT max(date) FROM public.hosted_games WHERE series_id = t.series_of('r1')) > now() + interval '23 days', true,
  'the third of the four weeks');
SELECT t.eq(private_sec.host_upcoming_games(t.id('rep')), 50, 'which is the host''s 50th game');
SELECT t.eq(private_sec.extend_game_series(t.series_of('r1')), 0, 'a run with no date missing is not refused at the limit');

-- ---- a series whose dates ran out at the limit --------------------------------------------------------------------------------------
SELECT t.eq(t.answer(t.games('gap', 'gap', 50)), 'accepted', 'fixture: a host at the limit');
SET LOCAL session_replication_role = replica;
INSERT INTO public.game_series (id, host_id, freq) VALUES
  ('00000000-0000-4000-8000-000000001004', t.id('gap'), 'weekly'), ('00000000-0000-4000-8001-000000001004', t.id('gap'), 'weekly');
INSERT INTO public.hosted_games (id, host_id, sport, title, date, max_players, timezone, series_id, status, completed_at) VALUES
  ('gap-ended', t.id('gap'), 'Basketball', 'Run', now() - interval '3 days', 10, 'America/New_York',
   '00000000-0000-4000-8000-000000001004', 'completed', now() - interval '2 days'),
  ('gap-started', t.id('gap'), 'Basketball', 'Run', now() - interval '2 days', 10, 'America/New_York',
   '00000000-0000-4000-8001-000000001004', 'in_progress', NULL);
SET LOCAL session_replication_role = origin;
SELECT t.eq(t.answer($q$SELECT private_sec.extend_game_series('00000000-0000-4000-8000-000000001004')$q$), t.at_limit(),
  'its last date has been played and there is no room for the next');
SELECT t.eq((SELECT count(*)::int FROM public.game_series WHERE host_id = t.id('gap') AND active AND ended_at IS NULL), 2, 'it keeps running');
UPDATE public.hosted_games SET cancelled_at = now(), status = 'cancelled' WHERE id IN ('gap1', 'gap2', 'gap3');
SELECT t.eq(private_sec.extend_game_series('00000000-0000-4000-8000-000000001004'), 3, 'with three places free it creates three dates');
SELECT t.eq((SELECT count(*)::int FROM public.hosted_games g WHERE g.series_id = '00000000-0000-4000-8000-000000001004'
                AND private_sec.hosted_game_upcoming(g.cancelled_at, g.completed_at, g.status, g.date)), 3,
  'and they are open, not completed like the date they copy');
UPDATE public.hosted_games SET cancelled_at = now(), status = 'cancelled' WHERE id = 'gap4';
SELECT t.eq(private_sec.extend_game_series('00000000-0000-4000-8001-000000001004'), 1, 'a series whose last date was started goes on too');
SELECT t.eq((SELECT status FROM public.hosted_games WHERE series_id = '00000000-0000-4000-8001-000000001004' ORDER BY date DESC LIMIT 1),
  NULL, 'with a date that has not started');
ROLLBACK;
