-- 20261223100000_ai_stuck_jobs_expire: ai_reserve_quota counts a queued or running job against the member's limit of jobs
-- at once only while its heartbeat is less than 15 minutes old, so a job that was cut off stops blocking them. A job
-- without a heartbeat is judged by its start, then by its creation. A cut-off job's units still count for the day.
BEGIN;
SELECT t.person('ann', 30), t.person('bob', 30);

CREATE FUNCTION pg_temp.ask(_who text, _daily int DEFAULT 100, _max int DEFAULT 1) RETURNS jsonb LANGUAGE sql AS $$
  SELECT public.ai_reserve_quota(t.id(_who), 'reel_coach', 1, _daily, 1000, _max)
$$;
CREATE FUNCTION pg_temp.job(_who text, _status text, _beat interval, _start interval, _made interval) RETURNS void
LANGUAGE sql AS $$
  DELETE FROM public.ai_generation_jobs WHERE user_id = t.id(_who);
  INSERT INTO public.ai_generation_jobs (user_id, feature, status, heartbeat_at, started_at, created_at)
  VALUES (t.id(_who), 'reel_coach', _status, now() - _beat, now() - _start, now() - _made);
$$;

SELECT pg_temp.job('ann', 'running', '1 minute', '2 hours', '2 hours');
SELECT t.eq(pg_temp.ask('ann')->>'reason', 'CONCURRENCY_LIMIT', 'a job with a recent heartbeat still counts, however old it is');
SELECT pg_temp.job('ann', 'running', '14 minutes', '14 minutes', '14 minutes');
SELECT t.eq(pg_temp.ask('ann')->>'reason', 'CONCURRENCY_LIMIT', 'a job silent for 14 minutes still counts');
SELECT pg_temp.job('ann', 'running', '15 minutes', '15 minutes', '15 minutes');
SELECT t.eq(pg_temp.ask('ann')->>'allowed', 'true', 'a job silent for 15 minutes no longer blocks');
SELECT pg_temp.job('ann', 'queued', '2 days', '2 days', '2 days');
SELECT t.eq(pg_temp.ask('ann')->>'allowed', 'true', 'nor does a queued one');
SELECT t.eq(pg_temp.ask('ann')->>'reason', 'CONCURRENCY_LIMIT', 'and the job just started counts at once');

SELECT pg_temp.job('ann', 'running', NULL, '2 hours', '1 minute');
SELECT t.eq(pg_temp.ask('ann')->>'allowed', 'true', 'without a heartbeat the start decides');
SELECT pg_temp.job('ann', 'running', NULL, NULL, '1 minute');
SELECT t.eq(pg_temp.ask('ann')->>'reason', 'CONCURRENCY_LIMIT', 'and without a start, the creation');

SELECT pg_temp.job('bob', 'running', '1 hour', '1 hour', '0 minutes');
SELECT t.eq(pg_temp.ask('bob', 1)->>'reason', 'QUOTA_EXCEEDED', 'a cut-off job still uses its unit of the daily limit');

SELECT t.ok(NOT has_function_privilege('anon', p.oid, 'EXECUTE') AND NOT has_function_privilege('authenticated', p.oid, 'EXECUTE')
            AND has_function_privilege('service_role', p.oid, 'EXECUTE') AND p.prosecdef AND 'search_path=public' = ANY (p.proconfig),
            'only the service role may call it; SECURITY DEFINER and search_path are unchanged')
  FROM pg_proc p WHERE p.proname = 'ai_reserve_quota' AND p.pronamespace = 'public'::regnamespace;
SELECT t.eq((SELECT count(*)::int FROM pg_proc WHERE proname = 'ai_reserve_quota'), 1, 'there is one ai_reserve_quota');
ROLLBACK;
