-- A player's asks to join a game are limited per player and per game, on a record the player cannot delete, so Cancel
-- (or any delete of the request) no longer resets the cap of 3 or the 15-minute cooldown; and the host can find a player
-- at the cap and let them ask again.
--
-- OWNER DECISIONS (quoted, dated; the third governs where it differs from the second):
--   1. 2026-12-06, ~15:30Z (owner's message "Finish all waiting from me"), option picked: "Per player per game
--      (Recommended)" - "Keep a per-game, per-player count the player can't delete, like the removal record. Cancel no
--      longer resets the cap or cooldown. Needs a database migration, tested on staging, then applied to production."
--   2. 2026-12-06, ~21:40Z, on the gap that held 20261206120000 (no way back after the third ask for players who cannot
--      be invited; docs/release/records/2026-12-02-batch-34.md), over a host-only "let them ask again" and counting only
--      the host's declines: "Accept it as is" ("Three asks per game, then only an invitation. Simplest. Some players are
--      locked out of that game for good."). SUPERSEDED by 3.
--   3. 2026-12-06, ~22:00Z, the same question asked again: "Host can let them ask again (Recommended)" - "The host gets a
--      \"Let them ask again\" button on that player's declined or capped request, which resets their count for that
--      game. The host stays in control, and nobody is locked out for good. Adds one small host action (a server function
--      plus a button) to this change."
--
-- WHY. Since 20260715205904 the cap (3) and the cooldown (15 minutes from the decline) live on the request row
-- (attempt_count, last_rejected_at). The player may delete their own request in any status ("Players withdraw own join
-- requests"), and the app does so itself: Cancel deletes a pending request (cancelMyJoinRequest), Leave and Withdraw
-- delete one, and a guardian's cancel deletes a child's pending or approved one. The next request was a new row, so it
-- started over at attempt 1 with no cooldown, and a deleted declined row took the host's decline with it. So the cap and
-- the cooldown limited one request, not a player (983 recorded both as OPEN; 20261206110000's header). A removed player
-- was already limited on the removal record (20261204100000); everyone else was not. This keeps the count on a record
-- per game and player that no API role can read or write, so it outlives the row.
--
-- WHAT. One table, six functions and five triggers are added; two functions are new API (host_allow_ask_again and
-- host_ask_limited_players). No existing function, policy, grant or trigger changes. Stored requests are not rewritten;
-- the new table is filled once (backfill, below).
-- 1. private_sec.join_request_asks (game_id, player_id, asks, last_ask_at, last_declined_at), PRIMARY KEY (game_id,
--    player_id), cascading from public.hosted_games and auth.users (a deleted game or account takes its counts with
--    it); an index on player_id. Row level security on, no policies, no grant to any API role (the private_sec
--    convention): only the definer functions below read or write it. No key points at public.join_requests (985 pins
--    the one key that does), and no DELETE trigger is added (985 and 20261206100000 pin the DELETE trigger set).
-- 2. WHICH ASKS COUNT: private_sec.join_request_ask_counted(game, player, key), used by every function here so the
--    count shown and the count kept cannot disagree. An ask counts when it is the signed-in player's own
--    (auth.uid() = player_id), no public.game_removals record stands for (game, player) (the removal record governs a
--    removed player, 20261204100000, unchanged), and it is not a parent-only ask: idempotency_key LIKE 'guardian-only:%'
--    on a game whose public.game_payment_settings row says requires_approval = false. A missing settings row means
--    approval required (as the server and the Edit form treat it), so the key does not exempt it there. This is the
--    app's own test, hostAnswersRequest in src/lib/guarded-open-join.ts (used by withoutGuardianOnly in
--    src/lib/payments.ts): exactly the requests the host never sees or answers are exempt. A guarded minor's parent-only
--    ask stays pending even after the child is seated, and Leave deletes it so the next join asks the parent again;
--    counting it would lock a child out after three leave-and-rejoin cycles with no host involved. The key is the
--    client's, but a client that sends it on an open game only makes an ask the host never sees.
--    The triggers' WHEN (CURRENT_USER = ANY (ARRAY['anon', 'authenticated'])) keeps out SECURITY DEFINER code
--    (game_respond_invite's insert on an accepted invitation), the service role and the table owner, as
--    20261204100000's and 20261206110000's triggers do; the auth.uid() test keeps out a host's or a guardian's write.
-- 3. COUNTING: private_sec.join_request_asks_count(), SECURITY DEFINER, run AFTER the request's own write (so the
--    unique index answers a double tap or a resend first with 23505, and createJoinRequest's branches still work):
--      trg_join_request_asks_insert, AFTER INSERT, WHEN the API roles: a new request. It creates the record if missing,
--      locks it (FOR UPDATE), refuses when asks >= 3 ('You have reached the maximum of 3 resubmit attempts for this
--      game.', P0001) or when greatest(last_ask_at, last_declined_at) is less than 15 minutes ago ('Please wait N
--      seconds before resubmitting this request.', P0001, N rounded up, at least 1), and otherwise adds one and stamps
--      last_ask_at;
--      trg_join_request_asks_resend, AFTER UPDATE OF status, WHEN rejected -> pending and the API roles: the player's
--      own resend. It seeds the count from the row (asks := greatest(asks, OLD.attempt_count), for asks made before
--      this migration or a record the host reset), refuses at 3 with the same sentence, and otherwise adds one. No
--      cooldown of its own here: the request row's rule (enforce_join_request_resubmit_rules, 15 minutes from the
--      decline) already governs a resend, and a record cooldown from the previous ask is never stricter in real time.
--    The sentences, numbers and SQLSTATE are enforce_join_request_resubmit_rules' and removed_player_ask_limits', so
--    src/routes/games.$gameId.index.tsx (JOIN_REQUEST_OWN_TEXT) shows them on both paths. A refusal undoes the whole
--    write, so a refused ask is not counted.
-- 4. THE HOST'S ANSWER: private_sec.join_request_asks_answered(), SECURITY DEFINER, for any role:
--      trg_join_request_asks_declined, AFTER UPDATE OF status, WHEN the request becomes 'rejected': stamps
--      last_declined_at (creating the record if missing), as the row rule stamps last_rejected_at for every role. A
--      delete-and-ask-again inside the decline's cooldown is then refused on the insert path;
--      trg_join_request_asks_approved, AFTER UPDATE OF status, WHEN the request becomes 'approved' (the host's approval,
--      or game_respond_invite's accept): deletes the record, so the count starts over, as
--      trg_join_request_approval_lifts_removal does for the removal record.
-- 5. THE COUNT ON THE NEW REQUEST: private_sec.join_request_attempt_from_asks(), SECURITY DEFINER (it reads the private
--    table, without a lock: the AFTER trigger locks and decides), run by zzz_join_request_attempt_from_asks, BEFORE
--    INSERT, WHEN the API roles, named to fire after zz_join_request_starts_at_attempt_one (20261206110000). For an ask
--    that counts it sets NEW.attempt_count := asks + 1 when that is 3 or less (otherwise the AFTER trigger refuses the
--    insert anyway). So the app's isResubmit (attempt_count > 1) reports a re-ask after Cancel as "Request
--    resubmitted" and sends the host join_resubmitted, and the cap banner and joinResubmitCapReached read the right
--    count. Asks that do not count keep 20261206110000's attempt 1.
-- 6. LET THEM ASK AGAIN (owner decision 3): public.host_allow_ask_again(p_game_id text, p_player_id uuid) RETURNS
--    jsonb, SECURITY DEFINER, empty search_path, EXECUTE for authenticated only. Refuses unless the caller is signed in
--    ('AUTH_REQUIRED', 42501) and is the game's host (hosted_games.host_id) or a moderator (public.is_moderator, as
--    join_request_host_decline_ends_invites uses) ('NOT_GAME_HOST', 42501; also for a game that does not exist). Both
--    codes are in src/lib/user-error.ts. It locks the player's request for the game FOR UPDATE (the request, then the
--    record: the order every path here takes). For a removed player (a game_removals record stands) it changes nothing
--    and answers {"ok": false, "reset": false}: the removal record governs, and its way back is the invitation
--    (20261207100000) or the host's approval. Otherwise it deletes the record and, when the request is declined (or still
--    pending), sets attempt_count = 1 and last_rejected_at = NULL (status unchanged, so no UPDATE OF status trigger
--    runs), so the player can resend at once and has the budget of a new request: this resend is ask 2 of 3. (A pending
--    request at attempt 3 would otherwise keep the row's cap after the host's next decline.) An approved request has
--    no record to reset (the approval deleted it) and is left alone. The definer's write is
--    not held to a1_join_requests_closed_locked or DECISION_FINAL (they act for the API roles only, and the status does
--    not change; the guard pins lock_closed_relationship). Answers {"ok": true, "reset": <whether anything changed>}; a
--    second call answers reset false. It works with no request row too (the record alone is deleted).
-- 7. THE PLAYERS AT THE CAP WITH NO REQUEST (owner decision 3, "nobody is locked out for good"):
--    public.host_ask_limited_players(p_game_id text) RETURNS TABLE (player_id uuid, asks integer, last_ask_at
--    timestamptz), STABLE, SECURITY DEFINER, empty search_path, EXECUTE for authenticated only, with
--    host_allow_ask_again's two refusals ('AUTH_REQUIRED'; 'NOT_GAME_HOST' unless host or moderator, also for a missing
--    game). It lists the game's records at the cap (asks >= 3) with no public.join_requests row for the player (a player with one is on the
--    host's request list already, and a declined row carries the button), no game_removals record (the removal record
--    governs), and no block either way between the game's host and the player (private_sec.blocks_exist_between, as
--    game_invite_player uses; for a moderator too, the host's block is what counts), newest ask first
--    (last_ask_at DESC NULLS LAST, then player_id). This is how the host finds a player who cancelled their own third
--    ask, who has no request to show; host_allow_ask_again then resets them. It reads only: no lock, no write.
-- 8. BACKFILL at apply: each request pending or declined, of a player not removed and not a parent-only ask on an open
--    game, gets a record with asks = least(greatest(attempt_count, 1), 3), last_ask_at NULL, and last_declined_at =
--    last_rejected_at when declined. Approved requests get none (an approval resets the count). Production had 4
--    requests on 2026-12-02 (batch 34).
-- supabase/tests/1001_join_request_asks_per_player.test.sql covers each of these and pins the definitions.
--
-- THE OTHER WAYS AROUND IT, checked on the local replay; 1001 asserts each:
--   - Cancel (the app's delete of a pending request), Leave and Withdraw, a guardian's cancel
--     (guardian_cancel_child_game deletes a pending or approved request): the record stays, so the next ask is counted
--     on top, and a re-ask inside 15 minutes of the previous ask is refused;
--   - a declined request deleted through the API: the record keeps the decline (last_declined_at), so the new request
--     waits 15 minutes from the decline, and the count stands;
--   - the host writing attempt_count on their own game's request (the host's review rule still allows it): the record
--     is not on the row, and a resend seeds from the larger of the two, so a lower attempt_count gives nothing back.
--     The host's way to give asks back is host_allow_ask_again;
--   - SECURITY DEFINER paths (an accepted invitation, other definer code), the service role and the table owner are
--     not counted (the WHEN); an accepted invitation approves the request, which resets the record;
--   - no API role can read or write the table or execute the trigger functions.
--
-- PREREQUISITE (enforced). The guard below stops, changing nothing, unless: none of what this file creates exists yet
-- (all of it: "already applied"; some of it: "half applied"); public.game_removals and
-- public.game_payment_settings.requires_approval exist; each function this relies on and does not replace has the md5
-- recorded below (enforce_join_request_resubmit_rules, the row cap whose sentences are copied and whose seed this
-- reads; validate_join_request, the own-request check; removed_player_ask_limits and join_request_approval_lifts_removal,
-- the removal record this defers to; 20261206110000's join_request_starts_at_attempt_one and its trigger, which this
-- fires after; lock_closed_relationship, which must not hold definer code); game_respond_invite is SECURITY DEFINER and
-- owned by postgres (its insert is exempt only so); public.is_moderator(uuid) and
-- private_sec.blocks_exist_between(uuid,uuid) exist; no BEFORE INSERT row trigger sorts after
-- zzz_join_request_attempt_from_asks; row level security is on for public.join_requests; and its write rules are
-- the four on main (md5 8e7631d0756ca7a7573268e3603cce12).
--
-- APPLY IT AS ONE TRANSACTION (Lovable's tool and the Management API do; by hand, psql -X -v ON_ERROR_STOP=1
-- --single-transaction), as 20261204100000 and 20261206110000 do. Then a refusal or a lock timeout leaves nothing behind
-- and the file can be run again. Run outside one transaction, it can stop half way; the guard then refuses ("half
-- applied") and so does the rollback; drop what it created by hand, in the rollback's order, and run it again.
--
-- LOCKS. lock_timeout is 5 s. LOCK TABLE takes SHARE ROW EXCLUSIVE on public.join_requests first, held to the commit,
-- so no request is written between the backfill and the triggers. CREATE TABLE with its two keys then takes SHARE ROW
-- EXCLUSIVE on public.hosted_games and auth.users briefly (to the commit): game edits and sign-ups wait. A writer that
-- holds one of those and then writes a request (game_respond_invite holds the game row, not a table lock that
-- conflicts) could meet the apply the other way round; one of the two then ends in a deadlock or the 5 s timeout, and
-- the apply, as one transaction, leaves nothing behind and can be run again. Reads do not wait.
-- When it runs: every trigger here takes the request row first (it is being written) and the record second, and
-- host_allow_ask_again does the same; no path takes the record first (host_ask_limited_players only reads). Two asks
-- by the same player for the same game queue on the request's unique index (the second gets 23505 and counts nothing)
-- or on the record, so the count cannot be raced past 3. scripts/db-test.mjs races Cancel against a new ask and two
-- asks at once.
--
-- WHAT IT DOES NOT DO:
--   - after the third ask (including asks the player cancelled before the host answered) the player's way back is the
--     host's "Let them ask again" (host_allow_ask_again, owner decision 3) or an invitation (an accept resets the
--     count). The button sits on the player's declined request; a player who cancelled their third ask has no request,
--     and the host finds them through host_ask_limited_players (WHAT 7). Nothing tells the player: the host acts, or
--     invites. A removed player, and a player blocked either way, are not listed (the removal record, and the block,
--     govern them). This answers the objection recorded for the held 20261206120000
--     (docs/release/records/2026-12-02-batch-34.md);
--   - the cooldown on a new request runs from the later of the previous ask and the host's decline; a resend keeps the
--     request row's rule (15 minutes from the decline). All of it is bounded by the cap;
--   - asks made before the apply are counted only through the backfill and the resend's seed from attempt_count; a
--     request deleted before the apply left nothing to count;
--   - a removed player is limited on the removal record only, as before (20261204100000); a removal's own decline, and
--     later declines while it stands, stamp last_declined_at on this record, which nothing reads while the removal
--     stands and the approval that lifts it deletes;
--   - notifications: nothing here writes one. The app now sends the host join_resubmitted (not join_request) for a
--     re-ask after Cancel, because the new request carries the count (WHAT 5). The app gains the host's "Let them ask
--     again" button (src/components/game-detail/HostRequestRows.tsx); nothing else in the app changes, and the
--     LeaveFlowButton's "You can request again later." still reads as before (now subject to the cap and cooldown);
--   - no CHECK constraint on join_requests; server and definer paths may still write attempt_count on purpose.
--
-- HASHES THAT CHANGE. No existing definition is replaced, so no pinned md5 moves. These now read differently:
--   - supabase/tests/983_join_request_starts_at_attempt_one.test.sql: the BEFORE INSERT list pin gains
--     zzz_join_request_attempt_from_asks (it fires after zz_...); section 4's OPEN lines are CLOSED by this migration
--     (a deleted request no longer starts over); section 7 drops zzz_join_request_attempt_from_asks before each \ir of
--     20261206110000, whose guard refuses any BEFORE INSERT trigger named after its own;
--   - supabase/tests/998_removal_ask_limits.test.sql section 6: a player not removed who cancels and asks again at once
--     is refused by the cooldown from the previous ask (SCOPE lines renamed);
--   - the 20261206110000 guard refuses a re-run while this is applied (a BEFORE INSERT trigger sorts after its own);
--   - rollbacks that refuse while this is applied (checked on the local replay): docs/rollbacks/20261202100000_removal_sticks.down.sql
--     (another function's source names game_removals), docs/rollbacks/20261206110000_join_request_starts_at_attempt_one.down.sql
--     (another function's source names join_request_starts_at_attempt_one) and
--     docs/rollbacks/20261204100000_removal_ask_limits.down.sql (host_ask_limited_players names game_removals and asks
--     and last_ask_at, the pair its scan looks for). Run this one's rollback first, before any of the three.
--
-- Release order: 20261202100000, 20261204100000, 20261206110000 and 20261207100000 are applied (production ledger 435).
-- Apply this before publishing the app with the "Let them ask again" button and the host's list of players at the cap
-- (without it the button answers the catalog's generic sentence, the function being missing, and the list shows
-- nothing: the app reads a missing function as an empty list). The app's ask and cancel paths
-- need no change: they show the same sentences.
--
-- Rollback: docs/rollbacks/20261207110000_join_request_asks_per_player.down.sql (guarded; drops the triggers, the
-- functions and the table, with the counts in it).

DO $guard$
DECLARE
  _want CONSTANT text[][] := ARRAY[
    -- not replaced. The row cap and cooldown; its sentences, numbers and SQLSTATE are copied, and the resend seeds from
    -- the attempt_count it keeps.
    ['public.enforce_join_request_resubmit_rules()',          'fdb952aee7902dcfc719ff3728914839'],
    -- not replaced. On insert it refuses a request for another player, so an API-role insert is the player's own.
    ['public.validate_join_request()',                        '360371fe6b5b898d64af524f45ca563c'],
    -- not replaced. A removed player's asks are counted there; this record stands aside while a removal stands.
    ['private_sec.removed_player_ask_limits()',               '546985774379162ec78158745a071138'],
    -- not replaced. The approval lifts the removal; this record is reset by the same approval.
    ['private_sec.join_request_approval_lifts_removal()',     'b755c4e40e0ca5d6ef8ae90de73d4b5e'],
    -- not replaced. A new request starts at 1; zzz_join_request_attempt_from_asks fires after it.
    ['private_sec.join_request_starts_at_attempt_one()',      '6e8e1c9e5f812139b926f16d4bb99892'],
    -- not replaced. The closed-decision lock acts for the API roles only, so host_allow_ask_again (definer) may reset a
    -- declined request's count.
    ['private_sec.lock_closed_relationship()',                '1d5c12896a35da8eef9e483c41b79ddf']];
  _objects CONSTANT text[] := ARRAY[
    'table private_sec.join_request_asks', 'private_sec.join_request_ask_counted(text,uuid,text)',
    'private_sec.join_request_asks_count()', 'private_sec.join_request_asks_answered()',
    'private_sec.join_request_attempt_from_asks()', 'public.host_allow_ask_again(text,uuid)',
    'public.host_ask_limited_players(text)', 'trigger zzz_join_request_attempt_from_asks',
    'trigger trg_join_request_asks_insert', 'trigger trg_join_request_asks_resend',
    'trigger trg_join_request_asks_declined', 'trigger trg_join_request_asks_approved'];
  _found text[] := ARRAY[]::text[];
  _exists boolean;
  _got text;
BEGIN
  FOREACH _got IN ARRAY _objects LOOP
    _exists := CASE
                 WHEN _got LIKE 'table %' THEN to_regclass(substr(_got, 7)) IS NOT NULL
                 WHEN _got LIKE 'trigger %' THEN EXISTS (SELECT 1 FROM pg_trigger t
                                                          WHERE t.tgrelid = 'public.join_requests'::regclass
                                                            AND t.tgname = substr(_got, 9))
                 ELSE to_regprocedure(_got) IS NOT NULL
               END;
    IF _exists THEN
      _found := _found || _got;
    END IF;
  END LOOP;
  -- A second run is the ledger's to stop; a hand replay over a database that has it stops here, changing nothing.
  IF cardinality(_found) = cardinality(_objects) THEN
    RAISE EXCEPTION '20261207110000: already applied (the ask record, its functions and its triggers exist); nothing changed';
  END IF;
  IF cardinality(_found) > 0 THEN
    RAISE EXCEPTION '20261207110000: half applied: % exist without the rest (an apply outside one transaction that stopped part way); nothing changed. Drop them by hand in the order of docs/rollbacks/20261207110000_join_request_asks_per_player.down.sql and run this file again as one transaction.',
      array_to_string(_found, ', ');
  END IF;
  IF to_regclass('public.game_removals') IS NULL THEN
    RAISE EXCEPTION '20261207110000: public.game_removals does not exist (20261202100000). A person needs to look first; nothing changed';
  END IF;
  SELECT format_type(a.atttypid, a.atttypmod) INTO _got FROM pg_attribute a
   WHERE a.attrelid = to_regclass('public.game_payment_settings') AND a.attname = 'requires_approval' AND NOT a.attisdropped;
  IF _got IS DISTINCT FROM 'boolean' THEN
    RAISE EXCEPTION '20261207110000: public.game_payment_settings.requires_approval is not a boolean (%). A person needs to look first; nothing changed',
      coalesce(_got, 'missing');
  END IF;
  FOR i IN 1 .. array_length(_want, 1) LOOP
    SELECT md5(pg_get_functiondef(p.oid)) INTO _got FROM pg_proc p WHERE p.oid = to_regprocedure(_want[i][1]);
    IF _got IS DISTINCT FROM _want[i][2] THEN
      RAISE EXCEPTION '20261207110000: % is not the definition this migration was written against (md5 %, expected %). A later change needs a person to look first.',
        _want[i][1], coalesce(_got, 'missing'), _want[i][2];
    END IF;
  END LOOP;
  SELECT string_agg(t.tgname || '=' || md5(pg_get_triggerdef(t.oid)) || '/' || t.tgenabled::text, ', ' ORDER BY t.tgname)
    INTO _got FROM pg_trigger t
   WHERE t.tgrelid = 'public.join_requests'::regclass
     AND t.tgname IN ('trg_enforce_join_request_resubmit_rules', 'zz_join_request_starts_at_attempt_one');
  IF _got IS DISTINCT FROM 'trg_enforce_join_request_resubmit_rules=67391efe1b24c69bee15fe4723c8da21/O, '
                           'zz_join_request_starts_at_attempt_one=bad98d65428769178c0364257842c9a1/O' THEN
    RAISE EXCEPTION '20261207110000: the row cap or the attempt-one trigger on public.join_requests is missing, changed or disabled (%). A later change needs a person to look first.',
      coalesce(_got, 'missing');
  END IF;
  -- The invitation's insert is exempt only because it runs as its owner.
  SELECT p.proowner::regrole::text || '/' || p.prosecdef::text INTO _got FROM pg_proc p
   WHERE p.oid = to_regprocedure('public.game_respond_invite(uuid,boolean)');
  IF _got IS DISTINCT FROM 'postgres/true' THEN
    RAISE EXCEPTION '20261207110000: public.game_respond_invite(uuid,boolean) is not SECURITY DEFINER owned by postgres (%). An accepted invitation would be counted; a person needs to look first.',
      coalesce(_got, 'missing');
  END IF;
  IF to_regprocedure('public.is_moderator(uuid)') IS NULL THEN
    RAISE EXCEPTION '20261207110000: public.is_moderator(uuid) does not exist. A person needs to look first; nothing changed';
  END IF;
  IF to_regprocedure('private_sec.blocks_exist_between(uuid,uuid)') IS NULL THEN
    RAISE EXCEPTION '20261207110000: private_sec.blocks_exist_between(uuid,uuid) does not exist. A person needs to look first; nothing changed';
  END IF;
  -- BEFORE INSERT row triggers fire in name order (byte order); one named after the new one could change the count.
  SELECT string_agg(t.tgname, ', ' ORDER BY t.tgname) INTO _got FROM pg_trigger t
   WHERE t.tgrelid = 'public.join_requests'::regclass AND NOT t.tgisinternal
     AND (t.tgtype & 7) = 7  -- row, before, insert
     AND t.tgname::text COLLATE "C" > 'zzz_join_request_attempt_from_asks';
  IF _got IS NOT NULL THEN
    RAISE EXCEPTION '20261207110000: a BEFORE INSERT row trigger on public.join_requests fires after zzz_join_request_attempt_from_asks (%) and could change the count again. A later change needs a person to look first.',
      _got;
  END IF;
  IF NOT (SELECT c.relrowsecurity FROM pg_class c WHERE c.oid = 'public.join_requests'::regclass) THEN
    RAISE EXCEPTION '20261207110000: row level security is off on public.join_requests. A person needs to look first.';
  END IF;
  -- The four write rules on main: the player's insert, resend and delete, and the host's review.
  SELECT md5(string_agg(p.policyname || ':' || p.cmd || ':' || array_to_string(p.roles, ',') || ':'
                        || coalesce(p.qual, '') || ':' || coalesce(p.with_check, ''), E'\n' ORDER BY p.policyname))
    INTO _got FROM pg_policies p
   WHERE p.schemaname = 'public' AND p.tablename = 'join_requests' AND p.cmd <> 'SELECT';
  IF _got IS DISTINCT FROM '8e7631d0756ca7a7573268e3603cce12' THEN
    RAISE EXCEPTION '20261207110000: the write rules on public.join_requests are not the ones this migration was written against (md5 %, expected 8e7631d0756ca7a7573268e3603cce12). A later change needs a person to look first.',
      coalesce(_got, 'missing');
  END IF;
END
$guard$;

-- The request first, then everything else (LOCKS): no request is written between the backfill and the triggers.
SET lock_timeout = '5s';
LOCK TABLE public.join_requests IN SHARE ROW EXCLUSIVE MODE;

-- ============================================================ the record (WHAT 1)
CREATE TABLE private_sec.join_request_asks (
  game_id text NOT NULL REFERENCES public.hosted_games(id) ON DELETE CASCADE,
  player_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  asks integer NOT NULL DEFAULT 0 CHECK (asks >= 0),
  last_ask_at timestamptz,
  last_declined_at timestamptz,
  PRIMARY KEY (game_id, player_id)
);
CREATE INDEX join_request_asks_player_id_idx ON private_sec.join_request_asks (player_id);
ALTER TABLE private_sec.join_request_asks ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE private_sec.join_request_asks FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON TABLE private_sec.join_request_asks IS
  'A player''s asks to join a game (their own request sent, or sent again), kept per game and player so deleting the request does not reset them: three at most, 15 minutes apart, and 15 minutes after the host''s last decline. Reset by an approval or by the host (host_allow_ask_again). No API role reads or writes it (20261207110000).';

-- ============================================================ which asks count (WHAT 2)
CREATE FUNCTION private_sec.join_request_ask_counted(p_game_id text, p_player_id uuid, p_key text)
RETURNS boolean
LANGUAGE sql
STABLE
SET search_path TO ''
AS $$
  -- The signed-in player's own ask, while no removal record stands for them (that record governs a removed player),
  -- and not a parent-only ask on an open game (the host never sees it: hostAnswersRequest in the app).
  SELECT auth.uid() IS NOT NULL AND auth.uid() = p_player_id
     AND NOT EXISTS (SELECT 1 FROM public.game_removals rm WHERE rm.game_id = p_game_id AND rm.user_id = p_player_id)
     AND NOT (coalesce(p_key, '') LIKE 'guardian-only:%'
              AND EXISTS (SELECT 1 FROM public.game_payment_settings s
                           WHERE s.game_id = p_game_id AND s.requires_approval = false))
$$;
REVOKE ALL ON FUNCTION private_sec.join_request_ask_counted(text, uuid, text) FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON FUNCTION private_sec.join_request_ask_counted(text, uuid, text) IS
  'Whether a join request write is an ask the per-player record counts: the signed-in player''s own, no removal record, not a parent-only ask on an open game (20261207110000).';

-- ============================================================ counting (WHAT 3)
-- Runs AFTER the request's own write, so the request row is held first and the record second.
CREATE FUNCTION private_sec.join_request_asks_count()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  -- enforce_join_request_resubmit_rules' numbers, so the app's sentences and pre-checks still match.
  _cooldown constant interval := interval '15 minutes';
  _cap constant int := 3;
  _rec record;
  _asks int;
BEGIN
  IF NOT private_sec.join_request_ask_counted(NEW.game_id, NEW.player_id, NEW.idempotency_key) THEN
    RETURN NULL;
  END IF;
  INSERT INTO private_sec.join_request_asks AS a (game_id, player_id)
  VALUES (NEW.game_id, NEW.player_id)
  ON CONFLICT (game_id, player_id) DO NOTHING;
  SELECT a.asks, a.last_ask_at, a.last_declined_at INTO _rec
    FROM private_sec.join_request_asks a
   WHERE a.game_id = NEW.game_id AND a.player_id = NEW.player_id
     FOR UPDATE;
  IF TG_OP = 'INSERT' THEN
    _asks := _rec.asks;
  ELSE
    -- A resend: the row's own count may be ahead of the record (asks made before 20261207110000, or a record the host
    -- reset while the row kept its count).
    _asks := GREATEST(_rec.asks, COALESCE(OLD.attempt_count, 1));
  END IF;
  IF _asks >= _cap THEN
    RAISE EXCEPTION 'You have reached the maximum of % resubmit attempts for this game.', _cap
      USING ERRCODE = 'P0001';
  END IF;
  -- A new request waits 15 minutes from the previous ask and from the host's last decline. A resend is held to the
  -- request row's own cooldown (15 minutes from the decline), so it is not checked again here.
  IF TG_OP = 'INSERT' AND GREATEST(_rec.last_ask_at, _rec.last_declined_at) + _cooldown > now() THEN
    RAISE EXCEPTION 'Please wait % seconds before resubmitting this request.',
      GREATEST(1, CEIL(EXTRACT(EPOCH FROM ((GREATEST(_rec.last_ask_at, _rec.last_declined_at) + _cooldown) - now())))::int)
      USING ERRCODE = 'P0001';
  END IF;
  UPDATE private_sec.join_request_asks a
     SET asks = _asks + 1, last_ask_at = now()
   WHERE a.game_id = NEW.game_id AND a.player_id = NEW.player_id;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION private_sec.join_request_asks_count() FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON FUNCTION private_sec.join_request_asks_count() IS
  'Counts the player''s own ask (a new request, or a declined one sent again) on private_sec.join_request_asks: refuses a fourth, and a new request within 15 minutes of the previous ask or the host''s decline, in the request row''s own sentences (20261207110000).';

-- ============================================================ the host's answer (WHAT 4)
CREATE FUNCTION private_sec.join_request_asks_answered()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
BEGIN
  IF NEW.status = 'approved' THEN
    -- An approval (the host's, or an accepted invitation) starts the count over.
    DELETE FROM private_sec.join_request_asks a
     WHERE a.game_id = NEW.game_id AND a.player_id = NEW.player_id;
  ELSIF NEW.status = 'rejected' THEN
    -- The decline outlives the row: a new request after deleting it waits 15 minutes from here. A request whose account
    -- is gone (possible only without 20261206100000's key) is declined as before, with nothing recorded, as
    -- host_remove_player does for the removal record.
    BEGIN
      INSERT INTO private_sec.join_request_asks AS a (game_id, player_id, last_declined_at)
      VALUES (NEW.game_id, NEW.player_id, now())
      ON CONFLICT (game_id, player_id) DO UPDATE SET last_declined_at = EXCLUDED.last_declined_at;
    EXCEPTION WHEN foreign_key_violation THEN
      NULL;
    END;
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION private_sec.join_request_asks_answered() FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON FUNCTION private_sec.join_request_asks_answered() IS
  'A request declined stamps last_declined_at on private_sec.join_request_asks; a request approved deletes the record, so the count starts over (20261207110000).';

-- ============================================================ the count on the new request (WHAT 5)
CREATE FUNCTION private_sec.join_request_attempt_from_asks()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  _asks int;
BEGIN
  -- Fires after zz_join_request_starts_at_attempt_one (20261206110000's join_request_starts_at_attempt_one, which set
  -- 1). Read without a lock: the AFTER trigger locks the record and decides.
  IF private_sec.join_request_ask_counted(NEW.game_id, NEW.player_id, NEW.idempotency_key) THEN
    SELECT a.asks INTO _asks FROM private_sec.join_request_asks a
     WHERE a.game_id = NEW.game_id AND a.player_id = NEW.player_id;
    IF COALESCE(_asks, 0) + 1 <= 3 THEN
      NEW.attempt_count := COALESCE(_asks, 0) + 1;
    END IF;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION private_sec.join_request_attempt_from_asks() FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON FUNCTION private_sec.join_request_attempt_from_asks() IS
  'A player''s own new join request shows their ask number for the game (asks so far + 1), so the app reads a re-ask after Cancel as a resubmission and the cap from the row (20261207110000).';

-- ============================================================ let them ask again (WHAT 6)
CREATE FUNCTION public.host_allow_ask_again(p_game_id text, p_player_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  _me uuid := auth.uid();
  _host uuid;
  _jr record;
  _row int := 0;
  _rec int := 0;
BEGIN
  IF _me IS NULL THEN
    RAISE EXCEPTION 'AUTH_REQUIRED' USING ERRCODE = '42501';
  END IF;
  SELECT g.host_id INTO _host FROM public.hosted_games g WHERE g.id = p_game_id;
  IF _host IS NULL OR NOT (_me = _host OR COALESCE(public.is_moderator(_me), false)) THEN
    RAISE EXCEPTION 'NOT_GAME_HOST' USING ERRCODE = '42501';
  END IF;
  -- The request, then the record: the order every ask, decline and approval takes them in.
  SELECT jr.id, jr.status INTO _jr FROM public.join_requests jr
   WHERE jr.game_id = p_game_id AND jr.player_id = p_player_id
     FOR UPDATE;
  -- A removed player is limited on the removal record (20261204100000); their way back is the invitation.
  IF EXISTS (SELECT 1 FROM public.game_removals rm WHERE rm.game_id = p_game_id AND rm.user_id = p_player_id) THEN
    RETURN jsonb_build_object('ok', false, 'reset', false);
  END IF;
  IF _jr.id IS NOT NULL AND _jr.status IN ('pending', 'rejected') THEN
    -- The budget of a new request: this request is ask 1, and a declined one may be sent again at once. Status
    -- unchanged. (A pending one keeps waiting for the host; its later decline then leaves two resends, not none.)
    UPDATE public.join_requests jr
       SET attempt_count = 1, last_rejected_at = NULL
     WHERE jr.id = _jr.id AND (jr.attempt_count IS DISTINCT FROM 1 OR jr.last_rejected_at IS NOT NULL);
    GET DIAGNOSTICS _row = ROW_COUNT;
  END IF;
  DELETE FROM private_sec.join_request_asks a WHERE a.game_id = p_game_id AND a.player_id = p_player_id;
  GET DIAGNOSTICS _rec = ROW_COUNT;
  RETURN jsonb_build_object('ok', true, 'reset', (_row + _rec) > 0);
END $$;
REVOKE ALL ON FUNCTION public.host_allow_ask_again(text, uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.host_allow_ask_again(text, uuid) TO authenticated;
COMMENT ON FUNCTION public.host_allow_ask_again(text, uuid) IS
  'The game''s host (or a moderator) lets a player ask again: deletes their ask record for the game and gives a declined request the budget of a new one (attempt 1, no cooldown). Not for a removed player (answers ok false). Owner decision 2026-12-06 (20261207110000).';

-- ============================================================ the players at the cap with no request (WHAT 7)
CREATE FUNCTION public.host_ask_limited_players(p_game_id text)
RETURNS TABLE (player_id uuid, asks integer, last_ask_at timestamptz)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  _me uuid := auth.uid();
  _host uuid;
BEGIN
  IF _me IS NULL THEN
    RAISE EXCEPTION 'AUTH_REQUIRED' USING ERRCODE = '42501';
  END IF;
  SELECT g.host_id INTO _host FROM public.hosted_games g WHERE g.id = p_game_id;
  IF _host IS NULL OR NOT (_me = _host OR COALESCE(public.is_moderator(_me), false)) THEN
    RAISE EXCEPTION 'NOT_GAME_HOST' USING ERRCODE = '42501';
  END IF;
  -- At the cap with no request the host can see (a request row shows on the list, with its own button), not removed
  -- (the removal record governs), and no block either way between the host and the player.
  RETURN QUERY
  SELECT a.player_id, a.asks, a.last_ask_at
    FROM private_sec.join_request_asks a
   WHERE a.game_id = p_game_id
     AND a.asks >= 3
     AND NOT EXISTS (SELECT 1 FROM public.join_requests jr WHERE jr.game_id = a.game_id AND jr.player_id = a.player_id)
     AND NOT EXISTS (SELECT 1 FROM public.game_removals rm WHERE rm.game_id = a.game_id AND rm.user_id = a.player_id)
     AND NOT private_sec.blocks_exist_between(_host, a.player_id)
   ORDER BY a.last_ask_at DESC NULLS LAST, a.player_id;
END $$;
REVOKE ALL ON FUNCTION public.host_ask_limited_players(text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.host_ask_limited_players(text) TO authenticated;
COMMENT ON FUNCTION public.host_ask_limited_players(text) IS
  'The game''s host (or a moderator) finds the players at the cap of 3 asks with no request on the game (a player who cancelled their third ask), not removed and with no block either way with the host, so they can let them ask again (host_allow_ask_again). Owner decision 2026-12-06 (20261207110000).';

-- ============================================================ backfill (WHAT 8)
INSERT INTO private_sec.join_request_asks (game_id, player_id, asks, last_ask_at, last_declined_at)
SELECT jr.game_id, jr.player_id, LEAST(GREATEST(COALESCE(jr.attempt_count, 1), 1), 3), NULL,
       CASE WHEN jr.status = 'rejected' THEN jr.last_rejected_at END
  FROM public.join_requests jr
 WHERE jr.status IN ('pending', 'rejected')
   AND NOT EXISTS (SELECT 1 FROM public.game_removals rm WHERE rm.game_id = jr.game_id AND rm.user_id = jr.player_id)
   AND NOT (coalesce(jr.idempotency_key, '') LIKE 'guardian-only:%'
            AND EXISTS (SELECT 1 FROM public.game_payment_settings s
                         WHERE s.game_id = jr.game_id AND s.requires_approval = false));

-- ============================================================ the triggers
CREATE TRIGGER zzz_join_request_attempt_from_asks
  BEFORE INSERT ON public.join_requests
  FOR EACH ROW
  WHEN (CURRENT_USER = ANY (ARRAY['anon'::name, 'authenticated'::name]))
  EXECUTE FUNCTION private_sec.join_request_attempt_from_asks();

CREATE TRIGGER trg_join_request_asks_insert
  AFTER INSERT ON public.join_requests
  FOR EACH ROW
  WHEN (CURRENT_USER = ANY (ARRAY['anon'::name, 'authenticated'::name]))
  EXECUTE FUNCTION private_sec.join_request_asks_count();

CREATE TRIGGER trg_join_request_asks_resend
  AFTER UPDATE OF status ON public.join_requests
  FOR EACH ROW
  WHEN (OLD.status = 'rejected' AND NEW.status = 'pending'
        AND CURRENT_USER = ANY (ARRAY['anon'::name, 'authenticated'::name]))
  EXECUTE FUNCTION private_sec.join_request_asks_count();

CREATE TRIGGER trg_join_request_asks_declined
  AFTER UPDATE OF status ON public.join_requests
  FOR EACH ROW
  WHEN (OLD.status IS DISTINCT FROM 'rejected' AND NEW.status = 'rejected')
  EXECUTE FUNCTION private_sec.join_request_asks_answered();

CREATE TRIGGER trg_join_request_asks_approved
  AFTER UPDATE OF status ON public.join_requests
  FOR EACH ROW
  WHEN (OLD.status IS DISTINCT FROM 'approved' AND NEW.status = 'approved')
  EXECUTE FUNCTION private_sec.join_request_asks_answered();
RESET lock_timeout;
