-- A deleted account's join requests are deleted with it. Register item "Deleted accounts" (docs/product/open-items.md):
-- "Should a deleted account's join requests stop counting against a place? Default: yes, delete them in the account
-- purge, because the host may not see that player to remove them." This file builds that default; the owner decides
-- whether to apply it.
--
-- WHY. public.join_requests.player_id has no foreign key to auth.users. The rows that tie an account to a game all go with
-- the account (game_participants.user_id, game_invites.invitee_id, game_removals.user_id, payment_submissions.player_id:
-- ON DELETE CASCADE), but its requests do not, and the account purge (src/lib/account-purge.server.ts: scrub, remove
-- media, then delete the auth user) never deletes them. So they stay behind under an id that no longer exists:
--   - on a paid game an approved request holds a place: game_respond_invite (20261204110000) counts every approved request
--     with no roster row, and a deleted account never gets one, so the place stays taken until the host clears it
--     (20261204110000:67-71);
--   - the host still sees it among the game's requests ("Hosts see join requests for their games"), with no profile
--     behind it, so they may not know whom to remove;
--   - it keeps the player's own words (message) after the account is gone.
--
-- WHAT. No function, policy, grant or trigger is replaced, added or dropped.
-- 1. A foreign key on the request's player: join_requests_player_id_fkey, FOREIGN KEY (player_id) REFERENCES
--    auth.users(id) ON DELETE CASCADE. Deleting an account, by any path (the purge's auth.admin.deleteUser, the
--    Supabase dashboard, SQL), deletes its requests in the same transaction, pending, approved and declined alike. A
--    request can no longer be written for an id with no account: the API's insert rule already requires player_id =
--    auth.uid(); now the service role and SECURITY DEFINER code are held to it too (23503).
-- 2. The requests already left behind by deleted accounts (a player_id with no auth.users row) are deleted, before the
--    key is validated, and counted in a NOTICE (by status; the approved ones that held a place on an upcoming paid game;
--    invitations that pointed at them; record it for the release). The same text is put in the transaction-local setting
--    ballacity.m20261206100000_cleanup (gone at the commit), so 985 checks the counts. They are deleted, not kept
--    anywhere: they are a deleted account's data. Guarded:
--    the file refuses, changing nothing, if more than 200 rows would go, or more than 20 that are over half of all
--    requests (auth.users looks incomplete, for example a partial restore), so a person looks first.
-- What a deletion of a request does, here and at every later account deletion:
--   - the two AFTER DELETE triggers run: join_requests_late_cancel (track_late_game_cancel) and
--     join_requests_settle_refund (settle_on_player_leave). Both act only when the signed-in user is the player or their
--     guardian (is_self_or_guardian); an account deletion runs with no signed-in user (GoTrue's admin API, the service
--     role, this migration), so no late cancellation is recorded, the host is not told the player left late, and no
--     payment is settled. The guard pins these three functions and that no other DELETE trigger or rule exists, because
--     a refusal there would now stop every account deletion;
--   - game_invites.join_request_id is ON DELETE SET NULL: an invitation that pointed at the request keeps its status
--     and loses the link. The invitee's own invitations are deleted with the account anyway (invitee_id CASCADE). That
--     UPDATE of game_invites now also runs inside every account deletion (another invitee's invitation can point at
--     the account's request), so the guard also pins that this is the only key pointing at a request, as it is, and
--     that nothing on game_invites fires on an UPDATE (no trigger, no rule): a later one there is reviewed for running
--     with no signed-in user first;
--   - guardian approvals are columns of the request (guardian_approved_at, guardian_approved_by) and go with it. A
--     deleted guardian's approvals on a child's requests are still cleared by guardian_approved_by ON DELETE SET NULL
--     and trg_join_request_approver_gone, unchanged.
-- What stays, and why (this file touches none of it):
--   - late_cancellations: the reliability record, kept with the user id (docs/data-retention.md); hosts' records;
--   - payments: no payment row points at a request (payment_submissions and paypal_orders key on the game and the
--     player), so none is deleted here. They already go with the account by their own keys (player_id CASCADE, and
--     payment_verification_events with their submission), unchanged;
--   - notifications in the host's and the guardian's inboxes about the request: their own records. The purge already
--     deletes the account's own inbox;
--   - safety and audit records (user_reports, user_blocks, admin_audit_log): none points at a request; each keeps its
--     own key to auth.users, unchanged;
--   - requests to a deleted host's games: they are other players' requests (join_requests.host_id and
--     hosted_games.host_id have no foreign key; the games stay), so they stay;
--   - game_removals: already deleted with the account (CASCADE, unchanged).
-- supabase/tests/985_deleted_account_join_requests.test.sql covers it: it runs this file itself on a copy with stale
-- rows (inside its transaction) and pins the key and the guarded definitions.
--
-- PREREQUISITE (enforced). The guard below stops, changing nothing, unless: the key is not there yet and no other
-- foreign key is on player_id; player_id is uuid NOT NULL and auth.users has a primary key on id; the DELETE triggers on
-- public.join_requests are exactly the two above, as they are (md5), enabled, with no rule on the table;
-- track_late_game_cancel(), settle_on_player_leave() and is_self_or_guardian(uuid) have the definitions recorded here;
-- the only key pointing at public.join_requests is game_invites_join_request_id_fkey (join_request_id, ON DELETE SET
-- NULL), and public.game_invites has no trigger that fires on UPDATE and no rule. A later change to any of them needs a
-- person to look first. It pins nothing 20261204100000 or 20261204110000 own, so it
-- applies on either state of them.
--
-- LOCKS. LOCK TABLE takes SHARE ROW EXCLUSIVE on public.join_requests, then ADD CONSTRAINT ... NOT VALID takes SHARE
-- ROW EXCLUSIVE on public.join_requests and auth.users, both held to the commit. While they are held, writes to
-- join_requests (a request sent, decided or withdrawn) and to auth.users (a sign-up, a sign-in's last_sign_in_at, an
-- account deletion) wait; reads do not. The clean-up and the validation run under those locks, so no account can be
-- deleted between the count and the check. On a table this size that is milliseconds. lock_timeout is 5 s around the
-- locks, so a busy table makes the apply fail instead of queueing sign-ins behind it. Apply as one transaction
-- (Lovable's tool; by hand, psql -X -v ON_ERROR_STOP=1 --single-transaction): a failed apply leaves nothing behind and
-- can be run again.
-- It can deadlock with an account deletion running at that moment. A deletion takes auth.users first and join_requests
-- after, already today: guardian_approved_by's ON DELETE SET NULL updates join_requests at the end of every delete
-- from auth.users (ROW EXCLUSIVE). The apply takes join_requests first and auth.users after (the order ALTER TABLE ...
-- ADD CONSTRAINT takes them in; locking auth.users first needs UPDATE, DELETE or TRUNCATE on it, MAINTAIN on 17, which
-- the migration role is not known to have on Supabase, so this file does not try). A deletion that has deleted its
-- auth.users row but not yet reached join_requests when the apply locks join_requests deadlocks with it, and Postgres
-- ends one of the two (40P01, deadlock detected) after deadlock_timeout. Reproduced locally, with the apply held 1.5 s
-- after its LOCK and a deletion started 0.5 s in: 2 of 2 runs ended the deletion and the apply committed. If it ends the
-- apply, nothing changed and it can be run again. If it ends the deletion, the purge has already scrubbed the profile
-- and removed the media (its steps 1 and 2) and reports the error; the account stays, with its requests (the purge
-- deletes them only once the account is gone), and the deletion can be asked for again. So apply in a quiet window,
-- and if a member's deletion failed with a database error in that minute, ask them to try again. A request write takes
-- nothing on auth.users that conflicts (the guardian_approved_by check takes ROW SHARE), so it only waits.
-- When it runs afterwards: inserting a request checks the account (FOR KEY SHARE on its auth.users row), which waits only
-- for that account's own deletion, and then fails with 23503; sign-ins and profile updates do not conflict with it.
-- Updates do not change player_id, so they are not checked again. An account deletion now also locks and deletes the
-- account's requests; join_requests_player_idem_key (player_id, idempotency_key) serves the lookup. A host's removal of
-- that player at the same moment can deadlock with the deletion (as it already can on the roster, invitation and
-- removal rows); Postgres ends one: the app repeats a removal once, and a refused deletion can be asked for again.
--
-- WHAT IT DOES NOT DO:
--   - no notice: a place freed by a deleted account's approved request tells nobody (as when a player withdraws one;
--     the roster place a deleted account held still tells the waitlist, as before);
--   - requests and games of a deleted host stay (above); whether a deleted host's games should close is another item;
--   - hosts' and guardians' notices that name the deleted player keep the name as it was written;
--   - a player's payment_submissions, with their payment_verification_events, are deleted with the account by their
--     foreign keys (unchanged), while src/lib/retention.ts tells members that submissions and verification events are
--     retained; that wording and those keys are the owner's to decide, not changed here. The same holds for reports and
--     blocks about the account (user_reports.reported_id and user_blocks.blocked_id are ON DELETE CASCADE, while the
--     purge's comment and retention.ts say reports about the account are retained).
--
-- Release order: the app change (purgeUserAccount also deletes the account's requests by player, once the auth user is
-- deleted, so a purge on a database without this file already leaves none, and a failed purge leaves a live account
-- its requests) can ship before or after; this file needs nothing from it. Before applying, record this read-only count
-- in production (it is what the clean-up will delete; above 200 the guard refuses):
--     SELECT count(*), count(*) FILTER (WHERE jr.status = 'approved') FROM public.join_requests jr
--      WHERE NOT EXISTS (SELECT 1 FROM auth.users u WHERE u.id = jr.player_id);
-- and that the guard's md5s match (Postgres 17 text may differ, in which case the guard refuses and a person looks first):
--     SELECT md5(pg_get_functiondef('public.track_late_game_cancel()'::regprocedure)),
--            md5(pg_get_functiondef('public.settle_on_player_leave()'::regprocedure)),
--            md5(pg_get_functiondef('public.is_self_or_guardian(uuid)'::regprocedure));
--
-- REVIEW NOTES (low, each handled here): (1) the purge first deleted the requests in its step 1, so a refused or failed
-- auth delete left a live account without its places, asks and the host's decisions; it now deletes them after the
-- auth user (src/lib/account-purge.test.ts). (2) The cascade also UPDATEs game_invites, which nothing pinned; the guard
-- and 985 now do (above). (3) An earlier version of this header said the apply could not deadlock with an account
-- deletion; it can (LOCKS). (4) 985 did not check the guard's column-type and primary-key prerequisites or the counts
-- the clean-up reports; it does now, through ballacity.m20261206100000_cleanup. Not tested, because nothing observable
-- changes: the row-count check after the DELETE (under the held locks the count is the deleted set) and the explicit
-- LOCK TABLE (ADD CONSTRAINT takes the same locks in the same order); nor that the NOTICE prints that setting's text
-- (one variable feeds both).
--
-- Rollback: docs/rollbacks/20261206100000_deleted_account_join_requests.down.sql (guarded; drops the key). The requests
-- this deleted, and those deleted with accounts while it was applied, cannot be put back.

DO $guard$
DECLARE
  _want CONSTANT text[][] := ARRAY[
    -- not replaced. The DELETE triggers' functions: no-ops without a signed-in player or guardian.
    ['public.track_late_game_cancel()',  '0e7f7a9bef1c8d8b388ed03c9ac2115e'],
    ['public.settle_on_player_leave()',  '74bfafadad54bf6f202532e9a571ce8f'],
    -- not replaced. Their test for a signed-in player or guardian.
    ['public.is_self_or_guardian(uuid)', 'ecdd18a961329a770da7f70c13658081']];
  _got text;
BEGIN
  -- A second run is the ledger's to stop; a hand replay over a database that has it stops here, changing nothing.
  IF EXISTS (SELECT 1 FROM pg_constraint c
              WHERE c.conrelid = 'public.join_requests'::regclass AND c.conname = 'join_requests_player_id_fkey') THEN
    RAISE EXCEPTION '20261206100000: already applied (public.join_requests has join_requests_player_id_fkey); nothing changed';
  END IF;
  SELECT string_agg(c.conname || ': ' || pg_get_constraintdef(c.oid), '; ' ORDER BY c.conname) INTO _got
    FROM pg_constraint c
   WHERE c.conrelid = 'public.join_requests'::regclass AND c.contype = 'f'
     AND (SELECT a.attnum FROM pg_attribute a WHERE a.attrelid = c.conrelid AND a.attname = 'player_id') = ANY (c.conkey);
  IF _got IS NOT NULL THEN
    RAISE EXCEPTION '20261206100000: public.join_requests.player_id already has a foreign key (%). A later change needs a person to look first.', _got;
  END IF;
  SELECT format_type(a.atttypid, a.atttypmod) || '/' || a.attnotnull::text INTO _got FROM pg_attribute a
   WHERE a.attrelid = 'public.join_requests'::regclass AND a.attname = 'player_id' AND NOT a.attisdropped;
  IF _got IS DISTINCT FROM 'uuid/true' THEN
    RAISE EXCEPTION '20261206100000: public.join_requests.player_id is not uuid NOT NULL (%). A later change needs a person to look first.', coalesce(_got, 'missing');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint c
                  WHERE c.conrelid = 'auth.users'::regclass AND c.contype = 'p'
                    AND pg_get_constraintdef(c.oid) = 'PRIMARY KEY (id)') THEN
    RAISE EXCEPTION '20261206100000: auth.users has no primary key on id; a person needs to look first';
  END IF;
  -- Every DELETE trigger on the table now runs inside each account deletion: exactly these two, as they are, enabled.
  SELECT string_agg(t.tgname || '=' || md5(pg_get_triggerdef(t.oid)) || '/' || t.tgenabled::text, ', ' ORDER BY t.tgname)
    INTO _got FROM pg_trigger t
   WHERE t.tgrelid = 'public.join_requests'::regclass AND NOT t.tgisinternal AND (t.tgtype & 8) = 8;
  IF _got IS DISTINCT FROM 'join_requests_late_cancel=e82ff50c49abf5a15afd6b921f86d806/O, '
                           'join_requests_settle_refund=e165f08565961127adcd2d241fefacfe/O' THEN
    RAISE EXCEPTION '20261206100000: the DELETE triggers on public.join_requests are not the two this migration was written against (%). Each would run inside every account deletion; a person needs to look first.',
      coalesce(_got, 'none');
  END IF;
  IF EXISTS (SELECT 1 FROM pg_rewrite r WHERE r.ev_class = 'public.join_requests'::regclass) THEN
    RAISE EXCEPTION '20261206100000: public.join_requests has a rule; a person needs to look first';
  END IF;
  -- Deleting a request updates the invitations that point at it, so that UPDATE runs inside every account deletion
  -- too: the one key that points at a request, as it is (set null), and nothing on game_invites that an UPDATE fires.
  SELECT string_agg(n.nspname || '.' || r.relname || '.' || c.conname || '(' ||
                    (SELECT string_agg(a.attname, ',' ORDER BY k.i) FROM unnest(c.conkey) WITH ORDINALITY k(n, i)
                       JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.n) || ')/' || c.confdeltype::text,
                    ', ' ORDER BY n.nspname, r.relname, c.conname)
    INTO _got
    FROM pg_constraint c JOIN pg_class r ON r.oid = c.conrelid JOIN pg_namespace n ON n.oid = r.relnamespace
   WHERE c.confrelid = 'public.join_requests'::regclass AND c.contype = 'f';
  IF _got IS DISTINCT FROM 'public.game_invites.game_invites_join_request_id_fkey(join_request_id)/n' THEN
    RAISE EXCEPTION '20261206100000: the keys pointing at public.join_requests are not the one this migration was written against (%). Each would act inside every account deletion; a person needs to look first.',
      coalesce(_got, 'none');
  END IF;
  SELECT string_agg(t.tgname, ', ' ORDER BY t.tgname) INTO _got FROM pg_trigger t
   WHERE t.tgrelid = 'public.game_invites'::regclass AND NOT t.tgisinternal AND (t.tgtype & 16) = 16;
  IF _got IS NOT NULL THEN
    RAISE EXCEPTION '20261206100000: public.game_invites has UPDATE triggers (%). Each would run inside every account deletion that unlinks an invitation; a person needs to look first.', _got;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_rewrite r WHERE r.ev_class = 'public.game_invites'::regclass) THEN
    RAISE EXCEPTION '20261206100000: public.game_invites has a rule; a person needs to look first';
  END IF;
  FOR i IN 1 .. array_length(_want, 1) LOOP
    SELECT md5(pg_get_functiondef(p.oid)) INTO _got FROM pg_proc p WHERE p.oid = to_regprocedure(_want[i][1]);
    IF _got IS DISTINCT FROM _want[i][2] THEN
      RAISE EXCEPTION '20261206100000: % is not the definition this migration was written against (md5 %, expected %). A later change needs a person to look first.',
        _want[i][1], coalesce(_got, 'missing'), _want[i][2];
    END IF;
  END LOOP;
END
$guard$;

-- ============================================================ the key, and the rows deleted accounts left behind
-- join_requests first, then auth.users (taken by the key): neither an account deletion nor a request write takes both.
SET lock_timeout = '5s';
LOCK TABLE public.join_requests IN SHARE ROW EXCLUSIVE MODE;
ALTER TABLE public.join_requests
  ADD CONSTRAINT join_requests_player_id_fkey
  FOREIGN KEY (player_id) REFERENCES auth.users (id) ON DELETE CASCADE NOT VALID;

-- From here no account can be deleted and no request written until the commit, so the count is the set deleted.
DO $cleanup$
DECLARE
  _total int;
  _stale int;
  _pending int;
  _approved int;
  _declined int;
  _held int;
  _links int;
  _deleted int;
  _msg text;
BEGIN
  SELECT count(*) INTO _total FROM public.join_requests;
  SELECT count(*), count(*) FILTER (WHERE jr.status = 'pending'), count(*) FILTER (WHERE jr.status = 'approved'),
         count(*) FILTER (WHERE jr.status = 'rejected')
    INTO _stale, _pending, _approved, _declined
    FROM public.join_requests jr
   WHERE NOT EXISTS (SELECT 1 FROM auth.users u WHERE u.id = jr.player_id);
  IF _stale > 200 OR (_stale > 20 AND _stale * 2 > _total) THEN
    RAISE EXCEPTION '20261206100000: % of % join requests belong to no account (more than 200, or more than half). auth.users may be incomplete; nothing changed, a person needs to look first.',
      _stale, _total;
  END IF;
  -- The places they held: approved, no roster row, on an upcoming game that is not cancelled and is paid by the join
  -- gate's fee rule (the payee's newest settings row, else the game's price), as 20261204110000 counts them.
  SELECT count(*) INTO _held
    FROM public.join_requests jr
    JOIN public.hosted_games g ON g.id = jr.game_id
   WHERE jr.status = 'approved' AND g.date > now() AND g.cancelled_at IS NULL
     AND NOT EXISTS (SELECT 1 FROM auth.users u WHERE u.id = jr.player_id)
     AND NOT EXISTS (SELECT 1 FROM public.game_participants p WHERE p.game_id = jr.game_id AND p.user_id = jr.player_id)
     AND COALESCE((SELECT s.entry_fee FROM public.game_payment_settings s
                    WHERE s.game_id = g.id AND s.host_id = private_sec.game_payee(s.game_id)
                    ORDER BY s.created_at DESC LIMIT 1), g.price, 0) > 0;
  SELECT count(*) INTO _links
    FROM public.game_invites i
    JOIN public.join_requests jr ON jr.id = i.join_request_id
   WHERE NOT EXISTS (SELECT 1 FROM auth.users u WHERE u.id = jr.player_id);

  DELETE FROM public.join_requests jr
   WHERE NOT EXISTS (SELECT 1 FROM auth.users u WHERE u.id = jr.player_id);
  GET DIAGNOSTICS _deleted = ROW_COUNT;
  IF _deleted IS DISTINCT FROM _stale THEN
    RAISE EXCEPTION '20261206100000: counted % join requests of deleted accounts but deleted %; nothing changed', _stale, _deleted;
  END IF;
  _msg := format('20261206100000: deleted %s of %s join requests, left by deleted accounts (pending %s, approved %s, declined %s); %s of the approved held a place on an upcoming paid game; %s invitations lost their link to one',
    _deleted, _total, _pending, _approved, _declined, _held, _links);
  -- For the release record, and for 985 to check; local to this transaction.
  PERFORM set_config('ballacity.m20261206100000_cleanup', _msg, true);
  RAISE NOTICE '%', _msg;
END
$cleanup$;

ALTER TABLE public.join_requests VALIDATE CONSTRAINT join_requests_player_id_fkey;
RESET lock_timeout;

COMMENT ON CONSTRAINT join_requests_player_id_fkey ON public.join_requests IS
  'A join request goes with its player''s account: deleting the account deletes its requests, so they hold no place and do not show to the host (20261206100000).';
