-- What 20261228180000_all_day_games.sql changed in the ten functions it restated, undone: the definition each one had before.
-- For the older tests that pin such a function character for character, or that run an older migration file again, whose
-- guard expects the old text. Load it with \ir inside the test's transaction.
CREATE FUNCTION pg_temp.before_all_day(_fn text) RETURNS text LANGUAGE plpgsql AS $undo$
DECLARE
  _def text := pg_get_functiondef(to_regprocedure(_fn));
  _r record;
BEGIN
  FOR _r IN SELECT * FROM (VALUES
    ('enforce_game_join_gate', 0, $n$signup_cutoff_min, max_players, date, ends_at, duration, all_day, timezone, price
$n$,
     $o$signup_cutoff_min, max_players, date, ends_at, duration, price
$o$),
    ('enforce_game_join_gate', 1, $n$    IF now() >= private_sec.game_ends_at(g.date, g.ends_at, g.duration, g.all_day, g.timezone) THEN$n$,
     $o$    _ends := CASE
      WHEN g.ends_at IS NOT NULL AND g.ends_at > g.date THEN g.ends_at
      ELSE g.date + make_interval(mins => public.game_duration_minutes(g.duration))
    END;
    IF now() >= _ends THEN$o$),
    ('enforce_game_join_gate', 2, $n$  _fee numeric;
$n$,
     $o$  _fee numeric;
  _ends timestamptz;
$o$),
    ('payment_claim_block', 0, $n$         duration, all_day, timezone, min_age, max_age
$n$,
     $o$         duration, min_age, max_age
$o$),
    ('payment_claim_block', 1, $n$  IF now() >= private_sec.game_ends_at(g.date, g.ends_at, g.duration, g.all_day, g.timezone) THEN$n$,
     $o$  _ends := CASE
             WHEN g.ends_at IS NOT NULL AND g.ends_at > g.date THEN g.ends_at
             ELSE g.date + make_interval(mins => public.game_duration_minutes(g.duration))
           END;
  IF now() >= _ends THEN$o$),
    ('payment_claim_block', 2, $n$  _age int;
$n$,
     $o$  _age int;
  _ends timestamptz;
$o$),
    ('validate_join_request', 0, $n$    SELECT date, ends_at, duration, all_day, timezone, status, joins_closed, signup_cutoff_min
$n$,
     $o$    SELECT date, status, joins_closed, signup_cutoff_min
$o$),
    ('validate_join_request', 1, $n$    -- FOUND, not "_g IS NOT NULL": that is false for a game with any empty column, and most have no status.
    IF FOUND THEN
$n$,
     $o$    IF _g IS NOT NULL THEN
$o$),
    ('validate_join_request', 2, $n$      IF _g.status = 'completed'
         OR (_g.all_day AND now() >= private_sec.game_ends_at(_g.date, _g.ends_at, _g.duration, _g.all_day, _g.timezone)) THEN
$n$,
     $o$      IF _g.status = 'completed' THEN
$o$),
    ('validate_join_request', 3, $n$      IF _g.status = 'in_progress' OR (NOT _g.all_day AND now() >= _g.date) THEN
$n$,
     $o$      IF _g.status = 'in_progress' OR now() >= _g.date THEN
$o$),
    ('notify_waitlist_on_spot_open', 0, $n$  SELECT id, title, date, ends_at, duration, all_day, timezone, max_players,$n$,
     $o$  SELECT id, title, date, max_players,$o$),
    ('notify_waitlist_on_spot_open', 1, $n$  IF g.joins_closed OR now() >= private_sec.game_takes_players_until(g.date, g.ends_at, g.duration, g.all_day, g.timezone) THEN
    RETURN OLD;
  END IF;
  -- By the clock an all-day game is open while it is on, so its host's start is what closes it.
  IF g.all_day AND g.status = 'in_progress' THEN RETURN OLD; END IF;
$n$,
     $o$  IF g.joins_closed OR now() >= g.date THEN RETURN OLD; END IF;
$o$),
    ('game_open_for_invites', 0, $n$       AND now() < private_sec.game_takes_players_until(g.date, g.ends_at, g.duration, g.all_day, g.timezone)
$n$,
     $o$       AND now() < g.date
$o$),
    ('game_invite_when', 0, $n$  SELECT g.sport || ' · ' ||
         CASE WHEN g.all_day THEN to_char(g.date AT TIME ZONE 'America/New_York', 'Dy, Mon FMDD "(all day)"')
              ELSE to_char(g.date AT TIME ZONE private_sec.safe_timezone(g.timezone), 'Dy, Mon FMDD "at" FMHH12:MI AM')
         END
$n$,
     $o$  SELECT g.sport || ' · ' || to_char(g.date AT TIME ZONE private_sec.safe_timezone(g.timezone), 'Dy, Mon FMDD "at" FMHH12:MI AM')
$o$),
    ('game_invite_player', 0, $n$  SELECT id, host_id, title, date, ends_at, duration, all_day, timezone INTO _g
    FROM public.hosted_games WHERE id = _game FOR NO KEY UPDATE;
$n$,
     $o$  SELECT id, host_id, title, date INTO _g FROM public.hosted_games WHERE id = _game FOR NO KEY UPDATE;
$o$),
    ('game_invite_player', 1, $n$            || '&exp=' || floor(extract(epoch FROM private_sec.game_takes_players_until(
                                  _g.date, _g.ends_at, _g.duration, _g.all_day, _g.timezone)) * 1000)::bigint);
$n$,
     $o$            || '&exp=' || floor(extract(epoch FROM _g.date) * 1000)::bigint);
$o$),
    ('release_expired_payment_holds', 0, $n$       AND now() < private_sec.game_takes_players_until(g.date, g.ends_at, g.duration, g.all_day, g.timezone)
$n$,
     $o$       AND now() < g.date
$o$),
    ('guardian_children_overview', 0, $n$           min(greatest(hg.date, now())) AS next_game_at
$n$,
     $o$           min(hg.date) AS next_game_at
$o$),
    ('guardian_children_overview', 1, $n$      AND (hg.date >= now()
           OR (hg.all_day AND private_sec.game_ends_at(hg.date, hg.ends_at, hg.duration, true, hg.timezone) > now()))
$n$,
     $o$      AND hg.date >= now()
$o$),
    ('guardian_cancel_child_game', 0, $n$  SELECT id, title, date, ends_at, duration, all_day, timezone, status, host_id, cancelled_at, completed_at INTO g
    FROM public.hosted_games WHERE id = _game;
$n$,
     $o$  SELECT id, title, date, host_id, cancelled_at, completed_at INTO g
    FROM public.hosted_games WHERE id = _game;
$o$),
    ('guardian_cancel_child_game', 1, $n$  IF g.cancelled_at IS NOT NULL OR g.completed_at IS NOT NULL
     OR (g.all_day AND (g.status = 'completed'
                        OR now() >= private_sec.game_ends_at(g.date, g.ends_at, g.duration, true, g.timezone))) THEN
$n$,
     $o$  IF g.cancelled_at IS NOT NULL OR g.completed_at IS NOT NULL THEN
$o$),
    ('guardian_cancel_child_game', 2, $n$  IF (g.all_day AND g.status = 'in_progress') OR (NOT g.all_day AND now() >= g.date) THEN
$n$,
     $o$  IF now() >= g.date THEN
$o$)
  ) AS c (fn, i, now_, was) WHERE _fn ~ ('\m' || c.fn || '\(') ORDER BY c.i LOOP
    IF position(_r.now_ IN _def) = 0 THEN RETURN 'not as 20261228180000 left it'; END IF;
    _def := replace(_def, _r.now_, _r.was);
  END LOOP;
  RETURN _def;
END $undo$;
