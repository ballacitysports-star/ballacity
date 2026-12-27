-- ROLLBACK for supabase/migrations/20261227120000_host_upcoming_games_limit.sql (a host can have at most 50 upcoming games at once).
-- NOT a migration. It drops the trigger limit_host_upcoming_games_trg on public.hosted_games and the four functions behind
-- it, and puts back private_sec.extend_game_series as 20261122100000 created it. No game or series changes. Afterwards a
-- host can have any number of upcoming games, the next daily run adds the dates the limit held back, and a repeating game
-- gets all of its missing dates or none.
-- The app needs no change: it shows the limit's sentence only when the database answers with HOST_GAME_LIMIT, and its day
-- picker goes on offering up to 50 days at a time.
-- It stops, changing nothing, unless the five functions and the trigger are as 20261227120000 left them and no other function
-- uses the four it drops (a later change needs a person to look first), and refuses to run unless the session sets the
-- confirmation first:
--     SET app.confirm_host_upcoming_games_limit_rollback = 'yes';
-- ORDER: run this before docs/rollbacks/20261122100000_game_series.down.sql, which stops while this migration's
-- extend_game_series is in place.
-- LEDGER: after running this, delete the row for 20261227120000 from supabase_migrations.schema_migrations by hand.
-- PRODUCTION CHECK: the md5 values were computed on the local Postgres 16, production runs 17. If the text of a definition
-- differs there, this file refuses and changes nothing. After applying the migration, check that this read-only query lists
-- the values in the guard below:
--     SELECT p.oid::regprocedure, md5(pg_get_functiondef(p.oid)) FROM pg_proc p WHERE p.pronamespace = 'private_sec'::regnamespace
--        AND p.proname IN ('hosted_game_upcoming', 'host_upcoming_games', 'host_upcoming_games_limit', 'limit_host_upcoming_games', 'extend_game_series');
--     SELECT md5(pg_get_triggerdef(t.oid)), t.tgenabled FROM pg_trigger t WHERE t.tgname = 'limit_host_upcoming_games_trg';
-- Locks: DROP TRIGGER takes ACCESS EXCLUSIVE on public.hosted_games, which nearly every page reads. It comes last, so the lock
-- is held for milliseconds, and its wait is limited to 200 ms so a busy moment fails cleanly (nothing changes) instead of
-- queueing requests behind it: run it again.
BEGIN;
DO $guard$
DECLARE
  _want CONSTANT text[][] := ARRAY[
    ['private_sec.hosted_game_upcoming(timestamptz,timestamptz,text,timestamptz)', '0a246d6038689b246ef639b021c67e4a'],
    ['private_sec.host_upcoming_games(uuid)',                                      'd3fa0c95295b118ff8fff00869c23d67'],
    ['private_sec.host_upcoming_games_limit()',                                    '6b3a9e508df09a361549482752f06e62'],
    ['private_sec.limit_host_upcoming_games()',                                    'b65c8318de448fd2d240e4dad56ed1ef'],
    ['private_sec.extend_game_series(uuid,timestamptz)',                           'e75466a9f53c7b7c5ab7352bf3da259c']];
  _got text;
BEGIN
  IF current_setting('app.confirm_host_upcoming_games_limit_rollback', true) IS DISTINCT FROM 'yes' THEN
    RAISE EXCEPTION 'Refusing to run: a host could again have any number of upcoming games. Set app.confirm_host_upcoming_games_limit_rollback=yes for the session to proceed deliberately.';
  END IF;
  FOR i IN 1 .. array_length(_want, 1) LOOP
    SELECT md5(pg_get_functiondef(p.oid)) INTO _got FROM pg_proc p WHERE p.oid = to_regprocedure(_want[i][1]);
    IF _got IS DISTINCT FROM _want[i][2] THEN
      RAISE EXCEPTION 'Refusing to run: % is not the definition 20261227120000 created (md5 %). A later change needs a person to look first.',
        _want[i][1], coalesce(_got, 'missing');
    END IF;
  END LOOP;
  SELECT string_agg(n.nspname || '.' || c.relname || '.' || t.tgname || '=' || md5(pg_get_triggerdef(t.oid)) || '/' || t.tgenabled::text, ', ')
    INTO _got
    FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE t.tgfoid = to_regprocedure('private_sec.limit_host_upcoming_games()') AND NOT t.tgisinternal;
  IF _got IS DISTINCT FROM 'public.hosted_games.limit_host_upcoming_games_trg=19c69244b2bcbf501e2f8419ab9ab9fa/O' THEN
    RAISE EXCEPTION 'Refusing to run: the trigger is not the one 20261227120000 created, enabled (%). A later change needs a person to look first.',
      coalesce(_got, 'missing');
  END IF;
  SELECT string_agg(p.oid::regprocedure::text, ', ') INTO _got FROM pg_proc p
   WHERE p.prosrc ~ '\m(hosted_game_upcoming|host_upcoming_games|host_upcoming_games_limit|limit_host_upcoming_games)\M'
     AND p.oid <> ALL (ARRAY(SELECT to_regprocedure(_want[s.n][1]) FROM generate_subscripts(_want, 1) AS s(n)));
  IF _got IS NOT NULL THEN
    RAISE EXCEPTION 'Refusing to run: % uses a function this drops. A later change needs a person to look first.', _got;
  END IF;
END
$guard$;

-- As 20261122100000 created it.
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
      _id := 'series-' || left(replace(_series::text, '-', ''), 12) || '-' || to_char(_next AT TIME ZONE _tz, 'YYYYMMDD');
      INSERT INTO public.hosted_games (
        id, host_id, sport, title, date, duration, location, neighborhood, lat, lng, max_players, skill, price, indoor,
        is_private, image, description, equipment, status, host_snapshot, positions_needed, team_id, org_id, org_official,
        signup_cutoff_min, min_age, max_age, series_id, ends_at, all_day, timezone, arrive_early_min, rrule, reminder_offsets,
        min_players, allow_waitlist, cancellation_policy, cancellation_notes, game_rules, cancel_cutoff_min)
      VALUES (
        _id, g.host_id, g.sport, g.title, _next, g.duration, g.location, g.neighborhood, g.lat, g.lng, g.max_players, g.skill,
        g.price, g.indoor, g.is_private, g.image, g.description, g.equipment, g.status, g.host_snapshot, g.positions_needed,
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

-- Last, so the lock on public.hosted_games is held only until COMMIT.
SET LOCAL lock_timeout = '200ms';
DROP TRIGGER limit_host_upcoming_games_trg ON public.hosted_games;
DROP FUNCTION private_sec.limit_host_upcoming_games();
DROP FUNCTION private_sec.host_upcoming_games_limit();
DROP FUNCTION private_sec.host_upcoming_games(uuid);
DROP FUNCTION private_sec.hosted_game_upcoming(timestamptz, timestamptz, text, timestamptz);

COMMIT;
