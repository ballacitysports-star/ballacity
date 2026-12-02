-- A host may invite back a player they removed from that game, if the player is an adult. Owner decision 2026-11-29
-- ("Implement all decisions as you'd recommend"; docs/product/open-items.md, "Way back after the third ask"): yes, for
-- adults, a removal record counts as a relationship in game_invite_player.
--
-- WHY. Since 20261202100000 a removed player's way back is an approved request for the game: the host approving the
-- player's ask, or an accepted invitation. Since 20261204100000 the asks are limited on the removal record (a fourth is
-- refused) and the host cannot approve a declined request (DECISION_FINAL), so after the third ask only an invitation is
-- left. game_invite_player invites only through an open availability post the host can see, or a regular (WP 3.2a: a
-- place in one of this host's games that took place in the last 90 days). A removed adult with neither, for example
-- one removed from the first game they ever asked to join, could not be invited (INVITE_NOT_AVAILABLE), so they had no
-- way back at all (20261202100000 and 20261204100000, WHAT IT DOES NOT DO; docs/product/phase-5-validation-plan.md).
--
-- WHAT. One function is replaced; no table, policy, grant, trigger or other function changes, and no stored row is
-- rewritten.
--   CREATE OR REPLACE public.game_invite_player(text, uuid, uuid, text): the body 20261123100000 created, character for
--   character (no later migration redefines it), plus one block after the regular check. When no post was named, none
--   is visible and the player is not a regular, the player may still be invited when:
--     - public.game_removals has a record for this game and this player. The table has no removed_by column: only
--       host_remove_player writes it, and only the game's host may call that, so a record for the game is its host's.
--       The function already refuses anyone but the game's host (NOT_GAME_HOST) before this point. A record for another
--       game, the same host's included, does not count;
--     - the record is not from an invitation-only removal: the player has a public.join_requests row for this game, or
--       no public.game_invites row for it sent by the time of the removal (created_at at or before the record's
--       removed_at), or an accepted one. host_remove_player (20261202100000) also writes a record when its only link
--       was a pending invitation it cancelled (an invitation and no roster row or request); counting that record would
--       give the host a lasting invite path to an adult who never held a place or asked. Only invitations that existed
--       when the removal was recorded can say that: an invitation sent after it (this way back's own) never does, so a
--       player who joined directly and declines her invitation back meets the 7-day cool-down
--       (INVITE_DECLINED_RECENTLY) on the next one, and one the host cancels can be sent again, instead of every later
--       one being refused with INVITE_NOT_AVAILABLE. Confirmed in the code: host_remove_player stamps removed_at with
--       now() when it writes the record (the column's default) and again on a repeat removal (ON CONFLICT ... SET
--       removed_at = now()); game_invite_player writes created_at with now() (the column's default); anon and
--       authenticated write neither table (game_removals has no API write grant; the service role can write
--       game_invites, but no app or server code does).
--       The accepted clause is one wider than "a request or no invitation": the player may delete their own request
--       ("Players withdraw own join requests", the app's cancel of an ask), so a player placed by an accepted
--       invitation who later withdrew a request would otherwise be refused (996 has one: ana, at the ask cap). anon and
--       authenticated cannot write game_invites (authenticated has SELECT only; the service role can, but no app or
--       server code writes the table, src/lib reads it only), and in the database only game_respond_invite, answering
--       as the invitee, sets 'accepted'. So the clause gives the host nothing to forge.
--       Confirmed in the code: game_respond_invite (20261204110000, the current one) on an accept inserts the player's
--       request when there is none ('invite:' key), moves it to 'approved' before the roster insert and stores its id
--       on the invitation, so a player placed by an accepted invitation has a request; a player who asked has a
--       request (validate_join_request, any status); the app's Join on an open game (joinGame, src/lib/games-store.ts)
--       is the player's own game_participants insert, which writes no request and no invitation, and nothing marks an
--       invitation accepted on a roster insert. host_remove_player cancels a pending invitation and declines a request
--       but deletes neither. So all three of those keep the way back, and the invitation-only removal does not.
--       A repeat removal: when the host removes the player again while an invitation back is pending,
--       host_remove_player cancels it and stamps removed_at again, so that invitation now dates from before the
--       removal; with no request and none accepted, the record reads as invitation-only and the host cannot invite her
--       back through it. Her way back is the ask (it writes a request, after which the record counts again), or a post. This is accepted: the
--       host's second Remove was what ended his own invitation, stored data cannot tell it from an invitation-only
--       removal without a table change, and it errs toward refusing. The rule is not widened for it. One case is left
--       with no way back but a post: a player at the ask cap (asks = 3, kept by a repeat removal) who deleted her own
--       request and is removed again while an invitation back is pending; the earlier draft of this block (any
--       invitation to the game counted) refused her too, so nothing gets narrower here;
--     - the player is an adult by the rule regular_invitable uses (public.age_cohort_of is 'adult'). A minor, or an
--       unknown age, keeps today's rule: the post-based path, with the minor messaging and guardian rules;
--     - there is no block either way and the player is not suspended or banned, as regular_invitable and the post path
--       require. Nothing later in the function repeats these two checks for an adult, so the block carries them.
--   Every other check is unchanged and still applies after it: the player's invitation setting (allow_invites:
--   'nobody', or 'shared' with nothing shared), the minor messaging rules, a guardian's games switch, the game's age
--   range, the open game with room, ALREADY_IN_GAME, the 7-day cool-down after a decline, the limits, the neutral
--   refusal INVITE_NOT_AVAILABLE and the notification. The regulars setting (allow_regular_invites, "hosts I've played
--   with can invite me") does not apply: the decision is that the host may always invite back a player they removed,
--   and allow_invites still lets the player turn every invitation off. game_invite_players (bulk) calls this function,
--   so it follows. Accepting the invitation lifts the removal as it already does (20261202100000's lift trigger runs
--   when game_respond_invite approves the request).
--   Signature, owner (postgres), SECURITY DEFINER, search_path '' and grants (EXECUTE for authenticated and
--   service_role, none for PUBLIC or anon) stay as they are: CREATE OR REPLACE keeps them, so no grant is written here.
-- supabase/tests/1000_removal_allows_reinvite.test.sql covers it and pins the definition.
--
-- PREREQUISITE (enforced): game_invite_player must be 20261123100000's (md5 955ca0a1686c3ce0474bc1777d99918b on
-- Postgres 16), and public.game_removals must exist (20261202100000; plpgsql does not check the table when the
-- function is created, so without it every invitation through this block would fail at run time). The guard below
-- stops otherwise, changing nothing. It reads no column 20261204100000 added, so it applies with or without that one.
--
-- LOCKS. CREATE OR REPLACE FUNCTION takes a brief lock on the function only; no table is locked, altered or given a
-- trigger, so there is no lock_timeout to set. Apply as one transaction (Lovable's tool; by hand, psql -X -v
-- ON_ERROR_STOP=1 --single-transaction). When it runs, the function takes no new lock: the record, the player's
-- request and their invitations for the game are plain reads after the game row's FOR NO KEY UPDATE, as before. A
-- removal committed while an invitation waits on the game row is read by the next statement (READ COMMITTED); a lift
-- committed meanwhile leaves no record, and the player is then invited only through a post or as a regular, as before.
-- removed_at and created_at are both the writing transaction's start time, and the two writers are ordered only by the
-- game row lock (FOR NO KEY UPDATE in both). An invitation whose transaction started before a removal it then waits
-- for is dated before it and counts as sent by the removal: that errs toward refusing. An invitation that commits
-- while a removal which started earlier waits for the game row is dated after the removal, which then cancels it: the
-- host racing his own invitation against his own removal of the same player, so the record counts for a player he was
-- inviting at that moment. The app's calls are one statement each, so the window is the length of one call.
--
-- WHAT IT DOES NOT DO (no one-off is part of this change):
--   - the app is not part of this migration. The host's invite panel in this branch lists the game's removal records
--     (src/components/game-detail/RemovedPlayersSection.tsx, through "Hosts see removals from their games") except
--     the host, players back on the roster, players the host has blocked and players whose profile the host cannot
--     read (a block the player made, a suspension or a private profile; the server refuses the first two, and a
--     private player can still ask). A pending invitation shows "Invited" and a decline in the last 7 days "Declined
--     this week", without a button; the others have an Invite back. It does not tell an invitation-only removal
--     apart, so the server refuses that one with the neutral INVITE_NOT_AVAILABLE and the panel shows the catalog's
--     sentence. The host's "paid, not on the roster" notice already says to invite the player back;
--   - a player who had an invitation sent before the removal but took the place another way that writes no request
--     (the Join button on an open game) and was then removed has an invitation and no request, so the record does not
--     count for them: stored data cannot tell them from an invitation-only removal without a table change. The same
--     holds for a removed player with an invitation to the game sent before the removal, none accepted, who deletes
--     their own request ("Players withdraw own join requests"), and for the repeat removal above. Their way back is as
--     before: the ask, or an invitation through a post or as a regular;
--   - a removed minor is not invitable through the record: their way back is unchanged (the ask, which their guardian
--     also answers, or an invitation through a post the host can see). After a minor's third ask the way back is that
--     post path only;
--   - removals made before 20261202100000 left no record (no backfill, decided 2026-11-27, batch 31), so those players
--     are invitable only as before;
--   - a deleted account's record is gone with the account (ON DELETE CASCADE), so it never counts;
--   - the push sweep (public.invite_pushes_allowed) never asked how the player was found, so it is unchanged and pushes
--     these invitations under its own checks.
-- HASHES THAT CHANGE. game_invite_player's md5 becomes 16d6c569332d023af87d431c55fe1e40 (Postgres 16). These pin the old
-- one and refuse after this migration:
--   - docs/rollbacks/20261123100000_regular_invites.down.sql guards on 955ca0a1... and refuses while this migration is
--     applied: roll this one back first (docs/rollbacks/20261207100000_removal_allows_reinvite.down.sql);
--   - docs/rollbacks/20261202100000_removal_sticks.down.sql refuses while another function's source names game_removals,
--     which this one now does: roll this one back first there too.
--   - docs/rollbacks/20261103140000_payment_settings_host_guard.down.sql refuses while game_removals exists; its order
--     note now names this rollback first.
-- The rollback of 20261204100000 is independent of this one (this function reads neither asks nor last_ask_at).
-- Tests that change with it: supabase/tests/996_removal_sticks.test.sql's invite line ("a removed adult with no open
-- post and no past game cannot be invited") now asserts the host can invite her back (she has an accepted invitation
-- from earlier in 996 and has withdrawn her request; tried and undone, so the rest of 996 is unchanged; one assertion
-- added, 197).
-- Test 1000 (79 assertions) also covers which removals count: an invitation-only removal is refused; a player who
-- joined directly, a player placed by an accepted invitation, and one who then withdrew her request are invited back;
-- the player who joined directly declines her invitation back and the next one meets the 7-day cool-down, then goes
-- through 8 days later, and after the host cancels one he invites her back again; the repeat removal above is refused
-- until she asks. On 20261123100000's definition 26 of them fail; on this block without the invitation-only rule 6 fail
-- (the invitation-only case, the repeat removal and the pins); with the rule but without the accepted clause 3 fail
-- (the withdrawn request and the pins); on the earlier draft of this block, which counted any invitation to the game
-- and not only those sent by the removal, 7 fail (the decline's cool-down and the invitation after it, the cancel case
-- and the pins).
--
-- Release order: apply this migration before publishing an app that offers Invite back from the removed list (without
-- it each of those invitations is refused with the neutral sentence). Facts to check before applying (read-only, in
-- production): the function's md5 (expected 955ca0a1686c3ce0474bc1777d99918b; Postgres 17 text may differ, in which
-- case the guard refuses and a person looks first), and that game_removals exists. For the record, the number of
-- removal records (batch 31, 2026-11-27: production had none):
--     SELECT md5(pg_get_functiondef('public.game_invite_player(text,uuid,uuid,text)'::regprocedure));
--     SELECT to_regclass('public.game_removals') IS NOT NULL, (SELECT count(*) FROM public.game_removals);
--
-- Rollback: docs/rollbacks/20261207100000_removal_allows_reinvite.down.sql (guarded; puts the 20261123100000 body back
-- verbatim).

DO $guard$
DECLARE
  _got text;
BEGIN
  SELECT md5(pg_get_functiondef(p.oid)) INTO _got FROM pg_proc p
   WHERE p.oid = to_regprocedure('public.game_invite_player(text,uuid,uuid,text)');
  -- A second run is the ledger's to stop; a hand replay over a database that has it stops here, changing nothing.
  IF _got = '16d6c569332d023af87d431c55fe1e40' THEN
    RAISE EXCEPTION '20261207100000: already applied (public.game_invite_player(text,uuid,uuid,text) is this migration''s definition); nothing changed';
  END IF;
  IF _got IS DISTINCT FROM '955ca0a1686c3ce0474bc1777d99918b' THEN
    RAISE EXCEPTION '20261207100000: public.game_invite_player(text,uuid,uuid,text) is not the definition this migration was written against (md5 %, expected 955ca0a1686c3ce0474bc1777d99918b, 20261123100000''s). A later change needs a person to look first.',
      coalesce(_got, 'missing');
  END IF;
  IF to_regclass('public.game_removals') IS NULL THEN
    RAISE EXCEPTION '20261207100000: public.game_removals is missing. Apply 20261202100000 first; nothing changed.';
  END IF;
END
$guard$;

-- Inviting: an adult the host removed from this game may be invited back to it, with no post and no past game.
CREATE OR REPLACE FUNCTION public.game_invite_player(
  _game text, _invitee uuid, _availability uuid DEFAULT NULL, _message text DEFAULT NULL)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  _me      uuid := auth.uid();
  _g       record;
  _post    uuid;
  _mode    text;
  _block   text;
  _id      uuid;
  _msg     text := NULLIF(btrim(COALESCE(_message, '')), '');
  _when    text;
  _regular boolean := false;
BEGIN
  IF _me IS NULL THEN RAISE EXCEPTION 'AUTH_REQUIRED' USING ERRCODE = '28000'; END IF;
  SELECT id, host_id, title, date INTO _g FROM public.hosted_games WHERE id = _game FOR NO KEY UPDATE;
  IF _g.id IS NULL OR _g.host_id IS DISTINCT FROM _me THEN
    RAISE EXCEPTION 'NOT_GAME_HOST: only the game''s host can invite players to it.' USING ERRCODE = '42501';
  END IF;
  IF _invitee IS NULL OR _invitee = _me THEN RAISE EXCEPTION 'SELF_INVITE'; END IF;
  IF _msg IS NOT NULL AND length(_msg) > 500 THEN RAISE EXCEPTION 'Message too long (max 500 characters).'; END IF;
  IF NOT private_sec.game_open_for_invites(_game) THEN
    RAISE EXCEPTION 'GAME_NOT_OPEN: this game is not taking players now.';
  END IF;
  IF (SELECT count(*) FROM public.game_participants p WHERE p.game_id = _game)
     >= (SELECT max_players FROM public.hosted_games WHERE id = _game) THEN
    RAISE EXCEPTION 'GAME_FULL: this game has no free places.';
  END IF;
  IF private_sec.is_game_participant(_game, _invitee)
     OR EXISTS (SELECT 1 FROM public.join_requests jr
                 WHERE jr.game_id = _game AND jr.player_id = _invitee AND jr.status = 'approved') THEN
    RAISE EXCEPTION 'ALREADY_IN_GAME: this player already has a place.';
  END IF;

  -- A pending invitation answers a second one (no second notification).
  SELECT id INTO _id FROM public.game_invites WHERE game_id = _game AND invitee_id = _invitee AND status = 'pending';
  IF _id IS NOT NULL THEN RETURN _id; END IF;

  -- The player: one of their open posts the host can see (blocks either way, suspended accounts, minors and unknown ages
  -- under the read policy's rule), their invitation setting, the messaging rules for minors, a guardian's permission for
  -- games, the game's age range. One answer for all of them.
  SELECT a.id INTO _post
    FROM public.player_availabilities a
   WHERE a.user_id = _invitee
     AND (_availability IS NULL OR a.id = _availability)
     AND a.status = 'open' AND a.hidden_at IS NULL
     AND COALESCE(private_sec.availability_expires_at(a.time_slots, a.timezone, a.starts_on, a.ends_on, a.last_confirmed_at) > now(), true)
     AND private_sec.availability_post_visible(a.user_id)
   ORDER BY (a.id = _availability) DESC NULLS LAST, a.created_at DESC
   LIMIT 1;
  -- No open post: a regular (WP 3.2a) may still be invited: an adult who held a place in one of this host's games in the last
  -- 90 days, no block either way, not suspended, and who has not turned "hosts I've played with can invite me" off.
  IF _post IS NULL AND _availability IS NULL THEN
    _regular := private_sec.regular_invitable(_me, _invitee);
  END IF;
  -- Not a regular either: an adult this host removed from this game (public.game_removals; 20261207100000) may still be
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
  _mode := COALESCE(public.privacy_text(_invitee, 'allow_invites'), 'everyone');
  _block := public.minor_messaging_block(_me, _invitee);
  IF _block LIKE '%:self' THEN
    RAISE EXCEPTION 'MINOR_MESSAGING_BLOCKED:%', _block USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF (_post IS NULL AND NOT _regular)
     OR _mode = 'nobody'
     OR (_mode = 'shared' AND NOT public.shares_game_or_chat(_me, _invitee))
     OR _block IS NOT NULL
     OR (private_sec.is_minor(_invitee) AND NOT private_sec.child_game_participation_allowed(_invitee))
     OR NOT COALESCE(private_sec.game_age_fits(_game, _invitee), false) THEN
    RAISE EXCEPTION 'INVITE_NOT_AVAILABLE: this player can''t be invited to this game.' USING ERRCODE = 'insufficient_privilege';
  END IF;

  IF EXISTS (SELECT 1 FROM public.game_invites
              WHERE game_id = _game AND invitee_id = _invitee AND status = 'declined'
                AND responded_at > now() - interval '7 days') THEN
    RAISE EXCEPTION 'INVITE_DECLINED_RECENTLY: this player declined an invitation to this game in the last 7 days.';
  END IF;
  IF (SELECT count(*) FROM public.game_invites WHERE game_id = _game AND status = 'pending') >= 50 THEN
    RAISE EXCEPTION 'INVITE_LIMIT: a game can have at most 50 invitations waiting for an answer.';
  END IF;
  IF (SELECT count(*) FROM public.game_invites WHERE host_id = _me AND created_at > now() - interval '1 day') >= 100 THEN
    RAISE EXCEPTION 'INVITE_LIMIT: at most 100 invitations a day.';
  END IF;

  INSERT INTO public.game_invites (game_id, host_id, invitee_id, availability_id, message)
  VALUES (_game, _me, _invitee, _post, _msg)
  RETURNING id INTO _id;

  _when := private_sec.game_invite_when(_game);
  INSERT INTO public.notifications (user_id, type, title, body, link)
  VALUES (_invitee, 'game_invite', left('You''re invited to ' || _g.title, 200), _when,
          '/games/' || _game || '?invite=1&from=' || _me || '&inv=' || _id
            || '&exp=' || floor(extract(epoch FROM _g.date) * 1000)::bigint);
  IF private_sec.is_minor(_invitee) THEN
    PERFORM public.notify_guardians(_invitee, 'game_invite', 'Game invitation for your player',
                                    left(_g.title || ' · ' || COALESCE(_when, ''), 300), '/parent');
  END IF;
  RETURN _id;
END $$;
