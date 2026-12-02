-- A deleted account's join requests are deleted with it (20261206100000_deleted_account_join_requests). Register item
-- "Deleted accounts" (docs/product/open-items.md): its requests stop counting against a place and stop showing to hosts.
-- 1. The key: public.join_requests.player_id references auth.users(id) ON DELETE CASCADE, validated, with its comment.
-- 2. Deleting an account deletes its requests, pending, approved and declined, a guarded minor's with its guardian's
--    approval, on any game; nobody else's: a live player's request to a deleted host's game stays.
-- 3. What that frees: the last paid place an approved request held (20261204110000's count) goes to the next invitee,
--    and the host's list no longer shows the requests.
-- 4. What it does not do: no late cancellation, no "cancelled late" notice to the host, inside the cutoff; the host's
--    and the guardian's notices and an older late cancellation stay.
-- 5. The key refuses a request for an id with no account (with the row triggers set aside to reach it).
-- 6. The migration file itself, run (\ir) inside this transaction on a copy with the key dropped and accounts deleted
--    the old way: it deletes exactly the requests whose account is gone, leaves every other row as it was, writes no
--    late cancellation or notice, unlinks an invitation that pointed at one, and the paid place it held frees. The
--    counts it reports for the release record (its NOTICE, also in ballacity.m20261206100000_cleanup) are right,
--    including which approved requests held a place: upcoming, not cancelled, paid by the join gate's fee rule.
-- 7. Its guard. Each case changes one thing on a copy the file otherwise applies to (the last case), so each failure
--    is the guard's: a second run; more than 200 rows; more than 20 that are over half of all requests; an extra,
--    disabled or changed DELETE trigger; a rule; another key on player_id; player_id that may be null; auth.users
--    without its primary key; a changed track_late_game_cancel, settle_on_player_leave (the DELETE triggers'
--    functions) or is_self_or_guardian (their test for a signed-in player); a changed or extra key pointing at
--    join_requests; an UPDATE trigger or a rule on game_invites. Each makes the file fail, so nothing is changed; the
--    boundaries (200, 20, exactly half) apply.
-- 8. What the guard relies on stays pinned for every later migration: the DELETE triggers and their functions, no rule,
--    join_requests' keys, the one key pointing at a request, and nothing on game_invites that an UPDATE fires.
-- On a database without the migration (its rollback applied) it runs to the end and 18 of its 60 assertions fail: the
-- KEY, CASCADE and PLACE ones, a KEPT, STALE and PINNED one each, a fixture and the second-run GUARD line.
BEGIN;
SELECT t.person('host', 35), t.person('hoz', 40), t.person('ana', 28), t.person('bea', 29), t.person('cal', 30),
       t.person('dan', 31), t.person('lee', 32), t.person('ivy', 27), t.person('kim', 26), t.person('mom', 42),
       t.person('kid', 15), t.person('old', 33), t.person('ola', 34), t.person('olb', 35), t.person('olm', 44),
       t.person('olk', 15), t.person('uma', 29);
SELECT t.guardian('mom', 'kid'), t.guardian('olm', 'olk');

SET LOCAL session_replication_role = replica;
INSERT INTO public.hosted_games (id, host_id, sport, title, date, max_players, price, cancel_cutoff_min) VALUES
  ('gpaid',  t.id('host'), 'basketball', 'Last paid place',  now() + interval '3 days',     1, 0, 120),
  ('gpaid2', t.id('host'), 'basketball', 'Paid place, old',  now() + interval '3 days',     1, 0, 120),
  ('gfree',  t.id('host'), 'basketball', 'Free run',         now() + interval '3 days',     6, 0, 120),
  ('glate',  t.id('host'), 'basketball', 'Starts soon',      now() + interval '30 minutes', 6, 0, 120),
  ('glate2', t.id('host'), 'basketball', 'Starts soon, old', now() + interval '30 minutes', 6, 0, 120),
  ('gpast',  t.id('host'), 'basketball', 'Last week',        now() - interval '7 days',     6, 0, 120),
  ('ghoz',   t.id('hoz'),  'basketball', 'Host leaves',      now() + interval '3 days',     6, 0, 120);
INSERT INTO public.game_payment_settings (game_id, host_id, entry_fee, requires_approval) VALUES
  ('gpaid', t.id('host'), 10, true), ('gpaid2', t.id('host'), 10, true);
-- Requests as the app leaves them:
--   gpaid: ana approved, not paid, no roster row: she holds the only place. gpaid2: old the same (section 6).
--   gfree: dan approved and on the roster; bea pending; cal declined; kid approved with mom's approval and on the
--          roster; kim pending; ola pending (section 6).
--   glate: lee approved and on the roster, 30 minutes before a 120-minute cutoff. glate2: olb the same (section 6).
--   gpast: ana declined, old declined. ghoz: kim pending (a live player, on the game of a host who deletes the account).
--   gfree: uma pending, an adult nobody deletes (invited to gpaid2 in section 6).
INSERT INTO public.join_requests (id, game_id, host_id, player_id, status, idempotency_key, reviewed_at, last_rejected_at,
                                  guardian_approved_at, guardian_approved_by, message, created_at) VALUES
  (t.id('r-ana'),    'gpaid',  t.id('host'), t.id('ana'), 'approved', 'k1', now() - interval '1 hour', NULL, NULL, NULL, 'Can I play?', now() - interval '2 hours'),
  (t.id('r-anapst'), 'gpast',  t.id('host'), t.id('ana'), 'rejected', 'k2', now() - interval '8 days', now() - interval '8 days', NULL, NULL, NULL, now() - interval '9 days'),
  (t.id('r-dan'),    'gfree',  t.id('host'), t.id('dan'), 'approved', 'k1', now() - interval '1 hour', NULL, NULL, NULL, NULL, now() - interval '2 hours'),
  (t.id('r-bea'),    'gfree',  t.id('host'), t.id('bea'), 'pending',  'k1', NULL, NULL, NULL, NULL, 'Free Saturday', now() - interval '2 hours'),
  (t.id('r-cal'),    'gfree',  t.id('host'), t.id('cal'), 'rejected', 'k1', now() - interval '1 hour', now() - interval '1 hour', NULL, NULL, NULL, now() - interval '2 hours'),
  (t.id('r-kid'),    'gfree',  t.id('host'), t.id('kid'), 'approved', 'k1', now() - interval '1 hour', NULL, now() - interval '1 hour', t.id('mom'), NULL, now() - interval '2 hours'),
  (t.id('r-kim'),    'gfree',  t.id('host'), t.id('kim'), 'pending',  'k1', NULL, NULL, NULL, NULL, NULL, now() - interval '2 hours'),
  (t.id('r-uma'),    'gfree',  t.id('host'), t.id('uma'), 'pending',  'k1', NULL, NULL, NULL, NULL, NULL, now() - interval '2 hours'),
  (t.id('r-lee'),    'glate',  t.id('host'), t.id('lee'), 'approved', 'k1', now() - interval '1 hour', NULL, NULL, NULL, NULL, now() - interval '2 hours'),
  (t.id('r-kimhoz'), 'ghoz',   t.id('hoz'),  t.id('kim'), 'pending',  'k2', NULL, NULL, NULL, NULL, NULL, now() - interval '2 hours'),
  (t.id('r-old'),    'gpaid2', t.id('host'), t.id('old'), 'approved', 'k1', now() - interval '1 hour', NULL, NULL, NULL, 'Old ask', now() - interval '2 hours'),
  (t.id('r-oldpst'), 'gpast',  t.id('host'), t.id('old'), 'rejected', 'k2', now() - interval '8 days', now() - interval '8 days', NULL, NULL, NULL, now() - interval '9 days'),
  (t.id('r-ola'),    'gfree',  t.id('host'), t.id('ola'), 'pending',  'k1', NULL, NULL, NULL, NULL, NULL, now() - interval '2 hours'),
  (t.id('r-olk'),    'gfree',  t.id('host'), t.id('olk'), 'approved', 'k1', now() - interval '1 hour', NULL, now() - interval '1 hour', t.id('olm'), NULL, now() - interval '2 hours'),
  (t.id('r-olb'),    'glate2', t.id('host'), t.id('olb'), 'approved', 'k1', now() - interval '1 hour', NULL, NULL, NULL, NULL, now() - interval '2 hours');
INSERT INTO public.game_participants (game_id, user_id) VALUES
  ('gfree', t.id('dan')), ('gfree', t.id('kid')), ('glate', t.id('lee')), ('gfree', t.id('olk')), ('glate2', t.id('olb'));
UPDATE public.hosted_games g SET joined = (SELECT count(*) FROM public.game_participants p WHERE p.game_id = g.id);
-- Records that are not the account's to take: the host's notices about the asks, the guardian's notice, an older late
-- cancellation of lee's (a reliability record, kept with the user id).
INSERT INTO public.notifications (user_id, type, title, body, link) VALUES
  (t.id('host'), 'join_request', 'Ana wants to join', 'Last paid place', '/games/gpaid'),
  (t.id('host'), 'join_request', 'Old wants to join', 'Paid place, old', '/games/gpaid2'),
  (t.id('mom'),  'join_request', 'Your child asked to join', 'Free run', '/games/gfree');
INSERT INTO public.late_cancellations (user_id, kind, ref_id, owner_id, title, event_at, cutoff_min, minutes_before) VALUES
  (t.id('lee'), 'game', 'gpast', t.id('host'), 'Last week', now() - interval '7 days', 120, 10);
SET LOCAL session_replication_role = origin;

-- Invitations: ivy to gpaid, uma to gpaid2 (both pending); kim's to gpaid2, constructed to point at old's request.
INSERT INTO public.game_invites (id, game_id, host_id, invitee_id, created_at) VALUES
  (t.id('inv-ivy'), 'gpaid', t.id('host'), t.id('ivy'), now() - interval '90 minutes'),
  (t.id('inv-uma'), 'gpaid2', t.id('host'), t.id('uma'), now() - interval '90 minutes');
INSERT INTO public.game_invites (id, game_id, host_id, invitee_id, status, responded_at, join_request_id, created_at) VALUES
  (t.id('inv-kim'), 'gpaid2', t.id('host'), t.id('kim'), 'declined', now() - interval '80 minutes', t.id('r-old'),
   now() - interval '90 minutes');

CREATE FUNCTION pg_temp.reqs(who text) RETURNS int LANGUAGE sql AS $$
  SELECT count(*)::int FROM public.join_requests WHERE player_id = t.id(who) $$;
-- The answer to `who` accepting the invitation `inv`, as that player.
CREATE FUNCTION pg_temp.answer(inv text, who text) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE r jsonb;
BEGIN
  PERFORM t.as_user(t.id(who));
  r := public.game_respond_invite(t.id(inv), true);
  PERFORM t.reset();
  RETURN r - 'join_request_id';
END $$;
-- The places 20261204110000 counts on a paid game besides the roster: approved requests with no roster row.
CREATE FUNCTION pg_temp.held(game text) RETURNS int LANGUAGE sql AS $$
  SELECT count(*)::int FROM public.join_requests r
   WHERE r.game_id = game AND r.status = 'approved'
     AND NOT EXISTS (SELECT 1 FROM public.game_participants p WHERE p.game_id = r.game_id AND p.user_id = r.player_id) $$;
CREATE FUNCTION pg_temp.notices() RETURNS int LANGUAGE sql AS $$
  SELECT count(*)::int FROM public.notifications WHERE user_id IN (t.id('host'), t.id('hoz'), t.id('mom'), t.id('olm')) $$;
CREATE FUNCTION pg_temp.late() RETURNS int LANGUAGE sql AS $$ SELECT count(*)::int FROM public.late_cancellations $$;
-- Every request whose player still has an account, as stored.
CREATE FUNCTION pg_temp.live_rows() RETURNS text LANGUAGE sql AS $$
  SELECT md5(coalesce(string_agg(jr::text, ',' ORDER BY jr.id), ''))
    FROM public.join_requests jr WHERE EXISTS (SELECT 1 FROM auth.users u WHERE u.id = jr.player_id) $$;
CREATE FUNCTION pg_temp.stale() RETURNS int LANGUAGE sql AS $$
  SELECT count(*)::int FROM public.join_requests jr WHERE NOT EXISTS (SELECT 1 FROM auth.users u WHERE u.id = jr.player_id) $$;
CREATE FUNCTION pg_temp.key() RETURNS text LANGUAGE sql AS $$
  SELECT pg_get_constraintdef(c.oid) || '/' || c.convalidated::text FROM pg_constraint c
   WHERE c.conrelid = 'public.join_requests'::regclass AND c.conname = 'join_requests_player_id_fkey' $$;
-- A copy of the old state for the migration to run on: the key dropped, every request gone, then `live` requests of
-- accounts that exist and `stale` requests of ids that have none, all on gbulk (row triggers set aside to write them).
CREATE FUNCTION pg_temp.seed(stale int, live int) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  ALTER TABLE public.join_requests DROP CONSTRAINT IF EXISTS join_requests_player_id_fkey;
  DELETE FROM public.join_requests;
  SET LOCAL session_replication_role = replica;
  INSERT INTO public.hosted_games (id, host_id, sport, title, date, max_players, price)
  VALUES ('gbulk', t.id('host'), 'basketball', 'Bulk', now() + interval '3 days', 1000, 0) ON CONFLICT (id) DO NOTHING;
  INSERT INTO auth.users (id) SELECT md5('live-' || i)::uuid FROM generate_series(1, live) i ON CONFLICT (id) DO NOTHING;
  INSERT INTO public.join_requests (game_id, host_id, player_id, idempotency_key)
  SELECT 'gbulk', t.id('host'), md5('live-' || i)::uuid, 'b' FROM generate_series(1, live) i;
  INSERT INTO public.join_requests (game_id, host_id, player_id, idempotency_key)
  SELECT 'gbulk', t.id('host'), md5('gone-' || i)::uuid, 'b' FROM generate_series(1, stale) i;
  SET LOCAL session_replication_role = origin;
END $$;

-- ================= 1. the key =================
SELECT t.eq(pg_temp.key(), 'FOREIGN KEY (player_id) REFERENCES auth.users(id) ON DELETE CASCADE/true',
  'KEY: join_requests.player_id references auth.users(id) ON DELETE CASCADE, validated');
SELECT t.eq((SELECT c.condeferrable::text || '/' || c.confupdtype::text || '/' || c.confmatchtype::text FROM pg_constraint c
              WHERE c.conrelid = 'public.join_requests'::regclass AND c.conname = 'join_requests_player_id_fkey'),
  'false/a/s', 'KEY: not deferrable, no action on update, simple match (checked at once, as the other keys)');
SELECT t.ok((SELECT obj_description(c.oid, 'pg_constraint') FROM pg_constraint c
              WHERE c.conrelid = 'public.join_requests'::regclass AND c.conname = 'join_requests_player_id_fkey')
            LIKE 'A join request goes with its player''s account%', 'KEY: it says what it is for');
SELECT t.eq(pg_temp.stale(), 0, 'no request in the database belongs to no account');

-- ================= 2. before: what the requests hold =================
SELECT t.eq(pg_temp.held('gpaid'), 1, 'fixture: ana''s approval holds gpaid''s only place');
SELECT t.eq(pg_temp.answer('inv-ivy', 'ivy'), '{"status": "full", "on_roster": false}'::jsonb,
  'fixture: so ivy, invited, is told full (20261204110000)');
SELECT t.as_user(t.id('host'));
SELECT t.eq(t.count($q$SELECT 1 FROM public.join_requests WHERE game_id = 'gfree'$q$), 8,
  'fixture: the host sees eight requests on gfree');
SELECT t.reset();

-- ================= 3. deleting the accounts =================
-- As the purge does it in the end (auth.admin.deleteUser: no signed-in user): ana, bea, cal, the managed child kid
-- (deleted by her guardian), lee (on the roster, inside the cutoff) and the host hoz.
SELECT pg_temp.notices() AS notices_before, pg_temp.late() AS late_before \gset
SELECT t.lives($q$DELETE FROM auth.users WHERE id IN (t.id('ana'), t.id('bea'), t.id('cal'), t.id('kid'), t.id('lee'), t.id('hoz'))$q$,
  'CASCADE: the accounts can be deleted (the key cascades; nothing on the way refuses)');
SELECT t.eq(pg_temp.reqs('ana'), 0, 'CASCADE: ana''s requests go with her account, the approved one and the declined one on a past game');
SELECT t.eq(pg_temp.reqs('bea'), 0, 'CASCADE: a pending request goes');
SELECT t.eq(pg_temp.reqs('cal'), 0, 'CASCADE: a declined request goes');
SELECT t.eq(pg_temp.reqs('kid'), 0, 'CASCADE: a guarded minor''s request goes, with the guardian''s approval on it');
SELECT t.eq(pg_temp.reqs('lee'), 0, 'CASCADE: a request with a roster place goes, with the place (as before)');
SELECT t.eq((SELECT count(*)::int FROM public.game_participants WHERE user_id IN (t.id('lee'), t.id('kid'))), 0,
  'their roster places go as before');
SELECT t.eq(pg_temp.reqs('dan') + pg_temp.reqs('uma'), 2, 'nobody else''s requests go');
SELECT t.eq((SELECT status FROM public.join_requests WHERE id = t.id('r-kimhoz')), 'pending',
  'a live player''s request to the game of a host who deleted the account stays (it is the player''s)');
SELECT t.eq(pg_temp.reqs('kim'), 2, 'and so does the rest of hers');
SELECT t.eq(pg_temp.stale(), 0, 'CASCADE: no request is left without an account');

-- ================= 4. what that frees, and what it does not do =================
SELECT t.eq(pg_temp.held('gpaid'), 0, 'PLACE: ana''s approval no longer holds gpaid''s place');
SELECT t.eq(pg_temp.answer('inv-ivy', 'ivy'), '{"status": "accepted", "on_roster": false}'::jsonb,
  'PLACE: ivy''s accept goes through now (approved; the payment places her)');
SELECT t.as_user(t.id('host'));
SELECT t.eq(t.count($q$SELECT 1 FROM public.join_requests WHERE game_id = 'gfree'$q$), 5,
  'CASCADE: the host no longer sees bea''s, cal''s or kid''s requests (dan, kim, uma, ola, olk remain)');
SELECT t.eq(t.count($q$SELECT 1 FROM public.join_requests WHERE game_id = 'gpaid'$q$), 1,
  'and sees ivy''s, not ana''s, on gpaid');
SELECT t.reset();
SELECT t.eq(pg_temp.late(), :late_before, 'no late cancellation is recorded for lee, though inside the cutoff (no signed-in player)');
SELECT t.eq((SELECT count(*)::int FROM public.notifications WHERE type = 'participant_left_late'), 0,
  'and the host is not told lee cancelled late');
SELECT t.eq((SELECT count(*)::int FROM public.late_cancellations WHERE user_id = t.id('lee') AND ref_id = 'gpast'), 1,
  'KEPT: lee''s older late cancellation stays (a reliability record)');
SELECT t.eq(pg_temp.notices(), :notices_before + 1, 'KEPT: the host''s and the guardian''s notices stay (the one more is ivy''s accept)');

-- ================= 5. no new request without an account =================
SAVEPOINT nokey;
ALTER TABLE public.join_requests DISABLE TRIGGER USER;
SELECT t.throws($q$INSERT INTO public.join_requests (game_id, host_id, player_id, idempotency_key)
                   VALUES ('gfree', t.id('host'), t.id('nobody'), 'k')$q$,
  'violates foreign key constraint "join_requests_player_id_fkey"',
  'KEY: a request for an id with no account is refused by the key itself');
SELECT t.lives($q$INSERT INTO public.join_requests (game_id, host_id, player_id, idempotency_key)
                  VALUES ('gfree', t.id('host'), t.id('ivy'), 'k')$q$, 'and one for an account is not');
ROLLBACK TO SAVEPOINT nokey;

-- ================= 6. the migration on the old state: what it deletes =================
-- The key dropped, then old, ola, olb, olk and olm deleted the old way: their requests stay behind (as on production
-- before this migration). Then the file itself runs.
SAVEPOINT cleanup;
ALTER TABLE public.join_requests DROP CONSTRAINT IF EXISTS join_requests_player_id_fkey;
DELETE FROM auth.users WHERE id IN (t.id('old'), t.id('ola'), t.id('olb'), t.id('olk'), t.id('olm'));
SELECT t.eq(pg_temp.stale(), 5, 'fixture: without the key, deleted accounts leave five requests behind (old''s two, ola''s, olb''s, olk''s)');
SELECT t.eq(pg_temp.held('gpaid2'), 1, 'fixture: old''s leftover approval holds gpaid2''s place');
SELECT t.eq(pg_temp.answer('inv-uma', 'uma'), '{"status": "full", "on_roster": false}'::jsonb,
  'fixture: so uma, invited, is told full');
SELECT pg_temp.live_rows() AS live_before, pg_temp.notices() AS notices_before, pg_temp.late() AS late_before,
       (SELECT count(*) FROM public.join_requests) - 5 AS kept_count \gset
\set ON_ERROR_STOP 0
\ir ../migrations/20261206100000_deleted_account_join_requests.sql
\set ON_ERROR_STOP 1
\set failed :ERROR
\if :failed
ROLLBACK TO SAVEPOINT cleanup;
\endif
SELECT t.eq(:'failed'::text, 'false', 'STALE: the file applies on the old state');
SELECT t.eq(pg_temp.stale(), 0, 'STALE: every request whose account is gone is deleted');
SELECT t.eq((SELECT count(*)::int FROM public.join_requests), :kept_count, 'STALE: and only those');
SELECT t.eq(pg_temp.live_rows(), :'live_before'::text, 'STALE: every other request is exactly as it was');
SELECT t.eq((SELECT status FROM public.join_requests WHERE id = t.id('r-kimhoz')), 'pending',
  'STALE: a live player''s request to a deleted host''s game stays');
SELECT t.eq(pg_temp.key(), 'FOREIGN KEY (player_id) REFERENCES auth.users(id) ON DELETE CASCADE/true',
  'STALE: and the key is back, validated');
SELECT t.eq(pg_temp.late(), :late_before, 'STALE: no late cancellation is written (olb''s was inside the cutoff)');
SELECT t.eq(pg_temp.notices(), :notices_before, 'STALE: no notice is written, and the host''s notices stay');
SELECT t.eq((SELECT status || '/' || coalesce(join_request_id::text, 'none') FROM public.game_invites WHERE id = t.id('inv-kim')),
  'declined/none', 'STALE: an invitation that pointed at a deleted request keeps its status and loses the link');
SELECT t.eq(pg_temp.held('gpaid2'), 0, 'STALE: old''s leftover approval no longer holds the place');
SELECT t.eq(pg_temp.answer('inv-uma', 'uma'), '{"status": "accepted", "on_roster": false}'::jsonb,
  'STALE: and uma''s accept goes through');
SELECT t.eq(current_setting('ballacity.m20261206100000_cleanup', true),
  format('20261206100000: deleted 5 of %s join requests, left by deleted accounts (pending 1, approved 3, declined 1); '
         '1 of the approved held a place on an upcoming paid game; 1 invitations lost their link to one', :kept_count + 5),
  'STALE: it reports them for the release record: by status (ola pending; old, olb, olk approved; old declined), the '
  'one place held (old''s on gpaid2; olb''s and olk''s games are free) and inv-kim''s link');
ROLLBACK TO SAVEPOINT cleanup;

-- The places it reports, on a copy built for them: an approved request of a deleted account held a place when the game
-- is upcoming, not cancelled and paid by the join gate's fee rule (the payee's newest settings row, else the price).
SAVEPOINT counts;
SELECT pg_temp.seed(0, 0);
SET LOCAL session_replication_role = replica;
INSERT INTO public.hosted_games (id, host_id, sport, title, date, max_players, price, cancelled_at) VALUES
  ('cprice', t.id('host'), 'basketball', 'Paid by its price',    now() + interval '3 days', 6, 5, NULL),
  ('cfee',   t.id('host'), 'basketball', 'Paid by its settings', now() + interval '3 days', 6, 0, NULL),
  ('czero',  t.id('host'), 'basketball', 'Settings say free',    now() + interval '3 days', 6, 5, NULL),
  ('cpast',  t.id('host'), 'basketball', 'Paid, last week',      now() - interval '7 days', 6, 5, NULL),
  ('cgone',  t.id('host'), 'basketball', 'Paid, cancelled',      now() + interval '3 days', 6, 5, now());
INSERT INTO public.game_payment_settings (game_id, host_id, entry_fee, requires_approval) VALUES
  ('cfee', t.id('host'), 10, true), ('czero', t.id('host'), 0, true);
INSERT INTO public.join_requests (id, game_id, host_id, player_id, status, idempotency_key) VALUES
  (t.id('c1'), 'cprice', t.id('host'), t.id('gone-1'), 'approved', 'c'),
  (t.id('c2'), 'cfee',   t.id('host'), t.id('gone-2'), 'approved', 'c'),
  (t.id('c3'), 'cfee',   t.id('host'), t.id('gone-3'), 'approved', 'c'),
  (t.id('c4'), 'czero',  t.id('host'), t.id('gone-4'), 'approved', 'c'),
  (t.id('c5'), 'cpast',  t.id('host'), t.id('gone-5'), 'approved', 'c'),
  (t.id('c6'), 'cgone',  t.id('host'), t.id('gone-6'), 'approved', 'c'),
  (t.id('c7'), 'cprice', t.id('host'), t.id('gone-7'), 'rejected', 'c'),
  (t.id('c8'), 'gbulk',  t.id('host'), t.id('gone-8'), 'pending',  'c'),
  (t.id('c9'), 'cprice', t.id('host'), t.id('ivy'),    'approved', 'c');
INSERT INTO public.game_invites (id, game_id, host_id, invitee_id, status, join_request_id) VALUES
  (t.id('ci1'), 'cprice', t.id('host'), t.id('uma'), 'accepted', t.id('c1')),
  (t.id('ci2'), 'cprice', t.id('host'), t.id('ivy'), 'accepted', t.id('c9'));
SET LOCAL session_replication_role = origin;
\set ON_ERROR_STOP 0
\ir ../migrations/20261206100000_deleted_account_join_requests.sql
\set ON_ERROR_STOP 1
\set failed :ERROR
\if :failed
ROLLBACK TO SAVEPOINT counts;
\endif
SELECT t.eq(:'failed'::text || '/' || coalesce(current_setting('ballacity.m20261206100000_cleanup', true), 'none'),
  'false/20261206100000: deleted 8 of 9 join requests, left by deleted accounts (pending 1, approved 6, declined 1); '
  '3 of the approved held a place on an upcoming paid game; 1 invitations lost their link to one',
  'STALE: of six approved, the places held are the three on upcoming paid games (by price, by settings), not the free '
  'by its settings, past or cancelled one; ivy''s live request is not counted, and one invitation loses its link');
SELECT t.eq((SELECT string_agg(id::text, ',' ORDER BY id) FROM public.join_requests), t.id('c9')::text,
  'STALE: and the one left is ivy''s');
ROLLBACK TO SAVEPOINT counts;

-- ================= 7. the guard: each refusal changes nothing (the file stops on its first error) =================
SAVEPOINT g;
\set ON_ERROR_STOP 0
\ir ../migrations/20261206100000_deleted_account_join_requests.sql
\set ON_ERROR_STOP 1
\set failed :ERROR
ROLLBACK TO SAVEPOINT g;
SELECT t.eq(:'failed'::text, 'true', 'GUARD: a second run is refused (the key is there)');

SAVEPOINT g;
SELECT pg_temp.seed(201, 402);
\set ON_ERROR_STOP 0
\ir ../migrations/20261206100000_deleted_account_join_requests.sql
\set ON_ERROR_STOP 1
\set failed :ERROR
ROLLBACK TO SAVEPOINT g;
SELECT t.eq(:'failed'::text, 'true', 'GUARD: 201 requests of deleted accounts are refused (a person looks first)');
SAVEPOINT g;
SELECT pg_temp.seed(200, 400);
\set ON_ERROR_STOP 0
\ir ../migrations/20261206100000_deleted_account_join_requests.sql
\set ON_ERROR_STOP 1
\set failed :ERROR
\if :failed
ROLLBACK TO SAVEPOINT g;
\endif
SELECT t.eq(:'failed'::text || '/' || pg_temp.stale() || '/' || (SELECT count(*) FROM public.join_requests),
  'false/0/400', 'GUARD: 200 are deleted, and the 400 others stay');
ROLLBACK TO SAVEPOINT g;

SAVEPOINT g;
SELECT pg_temp.seed(21, 20);
\set ON_ERROR_STOP 0
\ir ../migrations/20261206100000_deleted_account_join_requests.sql
\set ON_ERROR_STOP 1
\set failed :ERROR
ROLLBACK TO SAVEPOINT g;
SELECT t.eq(:'failed'::text, 'true', 'GUARD: 21 of 41 requests with no account (over half) are refused: auth.users may be incomplete');
SAVEPOINT g;
SELECT pg_temp.seed(21, 21);
\set ON_ERROR_STOP 0
\ir ../migrations/20261206100000_deleted_account_join_requests.sql
\set ON_ERROR_STOP 1
\set failed :ERROR
\if :failed
ROLLBACK TO SAVEPOINT g;
\endif
SELECT t.eq(:'failed'::text || '/' || pg_temp.stale(), 'false/0', 'GUARD: 21 of 42 (exactly half) are deleted');
ROLLBACK TO SAVEPOINT g;
SAVEPOINT g;
SELECT pg_temp.seed(20, 0);
\set ON_ERROR_STOP 0
\ir ../migrations/20261206100000_deleted_account_join_requests.sql
\set ON_ERROR_STOP 1
\set failed :ERROR
\if :failed
ROLLBACK TO SAVEPOINT g;
\endif
SELECT t.eq(:'failed'::text || '/' || pg_temp.stale(), 'false/0', 'GUARD: 20, all of them, are deleted (20 or fewer always go)');
ROLLBACK TO SAVEPOINT g;

SAVEPOINT g;
SELECT pg_temp.seed(1, 1);
CREATE TRIGGER zz_extra_delete BEFORE DELETE ON public.join_requests FOR EACH ROW EXECUTE FUNCTION public.track_late_game_cancel();
\set ON_ERROR_STOP 0
\ir ../migrations/20261206100000_deleted_account_join_requests.sql
\set ON_ERROR_STOP 1
\set failed :ERROR
ROLLBACK TO SAVEPOINT g;
SELECT t.eq(:'failed'::text, 'true', 'GUARD: another DELETE trigger on join_requests (it would run in every account deletion) is refused');
SAVEPOINT g;
SELECT pg_temp.seed(1, 1);
ALTER TABLE public.join_requests DISABLE TRIGGER join_requests_settle_refund;
\set ON_ERROR_STOP 0
\ir ../migrations/20261206100000_deleted_account_join_requests.sql
\set ON_ERROR_STOP 1
\set failed :ERROR
ROLLBACK TO SAVEPOINT g;
SELECT t.eq(:'failed'::text, 'true', 'GUARD: a disabled DELETE trigger is refused');
SAVEPOINT g;
SELECT pg_temp.seed(1, 1);
CREATE RULE zz_extra_rule AS ON DELETE TO public.join_requests DO ALSO NOTHING;
\set ON_ERROR_STOP 0
\ir ../migrations/20261206100000_deleted_account_join_requests.sql
\set ON_ERROR_STOP 1
\set failed :ERROR
ROLLBACK TO SAVEPOINT g;
SELECT t.eq(:'failed'::text, 'true', 'GUARD: a rule on join_requests is refused');
SAVEPOINT g;
SELECT pg_temp.seed(1, 1);
ALTER TABLE public.join_requests ADD CONSTRAINT zz_other_player_key FOREIGN KEY (player_id) REFERENCES auth.users (id) NOT VALID;
\set ON_ERROR_STOP 0
\ir ../migrations/20261206100000_deleted_account_join_requests.sql
\set ON_ERROR_STOP 1
\set failed :ERROR
ROLLBACK TO SAVEPOINT g;
SELECT t.eq(:'failed'::text, 'true', 'GUARD: another key on player_id is refused');
SAVEPOINT g;
SELECT pg_temp.seed(1, 1);
DO $$ BEGIN
  EXECUTE replace(pg_get_functiondef('public.is_self_or_guardian(uuid)'::regprocedure), 'SELECT auth.uid()', 'SELECT /* changed */ auth.uid()');
END $$;
\set ON_ERROR_STOP 0
\ir ../migrations/20261206100000_deleted_account_join_requests.sql
\set ON_ERROR_STOP 1
\set failed :ERROR
ROLLBACK TO SAVEPOINT g;
SELECT t.eq(:'failed'::text, 'true', 'GUARD: a changed is_self_or_guardian (the DELETE triggers'' test for a signed-in player) is refused');
SAVEPOINT g;
SELECT pg_temp.seed(1, 1);
DO $$ BEGIN
  EXECUTE replace(pg_get_functiondef('public.track_late_game_cancel()'::regprocedure),
                  'IF NOT public.is_self_or_guardian(_uid)', 'IF /* changed */ NOT public.is_self_or_guardian(_uid)');
END $$;
\set ON_ERROR_STOP 0
\ir ../migrations/20261206100000_deleted_account_join_requests.sql
\set ON_ERROR_STOP 1
\set failed :ERROR
ROLLBACK TO SAVEPOINT g;
SELECT t.eq(:'failed'::text, 'true', 'GUARD: a changed track_late_game_cancel (a DELETE trigger''s function) is refused');
SAVEPOINT g;
SELECT pg_temp.seed(1, 1);
DO $$ BEGIN
  EXECUTE replace(pg_get_functiondef('public.settle_on_player_leave()'::regprocedure),
                  'IF NOT public.is_self_or_guardian(_uid)', 'IF /* changed */ NOT public.is_self_or_guardian(_uid)');
END $$;
\set ON_ERROR_STOP 0
\ir ../migrations/20261206100000_deleted_account_join_requests.sql
\set ON_ERROR_STOP 1
\set failed :ERROR
ROLLBACK TO SAVEPOINT g;
SELECT t.eq(:'failed'::text, 'true', 'GUARD: a changed settle_on_player_leave (a DELETE trigger''s function) is refused');
SAVEPOINT g;
SELECT pg_temp.seed(1, 1);
DROP TRIGGER join_requests_late_cancel ON public.join_requests;
CREATE TRIGGER join_requests_late_cancel AFTER DELETE ON public.join_requests FOR EACH ROW
  WHEN (OLD.status = 'approved') EXECUTE FUNCTION public.track_late_game_cancel();
\set ON_ERROR_STOP 0
\ir ../migrations/20261206100000_deleted_account_join_requests.sql
\set ON_ERROR_STOP 1
\set failed :ERROR
ROLLBACK TO SAVEPOINT g;
SELECT t.eq(:'failed'::text, 'true', 'GUARD: a DELETE trigger redefined under the same name (here with a WHEN clause) is refused');
SAVEPOINT g;
SELECT pg_temp.seed(1, 1);
ALTER TABLE public.join_requests ALTER COLUMN player_id DROP NOT NULL;
\set ON_ERROR_STOP 0
\ir ../migrations/20261206100000_deleted_account_join_requests.sql
\set ON_ERROR_STOP 1
\set failed :ERROR
ROLLBACK TO SAVEPOINT g;
SELECT t.eq(:'failed'::text, 'true', 'GUARD: a player_id that may be null is refused (the key would not tie such a request to an account)');
SAVEPOINT g;
SELECT pg_temp.seed(1, 1);
SET LOCAL client_min_messages = warning;
ALTER TABLE auth.users DROP CONSTRAINT users_pkey CASCADE;
RESET client_min_messages;
ALTER TABLE auth.users ADD CONSTRAINT zz_users_id_key UNIQUE (id);
\set ON_ERROR_STOP 0
\ir ../migrations/20261206100000_deleted_account_join_requests.sql
\set ON_ERROR_STOP 1
\set failed :ERROR
ROLLBACK TO SAVEPOINT g;
SELECT t.eq(:'failed'::text, 'true', 'GUARD: auth.users with no primary key on id (here a unique key, which a foreign key accepts) is refused');
SAVEPOINT g;
SELECT pg_temp.seed(1, 1);
ALTER TABLE public.game_invites DROP CONSTRAINT game_invites_join_request_id_fkey,
  ADD CONSTRAINT game_invites_join_request_id_fkey FOREIGN KEY (join_request_id) REFERENCES public.join_requests (id) ON DELETE CASCADE;
\set ON_ERROR_STOP 0
\ir ../migrations/20261206100000_deleted_account_join_requests.sql
\set ON_ERROR_STOP 1
\set failed :ERROR
ROLLBACK TO SAVEPOINT g;
SELECT t.eq(:'failed'::text, 'true', 'GUARD: the invitations'' key to a request changed (here to delete them with it) is refused');
SAVEPOINT g;
SELECT pg_temp.seed(1, 1);
CREATE TABLE public.zz_request_ref (request_id uuid REFERENCES public.join_requests (id) ON DELETE SET NULL);
\set ON_ERROR_STOP 0
\ir ../migrations/20261206100000_deleted_account_join_requests.sql
\set ON_ERROR_STOP 1
\set failed :ERROR
ROLLBACK TO SAVEPOINT g;
SELECT t.eq(:'failed'::text, 'true', 'GUARD: another key pointing at join_requests (it would act in every account deletion) is refused');
SAVEPOINT g;
SELECT pg_temp.seed(1, 1);
CREATE TRIGGER zz_invite_update BEFORE UPDATE ON public.game_invites FOR EACH ROW
  EXECUTE FUNCTION suppress_redundant_updates_trigger();
\set ON_ERROR_STOP 0
\ir ../migrations/20261206100000_deleted_account_join_requests.sql
\set ON_ERROR_STOP 1
\set failed :ERROR
ROLLBACK TO SAVEPOINT g;
SELECT t.eq(:'failed'::text, 'true', 'GUARD: an UPDATE trigger on game_invites (it would run in every account deletion that unlinks an invitation) is refused');
SAVEPOINT g;
SELECT pg_temp.seed(1, 1);
CREATE RULE zz_invite_rule AS ON UPDATE TO public.game_invites DO ALSO NOTHING;
\set ON_ERROR_STOP 0
\ir ../migrations/20261206100000_deleted_account_join_requests.sql
\set ON_ERROR_STOP 1
\set failed :ERROR
ROLLBACK TO SAVEPOINT g;
SELECT t.eq(:'failed'::text, 'true', 'GUARD: a rule on game_invites is refused');
SAVEPOINT g;
SELECT pg_temp.seed(1, 1);
\set ON_ERROR_STOP 0
\ir ../migrations/20261206100000_deleted_account_join_requests.sql
\set ON_ERROR_STOP 1
\set failed :ERROR
\if :failed
ROLLBACK TO SAVEPOINT g;
\endif
SELECT t.eq(:'failed'::text || '/' || pg_temp.stale() || '/' || (SELECT count(*) FROM public.join_requests),
  'false/0/1', 'GUARD: the same copy with none of those applies (so each refusal above is the guard''s)');
ROLLBACK TO SAVEPOINT g;

-- ================= 8. what the guard relies on, pinned =================
SELECT t.eq((SELECT string_agg(t.tgname || '=' || md5(pg_get_triggerdef(t.oid)) || '/' || t.tgenabled::text, ', ' ORDER BY t.tgname)
               FROM pg_trigger t
              WHERE t.tgrelid = 'public.join_requests'::regclass AND NOT t.tgisinternal AND (t.tgtype & 8) = 8),
  'join_requests_late_cancel=e82ff50c49abf5a15afd6b921f86d806/O, join_requests_settle_refund=e165f08565961127adcd2d241fefacfe/O',
  'PINNED: the DELETE triggers on join_requests are the two that run in every account deletion, enabled');
SELECT t.eq((SELECT count(*)::int FROM pg_rewrite r WHERE r.ev_class = 'public.join_requests'::regclass), 0,
  'PINNED: no rule on join_requests');
SELECT t.eq((SELECT md5(pg_get_functiondef('public.track_late_game_cancel()'::regprocedure))),
  '0e7f7a9bef1c8d8b388ed03c9ac2115e', 'PINNED: track_late_game_cancel is unchanged (no late cancellation without a signed-in player)');
SELECT t.eq((SELECT md5(pg_get_functiondef('public.settle_on_player_leave()'::regprocedure))),
  '74bfafadad54bf6f202532e9a571ce8f', 'PINNED: settle_on_player_leave is unchanged (no settlement without a signed-in player)');
SELECT t.eq((SELECT md5(pg_get_functiondef('public.is_self_or_guardian(uuid)'::regprocedure))),
  'ecdd18a961329a770da7f70c13658081', 'PINNED: is_self_or_guardian is unchanged');
SELECT t.eq((SELECT string_agg(c.conname || ': ' || pg_get_constraintdef(c.oid), '; ' ORDER BY c.conname) FROM pg_constraint c
              WHERE c.conrelid = 'public.join_requests'::regclass AND c.contype = 'f'),
  'join_requests_game_id_fkey: FOREIGN KEY (game_id) REFERENCES hosted_games(id) ON DELETE CASCADE; '
  || 'join_requests_guardian_approved_by_fkey: FOREIGN KEY (guardian_approved_by) REFERENCES auth.users(id) ON DELETE SET NULL; '
  || 'join_requests_player_id_fkey: FOREIGN KEY (player_id) REFERENCES auth.users(id) ON DELETE CASCADE',
  'PINNED: join_requests'' keys: the game, the guardian who approved (set null), and the player (the rollback guard expects them)');
SELECT t.eq((SELECT string_agg(c.conrelid::regclass::text || '.' || c.conname || ': ' || pg_get_constraintdef(c.oid), '; '
                               ORDER BY c.conrelid::regclass::text, c.conname)
               FROM pg_constraint c WHERE c.confrelid = 'public.join_requests'::regclass AND c.contype = 'f'),
  'game_invites.game_invites_join_request_id_fkey: FOREIGN KEY (join_request_id) REFERENCES join_requests(id) ON DELETE SET NULL',
  'PINNED: the one key pointing at a request: an invitation keeps its status and loses the link, in every account deletion');
SELECT t.eq((SELECT count(*)::int FROM pg_trigger t
              WHERE t.tgrelid = 'public.game_invites'::regclass AND NOT t.tgisinternal AND (t.tgtype & 16) = 16), 0,
  'PINNED: nothing on game_invites fires on an UPDATE (that unlink runs with no signed-in user)');
SELECT t.eq((SELECT count(*)::int FROM pg_rewrite r WHERE r.ev_class = 'public.game_invites'::regclass), 0,
  'PINNED: no rule on game_invites');
ROLLBACK;
