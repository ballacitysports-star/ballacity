-- A host may invite back an adult they removed from that game (20261207100000_removal_allows_reinvite). Owner decision
-- 2026-11-29: yes, for adults, a removal record (public.game_removals) counts as a relationship in game_invite_player.
-- 1. A removed adult with no post and no past game, whose fourth ask is refused, is invited back by the host; accepting
--    seats them and lifts the removal, as an accepted invitation already did.
-- 2. A removed minor is refused as before (no post: INVITE_NOT_AVAILABLE); the post path still works for them.
-- 3. Only this game's record counts: not the same host's other game, not another host's game, and nobody but the game's
--    host invites to it (NOT_GAME_HOST). An unrelated adult is still refused.
-- 4. The other rules still apply on top: a block either way, a suspended account, invitations set to nobody, the game's
--    age range, a named post that is not visible, ALREADY_IN_GAME. The regulars setting does not apply.
-- 5. Which removals count: not an invitation-only one (an invitation to the game, none accepted, and no request: the
--    record came from the removal cancelling that invitation), but a roster place taken directly (no invitation, no
--    request), a place from an accepted invitation (the accept wrote a request) and the same after the player withdrew
--    that request all do. Only invitations sent by the time of the removal can make it invitation-only: after the
--    player who joined directly declines her invitation back, the next one meets the 7-day cool-down
--    (INVITE_DECLINED_RECENTLY) and then goes through, and after the host cancels one he can invite her back again. A
--    repeat removal that cancels a pending invitation back refreshes the record past that invitation, so the record
--    reads as invitation-only until she asks (pinned as REMOVED AGAIN; see the migration's header).
-- 6. The definition is pinned: the 20261123100000 body plus one block; owner, settings and grants unchanged.
-- On a database without 20261207100000 the file runs to the end and the WAY BACK, WITHDRAWN, DECLINED, CANCELLED,
-- REMOVED AGAIN and PINNED assertions fail.
BEGIN;
SELECT t.person('host', 35), t.person('oth', 36), t.person('ana', 28), t.person('bob', 29), t.person('kid', 16),
       t.person('mom', 42), t.person('blk', 30), t.person('bkh', 31), t.person('sus', 32), t.person('nob', 33),
       t.person('opt', 34), t.person('yon', 25), t.person('blq', 27), t.person('ivo', 26), t.person('opn', 37),
       t.person('acc', 38);
SELECT t.guardian('mom', 'kid');
SET LOCAL session_replication_role = replica;
INSERT INTO public.hosted_games (id, host_id, sport, title, date, max_players, price, min_age) VALUES
  ('gopen',  t.id('host'), 'basketball', 'Open run',   now() + interval '3 days', 12, 0, NULL),
  ('gtwo',   t.id('host'), 'basketball', 'Other run',  now() + interval '3 days', 12, 0, NULL),
  ('gage',   t.id('host'), 'basketball', 'Thirty up',  now() + interval '3 days', 12, 0, 30),
  ('gother', t.id('oth'),  'basketball', 'Their run',  now() + interval '3 days', 12, 0, NULL);
INSERT INTO public.game_payment_settings (game_id, host_id, entry_fee, requires_approval) VALUES
  ('gopen', t.id('host'), 0, false), ('gtwo', t.id('host'), 0, false), ('gage', t.id('host'), 0, false),
  ('gother', t.id('oth'), 0, false);
INSERT INTO public.game_participants (game_id, user_id)
SELECT 'gopen', t.id(h) FROM unnest(ARRAY['ana', 'kid', 'blk', 'bkh', 'sus', 'nob', 'opt', 'blq']) h
UNION ALL SELECT 'gage', t.id('yon');
-- kid also asked (the request makes the host one who may see the minor's post, as for any host dealing with a request).
INSERT INTO public.join_requests (game_id, host_id, player_id, status, idempotency_key, reviewed_at, created_at)
VALUES ('gopen', t.id('host'), t.id('kid'), 'approved', 'k-kid', now() - interval '3 hours', now() - interval '4 hours');
UPDATE public.hosted_games g SET joined = (SELECT count(*) FROM public.game_participants p WHERE p.game_id = g.id);
SET LOCAL session_replication_role = origin;

-- `actor` invites `who` (one invitation through game_invite_player, optionally naming a post): 'invited', or the
-- refusal's code.
CREATE FUNCTION pg_temp.inv(actor text, game text, who text, post uuid DEFAULT NULL) RETURNS text LANGUAGE plpgsql AS $$
BEGIN
  PERFORM t.as_user(t.id(actor));
  BEGIN
    PERFORM public.game_invite_player(game, t.id(who), post);
  EXCEPTION WHEN OTHERS THEN PERFORM t.reset(); RETURN split_part(SQLERRM, ':', 1); END;
  PERFORM t.reset(); RETURN 'invited';
END $$;
CREATE FUNCTION pg_temp.inv(game text, who text) RETURNS text LANGUAGE sql AS $$ SELECT pg_temp.inv('host', game, who) $$;
CREATE FUNCTION pg_temp.remove(game text, who text) RETURNS text LANGUAGE plpgsql AS $$
DECLARE r jsonb;
BEGIN PERFORM t.as_user(t.id('host')); r := public.host_remove_player(game, t.id(who)); PERFORM t.reset(); RETURN r ->> 'removed'; END $$;
CREATE FUNCTION pg_temp.rec(game text, who text) RETURNS int LANGUAGE sql AS $$
  SELECT count(*)::int FROM public.game_removals WHERE game_id = game AND user_id = t.id(who) $$;
CREATE FUNCTION pg_temp.pending(game text, who text) RETURNS int LANGUAGE sql AS $$
  SELECT count(*)::int FROM public.game_invites WHERE game_id = game AND invitee_id = t.id(who) AND status = 'pending' $$;
-- The invitee accepts their pending invitation: the answer's status and on_roster, or 'no invitation'.
CREATE FUNCTION pg_temp.accept(game text, who text) RETURNS text LANGUAGE plpgsql AS $$
DECLARE i uuid; r jsonb;
BEGIN
  SELECT id INTO i FROM public.game_invites WHERE game_id = game AND invitee_id = t.id(who) AND status = 'pending';
  IF i IS NULL THEN RETURN 'no invitation'; END IF;
  PERFORM t.as_user(t.id(who)); r := public.game_respond_invite(i, true); PERFORM t.reset();
  RETURN (r ->> 'status') || ' on_roster=' || (r ->> 'on_roster');
END $$;
-- The invitee declines their pending invitation: the answer's status, or 'no invitation'.
CREATE FUNCTION pg_temp.decline(game text, who text) RETURNS text LANGUAGE plpgsql AS $$
DECLARE i uuid; r jsonb;
BEGIN
  SELECT id INTO i FROM public.game_invites WHERE game_id = game AND invitee_id = t.id(who) AND status = 'pending';
  IF i IS NULL THEN RETURN 'no invitation'; END IF;
  PERFORM t.as_user(t.id(who)); r := public.game_respond_invite(i, false); PERFORM t.reset();
  RETURN r ->> 'status';
END $$;
-- The host withdraws the pending invitation (game_cancel_invite): its answer, or 'no invitation'.
CREATE FUNCTION pg_temp.cancel(game text, who text) RETURNS text LANGUAGE plpgsql AS $$
DECLARE i uuid; r text;
BEGIN
  SELECT id INTO i FROM public.game_invites WHERE game_id = game AND invitee_id = t.id(who) AND status = 'pending';
  IF i IS NULL THEN RETURN 'no invitation'; END IF;
  PERFORM t.as_user(t.id('host')); r := public.game_cancel_invite(i); PERFORM t.reset();
  RETURN r;
END $$;
-- The player asks the host again (the game page's "Ask the host to let you back in": the declined request sent again,
-- or a new one): 'sent', or the refusal's text.
CREATE FUNCTION pg_temp.ask(game text, who text) RETURNS text LANGUAGE plpgsql AS $$
BEGIN
  PERFORM t.as_user(t.id(who));
  BEGIN
    IF EXISTS (SELECT 1 FROM public.join_requests WHERE game_id = game AND player_id = t.id(who)) THEN
      UPDATE public.join_requests SET status = 'pending' WHERE game_id = game AND player_id = t.id(who) AND status = 'rejected';
    ELSE
      INSERT INTO public.join_requests (game_id, host_id, player_id, idempotency_key)
      VALUES (game, t.id('host'), t.id(who), 'join:' || game);
    END IF;
  EXCEPTION WHEN OTHERS THEN PERFORM t.reset(); RETURN SQLERRM; END;
  PERFORM t.reset(); RETURN 'sent';
END $$;

-- The removals, through the host's Remove.
SELECT t.eq(pg_temp.remove('gopen', h), 'true', 'the host removes ' || h)
  FROM unnest(ARRAY['ana', 'kid', 'blk', 'bkh', 'sus', 'nob', 'opt', 'blq']) h;
SELECT t.eq(pg_temp.remove('gage', 'yon'), 'true', 'the host removes yon from the age-range game');
SET LOCAL session_replication_role = replica;
-- ana has used her three asks (as 20261204100000 counts them); the host declined the third an hour ago, so her request
-- is declined at the cap and the host cannot approve it (DECISION_FINAL).
UPDATE public.game_removals SET asks = 3, last_ask_at = now() - interval '1 hour'
 WHERE game_id = 'gopen' AND user_id = t.id('ana');
INSERT INTO public.join_requests (game_id, host_id, player_id, status, idempotency_key, attempt_count, reviewed_at,
                                  last_rejected_at, created_at)
VALUES ('gopen', t.id('host'), t.id('ana'), 'rejected', 'join:gopen', 3, now() - interval '1 hour', now() - interval '1 hour',
        now() - interval '1 hour');
INSERT INTO public.user_blocks (blocker_id, blocked_id) VALUES (t.id('blk'), t.id('host')), (t.id('host'), t.id('bkh'));
UPDATE public.profiles SET suspended_at = now() WHERE id = t.id('sus');
INSERT INTO public.privacy_preferences (user_id, allow_invites) VALUES (t.id('nob'), 'nobody')
  ON CONFLICT (user_id) DO UPDATE SET allow_invites = 'nobody';
INSERT INTO public.privacy_preferences (user_id, allow_regular_invites) VALUES (t.id('opt'), false)
  ON CONFLICT (user_id) DO UPDATE SET allow_regular_invites = false;
-- kid's guardian lets him message peers, so nothing but the age rule stands between the host and kid in section 2.
UPDATE public.child_controls SET messaging = 'peers' WHERE child_user_id = t.id('kid');
SET LOCAL session_replication_role = origin;

-- ================= 1. the way back after the third ask =================
SELECT t.ok(pg_temp.ask('gopen', 'ana') LIKE '%maximum of 3 resubmit attempts%', 'ana''s fourth ask is refused');
SELECT t.eq((SELECT status FROM public.join_requests WHERE game_id = 'gopen' AND player_id = t.id('ana')), 'rejected',
  'her request stays declined');
SELECT t.eq(pg_temp.inv('gtwo', 'ana'), 'INVITE_NOT_AVAILABLE',
  'ana has no post and no past game: the host''s other game cannot invite her (no relationship there)');
SELECT t.eq(pg_temp.inv('gopen', 'ana'), 'invited', 'WAY BACK: the host invites ana back to the game he removed her from');
SELECT t.eq(pg_temp.pending('gopen', 'ana'), 1, 'WAY BACK: one pending invitation');
SELECT t.eq((SELECT availability_id FROM public.game_invites WHERE game_id = 'gopen' AND invitee_id = t.id('ana')), NULL,
  'WAY BACK: through no post');
SELECT t.eq((SELECT count(*)::int FROM public.notifications WHERE user_id = t.id('ana') AND type = 'game_invite'), 1,
  'WAY BACK: ana is told, once');
SELECT t.eq(pg_temp.inv('gopen', 'ana'), 'invited', 'WAY BACK: inviting again while it is pending gives the same invitation');
SELECT t.eq(pg_temp.pending('gopen', 'ana'), 1, 'WAY BACK: still one invitation');
SELECT t.eq(pg_temp.accept('gopen', 'ana'), 'accepted on_roster=true', 'WAY BACK: ana accepts and is on the roster');
SELECT t.eq(pg_temp.rec('gopen', 'ana'), 0, 'WAY BACK: the accept lifts the removal, as today');
SELECT t.eq((SELECT status FROM public.join_requests WHERE game_id = 'gopen' AND player_id = t.id('ana')), 'approved',
  'WAY BACK: through her request, now approved');
SELECT t.eq(pg_temp.inv('gopen', 'ana'), 'ALREADY_IN_GAME', 'WAY BACK: a third invitation finds her in the game');

-- ================= 2. a removed minor keeps today's rule =================
SELECT t.eq(pg_temp.inv('gopen', 'kid'), 'INVITE_NOT_AVAILABLE', 'MINOR: a removed 16-year-old with no post is refused, as before');
SELECT t.eq(pg_temp.pending('gopen', 'kid'), 0, 'MINOR: no invitation written');
SET LOCAL session_replication_role = replica;
INSERT INTO public.player_availabilities (id, user_id, sports, skill_level, status, time_slots, timezone, last_confirmed_at)
VALUES (md5('post:kid')::uuid, t.id('kid'), ARRAY['Basketball'], 'All Levels', 'open',
        '[{"weekday":2,"start":"18:00","end":"20:00"}]'::jsonb, 'America/New_York', now());
SET LOCAL session_replication_role = origin;
SELECT t.eq(pg_temp.inv('gopen', 'kid'), 'invited',
  'MINOR: with an open post the host can see, the post path invites him (so only the adult rule refused him above)');
SELECT t.eq((SELECT availability_id FROM public.game_invites WHERE game_id = 'gopen' AND invitee_id = t.id('kid')),
  md5('post:kid')::uuid, 'MINOR: that invitation names his post');

-- ================= 3. only this game's record, only this game's host =================
SELECT t.eq(pg_temp.inv('oth', 'gopen', 'blq'), 'NOT_GAME_HOST', 'ANOTHER HOST: cannot invite to the game blq was removed from');
SELECT t.eq(pg_temp.inv('oth', 'gother', 'blq'), 'INVITE_NOT_AVAILABLE',
  'ANOTHER HOST: someone else''s removal is no relationship for their own game');
SELECT t.eq(pg_temp.inv('gtwo', 'blq'), 'INVITE_NOT_AVAILABLE', 'SAME HOST: a removal from one game does not count for another');
SELECT t.eq(pg_temp.inv('gopen', 'bob'), 'INVITE_NOT_AVAILABLE', 'UNRELATED: an adult with no post, no past game and no removal: no');
SELECT t.as_user(t.id('host'));
SELECT t.eq(public.game_invite_players('gopen', ARRAY[t.id('blq'), t.id('bob')]),
  '{"invited": 1, "skipped": {"INVITE_NOT_AVAILABLE": 1}}'::jsonb, 'WAY BACK: the bulk invite follows (blq invited, bob skipped)');
SELECT t.reset();

-- ================= 4. the other rules still apply =================
SELECT t.eq(pg_temp.inv('gopen', 'blk'), 'INVITE_NOT_AVAILABLE', 'a removed adult who blocked the host: no');
SELECT t.eq(pg_temp.inv('gopen', 'bkh'), 'INVITE_NOT_AVAILABLE', 'a removed adult the host blocked: no');
SELECT t.eq(pg_temp.inv('gopen', 'sus'), 'INVITE_NOT_AVAILABLE', 'a removed adult whose account is suspended: no');
SELECT t.eq(pg_temp.inv('gopen', 'nob'), 'INVITE_NOT_AVAILABLE', 'a removed adult whose invitations are set to nobody: no');
SELECT t.eq(pg_temp.inv('gage', 'yon'), 'INVITE_NOT_AVAILABLE', 'a removed adult outside the game''s age range: no');
SELECT t.eq(pg_temp.inv('host', 'gopen', 'opt', md5('post:kid')::uuid), 'INVITE_NOT_AVAILABLE',
  'naming a post that is not theirs: no (the record counts only when no post is named)');
SELECT t.eq(pg_temp.inv('gopen', 'opt'), 'invited',
  'WAY BACK: the regulars setting off does not stop it (allow_invites does; see nob)');
SELECT t.eq((SELECT count(*)::int FROM public.game_invites
              WHERE game_id IN ('gopen', 'gtwo', 'gage', 'gother')
                AND invitee_id IN (t.id('blk'), t.id('bkh'), t.id('sus'), t.id('nob'), t.id('yon'), t.id('bob'))), 0,
  'no refused invitation left a row');

-- ================= 5. which removals count =================
-- ivo and acc each have an open post the host can see; opn has none.
SET LOCAL session_replication_role = replica;
INSERT INTO public.player_availabilities (id, user_id, sports, skill_level, status, time_slots, timezone, last_confirmed_at)
SELECT md5('post:' || h)::uuid, t.id(h), ARRAY['Basketball'], 'All Levels', 'open',
       '[{"weekday":2,"start":"18:00","end":"20:00"}]'::jsonb, 'America/New_York', now()
  FROM unnest(ARRAY['ivo', 'acc']) h;
SET LOCAL session_replication_role = origin;
CREATE FUNCTION pg_temp.hide_post(who text) RETURNS void LANGUAGE sql AS $$
  UPDATE public.player_availabilities SET hidden_at = now() WHERE id = md5('post:' || who)::uuid $$;
CREATE FUNCTION pg_temp.links(game text, who text) RETURNS text LANGUAGE sql AS $$
  SELECT 'requests=' || (SELECT count(*) FROM public.join_requests WHERE game_id = game AND player_id = t.id(who))
      || ' invitations=' || (SELECT count(*) FROM public.game_invites WHERE game_id = game AND invitee_id = t.id(who)) $$;

-- a) Invitation-only: the host invites ivo through her post, she hides it, the host removes her (which cancels the
--    invitation and writes a record), and then invites her again with no post.
SELECT t.eq(pg_temp.inv('host', 'gopen', 'ivo', md5('post:ivo')::uuid), 'invited', 'INVITATION ONLY: the host invites ivo through her post');
-- The test is one transaction, so now() is one instant: date her invitation an hour back, before the removal, as it
-- would be (the rule compares it with the removal's time).
SET LOCAL session_replication_role = replica;
UPDATE public.game_invites SET created_at = now() - interval '1 hour', updated_at = now() - interval '1 hour'
 WHERE game_id = 'gopen' AND invitee_id = t.id('ivo');
SET LOCAL session_replication_role = origin;
SELECT pg_temp.hide_post('ivo');
SELECT t.eq(pg_temp.remove('gopen', 'ivo'), 'false', 'INVITATION ONLY: the host removes her (no place to take)');
SELECT t.eq(pg_temp.rec('gopen', 'ivo'), 1, 'INVITATION ONLY: the removal is recorded (it cancelled her invitation)');
SELECT t.eq(pg_temp.links('gopen', 'ivo'), 'requests=0 invitations=1', 'INVITATION ONLY: one invitation, no request');
SELECT t.eq(pg_temp.inv('gopen', 'ivo'), 'INVITE_NOT_AVAILABLE',
  'INVITATION ONLY: with no post the record opens no way in (she never held a place here or asked)');
SELECT t.eq(pg_temp.pending('gopen', 'ivo'), 0, 'INVITATION ONLY: no invitation written');
UPDATE public.player_availabilities SET hidden_at = NULL WHERE id = md5('post:ivo')::uuid;
SELECT t.eq(pg_temp.inv('gopen', 'ivo'), 'invited',
  'INVITATION ONLY: with her post visible again the post path invites her (so only the record rule refused her above)');
SELECT t.eq((SELECT availability_id FROM public.game_invites WHERE game_id = 'gopen' AND invitee_id = t.id('ivo') AND status = 'pending'),
  md5('post:ivo')::uuid, 'INVITATION ONLY: that invitation names her post');

-- b) Open game, joined directly: opn takes a place the way the app's Join does (her own roster insert), with no
--    invitation and no request, and is removed.
SELECT t.as_user(t.id('opn'));
INSERT INTO public.game_participants (game_id, user_id) VALUES ('gopen', t.id('opn'));
SELECT t.reset();
SELECT t.eq(pg_temp.remove('gopen', 'opn'), 'true', 'JOINED DIRECTLY: the host removes opn');
SELECT t.eq(pg_temp.links('gopen', 'opn'), 'requests=0 invitations=0', 'JOINED DIRECTLY: no invitation, no request');
-- One transaction, one now(): date the removal ten days back, so the invitations below come after it, as they would.
SET LOCAL session_replication_role = replica;
UPDATE public.game_removals SET removed_at = now() - interval '10 days' WHERE game_id = 'gopen' AND user_id = t.id('opn');
SET LOCAL session_replication_role = origin;
SELECT t.eq(pg_temp.inv('gopen', 'opn'), 'invited', 'WAY BACK: the host invites her back');
SELECT t.eq((SELECT availability_id FROM public.game_invites WHERE game_id = 'gopen' AND invitee_id = t.id('opn') AND status = 'pending'),
  NULL, 'WAY BACK: through no post');
-- She declines that invitation back. It came after the removal, so it does not make the removal invitation-only: the
-- next invitation meets the 7-day cool-down, as any declined invitation does, and not the neutral refusal.
SELECT t.eq(pg_temp.decline('gopen', 'opn'), 'declined', 'DECLINED: opn declines the invitation back');
SELECT t.eq(pg_temp.inv('gopen', 'opn'), 'INVITE_DECLINED_RECENTLY',
  'DECLINED: inviting her back within 7 days meets the cool-down (her declined invitation back does not close the way back)');
SET LOCAL session_replication_role = replica;
UPDATE public.game_invites
   SET created_at = now() - interval '9 days', responded_at = now() - interval '8 days', updated_at = now() - interval '8 days'
 WHERE game_id = 'gopen' AND invitee_id = t.id('opn') AND status = 'declined';
SET LOCAL session_replication_role = origin;
SELECT t.eq(pg_temp.inv('gopen', 'opn'), 'invited',
  'DECLINED: with the decline 8 days back (the invitation 9, still after the removal) the host invites her back');
-- The host cancels that invitation back and invites her again.
SELECT t.eq(pg_temp.cancel('gopen', 'opn'), 'cancelled', 'CANCELLED: the host withdraws the invitation back');
SELECT t.eq(pg_temp.inv('gopen', 'opn'), 'invited', 'CANCELLED: and can invite her back again');
SELECT t.eq(pg_temp.pending('gopen', 'opn'), 1, 'CANCELLED: one pending invitation');
-- A repeat removal: the host removes her again while that invitation back is pending (sent an hour ago). The removal
-- cancels it and stamps the record's time again, so the invitation now dates from before the removal and, with no
-- request and none accepted, the record reads as invitation-only (stored data cannot tell it apart). Her way back is the
-- ask, after which the record counts again.
SET LOCAL session_replication_role = replica;
UPDATE public.game_invites SET created_at = now() - interval '1 hour', updated_at = now() - interval '1 hour'
 WHERE game_id = 'gopen' AND invitee_id = t.id('opn') AND status = 'pending';
SET LOCAL session_replication_role = origin;
SELECT t.eq(pg_temp.remove('gopen', 'opn'), 'false', 'REMOVED AGAIN: the host removes opn again (no place to take)');
SELECT t.eq(pg_temp.pending('gopen', 'opn'), 0, 'REMOVED AGAIN: the removal cancelled the invitation back');
SELECT t.eq(pg_temp.inv('gopen', 'opn'), 'INVITE_NOT_AVAILABLE',
  'REMOVED AGAIN: with no request and none accepted, the record reads as invitation-only and opens no way in');
SELECT t.eq(pg_temp.ask('gopen', 'opn'), 'sent', 'REMOVED AGAIN: she can still ask the host');
SELECT t.eq(pg_temp.inv('gopen', 'opn'), 'invited', 'REMOVED AGAIN: with her ask the record counts again and the host invites her back');

-- c) Placed by an accepted invitation: the host invites acc through his post, he accepts (seated, through a request the
--    accept writes), hides the post, and is removed.
SELECT t.eq(pg_temp.inv('host', 'gopen', 'acc', md5('post:acc')::uuid), 'invited', 'ACCEPTED: the host invites acc through his post');
SELECT t.eq(pg_temp.accept('gopen', 'acc'), 'accepted on_roster=true', 'ACCEPTED: acc accepts and is on the roster');
SELECT pg_temp.hide_post('acc');
SELECT t.eq(pg_temp.remove('gopen', 'acc'), 'true', 'ACCEPTED: the host removes him');
SELECT t.eq(pg_temp.links('gopen', 'acc'), 'requests=1 invitations=1', 'ACCEPTED: the accept wrote a request');
-- The test is one transaction, so now() is one instant: date the removal's decline a minute back, as it would be when
-- the host invites him again later (an invitation older than the decline would be answered expired).
SET LOCAL session_replication_role = replica;
UPDATE public.join_requests SET reviewed_at = now() - interval '1 minute', last_rejected_at = now() - interval '1 minute'
 WHERE game_id = 'gopen' AND player_id = t.id('acc');
SET LOCAL session_replication_role = origin;
SELECT t.eq(pg_temp.inv('gopen', 'acc'), 'invited', 'WAY BACK: the host invites him back');
SELECT t.eq((SELECT availability_id FROM public.game_invites WHERE game_id = 'gopen' AND invitee_id = t.id('acc') AND status = 'pending'),
  NULL, 'WAY BACK: through no post (his post is hidden)');
SELECT t.eq(pg_temp.accept('gopen', 'acc'), 'accepted on_roster=true', 'WAY BACK: acc accepts and is back on the roster');
SELECT t.eq(pg_temp.rec('gopen', 'acc'), 0, 'WAY BACK: and his removal is lifted');

-- d) Placed by an accepted invitation and then withdrew the request: ana (back on the roster through her accepted
--    invitation in section 1) is removed again and deletes her declined request herself, as "Players withdraw own join
--    requests" lets her. An accepted invitation still counts.
SELECT t.eq(pg_temp.remove('gopen', 'ana'), 'true', 'WITHDRAWN: the host removes ana again');
SELECT t.as_user(t.id('ana'));
SELECT t.eq(t.changed($q$DELETE FROM public.join_requests WHERE game_id = 'gopen' AND player_id = t.id('ana')$q$), 1,
  'WITHDRAWN: she deletes her declined request');
SELECT t.reset();
SELECT t.eq(pg_temp.links('gopen', 'ana'), 'requests=0 invitations=1', 'WITHDRAWN: an invitation (accepted), no request');
SELECT t.eq(pg_temp.inv('gopen', 'ana'), 'invited', 'WAY BACK: the host invites her back (the accepted invitation counts)');
SELECT t.eq((SELECT availability_id FROM public.game_invites WHERE game_id = 'gopen' AND invitee_id = t.id('ana') AND status = 'pending'),
  NULL, 'WAY BACK: through no post');

-- ================= 6. the definition =================
-- 20261228180000 changed the time in the link; before_all_day undoes that first.
\ir support/before_20261228180000.sql
SELECT t.eq((SELECT md5(pg_temp.before_all_day('public.game_invite_player(text,uuid,uuid,text)'))),
  '16d6c569332d023af87d431c55fe1e40', 'PINNED: game_invite_player is the one 20261207100000 created (the rollback guard expects it)');
SELECT t.eq((SELECT md5(replace(pg_temp.before_all_day('public.game_invite_player(text,uuid,uuid,text)'), $b$  -- Not a regular either: an adult this host removed from this game (public.game_removals; 20261207100000) may still be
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
$b$, ''))),
  '955ca0a1686c3ce0474bc1777d99918b', 'PINNED: it is the 20261123100000 definition character for character apart from its one added block');
SELECT t.eq((SELECT p.proowner::regrole::text || '/' || p.prosecdef::text || '/' || p.proconfig::text
               FROM pg_proc p WHERE p.oid = 'public.game_invite_player(text,uuid,uuid,text)'::regprocedure),
  'postgres/true/{"search_path=\"\""}', 'PINNED: owner, SECURITY DEFINER and search_path unchanged');
SELECT t.eq((SELECT coalesce(string_agg(coalesce(r.rolname, 'PUBLIC') || ':' || x.privilege_type, ',' ORDER BY coalesce(r.rolname, 'PUBLIC')), '')
               FROM pg_proc p CROSS JOIN LATERAL aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) x
               LEFT JOIN pg_roles r ON r.oid = x.grantee
              WHERE p.oid = 'public.game_invite_player(text,uuid,uuid,text)'::regprocedure
                AND coalesce(r.rolname, 'PUBLIC') IN ('PUBLIC', 'anon', 'authenticated', 'service_role')),
  'authenticated:EXECUTE,service_role:EXECUTE', 'PINNED: grants unchanged (no visitor executes it)');
ROLLBACK;
