-- A host can have at most 50 upcoming games at once.
--
-- WHY. The owner decided the limit (December 2026). The database holds it because games are added in more than one place: the
-- create screen saves one game for each picked date, and a daily job adds the dates of the games that repeat.
--
-- WHAT.
-- 1. A game is upcoming while it has not started and is neither cancelled nor completed (private_sec.hosted_game_upcoming).
--    The start decides, so an all-day game, or one with an end time, counts until it starts. Games are counted per host,
--    whatever team or facility they are posted for. Hidden games count too: a hidden game can be shown again at any time.
-- 2. The trigger limit_host_upcoming_games_trg on public.hosted_games refuses a row that would give its host more than 50
--    upcoming games, whoever writes it: a member, a superadmin or the server. It checks a new game, and a change that makes a
--    game upcoming for its host: a date moved from the past to the future, a cancelled or completed game brought back, a new
--    host. A game that already counts can always be changed, also when its host is at the limit.
-- 3. One host's games are counted one transaction at a time (an advisory lock per host, taken only when a row can count), so
--    of two games saved at the same moment for the last place, one is refused. The trigger fires after the others, so this is
--    the last lock a save takes; cancelling a game, stopping a series, and deleting a team or an account never take it. Only
--    the daily job, one transaction for all series, keeps it while it goes on to the next series, so a save for one of its
--    hosts waits for it to end. The lock adds no case where two of these wait for each other (pg_cron never runs the job
--    twice at once). Three can, for example when a host stops a series and moves a played date of it to a later day at the
--    very moment of the job: PostgreSQL ends one of them after a second, and a series the job missed is taken up by the
--    next day's run.
-- 4. private_sec.extend_game_series (20261122100000) is restated with two changes, everything else as it was:
--    - When only some of the missing dates fit, it creates those; a later run adds the others. When none fits, the refusal
--      goes up as any error does: game_series_start changes nothing and the host reads why, and the daily job goes on to the
--      next series and tries this one again the next day. The limit never ends a series.
--    - A new date does not take over 'in_progress' or 'completed' from the date it copies. At the limit a series can go
--      without new dates until its latest date has been played, and the dates copied from that one must be open again.
--
-- No stored game changes. A host who has more than 50 when this is applied keeps every one and can change them; they can add a
-- game again once they are under the limit.
--
-- Rollback: docs/rollbacks/20261227120000_host_upcoming_games_limit.down.sql.

-- Locks: CREATE TRIGGER briefly blocks writes to hosted_games. The wait for the lock is limited to 5 s, so a long-running
-- transaction cannot queue every writer behind this migration. On a timeout, retry.
SET lock_timeout = '5s';

-- 1. Which games count, and how many may ----------------------------------------------------------------------------------------
CREATE FUNCTION private_sec.hosted_game_upcoming(_cancelled_at timestamptz, _completed_at timestamptz, _status text,
                                                 _date timestamptz)
RETURNS boolean LANGUAGE sql STABLE SET search_path TO '' AS $$
  SELECT _cancelled_at IS NULL
     AND _completed_at IS NULL
     AND COALESCE(_status, '') NOT IN ('cancelled', 'completed')
     AND _date > now()
$$;
REVOKE ALL ON FUNCTION private_sec.hosted_game_upcoming(timestamptz, timestamptz, text, timestamptz)
  FROM PUBLIC, anon, authenticated;

CREATE FUNCTION private_sec.host_upcoming_games(_host uuid)
RETURNS integer LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO '' AS $$
  SELECT count(*)::integer FROM public.hosted_games g
   WHERE g.host_id = _host
     AND private_sec.hosted_game_upcoming(g.cancelled_at, g.completed_at, g.status, g.date)
$$;
REVOKE ALL ON FUNCTION private_sec.host_upcoming_games(uuid) FROM PUBLIC, anon, authenticated;

-- The number, in this one place. STABLE, not IMMUTABLE, so that a later change of it reaches open connections at once.
CREATE FUNCTION private_sec.host_upcoming_games_limit()
RETURNS integer LANGUAGE sql STABLE SET search_path TO '' AS $$ SELECT 50 $$;
REVOKE ALL ON FUNCTION private_sec.host_upcoming_games_limit() FROM PUBLIC, anon, authenticated;

-- 2. The limit ----------------------------------------------------------------------------------------------------------------------
CREATE FUNCTION private_sec.limit_host_upcoming_games()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $$
BEGIN
  IF NOT private_sec.hosted_game_upcoming(NEW.cancelled_at, NEW.completed_at, NEW.status, NEW.date) THEN
    RETURN NULL;
  END IF;
  -- it counted for this host already
  IF TG_OP = 'UPDATE' AND NEW.host_id = OLD.host_id
     AND private_sec.hosted_game_upcoming(OLD.cancelled_at, OLD.completed_at, OLD.status, OLD.date) THEN
    RETURN NULL;
  END IF;

  -- one transaction at a time per host; the count after it sees what the one before saved
  PERFORM pg_advisory_xact_lock(hashtextextended('host_upcoming_games:' || NEW.host_id::text, 0));
  IF private_sec.host_upcoming_games(NEW.host_id) > private_sec.host_upcoming_games_limit() THEN
    RAISE EXCEPTION 'You can have up to % upcoming games at a time. Cancel one, or wait until one has been played.',
      private_sec.host_upcoming_games_limit()
      USING ERRCODE = '22023', HINT = 'HOST_GAME_LIMIT';
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION private_sec.limit_host_upcoming_games() FROM PUBLIC, anon, authenticated;

-- AFTER the write: the games of one statement are counted together, the triggers that check the host answer first, and a date
-- the series job skips because it exists already (ON CONFLICT DO NOTHING) is not checked. Only the columns that decide whether
-- a game counts, so a join or an edit of anything else never runs it.
CREATE TRIGGER limit_host_upcoming_games_trg
  AFTER INSERT OR UPDATE OF host_id, date, status, cancelled_at, completed_at ON public.hosted_games
  FOR EACH ROW EXECUTE FUNCTION private_sec.limit_host_upcoming_games();

-- 3. The dates of a series ------------------------------------------------------------------------------------------------------------
-- As 20261122100000 made it, but for the EXIT WHEN line and the copied status.
CREATE OR REPLACE FUNCTION private_sec.extend_game_series(_series uuid, _now timestamptz DEFAULT now())
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $$
DECLARE
  s public.game_series%ROWTYPE;
  g public.hosted_games%ROWTYPE;
  _tz text;
  _step interval;
  _next timestamptz;
  _len interval;
  _id text;
  _made integer := 0;
  _horizon timestamptz := _now + interval '28 days';
BEGIN
  SELECT * INTO s FROM public.game_series WHERE id = _series FOR UPDATE;
  IF NOT FOUND OR NOT s.active THEN RETURN 0; END IF;

  -- the most recent live date is the template
  SELECT * INTO g FROM public.hosted_games
   WHERE series_id = _series AND cancelled_at IS NULL AND hidden_at IS NULL AND moderator_hidden_at IS NULL
   ORDER BY date DESC LIMIT 1;
  IF NOT FOUND THEN
    UPDATE public.game_series SET active = false, ended_at = _now, ended_reason = 'no_live_game' WHERE id = _series;
    RETURN 0;
  END IF;
  IF g.host_id IS DISTINCT FROM s.host_id OR NOT private_sec.series_host_still_eligible(s.host_id, g.team_id) THEN
    UPDATE public.game_series SET active = false, ended_at = _now, ended_reason = 'host_not_eligible' WHERE id = _series;
    RETURN 0;
  END IF;

  _tz := private_sec.safe_timezone(g.timezone);
  _step := CASE s.freq WHEN 'biweekly' THEN interval '14 days' ELSE interval '7 days' END;
  _len := CASE WHEN g.ends_at IS NOT NULL THEN g.ends_at - g.date END;
  -- same local wall-clock time, a week (or two) later, across daylight-saving changes
  _next := ((g.date AT TIME ZONE _tz) + _step) AT TIME ZONE _tz;

  WHILE _next <= _horizon AND _made < 8 LOOP
    IF s.until_date IS NOT NULL AND (_next AT TIME ZONE _tz)::date > s.until_date THEN
      UPDATE public.game_series SET active = false, ended_at = _now, ended_reason = 'until_reached' WHERE id = _series;
      EXIT;
    END IF;
    IF _next > _now THEN
      -- at the host's limit, keep the dates that fitted; with none made, the INSERT below is refused and says why
      EXIT WHEN _made > 0 AND private_sec.host_upcoming_games(g.host_id) >= private_sec.host_upcoming_games_limit();
      _id := 'series-' || left(replace(_series::text, '-', ''), 12) || '-' || to_char(_next AT TIME ZONE _tz, 'YYYYMMDD');
      INSERT INTO public.hosted_games (
        id, host_id, sport, title, date, duration, location, neighborhood, lat, lng, max_players, skill, price, indoor,
        is_private, image, description, equipment, status, host_snapshot, positions_needed, team_id, org_id, org_official,
        signup_cutoff_min, min_age, max_age, series_id, ends_at, all_day, timezone, arrive_early_min, rrule, reminder_offsets,
        min_players, allow_waitlist, cancellation_policy, cancellation_notes, game_rules, cancel_cutoff_min)
      VALUES (
        _id, g.host_id, g.sport, g.title, _next, g.duration, g.location, g.neighborhood, g.lat, g.lng, g.max_players, g.skill,
        g.price, g.indoor, g.is_private, g.image, g.description, g.equipment,
        CASE WHEN g.status IN ('in_progress', 'completed') THEN NULL ELSE g.status END, g.host_snapshot, g.positions_needed,
        g.team_id, g.org_id, g.org_official, g.signup_cutoff_min, g.min_age, g.max_age, _series,
        CASE WHEN _len IS NOT NULL THEN _next + _len END, g.all_day, g.timezone, g.arrive_early_min, g.rrule,
        g.reminder_offsets, g.min_players, g.allow_waitlist, g.cancellation_policy, g.cancellation_notes, g.game_rules,
        g.cancel_cutoff_min)
      ON CONFLICT (id) DO NOTHING;
      IF FOUND THEN
        _made := _made + 1;
        INSERT INTO public.game_payment_settings (
          game_id, host_id, entry_fee, accepted_method_ids, refund_policy, payment_instructions, requires_approval,
          payment_mode, payment_hold_minutes, refund_rule, late_refund_pct)
        SELECT _id, ps.host_id, ps.entry_fee, ps.accepted_method_ids, ps.refund_policy, ps.payment_instructions,
               ps.requires_approval, ps.payment_mode, ps.payment_hold_minutes, ps.refund_rule, ps.late_refund_pct
          FROM public.game_payment_settings ps WHERE ps.game_id = g.id
        ON CONFLICT DO NOTHING;
      END IF;
    END IF;
    _next := ((_next AT TIME ZONE _tz) + _step) AT TIME ZONE _tz;
  END LOOP;

  UPDATE public.game_series SET last_extended_at = _now WHERE id = _series;
  RETURN _made;
END $$;
REVOKE ALL ON FUNCTION private_sec.extend_game_series(uuid, timestamptz) FROM PUBLIC, anon, authenticated;

RESET lock_timeout;
