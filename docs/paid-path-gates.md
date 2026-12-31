# Paid path: what /games/<id>/pay checks, and what the database enforces

Source: the review of PR #428, "invite" finding 2 (low), e2e/invite-pay-and-join.spec.ts:404 (the spec is 172 lines long, so
the review's line number points at the game page's CTA it exercises, not at a line in the spec).
Investigated on the base of PR #428 (857592415a96).
Line numbers are for that base unless marked "after the fix".

## 1. The game page: the Link skips handleJoin

`src/routes/games.$gameId.index.tsx`

- L2769-2788: `lockedForNewJoin = gate.locked && !joined && !isPending && !isConfirmed && !isApproved`,
  `consentBlocksNewJoin = !alreadyInFlow && !participationDecision.allowed` (participationDecision =
  `canChildFeature("game_participation")`, L324). These two only feed `buttonDisabled`, the button's onClick (L2865)
  and its label.
- L2791-2794: `canEnterPaymentFlow = spotsLeft > 0 || joined || hasPaymentAttempt || isApproved`;
  `paymentAction = isPaid && !paymentCleared && approvalCleared && canEnterPaymentFlow && !parentAsk`. Neither
  `lockedForNewJoin` nor `consentBlocksNewJoin` (nor `canChildFeature("game_payments")`) is part of it.
- L2843-2856: when `paymentAction` is true the CTA is a `<Link to="/games/$gameId/pay">`, so `handleJoin` (L1268)
  and with it `needsRiskAcknowledgment` (L1269-1281, the "Before you join" dialog) never run.
- On a paid game with no host approval, `approvalCleared` is true from the start (L909), so a fresh viewer gets the
  Link at once. On approval games the viewer goes through `handleJoin` for the request (risk dialog shown then), and
  only gets the Link after approval.
- Even on the button path, `executeJoinAction` sends a paid, approval-cleared, unpaid viewer to /pay at L1016-1022,
  BEFORE its `gate.locked` check (L1126). On that path only the disabled button stops a locked game.
- `guardianOnlyJoin` (src/lib/guarded-open-join.ts:37) keeps a 13-15/under-13 viewer on a paid game on the ordinary
  "Pay Host" CTA on purpose ("the viewer gets Pay Host and the pay page's 'payments aren't available' message"), but
  until this fix the pay page had no such message before money could move; it only came back after a proof
  submission (src/lib/payments.ts:419-428).

## 2. What /pay checked before this fix

`src/routes/games.$gameId.pay.tsx` (base):

| Check                                                                                           | Where                                                              |
| ----------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| Signed in, else redirect to /auth                                                               | L249                                                               |
| Parent mode, else redirect to /parent                                                           | L253                                                               |
| Host approval required and not approved: "Waiting on host approval" card                        | L478-480, L615. Reads `settings?.requires_approval` only (see 5c). |
| A full roster: a soft warning, "This game just filled up — message the host before submitting." | showFilledUpWarning, src/lib/spots-urgency.ts:46                   |
| Nothing else                                                                                    |                                                                    |

Not checked: the game's join gate (cancelled, ended, in progress, host-closed, signup cutoff), the account's
participation consent (`game_participation`), the account's payment permission (`game_payments`: age group,
parental consent, unknown age), the guardian's approval for this game, host blocks, the game's age range, and the
risk acknowledgment. Everything below the approval card was offered: PayPal checkout (L684), the host's handles with
"Pay $X in Venmo/Cash App" deep links that open the payment app (L729), and the proof form (createPaymentSubmission,
L1411). If the settings row was unreadable, the card said "Host hasn't set up payment yet. Message the host directly
to arrange payment."

## 3. What the server enforces on this path

### 3a. PayPal checkout: fully gated before any money moves

`src/lib/paypal.functions.ts:73` `assertPaymentPreconditions` calls `public.paypal_payment_precondition` as the player
at order creation (`createGamePayPalOrder`, ~L405) and again right before the capture (`captureGamePayPalOrder`,
~L547). It fails closed. `private_sec.paypal_payment_block`
(supabase/migrations/20261111140000_paypal_payment_preconditions.sql L58-189) refuses for: cancelled or completed
game, own game, invalid payee, unknown age, `game_payments_allowed` false, `child_game_participation_allowed` false,
blocked by host, already paid, payment in progress, host approval required, guardian approval missing
(`game_payment_guardian_ready`), age range, over by the clock, joins closed or past the cutoff (unless approved), and
a full roster. **No gap on the PayPal path.**

### 3b. Manual payment claim (payment_submissions INSERT by the player)

RLS: "Players create own submissions" `WITH CHECK (player_id = auth.uid())` (20260603200959 L93-94).
BEFORE INSERT triggers:

- `enforce_approval_before_payment` (latest: 20261103140000 L205-237): approved request needed only when the payee's
  settings row says `requires_approval`. A missing row means no approval needed.
- `enforce_game_payment_cohort` (20261111120000 L571-605) with `game_payments_allowed` (L557-565): refuses
  under-13, 13-15, unknown age, and `child_features_locked` (parental consent required and not approved,
  20260902201858 L36-44). It also refuses a payee who may not coordinate payments.
- `payment_submissions_guardian_first`, i.e. `enforce_guardian_before_payment` (20261111100000 L52-68): a player with
  an active guardian link needs a guardian-approved request for this game that is pending or approved and still
  valid. This applies to signed-in writers only, which a manual claim always is.
- `aa_payment_destination_trg` (20261103140000 L82-95): the payee must be the game's host.
- state guard, credentials, refund-field locks (no bearing here).

NOT checked on the claim (before 20261119200000; now checked, see section 6): the game's join gate (cancelled,
completed, over by the clock, joins_closed, signup cutoff), capacity, `child_game_participation_allowed` (a guardian's
"Can join games" switch, for a 16-17 who is otherwise allowed to pay), host blocks (`enforce_host_block` covers
join_requests and game_participants only, 20261028150000 L61-68), and the game's age range.

### 3c. The roster place (game_participants INSERT)

Written by the player's own client, or by the server with the service role after the host verifies
(`src/lib/payments.functions.ts:181-182, 236-237` → `src/lib/roster-on-payment.server.ts:4`).

- `enforce_game_join_gate` (20261103140000 L239-345): refuses cancelled or completed games for every writer. For
  non-host writers who are not approved it also refuses joins_closed and the signup cutoff. It refuses a full roster
  for everyone except the host and moderators. "Over by the clock" and the approval and fee requirements apply to a
  self-write only.
- `enforce_child_game_participation` (20261111160000): unknown age, `child_game_participation_allowed`, and the
  guardian's approval of a request for this game. Applies to every writer, including the service role.
- `enforce_game_age_requirement` (20260902001922): applies to every writer.
- `enforce_host_block`: a self-write only. The service role's add after a host verifies is not stopped (the host
  chose to verify).
- `addPaidPlayerToRoster` swallows a failed insert (`console.error`, `{ added: false }`). The callers also
  `.catch(() => {})`. The payment stays `verified` and nobody is told the place was not given.
  (Fixed on branch claude/payment-claim-preconditions: the host and the player are both notified; section 6, item 5.)

### 3d. The risk acknowledgment

Client-only. `game_safety_acknowledgments` (20260901213929) is not read by any trigger or RPC on game_participants,
join_requests or payment_submissions. Nothing on the server requires it on any path, free, approval or paid.

### 3e. Sending the manual claim on a slow network (client, branch claude/pay-submit-precheck-deadline)

"I have paid" (`PaymentInstructionsAndProof` in `src/routes/games.$gameId.pay.tsx`) sends the claim through
`usePaymentClaimSend` (`src/hooks/use-payment-claim-send.ts`) and `createPaymentSubmission` (`src/lib/payments.ts`), and
reports it through `reportPaymentClaimIn` (`src/lib/payment-claim-report.ts`).
No database change: what it relies on is in 3b (the triggers decide) and `supabase/tests/990_payment_claim_same_id.test.sql`.

- **The wording reads have a deadline.** Before the insert the app asks `game_payments_allowed`, and on a `false`
  `age_verified`, only to word a refusal (`PAYMENTS_BLOCKED_MESSAGE`, `PAYMENTS_AGE_REQUIRED_MESSAGE`):
  `enforce_game_payment_cohort` asks the same on the insert and refuses the same accounts. The two reads share one
  budget, `PAYMENT_PRECHECK_DEADLINE_MS` (4 s). No answer in time, an error or a rejected call means "send it and let
  the trigger decide", as an RPC error always did. A `false` in time writes nothing when the age read answers too
  (`false`: add a date of birth; `true`: the general refusal); when the age read does not answer in the time left, or
  fails, the claim goes and the trigger words the refusal (AGE_VERIFICATION_REQUIRED or PAYMENTS_NOT_AVAILABLE),
  writing nothing, so a slow network never hides the date-of-birth step behind the general refusal. Before this, a
  stalled read (a token refresh held inside the supabase-js fetch wrapper, which no abort signal reaches) kept the
  button on "Submitting…" for good.
- **The session read has a deadline, and a failed one says nothing about signing in.** The player's id comes from the
  stored session (`supabase.auth.getSession()`, `PAYMENT_CLAIM_LOOKUP_DEADLINE_MS`). No answer, an error (auth-js keeps
  a failed token refresh's error for a while and answers with it at once) or a throw sends nothing: "We couldn't save
  this payment" for a first send, still unknown for a claim sent before. Only no session at all is "Sign in to submit
  proof."
- **One claim id per proof.** The app chooses the claim's `id` (`crypto.randomUUID()`) and every send of the same
  proof uses it, so the primary key holds a proof to one row (RLS allows the player to choose the id: the INSERT check
  is `player_id = auth.uid()`). The id is kept per viewer and game for the page session, so closing the form after an
  unknown outcome and opening it again still sends the same claim; it is let go once a send records it, or once the
  page lists that claim, in any status. A reload starts afresh: by then the page lists any claim that landed.
- **One send of a claim at a time, across forms.** A form the player leaves mid-send (they leave the page and come
  back; the form itself cannot be closed mid-send) keeps sending. A tap on the next form for the same viewer and game
  waits for that send, and for any send that starts meanwhile (another waiting tap's), each for at most
  `PAYMENT_CLAIM_OTHER_SEND_WAIT_MS` (35 s, longer than any send takes once its proof is uploaded; only an inline
  upload with no end keeps a send out longer). A send still out past that is waited out: no tap waits for it again, and
  no listing waits for it. Then the tap sends that claim again under the same id, whatever became of it: a claim
  already in meets the primary key and is read back, and compared with this tap's own proof, so a proof the player
  changed meanwhile gets the earlier-proof message instead of being dropped without a word. The same goes for a form's
  own claim sent with no answer when another send of it got it in meanwhile. A send refused after a later send of the
  claim went out leaves the claim as sent: the later one may have landed.
- **The insert has a deadline, and an unknown outcome is looked up.** `PAYMENT_CLAIM_WRITE_DEADLINE_MS` (15 s). When the
  insert does not answer in time or its call throws; fails as a request (postgrest-js answers status 0 with the fetch
  error's own code, `""` or one such as `EPIPE`); reports a lost connection, which may come after the commit (SQLSTATE
  class 08, 57P01 or 57P02, PostgREST's PGRST001); answers with a gateway page and no JSON body; or meets the primary
  key (23505 on `payment_submissions_pkey`: an earlier send of this claim landed), the app reads the claim back by id
  and player (`PAYMENT_CLAIM_LOOKUP_DEADLINE_MS`, 6 s; postgrest-js itself retries that GET on a 503 or 520 within it).
  Found: recorded, with the row as it is on file (below). Not found, an error or no answer:
  `PaymentClaimUnconfirmedError`, shown under the button as `PAYMENT_CLAIM_UNCONFIRMED_MESSAGE` ("We couldn't confirm
  your proof was sent…"), never "We couldn't save this payment", which invites a fresh claim. postgrest-js never
  re-sends a POST, so the next tap is the only re-send, and it carries the same id.
- **A refusal is a refusal, except for a claim sent before.** A coded error (a trigger's P0001, RLS 42501, a check
  constraint, a statement timeout's 57014, PostgREST's PGRST000, PGRST002 or PGRST003, which come before any statement
  runs) or a 4xx other than 408 means nothing was written: the toast words it as before
  (`paymentSubmissionErrorMessage`), with no look-up, and the id stays as sent as it was (a never-sent claim refused
  stays never sent, so the next send is not looked up on a refusal either). A claim already sent once may have landed,
  and the game's rules may now refuse a re-send (a full or closed game: the BEFORE INSERT triggers run before the key
  is checked), so for such a claim any refusal, the wording reads' included, is looked up first.
- **What is on file is what the page reports.** A look-up that finds the claim hands back its recorded fields. Still
  waiting for review: when it holds this proof (`claimMatchesProof`: method, screenshot, reference, amount, date and
  note, compared as the database stores them; the screenshot as the same path, or the same picture uploaded again in
  this page session, since a reopened form uploads it to a new path and `uploadProofScreenshot` keeps the SHA-256 of
  each upload), the usual "Submitted — host will verify shortly."; when it holds an
  earlier version (the player changed the form after an unknown send), `PAYMENT_CLAIM_EARLIER_PROOF_MESSAGE` ("Your
  earlier proof had already arrived, so that's the one the host will review. The changes you just made weren't
  sent."). Either way the host is alerted with the amount and method on file, never the form's. No longer waiting
  (verified, rejected, disputed or cancelled): `PAYMENT_CLAIM_ALREADY_SETTLED_MESSAGE` ("Your earlier proof had already
  arrived. Its status is shown on this page."), and no host alert, since nothing new was sent. Each claim is reported
  once in a page session (`reportPaymentClaimIn`), whichever path sees it in first: a send that records or finds it,
  a form's or the page's listing, or a tap that waited for another form's send and read it back. The toast and the
  host alert are not repeated; only the earlier-proof message is said again, since it answers a tap's own proof.
- **The page's own list counts.** After an unknown outcome, the page's list of the player's claims (realtime, its 15 s
  poll, focus and visibility) may show this form's claim: then the claim is in, with no tap needed. The form ends as
  sent, with the same toast and host alert as above (`onListed`, called once), and the line under the button goes. The
  listed claim is compared with the proof last sent under its id, as a found one is, so an earlier version on file gets
  the earlier-proof message. A claim a closed form sent (the player closed the form after an unknown outcome, or left
  the page and came back) is the page's to report (`useHeldPaymentClaimListing`), whatever form is open, or none (with
  two or more methods the picker shows once the form is closed); the open form is left as it is. A listing that
  arrives while a send of the claim is out (and not waited out) waits for the send, and is looked at again when the
  send ends; a send that ends unknown while the page already lists its claim ends as listed. Not covered: a player who
  leaves /pay with a claim unconfirmed and does not come back in this page session. The app does not alert the host
  then (the claim is in the host's review list all the same), and a reload starts afresh. A send that ends after the
  player has gone on, in the app, to another game's pay page (a notification's link: the page stays mounted) reports
  its claim as usual, and leaves that page's list of claims and its open form alone.
- **The page.** One send at a time (taps while a send is out send nothing, and the form cannot be closed mid-send; its
  close button is named "Close" and the method, for screen readers);
  after `PAYMENT_CLAIM_SLOW_NOTICE_MS` (6 s) the button says "Still sending your proof. Keep this page open."; a
  recorded claim locks the form ("Submitted") until the page closes it (with one method, the page then opens a fresh
  form, as it always has). The proof upload the form had to finish inline is part of the send and keeps its path, so a
  second send does not upload again. The upload itself has no deadline (a slow upload of a large screenshot is still
  progressing); the slow line covers it.
- Not changed: the host alert is still best effort and from the client (one per claim waiting for review, as above),
  PayPal checkout (section 3a), and the page list's own reload after a claim.

## 4. Can someone end up paying, or joined, when they should not?

| Case                                                                                                               | Joined (rostered)?                                                                                                                               | Claim recorded?                               | Money moved?                                                                                                                                                                                                                                                               |
| ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Minor under 16, consent-locked account, or unknown age                                                             | No (roster gate; also never gets a payment claim)                                                                                                | No (cohort trigger)                           | PayPal: no. Manual: before this fix, possible. The handles and deep links were shown and the refusal came only on proof submission. Now blocked on /pay.                                                                                                                   |
| 16-17 with a guardian link and no guardian approval for this game                                                  | No                                                                                                                                               | No (guardian_first)                           | PayPal: no. Manual: possible by external app before the refusal. The game page sends them to "Ask your parent" (guardianOnly), but a direct /pay visit is not gated on the client. Now blocked on /pay too (`guardian` kind, game_payment_guardian_ready; section 5).      |
| 16-17 with "Can join games" off but a guardian-approved request                                                    | No (child_game_participation_allowed)                                                                                                            | **Yes** (no participation check on the claim) | PayPal: no. Manual: yes, money can move for a place that can never be given. Client now blocks on /pay. **Server gap.**                                                                                                                                                    |
| Locked game (cancelled, ended, in progress, host-closed, past the cutoff), player not approved and not in the flow | No (join gate; in-progress by clock only for self-writes, but cutoff/closed for all non-approved)                                                | **Yes**                                       | PayPal: no. Manual: yes. Client now blocks on /pay. **Server gap (claim).**                                                                                                                                                                                                |
| Full game                                                                                                          | No (GAME_FULL for any non-host writer, even approved)                                                                                            | **Yes**                                       | PayPal: no. Manual: yes. The host may verify, the roster add fails silently, and the payment stays `verified`. Client: soft "just filled up" warning only (since 2026-11-20 the `full` block, 6 "Also related" (e)). **Server gap (claim, plus a silent roster failure).** |
| Blocked by the host                                                                                                | Self-join: no. After the host verifies the payment: yes (the service role skips `enforce_host_block`; the host verified, which is their choice). | **Yes**                                       | PayPal: no. Manual: yes. The client cannot know (the block list is not readable by the blocked person, and should not be). **Server gap (claim).**                                                                                                                         |
| Outside the game's age range, not approved                                                                         | No (age trigger, every writer)                                                                                                                   | **Yes**                                       | PayPal: no. Manual: yes. **Server gap (claim).**                                                                                                                                                                                                                           |

So nobody gets a roster place the safety rules forbid. The one exception is host blocks, and there the host verifies
the payment themselves. What leaks is **manual payment claims, and the money that moves before them**, for games or
accounts that can never be given the place. On a manual payment the money moves in Venmo or Cash App before the app
ever writes anything, so the only safeguard before money moves is what the pay page shows.

Since 20261119200000 (section 6) every "Claim recorded? **Yes**" row above is refused when the player writes the claim,
with PayPal's code for the same rule. The money in those rows can still move first (the claim comes after the payment
in Venmo or Cash App); what changed is that the host is never asked to verify, and the player is told why, instead of
a claim for a place that can never be given.

## 5. The client fix (final behaviour)

Branch claude/pay-entry-gate, stacked on claude/e2e-chronic-failures at 85fcedf6. Commit
33fe78f8 added the first version; the first review round (changes needed) is addressed by the
commit that follows it (4f4f6fc0), and the next review (changes needed: a loading flash, the per-game
latch, the game page on cancelled/ended games, PayPal on an ended game, real getMyChildStatus coverage) by round 4,
the commit after that. No database change.

### 5a. The decision: `src/lib/pay-entry-gate.ts`

`payEntryView(...)` decides what the pay page may show before any payment option is drawn. It returns one of:

| View           | When                                                                                                                                                                                                                                                                                           | What the page shows                                                                                                                                                                                                                                                                                                                                                                                            |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `checking`     | the child-status policy (`useMyChildStatus`) or the guardian check (`game_payment_guardian_ready`) has not answered yet (within its deadline); or the viewer's own flow state (their request, their payments, the roster store) has not loaded and the only block is one that state could lift | "Loading payment options…". Never the handles, links, PayPal or proof form, and never "You can't pay" to a player who may be approved or on the roster.                                                                                                                                                                                                                                                        |
| `check_failed` | any of those failed before it ever answered, or the guardian check or the roster count did not answer within its 6 s deadline ("Bounded waits" below; a later refresh failure keeps the last answer)                                                                                           | "We couldn't check whether this account can pay for this game." with Retry (`data-testid="pay-entry-check-failed"`), which re-asks whatever failed. Never the handles.                                                                                                                                                                                                                                         |
| `blocked`      | `payEntryBlock` answers a block (below)                                                                                                                                                                                                                                                        | "You can't pay for this game" card (`data-testid="pay-entry-blocked"`, `data-block=<kind>`) with the reason, "Don't send the host any money for it." (plus "If you already paid, message the host to ask for a refund." for a viewer who already started paying) and "Back to game", in place of PayPal, the handles and deep links, the proof form, the stepper and the "arrange payment with the host" card. |
| `clear`        | nothing blocks                                                                                                                                                                                                                                                                                 | the page as before.                                                                                                                                                                                                                                                                                                                                                                                            |

So the page now fails closed for minor safety: before, `can()` answered "allowed" while the child status loaded and,
permanently, when it errored.

**Bounded waits (2026-11-28, branch claude/pay-checks-deadline).** A read that never answers is `check_failed`, not
`checking` for good. The viewer's request and payments, the host's payment settings and methods and the PayPal config
already stopped waiting at 6 s each, per read (since 2026-12-02 none of them drops a later answer: "Late answers"
below); the guardian checks (`GUARDIAN_CHECK_DEADLINE_MS`,
src/hooks/use-game-payment-guardian-ready.ts, through `useWaitDeadline`) and the roster count
(`ROSTER_COUNT_DEADLINE_MS` and `rosterCountState`, src/lib/pay-entry-gate.ts, through `usePayRosterCount`,
src/hooks/use-pay-roster-count.ts) now do too, at the same 6 s per request. Each of these is a small read keyed by the
game or the viewer: the roster count no longer rests on the hosted-games store's full read of every game alone, since
each wait for it also reads this game's row by id (`readHostedGame`, past this browser's saved copy, which
`fetchHostedGame` answers from without a read). A late answer is still used, so a deadline a little short for a slow
backend costs a brief Retry card, not a dead end, while a long one leaves the viewer on "Loading payment options…" with
nothing to press.

The bound is per request, not one time for the whole card. A guardian check's clock starts when the check for the
viewer's current request goes out, and a new request key starts a new one (so do a new try after a failure and a Retry).
The key changes once the viewer's request read lands (from `none::` to the request's id, status and guardian stamp),
which sends a new check and aborts the one out, so with both hung the card comes up to the request read's own 6 s plus 6
s after the page draws (about 12 s), as the settings, join policy and methods reads, one after the other, already can
for the payment-service retry. That figure holds when the request read answers, or times out, within its own 6 s. The
page reads the request again later with no deadline of its own (the join-request channel's catch-up on each join, a
focus or visibility change, the 15 s poll), and an answer from one of those that changes the key starts a new 6 s wait:
a "We couldn't check…" card already shown gives way to "Loading payment options…" and comes back 6 s after that answer,
past 12 s in all. The roster count's clock starts when the page has the game and the viewer and the store has no count,
and again whenever the count is lost later (a full read that left the game out) and on a Retry, each time with a new
read by id. Past it the check reads as failed: the "We couldn't check…" card with Retry (for the manual-claim check, the
manual-methods card with Retry, PayPal beside it as before), never a payment option, a handle or the proof form. The
count is also 'error' at once when nothing still out can bring it (the store's load failed, or finished without it, and
the read by id settled without it). A store whose load failed still reports the failure while its own retry is out, and
so does a full read still out past its 10 s deadline (the store's full read, below), so the count can read 'error' then,
though that read may still bring it.

A guardian check's previous answer for the same viewer stands in while a new request's answer loads for one stretch only
(`useWindowClosed`, src/hooks/use-wait-deadline.ts): from when it first stood in until the first of the new answer, a
failure, or 6 s in all (the first try's own deadline). A Retry, a new try after a failure or a later request key gives
it no more time, so once the stretch is over a check with no answer of its own is "Loading payment options…" and then
the card, never the old answer (an unanswered check is never an answer); only a new answer has a stretch of its own. An
unknown roster still counts as full. The 15 s re-ask while the answer is no is unchanged, and a re-ask of an answer
already loaded has no deadline: its last answer stands, as on a failed refresh. So does an answer react-query still
holds for the same key from an earlier visit within its gcTime (5 min): /games/A/pay to /games/B/pay and back to A with
the route still mounted, or the page mounted again, the `none::` key used before the viewer's request read lands
included. That answer is the query's own data, not a stand-in, so it is shown while its refetch is out, with no
deadline, as on main. The deadline and the one-stretch rule cover a check with no answer of its own for the current key:
"an unanswered check is never an answer" means an answer this key never had, not one it had on an earlier visit. The
reads are not given up: an answer that comes after the deadline is used and the card moves on. Retry sends a new
guardian request (react-query cancels and aborts the one still out first; without that, a refetch with nothing loaded
would wait on the same request), reads the game's row by id again, and reads the hosted-games store again
(`retryHostedGames`) while the store reports its load failed. That can be beside a full read still out: a full read past
its 10 s deadline reports the failure and is still waited for, and the store still reports the failure while the retry
it sends by itself after a failure (below) is out, so a Retry then sends a second full read beside it, as main's Retry
does. Two full reads of the store can be out at once that way, and on an auth change while the first load is out, so
the store drops an answer older than one it already applied, and only the newest read's failure says the load failed,
and not once an earlier read has loaded the store.

**The store's full read: its deadline and its retry (2026-12-18, branch claude/hosted-games-read-deadline;
hosted-games-store.ts, `ensureDbHydrated`).** Each full read the store sends for its load has a 10 s deadline
(`HOSTED_GAMES_READ_DEADLINE_MS`; past 1,000 games the read goes in pages, and each page has its own 10 s): unanswered by then, the store reports 'error' (the feed's Try again, and the roster
count above) but does not give the read up. A late answer is used and the store reports ready, and no retry goes beside
a read still out. Once the newest full read fails, the store sets up one retry: while it is set up, a read of the store
sends nothing, and the status stays 'error', also while the retry is out (no flicker back to loading). While the browser
says it is online, the retry waits 2 s (`HOSTED_GAMES_RETRY_FIRST_MS`), then twice as long each time it waits again, up
to 60 s (`HOSTED_GAMES_RETRY_MAX_MS`), and goes at that time if a screen that reads the list of games is shown
(`useHostedGames`: the feed, the map and the pay page among others). A page that only reads the status or live counts
(`useHostedGamesStatus`, `useHostedGameJoined`) keeps no retries going. While the browser says it is offline, when the
read fails or when the retry's time comes, the retry waits for the browser's `online` event instead, and that event
sends it if a screen that reads the list is shown. With none shown when the retry's time comes while online, or on that
`online` event, nothing goes and nothing stays set up: nothing then holds the next full read back, and the next screen
to read the list sends it at once, also if the browser has gone offline since. Try again (`retryHostedGames`, which the
pay page's Retry also calls) and a change of identity (`startNewIdentity`) drop a retry set up, a wait for `online`
included, and send the next full read at once. Try again waits for the store's read of the session this tab holds when
one is out, and a change of identity that an auth event naming a user started waits for the one it started (a reset or a
sign-out meanwhile drops that wait and sends at once). The pauses start over after either of these, after a success, and
when the page goes away (pagehide, unless the browser keeps the page in its back/forward cache), which also drops the
retry and the deadline. A change of identity also drops the previous identity's deadline, and the new identity's read
gets its own. When a read sent before Try again or before a change of identity fails, or one sent before a change of
identity answers, that cancels neither the newer read's deadline nor its retry. When the new identity's read waits for
the store's read of the session this tab holds (an auth event naming a user this tab may not hold), that wait has no
deadline of its own: the deadline starts when the full read goes.

The store's order rule (hosted-games-store.ts, `readsSent`). Every read of the store, a full read or a read by id,
takes its number from one counter when it is sent, and for each game the read sent later wins, whichever answers
first: an answer never replaces what a read sent after it has already put in the cache. So:

- A full read keeps the row of a game read by id only when that read by id was sent after the full read (as it keeps
  a realtime change that arrived after it went out), also when it left the game out: an older full read never
  replaces the count the read by id brought (10 of 10 back to 9 of 10).
- A full read sent after a read by id replaces that row, or removes it when it left the game out, whichever of the two
  answers first: a count the read by id brought from before a join (9 of 10 on a game now full) does not stand over
  the channel's catch-up on each join, an auth event's reload or a Retry sent after it.
- A read by id sent before a full read whose answer is already applied, or before another read by id whose row is
  already in, keeps nothing: it answers what the cache holds for the game, or no game when the newer full read left it
  out, and it does not bring the game back. A read by id sent after a full read wins over it when it answers, before or
  after that full read. "Left it out, so no game" holds only for a row a full read can list (`hidden_at` null, the full
  read's only filter; `fullReadCanList`): a full read never lists a hidden game, so its leaving one out says nothing
  about it. A hidden game that its host or players open by id (the game page's lookup, the pay page's lookup and roster
  count) is answered and kept as when no newer full read was applied, also over a hidden copy that a read by id sent
  before it kept, unless the cache holds a copy that a full read sent after it listed (the game shown again): that
  copy is answered. When a read by id sent after it brought the game's row and a full read sent after that one removed
  it, the game is answered and nothing is kept, so its older count does not come back over that newer one. The
  realtime and identity rules below still apply to it.
- A read by id during which a realtime change deleted or hid the game answers no game, and puts nothing back into the
  cache, the feed or this browser's saved copy. A realtime change applies as it arrives.
- A read sent as one identity (a user id, or signed out) never applies after the identity changed: the store's auth
  handler sees another user id (on any auth event whose session names one, not only a SIGNED_IN: supabase-js emits
  only TOKEN_REFRESHED when `setSession` refreshes an expired token, as for a parked guardian session restored to
  revoke it on sign-out or to switch back, and passes on another tab's TOKEN_REFRESHED also after this tab signed out),
  a sign-out or a sign-in, or `resetPerUserClientState` runs (before a sign-out, on a switch into a managed child's
  profile and back, after a handover). A read by id then answers no game and keeps nothing, a full read is dropped
  (and does not count as the new identity's load, nor does its failure), and a delete that fails puts nothing back.
  When the identity left was signed in, its games also leave the cache, the feed and the saved copy at once (games
  hosted on this device that no account holds yet stay, as a full read keeps them) and the store reports loading until
  the new identity's full read answers: no later write, in this tab or in another whose reset cleared the saved copy,
  puts them back, and a failed new read leaves none of them. From signed out nothing is dropped, since those reads only
  ever showed games anyone may list. The first auth event the store sees is not a change (supabase-js holds every
  request until it has restored its session, so the reads before it went out as whoever it names), nor is a
  USER_UPDATED for the same user, which reloads as before.
- An event naming another user than the one the store has seen, after the first event it sees, does not say that this
  tab holds that user's session, whether `trackIdentity` counts it (SIGNED_IN, USER_UPDATED) or not (TOKEN_REFRESHED,
  PASSWORD_RECOVERY, MFA_CHALLENGE_VERIFIED, INITIAL_SESSION): auth-js passes another tab's events on without storing
  them (that tab's SIGNED_IN, which auth-js emits on every page load and every time the tab becomes visible again, among
  them), so an event that tab sent before this one signed out or switched arrives naming a session this tab no longer
  holds. So on such an event the store does not take the event's user as the one it reads as. It forgets the previous
  user's games and leaves the channel at once, as above, then reads the session this tab holds (auth-js's `getSession`,
  which reads storage) before anything else goes out; the new identity's full read and the fresh channel's token read
  wait until that read has answered, so both go out as that session (or a later one, whose own auth event the store then
  sees as a change), and the store remembers that session's user, or signed out. Until the read answers, and for good
  when it fails or answers an error, the store has seen no one: the next event naming any user, or a sign-out, is a
  change, and it forgets what was read meanwhile. A read that answers after a later change of identity (or a reset) sets
  nothing and lets nothing go. So after an event naming a session this tab does not hold, the store shows loading (when
  a user was signed in) until its read as the session it holds answers, and that session's own next refresh or SIGNED_IN
  is no change; after a sign-out, a sign-in as the user such an event named reloads and rejoins; and a later sign-in as
  that user leaves none of the previous user's private games. A real sign-in, in this tab or in another one (the session
  in storage is the same for every tab), is such an event too: the read answers that user, so the store reloads and
  rejoins once, as that user, after the read has answered. A SIGNED_OUT, and a USER_UPDATED for the user seen, take the
  path in the bullet above, as before. The first event the store sees is taken as it names, as before, but this tab's
  own INITIAL_SESSION (auth-js reads it from storage) follows it, and when it names another user it is such an event: so
  another tab's SIGNED_IN that arrives first, while auth-js is still restoring this tab's session at page load, is
  corrected by it.
- The realtime channel is joined as one identity too (owner decision 2026-11-29, PR #494). On every change of identity
  above, the store leaves its `hosted_games` channel and opens a fresh one under a new topic (`hosted_games:all:2` and
  on: supabase-js hands back a channel still in its list for a topic until the server acknowledges the leave). It joins
  the fresh one only once its own read of the session's token (the signed-in user's access token, or the publishable key
  when signed out: supabase-js's token callback for realtime) has answered and it has handed that token to the client;
  after an event naming a user this tab may not hold, that token read goes out only once the read of the session this
  tab holds has answered (above). It fails closed: while that read fails, or handing the token over throws, the channel
  stays unjoined, because the client may still hold the previous identity's token (realtime-js keeps the token it holds
  when its own read fails, and supabase-js's read after a sign-out is the same read); it reads again after 1 s, doubling
  up to 30 s, for as long as the channel is the store's. So the join carries the token of the session supabase-js held
  when the read answered (realtime-js rewrites an unsent join with any newer token), never one left over from the
  identity before the change. A change or a status that arrives on a dropped channel is ignored, however late, including
  a change the server sent under the previous token before the switch, or under a token supabase-js moved the old
  channel to: user A's private game never reaches the cache, the feed or the saved copy after A signs out, nor does a
  guardian's private game after a sign-out that revoked their parked session. The fresh channel's SUBSCRIBED catches up
  with a full read as the new identity, at once even while the old channel's catch-up is still out (that one is dropped
  when it answers). A token read that answers after a later change, or after the page unloads, joins nothing, and no
  further read is tried for that channel; a page unloading, or a later change, while the read of the session this tab
  holds is out leaves the fresh channel unjoined without reading a token for it. Before this the channel stayed joined
  across identities and supabase-js moved it to the new token on the auth event, so a change the server sent under the
  previous token just before that was applied like any other.
- Not covered (low): realtime-js's heartbeat (every 25 s) also re-reads the session in storage and moves every joined
  channel to that token. If another tab has meanwhile put a different user's session there and this tab has not yet
  received that tab's auth event, the channel carries that session's token, and receives what it may see, until the
  event arrives and the store rejoins. auth-js posts the event to the other tabs right after storing the session, so
  the window is the gap between the two; the store's reads in that window go out as the stored session too (every
  read in the app does). `org-store` and the root query cache use the same `trackIdentity` rule, which does not count
  a TOKEN_REFRESHED naming another user. The tab that runs the sign-out and switch-back paths that emit one ends in a
  page load, but auth-js passes that TOKEN_REFRESHED on to every other open tab, and those do not reload: there
  `org-store` and the root query cache keep the signed-out identity, while the tab holds the guardian's session, until
  that tab's next SIGNED_IN or SIGNED_OUT (no leak found: a SIGNED_OUT always counts, and a SIGNED_IN later, such as the
  one auth-js emits when the tab becomes visible again, resets them).
- Not covered (pre-existing, outside the hosted games store and not changed here): `org-store` and the root query cache
  still take the user a SIGNED_IN or USER_UPDATED names as the identity seen (`trackIdentity`), also when it is another
  tab's event, passed on without being stored, naming a session this tab does not hold. Holding B, such an event for A
  makes them reload as B (every read goes out as the session in storage) while remembering A, so a real sign-in as A
  afterwards is no change there: `org-store` keeps what it read as B, and the root query cache is not invalidated,
  until their next counted change. This is the sequence review round 3 fixed for the hosted games store.
- Changed 2026-12-27 for the root query cache, which the two bullets above describe as it was (branch
  claude/sign-out-clears-loaded-data; `trackLoadedData` in src/lib/auth-identity.ts, `followLoadedData` in
  src/lib/loaded-data.ts). A SIGNED_OUT, and any event naming another user than the signed-in one it has seen
  (TOKEN_REFRESHED too), drops what the tab had loaded, answers still on their way included, and what is on screen loads
  again. From signed out it keeps the `trackIdentity` rule and reloads behind what is shown. It still takes the event's
  user as the identity seen. An event that changes the app's signed-in user from one member to another also makes
  `useManagedSessionWatcher` load the page anew, which empties `org-store` and the query cache.

**Late answers (2026-12-02, branch claude/pay-entry-late-answers).** The deadlines above say when the page shows its
Retry, not when it stops listening. Every entry read now keeps its answer however late it comes, as the guardian checks,
the roster count and the PayPal config already did:

- The host's payment settings, the public join policy and the host's methods (`loadPayEntry`,
  src/lib/pay-entry-reads.ts) are still read one after the other with 6 s each (`PAY_ENTRY_READ_DEADLINE_MS`). Past a
  read's deadline the page shows "Couldn't reach the payment service." with Retry, as before, but the read goes on:
  when it answers, the next one is sent, and when all have answered the card gives way to what they loaded. Before,
  each read raced a 6 s timer and its answer was dropped, so a slow but working backend left the card up until Retry
  was tapped. A failed read is still the card, and nothing more comes; a failed join-policy read is never "no approval
  needed". Retry, another game, a change of host or viewer, or leaving the page drops the reads still out.
- The payment terms (fee, deadline and accepted apps by name, for a viewer who cannot read the settings row) have no
  deadline any more: they were dropped after 4 s, and now show whenever they come. Off the critical path as before:
  never awaited, never a Retry, a failed read is no terms.
- The viewer's own payments and join request (`readPastDeadline`) count as failed at 6 s, the "We couldn't check…"
  card, as before; an answer that comes later is applied (unless a newer read already was) and marks the lookup ready,
  as a later poll's answer already did. The removal read's late answer is used too, so a removed player's late "yes"
  now shows the removed card; until it answers the page keeps what it had (not removed, on a first read), where a
  timeout used to count as not removed.
- The lookup of the game by id (`useGameLookup`, 8 s) renders "Game not found." at its timeout as before. A game the
  read finds later usually reached the page already, since `readHostedGame` keeps the row in the hosted-games store
  the page reads; the hook now also returns it, which covers a game the read answers without keeping (a hidden game
  whose newer row a later full read removed).
- The viewer's own writes (a proof sent, a PayPal capture, a change from the status timeline) read their payments
  again with a send number (`readSubsAfterWrite`), so an older read still out, such as the lookup on load now that it
  is kept past its deadline, or a poll, cannot answer after it and put back the list from before the write.

No gate changes: every gate in this document decides on the same answers as before, and the page only stops dropping
the ones that come late.

**The viewer's flow state (round 4).** `holdsPlace` (useIsJoined), `paymentIn` (their submissions) and `approved`
(their request) only ever lift a block (a unit test checks this over every join state, participation and guardian
answer). `payEntryView` takes `flow: "loading" | "error" | "ready"`; until it is `ready` the three count as false
(fail closed: a stale "joined" saved in localStorage does not clear anyone), and a block they could lift (any `locked`
other than a cancelled game, and `participation`) becomes `checking`, or `check_failed` when a read failed. A
viewer with no block stays `clear`, and `payments`, `guardian` and a cancelled game show at once. Before this, an
approved player on an in-progress, host-closed or past-cutoff game, a rostered player on an ended game or one blocked
by participation was told "You can't pay for this game … Don't send the host any money" until their request landed,
and for 15+ s when getMyJoinRequest failed or timed out (it only logged a warning and waited for the poll).

`payEntryBlock(...)`, in order:

1. `payments`: `canChildFeature("game_payments")` not allowed (13-15, under 13, consent not approved, unknown age).
   Every viewer, because enforce_game_payment_cohort refuses every new claim. Message: "Add your date of birth…" for
   an unknown age, the consent reason, else PAYMENTS_BLOCKED_MESSAGE.
2. `locked`, cancelled or completed game (said before any parent rule, since asking a parent would not help):
   - `cancelled`: every viewer, including one on the roster, with a payment in or approved
     (enforce_game_join_gate refuses every writer; paypal_payment_precondition answers GAME_CANCELLED to every player).
   - `completed`: anyone who does not hold a place (GAME_COMPLETED); an approved viewer or one with a payment in is
     blocked too.
3. `participation`: `canChildFeature("game_participation")` not allowed, unless the viewer holds a place.
4. `guardian` (new): `game_payment_guardian_ready(gameId)` is false. Every viewer, as enforce_guardian_before_payment
   refuses every claim. Message: PAYMENTS_GUARDIAN_APPROVAL_MESSAGE ("Your parent needs to approve this game before
   you can pay. Go back to the game and ask them."). This closes the host-approved-but-guardian-pending case: the
   host's approval clears the approval card and makes the settings row (and so the handles) readable, while the
   guardian stamp is still null.
5. `locked`, in_progress / closed_by_host / closed_cutoff: a viewer not on the roster, with no payment in and not
   approved. These are the only lock states where the server lets an approved (or rostered) player through
   (enforce_game_join_gate for non-approved writers only; the PayPal precondition's GAME_JOINS_CLOSED skips approved
   players, and its "over by the clock" check skips rostered ones).
6. `age` (round 5): the game's age range, for a viewer who is not the host and not in the flow, whose age is outside
   it or unknown (no birthday on file). Same wording as the game page (ageGateMessage). See 5e.

7. `full` (owner decision 2026-11-20, section 6 "Also related" (e)): the roster holds as many players as the game
   takes, for a viewer not on it who is not the host. Asked after the lock and before the age range.

A full roster was a soft "just filled up" warning until 2026-11-20; it is now the `full` block (item 7).

**Age range: applied on the pay page since round 5 (owner decision 2026-11-18, #430 question 4).** Before, it was
not, because it needs the viewer's exact age (a read of their birthday, `get_my_birthday`). The decision asks for
the game page's own source and rule, which is that read (`useMyAge`). See section 5e.

### 5b. The pay page: `src/routes/games.$gameId.pay.tsx`

- Calls `game_payment_guardian_ready` through `useGamePaymentGuardianReady` (src/hooks/use-game-payment-guardian-ready.ts;
  react-query, keyed on the game, the viewer and the request's id/status/guardian stamp, so it asks again when the
  request changes; polls every 15s while the answer is false; keeps the previous answer for the same game and viewer
  while re-asking, never another viewer's, and for one stretch of at most 6 s: see "Bounded waits" in 5a). The function
  exists in 20261111100000 and is granted to `authenticated` only; it reads `auth.uid()`, so it answers for the caller.
- Order of the body: the block card (when `blockOutranksApproval`) → checking → check failed → "Waiting on host
  approval" → the block card (a lock the host's approval would lift, while the request is pending) → the usual
  loading / retry / empty / picker / proof. So a 13-15, a consent-locked account, a guardian block or a cancelled or
  ended game is said before "Payment unlocks after the host approves you"; a pending request on a host-closed, past-cutoff
  or in-progress game still gets the approval card (approval does unlock it).
- "Already started paying" (`paymentStarted`): latched when a method's proof step was on screen while nothing blocked
  the viewer (a picked method, including a single method the page preselected, once it was actually shown), or when
  the pay-opened sessionStorage marker (`pay-opened:<game>:<method>`, markExternalPaymentOpened) exists for one of the
  host's methods (survives a reload). A block that turns up afterwards (the signup cutoff passes, the host closes
  joining, the game is cancelled, a guardian turns games off) replaces the payment options and the proof form, and
  the card says "If you already paid, message the host to ask for a refund." Until 20261119200000 a `locked` or
  `participation` block showed instead as a `warn` card above the proof form ("submit proof below so the host can see
  it and refund you"), because nothing on `payment_submissions` checked the join gate or participation then. Since that
  migration's trigger refuses exactly those claims (GAME_CANCELLED, GAME_COMPLETED, GAME_JOINS_CLOSED,
  GAME_PARTICIPATION_BLOCKED), the proof form could only fail, so the `warn` mode was removed (section 6, review
  round).
- The status timeline (withdraw or dispute an existing claim) is unchanged and shows in every case.
- Round 4: the request and submissions reads run in their own effect, beside the settings and methods (they used to
  start only after both of those). Their state is kept per game and viewer (`viewerLookup`, keyed `game:viewer`): a
  read that fails with nothing loaded is `error`, a later poll that answers makes it `ready`. On a change of game the
  old game's request and payments are cleared, so they never stand in for the new game's (before, an approval on game
  A also skipped game B's approval card). `flow` is `ready` only when both reads and the roster store
  (`useRosterLoadState`, new in src/lib/games-store.ts: `loading` until the viewer's places were read from the
  database, `error` if that first read failed, `retryRosterLoad()` re-reads) have answered.
- Round 4: the "Waiting on host approval" card also waits for the request read, since its wording ("Send a request to
  join first") rests on it.
- Round 4: the `paymentStarted` latch is held per game (`paymentStartedFor === gameId`). The route component stays
  mounted from /games/A/pay to /games/B/pay, and a latch from A with B's preselected single method would have turned
  B's block into a warning above B's handles and proof form (now: told B's viewer to ask for a refund).
- Round 4: PayPal is not offered on an ended or cancelled game (`payPalOffered(joinState)`): paypal_payment_precondition
  answers GAME_COMPLETED / GAME_CANCELLED to every player, rostered or not. A rostered player who still owes for an
  ended game keeps the host's manual methods; with no manual method they get the "message the host" card.

### 5c. The game page: `src/routes/games.$gameId.index.tsx`

`paymentAction` is now `payHostLinkShown({...})` (src/lib/pay-entry-gate.ts), which adds `!lockedForNewJoin &&
!consentBlocksNewJoin` to the old conditions. A locked or consent-blocked new viewer falls through to the existing
disabled button ("Signup closed", "In progress", "Game ended", "Parent approval needed"); joined, pending, confirmed and
approved viewers keep their Pay link (lockedForNewJoin exempts them). Round 4: `gameTakesNoPayment(joinState,
holdsPlace)` (a cancelled game, or an ended one without a place, as payEntryBlock decides) hides the link too, and an
approval no longer exempts such a viewer from `lockedForNewJoin`, so an approved, unpaid player gets the disabled
"Cancelled" (new label) or "Game ended" button instead of a link to a page that only says they cannot pay. A pending
payment keeps its "Payment pending · View status" link: the pay page shows that payment's timeline (withdraw,
dispute), and the button's tap would open the same page. The risk acknowledgment was not added to the game page's paid
link; since round 5 the pay page asks it (section 7, Option B). No payments-permission check was added to the link (a 13-15 still gets the
link and then the pay page's block card, as guardedOpenJoin intends).

### 5d. Tests

- `src/lib/pay-entry-gate.test.ts`: 43 tests in round 3, 61 in round 4 (the flow-state cases, including "approved not
  yet known on closed_by_host → checking"; the "flow only lifts a block" property; gameTakesNoPayment; payPalOffered;
  payHostLinkShown on cancelled, ended and in-flow lock states). `src/lib/games-store.test.tsx`: 4 new tests for
  useRosterLoadState / retryRosterLoad. Each join state through the real `resolveJoinGate` (cancelled blocks
  every viewer incl. holdsPlace/paymentIn/approved; completed blocks all but holdsPlace; in_progress / closed_by_host /
  closed_cutoff block a new viewer and exempt each in-flow case; open), the guardian kind (host-approved but
  guardian-pending; applies to in-flow viewers; cancelled said first), fail-closed (loading and error for each check),
  the already-started cases (one block card and the refund advice for every kind, since 20261119200000 removed the
  `warn` mode), blockOutranksApproval, and payHostLinkShown.
- `e2e/pay-entry-blocked.spec.ts` (mocked, data-independent: game row, settings, two methods (Venmo, Cash App), request,
  payments, place, guardian RPC, PayPal config and a stand-in PayPal SDK so a PayPal button WOULD render if offered):
  (a) host-closed paid game, fresh viewer → block card, no Venmo/Cash App link or handle, no PayPal, no proof form;
  (b) cancelled game, approved viewer → block card, no approval card, nothing payable; (c) host-closed game, approved
  viewer → Venmo and Cash App links and the PayPal section, no block card. Round 4: (c) holds the join_requests
  response until the child status and guardian check have answered, asserts "Loading payment options…" and no block
  card while it is held, then releases it; a MutationObserver checks the block card was never drawn. (c) also asks the
  real getMyChildStatus server function (not the restoreSession stub) and asserts it answers 200 with the adult cohort.
- `e2e/helpers/signed-in.ts`: `answerSessionChecks` also answers `getMyChildStatus` for the fixture adult
  (ADULT_CHILD_STATUS), like the getMyAgeStatus stub beside it, so the pay page's fail-closed wait does not depend on a
  slow sandbox server function. A spec walking a minor's flow can stub it again after (newest route wins). Since the
  pay page offers nothing until getMyChildStatus answers, pay-entry-blocked (c) routes it to the real server function
  (`route.continue()` ahead of the stub), so a regression that makes it fail or hang fails E2E.

### 5e. Round 5 (branch claude/pay-risk-ack-age, owner decisions 2026-11-18)

- **"Before you join" on the pay page (section 7, Option B).** `payRiskAckView` (src/lib/pay-entry-gate.ts) decides
  it with the join tap's own rules (`needsRiskAcknowledgment`, `planRiskAckTap`): `none` for the host, for a viewer
  in the flow (on the roster, a payment in, or approved: payEntryBlock's exemptions) and once the current version is
  on file; `checking` while the acknowledgment read has not answered, or while the viewer's flow state is still
  loading for a viewer it would ask (the "Loading payment options…" card, never the options); `ask` otherwise,
  including a failed read (fail closed, as src/lib/risk-ack-tap.ts does) and a flow state that failed to load. The
  pay page draws the existing `RiskAcknowledgmentDialog` in place of the payment options, after any block card,
  pending check or approval card, and only once the host's payment settings have answered (`payRiskAckStep`: `held`
  until then, so the settings' "Loading payment options…" or "Couldn't reach the payment service" card shows; the
  settings' `requires_approval` decides whether the approval card comes first, and the dialog used to open, then
  close by itself when it arrived). Agreeing calls `recordSafetyAck({ gameId, kind: "participant_risk" })` (the join
  path's write: same table, kind, version `SAFETY_ACK_VERSION` and idempotent upsert), then writes the current version
  into useSafetyAck's cache (`safetyAckQueryKey`) and re-reads in the background, so a failing re-read cannot keep the
  dialog open over a recorded acknowledgment (the join path carries on after its write too); the options then show.
  A failed write keeps the dialog and shows a toast. Cancel leaves a "Before you join" card (`data-testid="pay-risk-ack-required"`) with no payment options,
  "Review and agree" (opens the dialog again) and "Back to game". The stepper and the "already started paying" latch
  wait for it too.
- **Age range on the pay page (#430 question 4).** The game page's source and rule: `useMyAge()` (get_my_birthday)
  and `ageGateState` / `ageGateMessage` (src/lib/game-age.ts). No age-only source covers the viewer's own exact age
  (`my_platform_status` gives the cohort only; `profile_ages` hides an age whose profile is private), so the pay page
  reads it as the game page does. New block kind `age`, said after every other block, for a viewer who is not the
  host and not in the flow, when their age is outside the range or no birthday is on file. Wording as on the game
  page ("This game is 18+ — the host reviews requests outside that range." / "This game is 18+. Add your birthday to
  your profile, or request the host's approval."). Approved, rostered and paid-in viewers are exempt, matching the
  server's age rule (enforce_game_age_requirement and AGE_REQUIREMENT_NOT_MET skip approved and rostered players). It
  is only asked on a game with a range: until the age has loaded the range counts as not met, so a viewer it could
  block sees `checking`, and a failed read (useMyAge now reports `error` and can `retry`) sees `check_failed`, not
  "Add your birthday". A pending request gets "Waiting on host approval", not the age card, whether or not the host's
  settings require approval: `blockOutranksApproval` puts the approval card first, and `payAwaitsApproval` raises it
  on an open game too, as the game page's `requiresApproval` does for a viewer outside the range (the host's approval
  lifts the age rule). With no request, or a declined one, the age card stays. useMyAge's answer belongs to the
  account signed in now: it reads again, and is `loading` meanwhile, when the account changes without a remount. A viewer who already started paying gets the `warn` card above the proof form: the claim is still recorded
  (no age check on payment_submissions, section 6).
- **Game page, cancelled games.** `PaymentRequiredBanner` takes `takesPayment = !gameTakesNoPayment(joinState,
holdsPlace)` and draws nothing on a cancelled game, or an ended one for a viewer without a place (it used to say
  "Pay $X now"). A player on the roster of a cancelled paid game whose payment was never verified no longer gets
  "Pay Host": `unpaidOnGameTakingNoPayment` puts them under `lockedForNewJoin`, so the button is the disabled
  "Cancelled". A pending request or payment keeps its cancel/withdraw button; a confirmed player keeps "Leave game"
  (since 2026-12-31 in the summary block under the title, not on the bar's button).
- **Booking sheet (#428 owner question).** `BookPrefill.venue` and its producers (TrainerActions' `defaultVenue`, the
  trainer profile's slot pick and "Book session") are removed: the sheet has no venue field. No behaviour change.

### What is left on the client

- A full roster: done on branch claude/pay-fresh-viewer-methods (section 6 "Also related" (e)): the pay page blocks
  a full game before showing any handle, as the database's GAME_FULL does.
- /pay reading `requires_approval` and the methods from the settings row a new viewer cannot read: done on branch
  claude/pay-fresh-viewer-methods (section 6 "Also related" (c)).
- An 18+ viewer with a leftover active guardian link: done on branch claude/guardian-adult-manual-claim (section 6
  (d)): the pay page asks the manual-claim rule itself and holds back the manual methods (PayPal kept).
- The entry fee, deadline and accepted apps (by name) before approval or payment, and no handles through the API for
  a viewer the claim rules refuse: done on branch claude/payment-terms-before-pay (section 6 "Also related" (f);
  migration 20261128120000). **Still open (honest list):**
  - the host's general payment instructions (free text) are still shown only after the viewer is entitled, on purpose
    (they may contain a handle);
  - a visible, unapproved viewer of an approval-required game can still receive the handles through the API (the page
    holds them back). Closing it is one more condition in `get_game_host_payment_methods`, an owner decision;
  - PayPal checkout is not named among the accepted apps (it is the host's connection, not a payment method row);
  - the terms' `currency` is a constant `USD` until the app prices in anything else;
  - E2E for (f) is written (`e2e/pay-terms-before-approval.spec.ts`) and runs in the serial phase.

## 6. Server gaps: payment claim preconditions (IMPLEMENTED, branch claude/payment-claim-preconditions)

**Owner decision, 2026-11-18: "approve all".** Items 1-6 of the outline below, including GAME_FULL as a refusal (it
replaces the pay page's soft "just filled up" warning on the server), and "Also related" (a). Item (d) is **not**
changed: it would loosen a guardian rule and stays a separate owner question (decided later the same day: block up
front, rule unchanged; see (d) below). (c) was checked, not changed (below).
Section 7 (the risk acknowledgment on paid joins) offers alternatives (A-D) and is not built on this branch.

### What was built

| Outline item                                  | Where                                                                                                                                                                                                                                                |
| --------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1-3. Claim trigger, shared rules, INSERT only | `supabase/migrations/20261119200000_payment_claim_preconditions.sql`                                                                                                                                                                                 |
| SQL tests                                     | `supabase/tests/900_payment_claim_preconditions.test.sql` (100 assertions); `762_paypal_payment_preconditions` unchanged and passing                                                                                                                 |
| 4. App messages                               | `src/lib/payments-policy.ts` (`PAYMENT_CLAIM_REFUSAL_CODES`, `paymentClaimRefusalMessage`, `paymentSubmissionErrorMessage`); tests in `src/lib/payments-submission.test.ts`                                                                          |
| 5. Verified but not placed                    | `src/lib/roster-on-payment.server.ts`, `src/lib/payments.functions.ts`, `src/lib/paypal.functions.ts`, `src/components/game-detail/RosterPlayerRow.tsx`, `src/components/GamePaymentsPanel.tsx`; tests in `src/lib/roster-on-payment.server.test.ts` |
| 6. Rollback                                   | `docs/rollbacks/20261119200000_payment_claim_preconditions.down.sql` (guarded: confirmation setting plus the md5 of all four functions; rehearsed)                                                                                                   |
| (a) Handles only for a caller who may pay     | same migration, `public.get_game_host_payment_methods`                                                                                                                                                                                               |

- `private_sec.payment_claim_block(game, player)` holds the shared rules in `paypal_payment_block`'s order:
  GAME_CANCELLED, GAME_COMPLETED, GAME_PARTICIPATION_BLOCKED, BLOCKED_BY_HOST for any player; for a player not on the
  roster AGE_REQUIREMENT_NOT_MET (not approved), GAME_COMPLETED by the clock, GAME_JOINS_CLOSED (not approved),
  GAME_FULL. It names a player, so no API role may call it (only the definer functions below).
- `private_sec.paypal_payment_block` now asks it instead of repeating those rules, and returns its codes at the same
  points as before (its own cancelled/completed check first, GAME_PARTICIPATION_BLOCKED / BLOCKED_BY_HOST where they
  were, the place rules last), so PayPal's answers are unchanged in value and order. PayPal-only codes stay in it.
  Proof: 762 passes unchanged; a differential run with the old function installed beside the new one gave identical
  answers for 9 people x 10 games at 15 points of the 900 scenario (1,350 comparisons).
- Trigger `zz_payment_claim_preconditions` (BEFORE INSERT on `payment_submissions`, named to fire after every other
  BEFORE INSERT trigger so their refusals keep their messages) runs `public.enforce_payment_claim_preconditions()`
  only when `auth.uid() = NEW.player_id`. Host "Marked paid by host" rows and the service role's PayPal record are not
  checked. The error is `CODE: sentence` (P0001), like the other payment triggers.
- `get_game_host_payment_methods` returns nothing to a caller for whom `game_payments_allowed(auth.uid())` is false,
  except the payee viewing their own handles. An adult guardian and a 16-17 who may pay still see them. It now pins
  `search_path = ''` (every name in it was already qualified).
- App: the new codes read as PayPal's sentence without "You weren't charged.", followed by "If you already sent the
  host money, message them to ask for it back." (e.g. "This game is full. If you already sent the host money, message
  them to ask for it back."): the refused claim writes no row, so the host is not told and the player needs the next
  step. Only a whole code at the start of the message counts.
- Item 5: `addPaidPlayerToRoster` returns why a verified payment gave no place (`cancelled`, `approval_required`,
  `refused` + the join gate's code, `already_on_roster`, `game_missing`). For the first three it writes a
  `payment_not_placed` notification (Payment updates category) to the host and to the player, with the reason and
  the next step (give the place, or send the money back). Only the game's own state is named (full, ended, joining
  closed, cancelled); a rule about the player (age range, guardian setting, block) reads as "the game's joining rules
  don't allow it". A player already on the roster is `already_on_roster` (checked before the approval rule, so a
  player the host added, or who joined before approval was switched on, is not reported as unplaced). The result
  says whether the notices were written (`noticeSent`). `reviewPaymentAction` returns `placed` (`placedAfterVerify`):
  true when the player holds the place, false only when both notices were written, else null. When it is false the
  host's roster row and payments panel show a warning ("We've sent you both a notice…") instead of "Payment
  verified." and do not send the player "You're all set"; on null (game gone, notice not written) they say and send
  what they do for any verified payment. No new server path or migration was needed.

### Found while building it

- **A host cannot "mark paid" a player with no claim.** `reviewPaymentAction` inserts that row with the host's own
  client, and `payment_submissions` has no INSERT policy for a host (only "Players create own submissions",
  `player_id = auth.uid()`), so the insert is refused by row level security today, with or without this migration.
  The 900 test checks the trigger's host exemption with RLS out of the way and says so. Not changed here.
- On a manual claim the money still moves before the database can refuse (the claim follows the payment). The pay
  page's own blocks (payEntryBlock, section 5) are what stop it first; GAME_FULL is one of them since 2026-11-20
  ("Also related" (e)).
- The pay page blocks a game in progress for a new viewer (as the game page does), but the trigger lets that claim
  through when the game has no signup cutoff and joining is open (enforce_game_join_gate does the same for the roster
  place). Every other lock and the participation block are refused by the trigger, which is why the pay page's `warn`
  mode was removed (section 5b).

### (c) checked on the local stack (not changed)

Confirmed live on the local E2E stack (2026-11-18, with 20261119200000 applied). Setup: a new adult host with a
Venmo handle, a public paid game (fee 12, 10 places, nobody on the roster) and its settings row with
`requires_approval = false`; the viewer is the E2E fixture player (adult, date of birth on file, not on the roster, no
join request, no payment). No mocks.

- As that player, `select from game_payment_settings where game_id = ...` returns `[]` (HTTP 200): RLS hides the row
  (`can_read_game_payment_settings` is false for a viewer who is not the payee, an approved requester, a payer or a
  participant). The same in SQL as `authenticated`: the game is visible (1 row), settings rows 0.
- /games/<id>/pay makes exactly that request (twice), gets `[]`, sets `settings` to null, never calls
  `get_game_host_payment_methods` (it is only called when `settings` is non-null, `src/routes/games.$gameId.pay.tsx`
  around L291-300), and renders "Host hasn't set up payment yet. Message the host directly to arrange payment." No
  handle and no PayPal button.
- The same player's token calling `get_game_host_payment_methods(host, game)` directly gets the Venmo handle (HTTP 200,
  one row). In the SQL check (a second fresh adult player, rolled back) the RPC also returns the handle and
  `paypal_payment_precondition` is NULL (may pay). So the server would let this player see the handles and pay; only
  the pay page's read of the settings row hides them.

So yes: a fresh signed-in player on a paid open game sees no handles. RLS was not changed. The fix belongs on the
client (ask the RPC for the methods, and the public join policy for `requires_approval`, instead of the settings
row), as proposed in (c) below. Built on branch claude/pay-fresh-viewer-methods (owner decision 2026-11-20); see (c).

### The outline as approved

`supabase/migrations/2026111XXXXXXX_payment_claim_preconditions.sql`

1. A new BEFORE INSERT trigger on `public.payment_submissions`, `enforce_payment_claim_preconditions()`, SECURITY
   DEFINER, `search_path = ''`. It runs only when `auth.uid() IS NOT NULL AND auth.uid() = NEW.player_id` (the
   player's own claim). Host "Marked paid by host" inserts (`host_id = auth.uid()`) and the service role's PayPal
   record are left alone. PayPal already asked before the money moved, and refusing the record of a captured payment
   is worse.
2. The rules for a player not yet on the roster (`NOT public.is_game_participant(game, player)`), mirroring
   `private_sec.paypal_payment_block`:
   - cancelled or completed game → `GAME_CANCELLED` / `GAME_COMPLETED`;
   - over by the clock → `GAME_COMPLETED`;
   - not approved and (joins_closed or past the signup cutoff) → `GAME_JOINS_CLOSED`;
   - roster count ≥ max_players → `GAME_FULL` (owner decision: this changes today's soft warning into a refusal);
   - `NOT public.child_game_participation_allowed(player)` → `GAME_PARTICIPATION_BLOCKED` (any player, on the roster
     or not);
   - host blocked the player → `BLOCKED_BY_HOST` (the one-directional rule of `enforce_host_block`);
   - age range not met and not approved → `AGE_REQUIREMENT_NOT_MET`.
     Simplest: factor the shared part of `paypal_payment_block` into `private_sec.payment_claim_block(_game, _player)`
     and call it from both. Keep the PayPal-only codes (PAYMENT_IN_PROGRESS, ALREADY_PAID) in the PayPal function.
3. Only on INSERT. Existing claims can still be withdrawn, disputed or rejected. Rows already written are untouched.
4. App: map the new codes in `paymentSubmissionErrorMessage` (src/lib/payments-policy.ts:43) to the existing
   PAYMENT_PRECONDITION_MESSAGES wording, without "You weren't charged." (on a manual claim the money may already have
   moved).
5. Separately: `addPaidPlayerToRoster` failures should not be silent. When the place cannot be given, notify the host
   and the player ("refund owed" or a payment alert), so the verified-but-not-placed state is visible.
6. Rollback file in docs/rollbacks, guarded as the others are. Apply to the sandbox first, never directly to
   production.

Also related (as proposed; status: (a) done, (b) done earlier, (c) checked live, then fixed on the client on branch
claude/pay-fresh-viewer-methods, RLS unchanged, (d) blocked up front on branch claude/guardian-adult-manual-claim,
guardian rule unchanged, (e) a full game blocked on the pay page on branch claude/pay-fresh-viewer-methods):

- (d) **Guardian rule, adult exemption: the RPC and the trigger disagree.** `public.game_payment_guardian_ready(game)`
  (20261111100000 §3) exempts a viewer known to be 18 or over (a stored birthday, `age(birthday) >= 18`) even when a
  guardian link made before 18 is still `active`. `enforce_guardian_before_payment`, the BEFORE INSERT trigger on
  `payment_submissions` that checks a manual (Venmo, Cash App…) claim, calls
  `private_sec.guardian_payment_approval_missing(player, game)` with no such exemption (the 20261111100000 header says
  so: "The payment trigger has no such exemption for a manual payment; that is unchanged here"; 20261111140000 and
  20261111160000 do not change it). For that viewer the pay page asks the RPC, gets `true`, and shows the host's
  handles; after they pay in Venmo, the database refuses their proof with GUARDIAN_APPROVAL_REQUIRED, so the host
  never sees the claim. PayPal is consistent (paypal_payment_precondition asks the RPC). Proposed fix (owner
  approval, sandbox first): give the trigger the same adult exemption, ideally by moving it into
  `guardian_payment_approval_missing` so the RPC, the trigger and PayPal share one rule; or end guardian links when
  the child turns 18. No client change is needed once the trigger matches; until then the client cannot see the
  difference (the RPC is its only view of the rule).

  **Owner decision 2026-11-18: block up front; the guardian rule is not loosened.** The trigger keeps refusing that
  adult's manual claim. The pay page instead stops offering a manual method it knows the database will refuse.
  Built on branch claude/guardian-adult-manual-claim:

  - `public.game_manual_claim_guardian_ready(game)` returns
    `NOT private_sec.guardian_payment_approval_missing(auth.uid(), game)`, false for no caller. Read-only (STABLE,
    SECURITY DEFINER, `search_path = ''`), EXECUTE for `authenticated` only (not PUBLIC, anon or service_role), no
    player argument: it answers about the caller only. No existing RPC answered this: `game_payment_guardian_ready`
    adds the adult exemption, and the rule itself is in `private_sec`, not callable through the API. The trigger, the rule, `game_payment_guardian_ready` and PayPal
    are untouched. The 955 test checks the check and the trigger agree for 7 accounts x 2 games (adult, 17 with no
    link, guarded 16 before and after approval and after a host rejection, 18 and 25 with an old link, the
    guardian, the host), the adult case before and after a guardian approval (for that game only) and after the
    guardian ends the link, and that PayPal's check still exempts the adult.
  - Pay page: once nothing else stands in front of the payment options (payEntryView 'clear', no approval card, no
    "Before you join", the host's settings loaded) and the host has a manual method, `payManualMethodsStep` decides:
    the check says yes: every method, as before; still loading: "Loading payment options…" in place of the manual
    list (no handles, no proof form); failed with nothing loaded: "We couldn't check…" with Retry in place of the
    manual list. In both of these PayPal stays where it was before this check existed (offered and no manual method
    picked), because PayPal's server precondition asks `game_payment_guardian_ready`, not this check: a missing
    function (the app shipped before the migration, or the migration rolled back on its own) costs the manual methods
    only, never PayPal. PayPal and what stands in place of the list share one container, so the PayPal button is not
    mounted again when the check answers. Says no and PayPal is offered: PayPal only,
    with the notice "Manual payments need a guardian's approval" (no Venmo, Cash App or other method, no proof form,
    no "Pay the host → Confirm" stepper); says no and PayPal is not offered (not set up, or an ended game): the
    block card (`data-block="manual_guardian"`), not an empty method list; says no and PayPal has not settled yet:
    loading. A method picked automatically when the host has one does not count as "already shown how to pay" while
    it is held back (`proofStepOnScreen` needs the manual methods offered). A method resumed from the pay-opened
    marker does count: the marker means the viewer really opened Venmo or Cash App, so `paymentStarted` is set and
    the notice adds the refund line.
  - Wording (adult, no "ask your parent"): "A guardian link from before you turned 18 is still active on this
    account, so Venmo, Cash App and other manual payments for this game need your guardian's approval first." then
    "You can pay with PayPal now. Or go back to the game to ask your guardian to approve it. Your guardian can also
    end the family link from their Parent Center." (without PayPal: from "Go back to the game", in the block card).
    A managed account (`app_metadata.managed`, `isManagedUser`) is not told the link can be ended: its managing
    guardian is refused by `revoke_guardian_link` (MANAGED_CHILD_DELETE_INSTEAD, 20261110120000), and a managed
    child's stored birthday reaches 18 like anyone's (`manualGuardianHoldNext`). A
    viewer who was already shown how to pay also reads "Don't send the host money by Venmo, Cash App or another app
    for it. If you already paid, message the host to ask for a refund." (the block card keeps its own "If you
    already paid, message the host to ask for a refund.").
  - Ending the link: only the guardian can, from the Parent Center ("End family link", `revoke_guardian_link`,
    which is guardian-only and refused for a managed child's link). The player has no way to end it themselves, so
    the page points them to their guardian; no new way was invented. Approving the game: the game page already
    sends this adult to ask their guardian on a paid open game (`guardianOnlyJoin` asks on any paid game, whatever
    the age), which is the request the guardian approves.
  - The answer is asked again when the viewer's request changes (status, guardian stamp), and every 15 s while it is
    no (a guardian approving or ending the link on their own device), as `useGamePaymentGuardianReady` does.
  - The game page's Payments tab (`PlayerPaymentsPanel` → `PaymentPoliciesCard`, "Accepted methods") listed the same
    handles from `get_game_host_payment_methods`, which has no guardian check. It now asks the same check and shows
    the handles and the host's payment instructions only when it says yes: hidden while it loads or failed, hidden
    with the notice's first sentence when it says no. The method names (Venmo, Cash App) stay. The host's own card is
    unchanged. `get_game_host_payment_methods` itself still returns the handles to this viewer (see (a)): the client
    no longer shows them, the API still does. Changing that RPC would be a server change for an owner decision.
  - Open owner question: managed accounts at 18. Their link cannot be ended by the guardian (only the profile
    deleted), so a managed account that reaches 18 can pay a manual method only for a game the guardian approves.

  **Update 2026-11-20 (owner decision: "Guardian link end after 18"):** a guardian link now ends when the child turns
  18 (migration 20261125200000, docs/guardian-link-age-18.md). Such a link is out of force the day the birthday passes,
  so `guardian_payment_approval_missing` no longer asks for a guardian's approval for an adult, and the trigger, PayPal
  and the manual-claim check agree for them: the manual-claim hold above stops triggering for an adult (the pay page
  code is unchanged). It still applies to a managed account: its link is not ended, so the open question above stands
  (docs/guardian-link-age-18.md section 3).

  | Piece                    | Where                                                                                                  |
  | ------------------------ | ------------------------------------------------------------------------------------------------------ |
  | The trigger's rule, read | `supabase/migrations/20261124200000_manual_claim_guardian_ready.sql`                                   |
  | SQL test                 | `supabase/tests/955_manual_claim_guardian_ready.test.sql` (58 assertions; fails without the migration) |
  | Rollback                 | `docs/rollbacks/20261124200000_manual_claim_guardian_ready.down.sql` (guarded; rehearsed)              |
  | Decision                 | `src/lib/pay-entry-gate.ts` (`payManualMethodsStep`); tests in `src/lib/pay-entry-gate.test.ts`        |
  | Hook                     | `src/hooks/use-game-payment-guardian-ready.ts` (`useGameManualClaimGuardianReady`)                     |
  | Pay page                 | `src/routes/games.$gameId.pay.tsx`                                                                     |
  | Payments tab             | `src/components/GamePaymentsPanel.tsx` (`PlayerPaymentsPanel`, `PaymentPoliciesCard` `manualHandles`)  |
  | E2E (mocked)             | `e2e/pay-manual-guardian-hold.spec.ts`                                                                 |

- (a) `get_game_host_payment_methods` (20261111120000 §2) returns the host's handles to any caller who can see the
  game, including a 13-15 who may not pay. The handles are an adult's (adult payee only), so this is a minor-safety
  question rather than a privacy leak. It could add `public.game_payments_allowed(auth.uid())`.
- (b) Done in the client (section 5): /pay calls `game_payment_guardian_ready(game)` and blocks with the `guardian`
  kind, failing closed while it has not answered.
- (c) The pay page reads `requires_approval` from the settings row (L478 base). A prospective viewer cannot read
  that row (can_read_game_payment_settings: payee, approved requester, payer or participant only, 20261103140000
  L57-70), so for a fresh viewer `settings` is null: `requiresApproval` reads false and the methods list is empty.
  Derived from the policies, then confirmed live (see "(c) checked on the local stack" above): a fresh player on a paid **open** game who taps "Pay Host" lands
  on "Host hasn't set up payment yet. Message the host directly to arrange payment." (no handles, no PayPal: both
  need `settings`). The E2E specs mock the settings row, so they do not see this. Worth its own task: give /pay the
  public join policy (useGameJoinPolicy, as the game page does) and a payee-scoped way to read the methods and
  PayPal config for a viewer who passes payEntryBlock.

  **Built on branch claude/pay-fresh-viewer-methods (owner decision 2026-11-20, "Continue session as you
  recommend"). Client only: no migration, RLS and every RPC unchanged.**

  - `paySetupFrom` (src/lib/pay-entry-gate.ts) decides who is paid and whether the host screens players. A viewer who
    can read the settings row gets it from the row, as before. For a viewer RLS hides it from, the page asks
    `get_game_join_policy(game)` (the payee's row, for anyone who can see the game: what the game page's
    `useGameJoinPolicy` reads) for `requires_approval`, and takes the payee to be the game's host
    (`hosted_games.host_id`, which is `private_sec.game_payee`). The methods then come from
    `get_game_host_payment_methods(payee, game)`, whose own guards are unchanged (payee only, a caller who may
    coordinate payments, an adult payee, a game the caller can see, the payee row's accepted methods). The
    approval card still shows for an approval-required game (`requires_approval` true from the policy).
  - On an approval-required game the page does not ask that RPC at all until the host has approved the viewer
    (`payMethodsHeldForApproval`), so the handles never reach the browser of a viewer the approval card stands in
    front of. Once the request is approved (realtime, or the page's 15 s poll), the page reads the settings row again
    (now the viewer's to read, as an approved requester) and the methods; until then the options show as loading,
    never "Host hasn't set up payment yet". (Review round 1, 2026-11-20.) A fresh viewer on an open game who is then
    gated by the age range or a full roster still receives the handles in the RPC's answer (nothing renders them):
    those gates are decided beside the settings read, and the RPC answers any caller its own guards let through.
    **Closed by (f): the RPC now also refuses a caller `payment_claim_block` would refuse.**
  - Fails closed: a failed or timed-out policy read is the "Couldn't reach the payment service" Retry, never "no
    approval needed". The policy answers with no row when the payee has no settings row at all; then nothing is
    offered, as before ("Host hasn't set up payment yet"), and PayPal's precondition would refuse such a player
    anyway (HOST_APPROVAL_REQUIRED).
  - PayPal: its config already comes from a public source (`getPayPalCheckoutConfig` → `get_game_host_paypal`), and
    `paypal_payment_precondition` lets this viewer pay, so the button is drawn once the page has a payment setup
    (it needed the settings row before). It still is not drawn without one: a PayPal config alone no longer turns the
    page into an empty "How do you want to pay?" list.
  - Every gate in front of the options is unchanged and still decides first: the entry block (#430/#436), "Before
    you join", the age range, the guardian checks, the manual-claim hold (#440).
  - Still read from the settings row only, so not shown to a viewer who cannot read it until they have paid or been
    approved (then RLS lets them read it): the host's general payment instructions (`payment_instructions`; each
    method's own instructions do come from the RPC), the payment deadline, and `entry_fee` (the page shows the
    game's `price`, as the game page does for that viewer; PayPal charges `entry_fee`, computed on the server). If
    the host changed the fee after creating the game, that viewer sees the old price until they can read the row.
    Exposing these through a public RPC would need a migration and an owner decision; not done here. **Done since,
    for the fee, the deadline and the accepted apps by name (not the instructions): see (f) below (migration
    20261128120000, owner instruction 2026-11-21).**

- (e) **Full game on the pay page (owner decision 2026-11-20, "Continue session as you recommend").** Since #434
  `private_sec.payment_claim_block` refuses a manual claim, and PayPal's precondition refuses checkout, from a player
  not on the roster when the roster count is at least `GREATEST(max_players, 1)` (GAME_FULL), whatever the host
  approved. The pay page only warned ("This game just filled up…") above the host's handles. Built on branch
  claude/pay-fresh-viewer-methods:

  - New block kind `full` in payEntryBlock, with the game page's words for a full roster ("The roster is full — no
    spots left.", `ROSTER_FULL_MESSAGE`). Only a viewer on the roster, and the host, are exempt; a host-approved
    viewer or one with a payment in is still blocked, as the database decides. Asked after the lock rules and
    before the age range (the host's approval would not make room, so "Waiting on host approval" would mislead). It
    outranks the approval card. `rosterIsFull` is the database's count rule.
  - Count: the page's existing source, `hosted_games.joined` (game_participants_sync_count keeps it equal to the
    participant rows), through the store's live count (`useHostedGameJoined`). It answers once the store's first load
    from the database is in, or, for a game this browser had not saved, once the page's by-id lookup
    (`fetchHostedGame`) has read the game from the database (review round 1: the store now records those reads, so
    the count no longer waits for the full list of games). A copy restored from localStorage never counts. Fails
    closed: until the count is known a viewer it could block sees "Loading payment options…", and a failed first
    load of the store (with no by-id read) shows the Retry (which reloads it); a viewer on the roster and the host
    never wait for it.
  - A PayPal payment that fills the last place: the count (hosted_games channel) can reach the page before the
    payer's own place (game_participants channel), or their place event can be lost. After the capture the page
    re-reads the viewer's places (games-store `reloadRoster`) beside their payments, and until that read answers the
    flow counts as loading (`payEntryFlow`), so the page shows "Loading payment options…", never the full block under
    the payment that just went through. If the read finds no place (the server did not roster them), the block shows
    with the refund line: a PayPal payment on this page counts as already paid. (Review round 1.)
  - The block card replaces every payment option and the proof form. A viewer who was already shown how to pay (a
    method picked, or Venmo/Cash App opened from the page) keeps the refund line ("If you already paid, message the
    host to ask for a refund."). The soft warning and `showFilledUpWarning` are removed.

  | Piece          | Where                                                                                                                    |
  | -------------- | ------------------------------------------------------------------------------------------------------------------------ |
  | Decisions      | `src/lib/pay-entry-gate.ts` (`paySetupFrom`, `rosterIsFull`, the `full` block, payEntryView's `roster`)                  |
  | Unit tests     | `src/lib/pay-entry-gate.test.ts` (147; 31 new), `src/lib/roster-placeholders.test.ts` (wiring), `src/lib/games-store.test.tsx` (`reloadRoster`), `src/lib/game-participants-store.test.tsx` (count from a by-id read) |
  | Pay page       | `src/routes/games.$gameId.pay.tsx`                                                                                       |
  | E2E (real RLS) | `e2e/pay-fresh-viewer-methods.spec.ts`: real games, settings and method on the local stack (skips on any hosted project); 5 tests |
  | E2E (mocked)   | `e2e/pay-entry-blocked.spec.ts` (4 new full-game tests)                                                                  |

- (f) **Payment terms before approval or payment, and no handles for a viewer the claim rules refuse (owner
  instruction 2026-11-21, "do all 3 steps as your best recommendation"; migration `20261128120000_game_payment_terms`,
  SQL test 993, rollback `docs/rollbacks/20261128120000_game_payment_terms.down.sql`).** Two gaps from the 2026-11-20
  release record (`docs/release/records/2026-11-20-pay-fresh-viewer.md`, "Left open"): a new player on a paid open game
  saw only the game's price, not the entry fee PayPal charges (`game_payment_settings.entry_fee` wins over
  `hosted_games.price`), the deadline or which apps the host takes; and `get_game_host_payment_methods` still returned
  the host's handles through the API to a viewer the pay page refuses on an open game (outside the age range, a full
  roster, a host's block, a guardian's switch, an ended game). RLS on `game_payment_settings` is **not** changed.
  - `public.get_game_payment_terms(_game_id)`: one read-only SECURITY DEFINER function, `authenticated` only (not
    `anon`, not `service_role`: it answers about `auth.uid()`). At most one row, and only these five columns:
    `entry_fee`, `currency` (`USD`, the only currency BallaCity charges in), `payment_deadline`, `accepted_methods`
    (the TYPES: `venmo`, `cashapp`, `zelle`, `paypal`, `applecash`, `googlepay`, `cash`, `custom`, from a fixed list, in
    the order the host added them, only the enabled ones the game accepts) and `requires_approval`. **Never a handle, a
    label, a link, a contact or any free text**, so not the host's general instructions (which may hold a handle)
    either: those, and the handles, keep exactly the entitlement they had (the settings row, and
    `get_game_host_payment_methods`). PayPal checkout is not a listed method (it is the host's connection, not a row).
  - Empty (the same empty answer as a game with no payment settings, so it says nothing about why) unless: the game
    exists and the caller may see it (the `hosted_games` read rules; a private or hidden game the caller cannot see is
    empty, never "not found"; an invitee of a private game may see it); neither the caller nor the host is suspended
    and no block stands between them **in either direction**; the payee's settings row for the game charges a fee
    (> 0); the payee is a confirmed adult; the caller may coordinate payments (`game_payments_allowed`), passes the
    guardian rule the pay page applies (`game_payment_guardian_ready`, so a minor with a guardian needs the approval
    first) and `private_sec.payment_claim_block` has nothing against them (cancelled or ended game, a guardian's "Can
    join games" switch, the host's block, the age range unless approved or on the roster, closed joining, a full
    roster: #434). The host reading their own game is answered without the caller rules.
  - `get_game_host_payment_methods` only **tightens**: a caller who is not the payee, not on the roster and has no
    claim of their own for the game, and whom `payment_claim_block` would refuse, gets nothing. The payee, a rostered
    player (who still owes for a game that has ended, and keeps the handles) and a payer with a claim in get exactly
    what they got; so does any stranger or approved requester the claim rules let through. An approved requester who
    is not on the roster is tightened exactly where `payment_claim_block` refuses their claim (a full roster, a
    cancelled or ended game, a guardian's "Can join games" switch off): no handles there either, consistent with the
    claim trigger (test 993 pins a full game and a switch off). The SQL test compares it
    with its previous definition for every person against every game (272 pairs): nobody gains a handle, no entitled
    caller loses one, only a refused caller who held handles now gets none. It changes one assertion of test 900
    (a guardian's "Can join games" switch off used to leave the handles visible to a non-rostered 16-year-old; it now
    hides them, as the claim would be refused). **Not changed:** the handles still reach a visible, unapproved viewer
    of an approval-required game through the API (the page holds them back, `payMethodsHeldForApproval`): the owner
    said the handles stay "behind exactly the existing entitlement". Closing that too would be one more condition in
    the same function; an open question below.
  - The app (client, `src/lib/pay-entry-gate.ts` is the one place that decides): `payTermsView` shows the terms only
    to a viewer who does not read the settings row (the row's own values are shown to everyone who does), is not the
    host, and whom the page's own entry check lets through (`payEntryView` clear: never while it is checking, failed
    or blocking). The page can only show LESS than the server said. The pay page shows the entry fee in the amount
    card (the terms' fee in place of the game's price, also on the PayPal button label, the pay links and the proof
    form), "Pay by <deadline>" under it, and, on the "Waiting on host approval" card, "This host accepts Venmo and
    Cash App. The payment details appear once the host approves you." The game page's "Before you join" Payment line
    and its "Payment settings" card say the same (fee, deadline, accepted apps by name), and its fee (button, `isPaid`)
    follows the terms' fee too. After approval or any entitlement the viewer reads the row and the existing view
    appears unchanged. **Fails closed:** the terms are best effort and **off the critical path**: the function not
    there yet (the migration not applied) or an error is "no terms". The pay page starts the read beside the rest
    and does not wait for it (it has no deadline: the terms show when the read answers, however late, and the page
    never shows "Loading payment options" or a Retry because of it); the game page's hook has no timeout and keeps showing today's view until, and unless, the read answers.
    The answer is kept per signed-in account and game (the user id is part of the key), dropped on sign-out, and
    never read for the game's own host. The pages show what they showed before (the game's price, no
    deadline, no apps), never a Retry for this read, never raw error text, never invented terms. The app works with
    or without the migration; deploy the migration before or with the app.
  - Decisions that follow the owner's rules: no guardian or age rule is loosened (every new condition removes an
    answer); nothing is shown to a viewer the page or the server refuses; the host's free text and the handles are
    not exposed earlier; legal text and consent wording untouched.

  | Piece          | Where                                                                                                                           |
  | -------------- | ------------------------------------------------------------------------------------------------------------------------------- |
  | Migration      | `supabase/migrations/20261128120000_game_payment_terms.sql`; rollback `docs/rollbacks/20261128120000_game_payment_terms.down.sql` |
  | SQL test       | `supabase/tests/993_game_payment_terms.test.sql` (102 assertions; `900` changed in one assertion)                               |
  | Decision       | `src/lib/pay-entry-gate.ts` (`payTermsView`, `payTermsMethodsLine`, `PAY_TERMS_APPROVAL_LINE`)                                   |
  | Read           | `src/lib/payments.ts` (`getGamePaymentTerms`, `gamePaymentTermsFrom`), `src/hooks/use-game-payment-terms.ts`                     |
  | Pages          | `src/routes/games.$gameId.pay.tsx`; `src/routes/games.$gameId.index.tsx`, `GamePolicySummary`, `GamePaymentTerms`, `game-policy.ts` |
  | Unit tests     | `pay-entry-gate.test.ts` (+10), `payments-terms.test.ts` (10), `use-game-payment-terms.test.tsx` (7), `GamePaymentTermsView.test.tsx` (6), `pay-terms-wiring.test.ts` (7) |
  | E2E (real RLS) | `e2e/pay-terms-before-approval.spec.ts` (5 tests; local stack only; written, not run when it was added)                          |

## 7. Product decision: should paid joins show "Before you join"?

**Decision (owner, 2026-11-18): Option B**, built in round 5 (section 5e). The pay page asks it before any payment
option, for every entry (the game page's Pay Host link, an invite, a bookmark). Option C (server enforcement) is not
built: nothing on the server requires the acknowledgment yet.

Since 2026-12-31 the dialog's main button names what it does (`joinActionLabel`, src/lib/join-dialog.ts): "Agree &
continue" here, because the player still has to pay; "Agree & request spot" where the host approves; "Agree & ask
parent" where a parent does; "Agree & join" only where the player gets the place at once. The checkbox still starts
unticked. A tap on the button without the tick records nothing and says "Tick the box to continue" at the box, where
the button used to be greyed out. The acknowledgment's wording, version and "legal review required" tag are unchanged.

Today: free joins and request-to-join show it (handleJoin). A paid open game never shows it. A paid approval game
shows it at request time only. Nothing on the server requires it anywhere.

- **Option A: show it on the paid path (client).** Game page: in the `paymentAction` branch, give the Link an
  onClick that, when `needsRiskAcknowledgment({signedIn, isHost, alreadyJoined: viewerCountsAsJoined || isPending,
acknowledgedVersion: riskAckVersion})` is true, calls `e.preventDefault(); void handleJoin();`. `confirmRiskAck` →
  `executeJoinAction` already routes a paid, approval-cleared viewer to /pay (L1016-1022), so no new navigation code
  is needed. Pay page: for a direct visit, read `useSafetyAck(gameId, "participant_risk")` and show the same
  RiskAcknowledgment dialog (or a block card) before the payment options, for viewers not in the flow (reuse
  payEntryBlock's exemptions). Tests: a unit test for the predicate. E2E: the four pay-and-join specs
  (invite-pay-and-join, -confirmation, -verified, invite-deeplink-to-pay) would then need `stubRiskAcknowledged` or
  to click through the dialog, plus one spec that goes through it on a paid game. About half a day.
- **Option B: show it on the pay page only.** One place covers both entries (Link and direct visit). The ack is
  written before the payment options appear. Slightly later in the flow than on free games. About the same effort
  without the game-page change. The specs would still need the stub.
- **Option C: enforce it on the server** (on top of A or B). A BEFORE INSERT check on payment_submissions (player
  claim) and game_participants (self-write) that requires a current-version `participant_risk` row. The version
  constant lives in the app (SAFETY_ACK_VERSION, src/lib/safety.ts), so the database would need the current version
  (a settings row or function). Any client that skips the dialog would then fail. Larger, and needs a migration and
  owner approval.
- **Option D: keep today's behaviour** and record that paying is not gated by the acknowledgment. The pay page
  already shows PaymentSafetyNotice and the refund terms. Document the decision in the spec comment
  (e2e/invite-pay-and-join.spec.ts) so the spec's lack of a risk-ack step is intended.

## 8. Verification

- Round 1 (33fe78f8): `npx vitest run src/lib/pay-entry-gate.test.ts src/lib/spots-urgency.test.ts src/lib/child-policy.test.ts src/lib/guarded-open-join.test.ts`: 4 files, 99 tests passed; pay-entry-gate.test.ts had 12 then (43 in round 3, 61 in round 4).
- `npx tsc --noEmit -p .`: exit 0. `LINT_BASE=origin/main node scripts/lint-changed.mjs`: no file adds ESLint errors. The pay page's 4 existing errors are unchanged: 3 `any` and max-lines.
- E2E (local stack, run-e2e.sh): all 24 spec files that visit /pay, 71 tests: **71 passed** (6.0 min). The specs were
  pay-submission-confirmation, fixture-age-gated-flows, pay-submission-declined, invite-deeplink-join-cta,
  invite-pay-and-join-verified, pay-cta-reaches-success-or-retry, invite-expired, pay-screen-no-cross-host-leak,
  pay-button-navigates, pay-approval-polling-fallback, pay-approval-realtime-only, invite-pay-and-join-confirmation,
  invite-malformed-exp, pay-rejected-confirmation, pay-realtime-delayed-polling-no-duplicates,
  pay-verified-confirmation, responsive-overflow, invite-deeplink-to-pay, pay-only-after-approval-no-duplicates,
  leave-verified-payment-consistency, pay-approval-gate-flips, invite-pay-and-join, pay-blocked-until-approved and
  pay-screen-rpc-and-empty-state.
- Round 1 had no E2E spec for the block card; round 3 added e2e/pay-entry-blocked.spec.ts (section 5d), which
  drives it.

### Round 3 (4f4f6fc0, branch claude/pay-entry-gate)

- `npx vitest run` pay-entry-gate, spots-urgency, child-policy, guarded-open-join, payments-policy,
  use-paypal-checkout-config: 6 files, 142 passed (pay-entry-gate: 43). Plus 11 other files touching the changed
  modules: 138 passed.
- `npx tsc --noEmit -p .`: clean. `LINT_BASE=origin/main node scripts/lint-changed.mjs`: none adds ESLint errors.
- E2E, local stack via run-e2e.sh: e2e/pay-entry-blocked.spec.ts 3 passed (logs/paygate-r3-new.log); all
  e2e/pay-_.spec.ts and e2e/invite-pay-and-join_.spec.ts (19 files, 28 tests): 28 passed, 0 failed, 0 skipped
  (logs/paygate-r3-pay.log).
- Mutation check: with the old cancelled-game exemption put back, the cancelled/approved E2E test fails (card never
  appears; logs/paygate-r3-mutant.log), so the spec does detect the bug it covers.

### Round 4 (7de84011, branch claude/pay-entry-gate)

- `npx vitest run src/lib/pay-entry-gate.test.ts`: 61 passed. `src/lib/games-store.test.tsx`: 18 passed (4 new).
  `npx vitest related --run` on the four changed source files: 8 files, 104 passed, 1 skipped (already skipped before).
- `npx tsc --noEmit -p .`: clean. `LINT_BASE=origin/main node scripts/lint-changed.mjs`: none adds ESLint errors.
- E2E, local stack via run-e2e.sh: e2e/pay-entry-blocked.spec.ts 3 passed (e2e-peb.log). All e2e/pay-_.spec.ts,
  e2e/invite-pay-and-join_.spec.ts and e2e/risk-ack-before-join.spec.ts (20 files, 29 tests): **29 passed**, 0 failed,
  0 skipped, 0 flaky (2.7 min, e2e-r4-all.log).
- Mutation check: with `flow` forced to `"ready"` on the pay page (the round-3 behaviour), pay-entry-blocked (c) fails:
  "Loading payment options…" never shows while the request is held, because the block card is drawn instead.

### Section 6 (branch claude/payment-claim-preconditions, 2026-11-18)

- SQL, private disposable Postgres 16 with `node scripts/db-test.mjs` (as the Database tests workflow runs it): 2687
  passed, 0 failed; `900_payment_claim_preconditions` (numbered 870 before the rebase onto main, which took 870 for `870_availability_expiry_job`) 100 passed, `762_paypal_payment_preconditions` 90 passed
  (unchanged file).
- Negative controls: without the migration (main's replay) 900 errors at its first call; with the trigger dropped 35
  assertions fail; with every writer checked the host and service-role exemptions fail; without the roster exemption 5
  fail; without the approval exemption 3 fail; with the old payment-methods body 4 fail; with the helper granted to
  `authenticated` 1 fails; with PayPal asking the shared rules first 4 fail in 900 and 1 in 762.
- Rollback rehearsal on a copy: refuses unconfirmed; refuses (changing nothing) when `payment_claim_block` was
  changed; confirmed, restores `paypal_payment_block` and `get_game_host_payment_methods` to main's md5s with grants
  intact (762 and 340 pass); the migration then re-applies cleanly.
- E2E, local stack with the migration applied, via run-e2e.sh: every e2e/pay-\*.spec.ts, e2e/invite-pay-and-join\*,
  leave-verified-payment-consistency, fixture-age-gated-flows and invite-fallback-params (21 files, 39 tests): 39
  passed, 0 failed.

### Section 6, review round (rebased onto main 429ac2f2, 2026-11-18)

- Rebased onto main after #430 (pay entry gate). Its `warn` mode told a player who had started paying to "submit proof
  below" under a lock or participation block, which the new trigger refuses; the mode is removed (5b). The SQL test is
  now `900_payment_claim_preconditions` (main took 870).
- SQL, private disposable Postgres 16 with `node scripts/db-test.mjs`: 2720 passed, 0 failed (900: 100, 762: 90).
  Negative controls re-run on the new replay: no migration, 900 errors at its first call (118 errors, 0 ok); trigger
  dropped 35 fail; every writer checked 3 fail and 24 error; roster exemption removed 5; approval exemption removed 3;
  old payment-methods body 4; helper granted to `authenticated` 1; PayPal asking the shared rules first 4 in 900 and
  1 in 762.
- Rollback rehearsal on a copy of the new replay: refuses unconfirmed; refuses (changing nothing) with
  `payment_claim_block` changed; confirmed, restores `paypal_payment_block` (d234777c…) and
  `get_game_host_payment_methods` (0749f4a8…) with grants intact, 762 and 340 pass and 900 errors; the migration then
  re-applies and 900 passes.
- Unit: `npx vitest run` 4252 passed, 22 skipped (412 files).
- E2E, local stack with the migration applied (the function md5s match the replay), via run-e2e.sh: every
  e2e/pay-\*.spec.ts (now including pay-entry-blocked), e2e/invite-pay-and-join\*, leave-verified-payment-consistency,
  fixture-age-gated-flows and invite-fallback-params (22 files): 42 passed, 0 failed.

### Round 5 (branch claude/pay-risk-ack-age, owner decisions 2026-11-18)

- `npx vitest run` (full): 407 files, 4253 passed, 22 skipped (none added here). pay-entry-gate.test.ts: 92;
  use-my-age.test.tsx: 4; PaymentRequiredBanner.test.tsx: 3.
- `npx tsc --noEmit -p .`: clean. `node scripts/lint-changed.mjs`: none adds ESLint errors.
  `node scripts/format-changed.mjs`: formatted.
- E2E, local stack via run-e2e.sh (stack recreated from main's migrations; no migration in this round): all
  `e2e/pay-*.spec.ts`, `e2e/invite-pay-and-join*.spec.ts`, `e2e/invite-deeplink-*.spec.ts`, risk-ack-before-join,
  pay-entry-blocked, plus fixture-age-gated-flows, invite-fallback-params, leave-verified-payment-consistency and the
  two trainers-venue-filter specs (booking sheet): 28 files, **52 passed**, 0 failed, 0 skipped, 0 flaky (4.1 min).
- Mutation checks. E2E: with the pay page's age range dropped (`ageReq: null`) and "Before you join" forced to `none`,
  the two age-range block tests in pay-entry-blocked and pay-risk-ack-before-pay fail (3 failed, 4 passed: the
  approved-viewer age test passes either way, as it should). Unit: each of these fails at least one test: the
  banner's `takesPayment` check removed; `!pending` dropped from unpaidOnGameTakingNoPayment; payRiskAckView showing
  the options while the read waits, or while the flow state loads; the age block's approved exemption removed; an age
  still loading counted as in range; useMyAge ignoring an RPC error.

### Round 6 (review fixes, branch claude/pay-risk-ack-age)

- Fixed: "Before you join" waits for the host's settings (`payRiskAckStep`); a successful ack write lifts the dialog
  even when the re-read fails (`safetyAckQueryKey` + setQueryData); a pending viewer outside the age range on an open
  game gets "Waiting on host approval" (`payAwaitsApproval`); useMyAge is keyed by the signed-in account.
- `npx vitest run` (full): 407 files, 4264 passed, 22 skipped. pay-entry-gate.test.ts: 102; use-my-age.test.tsx: 5.
- `npx tsc --noEmit -p .`: clean. `node scripts/lint-changed.mjs`: none adds ESLint errors.
  `node scripts/format-changed.mjs`: formatted.
- E2E, local stack via run-e2e.sh: pay-risk-ack-before-pay and pay-entry-blocked, 11 passed (4 new tests).
- Mutation checks. E2E: with the three page fixes reverted (settings not awaited, re-read only, age-pending not an
  approval wait) the four new tests fail and the other seven pass. Unit: payRiskAckStep without the settings check
  fails 3 tests; payAwaitsApproval without the age clause fails 1; useMyAge keyed without the user id fails 1.

### Section 6 (d) (branch claude/guardian-adult-manual-claim, owner decision 2026-11-18)

- SQL: `955_manual_claim_guardian_ready` 58 passed. Negative control: with the migration file moved out of the
  replay, 955 stops on "function public.game_manual_claim_guardian_ready(text) does not exist" (0 passed, 1 failed).
- Rollback rehearsal on a scratch replay: refuses unconfirmed (function kept); refuses, changing nothing, when the
  function's definition differs from the migration's (md5); with the confirmation it drops the function and leaves
  the guardian trigger and `game_payment_guardian_ready` in place; a second run refuses (function gone); re-applying
  the migration restores the same definition (md5 `109ac8d2…`) and grants.
- `npx vitest run` (full): 411 files, 4334 passed, 22 skipped. pay-entry-gate.test.ts: 114 (9 new).
- `npx tsc --noEmit -p .`: clean. `node scripts/lint-changed.mjs`: none adds ESLint errors.
  `node scripts/format-changed.mjs`: formatted.
- E2E, local stack via run-e2e.sh, with the migration applied to the stack: all `e2e/pay-*.spec.ts` (including the
  new pay-manual-guardian-hold) and `e2e/invite-pay-and-join*.spec.ts`: 21 files, **40 passed**, 0 failed (3.4 min).
- Mutation check: with `payManualMethodsStep` always answering 'offer_all', three of the four new E2E tests fail (the
  "check says yes" test passes, as it should).
- Review fixes (PayPal kept while the check loads or failed; Payments tab handles; managed-account wording): unit
  `pay-entry-gate.test.ts` 116; full `npx vitest run` 411 files, 4336 passed, 22 skipped; SQL 955 58 passed and the
  negative control unchanged (0 passed, 1 failed without the migration); rollback rehearsed again on a scratch
  replay (refuses unconfirmed; drops with the confirmation, the trigger and `game_payment_guardian_ready` kept;
  refuses a second run; re-apply gives md5 `109ac8d2…`, EXECUTE for authenticated, not anon). E2E, all
  `e2e/pay-*.spec.ts` and `e2e/invite-pay-and-join*.spec.ts`: 21 files, **43 passed** (pay-manual-guardian-hold: 7).
  Mutation check: with PayPal never drawn beside the check's loading or failed state, and with the Payments tab
  always showing handles, the three tests that cover these fail; the other four pass.

### Section 6 (c) and (e) (branch claude/pay-fresh-viewer-methods, owner decision 2026-11-20)

- No migration, no SQL test: client only.
- `npx vitest run` (full): 450 files, 4785 passed, 22 skipped. pay-entry-gate.test.ts: 137 (21 new).
- `npx tsc --noEmit -p .`: clean. `node scripts/lint-changed.mjs`: none adds ESLint errors.
  `node scripts/format-changed.mjs`: formatted.
- E2E, local stack via run-e2e.sh (this branch's migrations, #440's 20261124200000 included): all
  `e2e/pay-*.spec.ts` (including the new pay-fresh-viewer-methods) and `e2e/invite-pay-and-join*.spec.ts`: 22 files,
  **50 passed**, 0 failed (4.5 min).
- Negative control: with the pay page (and spots-urgency) as they were on the base commit, all three
  pay-fresh-viewer-methods tests fail against the real database: the open game shows "Host hasn't set up payment
  yet", the approval game shows the same instead of "Waiting on host approval", and the full game shows no block.
- Mutation check: with payEntryView never treating the roster as full, 4 unit tests fail and the four full-game E2E
  tests (three mocked, one real) fail; the other ten tests in those two files, the rostered-viewer one included,
  pass.

Review round 1 (same branch, reviewer verdict "approve", three low findings, all fixed; client only, no migration):

- (1) A PayPal payment that fills the last place no longer shows the full block under it: the page re-reads the
  payer's places after the capture (`reloadRoster`) and waits for that read (`payEntryFlow`); a payer the server did
  not roster gets the block with the refund line. (2) The roster count answers from the page's by-id read of a game
  the store had not loaded (`fetchHostedGame` records it; `useHostedGameJoined` trusts it), instead of a branch that
  never ran; 6 (e) now says what the code does. (3) On an approval-required game the methods RPC is not called for a
  viewer the host has not approved (`payMethodsHeldForApproval`); it is called after the approval.
- `npx vitest run` (full): 450 files, 4799 passed, 22 skipped. pay-entry-gate.test.ts: 147 (10 new);
  games-store.test.tsx: 24 (2 new); game-participants-store.test.tsx: 6 (1 new); roster-placeholders.test.ts: 7 (1
  new).
- `npx tsc --noEmit -p .`: clean. `node scripts/lint-changed.mjs`: none adds ESLint errors.
  `node scripts/format-changed.mjs`: formatted.
- E2E, local stack via run-e2e.sh: all `e2e/pay-*.spec.ts` and `e2e/invite-pay-and-join*.spec.ts`: 22 files,
  **52 passed**, 0 failed (3.8 min). pay-fresh-viewer-methods: 5 (2 new: a pending player who is approved while the
  page is open, with no methods RPC before; the full block with the store's list of games refused).
- Negative control: with the store not recording by-id reads, the new store unit test and the "list of games
  refused" E2E fail (the page shows the Retry); with the methods never held, both approval-game E2E tests fail on
  "no methods RPC". The PayPal capture itself is not driven in E2E (PayPal's SDK is external): its re-read is covered
  by the unit tests above and a wiring test.

### Section 6 (f) (branch claude/payment-terms-before-pay, owner instruction 2026-11-21)

- Migration 20261128120000 (checked on a local disposable Postgres 16 only; nothing applied anywhere else). SQL:
  993 passes (102); the whole SQL suite on a fresh replay of every migration: 3538 passed, 0 failed (test 900 changed
  in one assertion, above). Negative control: against a replay without the migration, 993 stops at the first call (0 passed,
  1 failed). Mutation checks (17 mutants of the migration, each applied to a replay and run against 993): every one is
  killed: the claim rule dropped from the terms, from the methods tightening, the block, suspension, guardian,
  adult-host and payments-allowed checks removed, the visibility rule removed or the invitee dropped, the roster or
  payer exemption removed, a label leaked into the app list, the fee read from the game price, a free game answered,
  `anon` granted, a disabled method listed, a settings row that is not the payee's believed.
- Rollback rehearsed on a replay: refuses without `app.confirm_game_payment_terms_rollback`; refuses when
  `get_game_host_payment_methods` has changed since; with the confirmation drops the terms function and restores the
  methods function byte for byte (md5 `ea525f29aa2da2aca39d9a797ce8a11e`, the same grants); a second run refuses; the
  migration applies again afterwards (md5 `84f7d766aa961f2230750a4e05b150a8` and `5472b48285447dd3db44cc0e77fb796a`).
- Ledger-route rehearsal (the apply script built as for 20261125200000, on a replay without the file, with a local
  `supabase_migrations.schema_migrations`): a copy with a wrong md5 raised and rolled back (ledger 0, fingerprint
  unchanged 3460|4e5e82fd); the good copy applied (ledger 1); the object fingerprint of the ledger-applied database
  (3461|07a451c6) equals a full replay with the file; a second run stopped on the ledger key.
- App: `npx tsc --noEmit -p .` clean; `npx vitest run` (full) 465 files passed, 4949 passed, 22 skipped. E2E not run by
  the session that wrote it (shared stack, serial phase).

### Bounded waits (branch claude/pay-checks-deadline, 2026-11-28)

- App only, no database change. Unit tests: `src/hooks/use-game-payment-guardian-ready.test.tsx` (33: the deadline,
  a late yes and a late no, Retry cancelling the held request and asking again with a new deadline, Retry after a
  failure, react-query's own new try getting its own deadline, never another viewer's answer, the 15 s re-ask while
  no, the clock per request key, and for both checks the same viewer's previous answer standing in for one stretch of
  at most the deadline: never again on Retry, on a new try after a failure or for a later request key, however often
  Retry is pressed; a new answer has a stretch of its own), `src/hooks/use-pay-roster-count.test.tsx` (19: the
  deadline, the read of the game's row by id each wait sends, Retry reading the row again and the store only once its
  load failed, Retry when the store loaded without the count, a late count, a count lost later after it came in time
  or late), `src/hooks/use-wait-deadline.test.tsx` (8, `useWindowClosed` included),
  `src/lib/hosted-games-store.retry.test.tsx` (6: two full reads out at once),
  `src/lib/hosted-games-store.read-by-id.test.tsx` (8: `readHostedGame` past the saved copy, its count answering while
  the full read is out and after a full read left the game out, the row kept over the answer of a full read sent before
  it, also when that read left the game out, and given up to a full read sent after it),
  `src/lib/hosted-games-store.realtime.test.tsx` (5 new: a read by id answering no game, and putting nothing back into
  the cache, the feed or the saved copy, for a game hidden or deleted while it was out, the game page's lookup by id
  likewise, that answer not counting as a read of the game, and a read sent after a hide still answering with its row),
  `src/lib/hosted-games-store.send-order.test.tsx` (39; 27 of the send-order round: a full read sent after a read by id
  replacing its row or removing it whichever answers first, as the channel's catch-up, an auth event's reload and a
  Retry; a read by id sent before an applied full read keeping nothing and answering the newer row or no game; a read
  by id sent after a full read still winning over it; two reads by id out at once; and a change of identity: a read by
  id or a full read sent before it never applying, the signed-in user's games leaving the feed and the saved copy at
  once, also before anything read the store, after another tab's reset and when the signed-out read fails, this
  device's unclaimed games kept, reporting loading and loading at once also within the pause after a failure, nothing
  dropped from signed out, the first auth event and a USER_UPDATED for the same user not a change,
  `resetPerUserClientState` a change too, and a delete failing after a change putting nothing back; 12 of the
  hidden-game round: a hidden game read by id, which no full read lists, answered and kept after a full read sent after
  it left it out, as the game page's lookup, a game a full read can list still no game then, a newer read replacing the
  hidden copy an older one kept, the copy a newer full read listed answered, an older read answering the game and
  keeping nothing after a full read removed a newer read's row, its count answering while the first load is out, and
  the realtime and identity rules holding for it),
  `src/lib/game-participants-store.test.tsx` (one expectation changed: a game read by id while the first full load was
  out keeps that read's count when the load answers), `src/lib/pay-entry-gate.deadlines.test.ts` (17: payEntryView and
  payManualMethodsStep past each deadline, over every flow state, join state and in-flow case, and `rosterCountState`
  over every store and read state) and `src/routes/pay-entry-deadlines.test.ts` (5, the page's wiring, read from the
  source as pay-terms-wiring.test.ts does). `npx vitest run` (full): 528 files passed, 5699 passed, 22 skipped.
  `npx tsc --noEmit -p .`, `npx vite build` and `npx vite build --mode development`: clean.
- Mutation checks: 66 app-code mutants of the hooks, the gate, the store and the page's wiring, each failing a named
  test, and 14 more of the store's by-id rules from the final review (a read by id never bringing back a game a change
  removed while it was out, a full read keeping a row read by id after it went out), each failing a named test, and 39
  more of the send-order round (the one send counter, a full read against a read by id either way round, two reads by
  id, and every part of the change of identity), each failing a named test, and 20 more of the hidden-game round
  (`fullReadCanList`, when a newer full read counts for a hidden row, its answer with no copy in the cache, the
  realtime, order and identity checks, its send number and its read-by-id mark), each failing a named test; one more
  (`=== null` for `== null` in `fullReadCanList`) changes nothing for a database row, which always carries `hidden_at`.
- E2E on the local stack (probe specs kept out of the repo; every read the screen waits on mocked but auth, only the
  held one never answered, realtime blocked): with `game_payment_guardian_ready` held, the "We couldn't check…" card
  came 6.0 s after the loading card (5.94 s after the request), with Retry and no payment option, handle or proof form
  ever drawn; after the hold was lifted, Retry aborted the held request, sent a new one and reached the payment options
  in 79 ms. Left held, a late answer (8.2 s) moved the card on in 25 ms with no second request. The manual-claim check
  held: the manual-methods Retry card at 6.0 s, PayPal beside it; Retry reached the methods. The roster count's reads
  held (the game from this browser's saved copy, so no lookup of the game itself; the store's full read and the
  count's read by id both held): the Retry card at 6.0 s; Retry read the row by id again, sent no second full read, and
  reached the payment options in 52 ms; a late full read moved the card on. The full read held but the row answered:
  the payment options 1.7 s after the reload, the card never drawn. A guardian approval withdrawn while on the page
  (the request's stamp cleared) with the new check held, for each check: the old yes stood in for 6.0 s, then the card;
  two Retry presses each drew no payment option, handle or proof form, and the card again about 6.05 s after the
  press; with the hold lifted, Retry reached the payment options. Negative controls: origin/main stays on "Loading
  payment options…" 15 s after the loading card, no Retry card, for all three holds; d7dbc50 (before review round 1)
  drew the payment buttons again 43-136 ms after each Retry press, showed the Retry card at 6.0 s with only the full
  read slow though the row would have answered, and on Retry sent a second full read and no read by id. All 25
  `e2e/*pay*.spec.ts` files on the new code: 58 passed, and invite-deeplink-to-pay, the run's first test, timed out on
  the game page's cold "Loading…" before any pay-page code ran; it passed 3 of 3 on a re-run.
- The realtime channel follows the identity (owner decision 2026-11-29, closing the gap "Not covered" listed here
  before; section 5a). App only. `src/lib/hosted-games-store.rejoin.test.tsx` (18 in the first commit, 28 after the
  review round below, 41 after the second, 51 after the third): for a sign-out, a switch of account and
  `resetPerUserClientState`, an UPDATE to user A's private game arriving on the old channel after the change never
  reaches the cache, the feed or `openrun.hostedGames.v1`, and the fresh channel works for the new identity; signing out
  (the reset, then the sign-out) leaves one channel, joined with the publishable key; the join waits until the client
  carries the new session's token, also when a token read the client starts meanwhile would leave the old one, when a
  read answers after a later change (nothing handed over) or fails (the first commit still joined; since the review
  round below it does not); no channel leaks across repeated switches; the page unloading while a join waits leaves it
  unjoined; the fresh channel's catch-up goes out at once beside the old one's, and the old one answering late leaves
  the new one's catch-ups one at a time; no channel before anything read the store; a first channel opened after a
  sign-out waits for the token too; the channel kept when the identity did not change. Against the branch head before
  this change, 15 of the first 17 fail. `e2e/helpers/realtime-game-row.ts` delivers a pushed change to the store's
  newest channel only.
- Mutation checks for it: 28 app-code mutants of the store's channel handling (`openChannel`, `dropChannel`,
  `rejoinChannel`, `joinAsCurrentSession`, `channelTopic`, `ensureRealtime`, the identity checks on changes, statuses
  and the catch-up, `startNewIdentity`), run in a copy of the tree; 27 fail a named test. The one left declares
  `joinedAs` with `let` instead of `const`, which changes nothing at run time.
- Review round on 703bbcc91 (the realtime rejoin). Fixed: (1, medium) an auth event naming another user that
  `trackIdentity` does not count (TOKEN_REFRESHED from `setSession` with an expired token, as when sign-out revokes a
  parked guardian session or a guardian switches back; another tab's TOKEN_REFRESHED arriving after this tab signed
  out; PASSWORD_RECOVERY) left the channel joined while supabase-js moved it to that user's token, so that user's
  private games reached the signed-out cache and the saved copy. The store's auth handler now counts any event whose
  session names another user than the one seen as a change of identity (forgetting the previous user's games when
  one was signed in, and rejoining). (2, low) a failed read of the session's token joined the fresh channel with the
  token the client held, which after a sign-out could still be the previous user's: the join now fails closed and
  reads again (1 s, doubling to 30 s) while the channel is the store's. Recorded: the heartbeat gap and the other
  `trackIdentity` users ("Not covered" in 5a); the test double's header now says where it differs from realtime-js
  (the join's token is recorded at subscribe, removal comes a microtask later), neither of which the store relies on;
  the `e2e/helpers/realtime-game-row.ts` selector (newest `hosted_games:all(:N)` channel) is run by no spec that
  changes identity on the page, the one caller signs in before the page loads. The first commit's message counted 7
  hosted-games-store test files; there are 6.
- Tests for it, in the same file: from signed out, a TOKEN_REFRESHED for a guardian drops the channel, the guardian's
  change on the old channel never lands, and the sign-out after it forgets the guardian's games also when the
  signed-out read fails; a TOKEN_REFRESHED, PASSWORD_RECOVERY or MFA_CHALLENGE_VERIFIED for another user forgets
  user A's games and joins a fresh channel with that user's token (handed to the client also where supabase-js did not
  move it); another tab's TOKEN_REFRESHED for A after this tab signed out lands nothing and the fresh channel joins
  with the publishable key; the join stays unjoined while the token read fails (also when supabase-js's own read
  failed and the client still holds A's token) or handing the token over throws, and joins once a later read answers;
  reads wait 1, 2, 4, 8, 16 s, then 30 s; no further read once the page unloads or a later change drops the channel; a
  client with no token callback joins with the token it holds and is handed none; and the first events (nothing seen)
  and same-user events keep the channel and send no extra load. Against 703bbcc91's store, 10 of the 28 fail (the
  no-callback test pins a branch that commit already had right). The store against the real supabase-js, realtime-js
  and auth-js 2.116 (fake WebSocket and fetch, a probe kept out of the repo): the app's `signOut()` as a child with an
  expired parked guardian session ends with the cache and saved copy holding only the public game; from signed out,
  `setSession` with an expired guardian session then a sign-out leaves none of the guardian's games, with the
  signed-out read failing or answering; a late TOKEN_REFRESHED for A after a sign-out joins the fresh channel with the
  publishable key and A's change lands nowhere; with the session read failing during a sign-out the fresh channel
  never joins (it joined as A before).
- Mutation checks for it: 25 app-code mutants (the new auth-handler rule and each of its guards, the fail-closed join:
  its checks before and after the read, the retry, its timing and cap, the token hand-over; and the earlier channel
  mutants touching the join), run in a copy of the tree against the 6 hosted-games-store test files and
  game-participants-store; 24 fail a named test. The one left reads `supabase.realtime.accessToken` without `?.`,
  which changes nothing with supabase-js (it always has a realtime client); it only keeps test doubles that have no
  realtime client joining after a change.
- Review round 2 (on ef7ef4037). Fixed, for the events `trackIdentity` does not count only (review round 3 below
  extends it to SIGNED_IN and USER_UPDATED): (1, medium) the first round's rule took the event's user as the identity
  seen, also when this tab does not hold that session (another tab's TOKEN_REFRESHED, which auth-js passes on without
  storing it, arriving after this tab signed out or switched). A later real change to that user was then no change:
  after a sign-out and such an event for A, a sign-in as A neither reloaded nor rejoined; holding B, such an event for
  A and then a sign-in as A kept B's private game in the cache, the feed and the saved copy, with the channel still
  joined as B; and holding B, B's own next TOKEN_REFRESHED counted as another change. The store now reads the session
  this tab holds before the new identity's full read and token read go out, and remembers that session's user; until
  that read answers, and for good if it fails, it has seen no one (section 5a). It still forgets the previous user's
  games and leaves the channel at once on such an event, since supabase-js has moved the channel to the event's token,
  so on an event this tab does not hold it shows loading until its read as the session it holds answers. (2, low) the
  "Not covered" sentence on `org-store` and the root query cache said the sign-out and switch-back paths that emit a
  TOKEN_REFRESHED naming another user end in a full page load; only the tab that runs them does, and other open tabs
  keep the signed-out identity there until their next SIGNED_IN or SIGNED_OUT (reworded in 5a).
- Tests for it, in the same file (the test double's auth client now has `getSession`, answering the session in storage
  as it stood when the read was made): after a sign-out, another tab's TOKEN_REFRESHED for A that this tab does not
  hold, then a sign-in as A, reloads and rejoins as A; holding B, such an event for A rejoins and reloads as B, and B's
  own next refresh changes nothing; holding B, such an event and then a sign-in as A leaves none of B's games in the
  cache, the feed or the saved copy; the new identity's full read (also on a Retry) and the fresh channel's token read
  wait for the read of the session, which goes out first; the page unloading while it is out leaves the channel
  unjoined and reads no token; a second such event while the first read is out waits for its own read; a first
  channel opened while it is out waits too; when the read fails or answers an error, the store still reads and joins,
  a sign-in (also back as A) forgets what was read, and the next event naming the held user is a change; a read that
  answers after a later change, or after a reset, sets nothing and lets nothing go. Against ef7ef4037's store, all 13
  new tests fail and the 28 earlier ones pass. The store against the real supabase-js, realtime-js and auth-js 2.116
  (fake WebSocket and fetch, a probe kept out of the repo, the event passed on as auth-js's BroadcastChannel handler
  does): after a sign-out and such an event for A, `setSession` as A joins a fresh channel as A and loads A's private
  game (ef7ef4037: no join and no load); holding B, such an event for A joins as B, and B's `refreshSession` then joins
  nothing (ef7ef4037: one more join); holding B, such an event and then `setSession` as A with A's read failing leaves
  none of B's games (ef7ef4037: B's private game in the cache and the saved copy, the channel still joined as B). The
  earlier probe scenarios (the app's `signOut()` as a child with an expired parked guardian session, `setSession` with
  an expired guardian session then a sign-out, a late TOKEN_REFRESHED after a sign-out, a failing session read during
  a sign-out, a switch of account, two switches while a token read is slow) still leave no other user's games.
- Mutation checks for it: 20 app-code mutants of the new code (taking the event's user, on the read's answer or on its
  failure; taking signed out or the user seen before on a failure; ignoring an error answer; the identity checks on
  the read's answer and before the full read goes; the waits in the full read and the join, and the channel check
  after the join's wait; setting, clearing and resetting the wait; the held path's conditions and what it forgets),
  run in a copy of the tree against the 6 hosted-games-store test files and game-participants-store; all 20 fail a
  named test.
- Review round 3 (on 947186341). Fixed: (1, medium) round 2 read the session this tab holds only for an event naming
  another user that `trackIdentity` does not count. A SIGNED_IN or USER_UPDATED naming another user still set the
  identity seen to that user, also when it was another tab's event, which auth-js passes on without storing it (every
  other tab sends SIGNED_IN on each page load and each time it becomes visible again), so the same two failures
  happened through the more common event: holding B, such an event for A and then a real sign-in as A kept B's private
  game in the cache, the feed and `openrun.hostedGames.v1`, with no reload and the channel joined as B moved to A's
  token; after a sign-out, such an event for A and then a sign-in as A neither reloaded nor rejoined; and holding B,
  B's own next SIGNED_IN after one counted as another change. This was there at ef7ef4037 too. Now every event naming
  another user than the one seen, after the first event, takes the held-session path (section 5a); a SIGNED_OUT, and a
  USER_UPDATED for the user seen, are handled as before. A legitimate sign-in reads that user, so it reloads and
  rejoins once, after that read. Recorded under "Not covered" in 5a: `org-store` and the root query cache keep the
  `trackIdentity` rule, so the same sequence leaves what they read as B there (pre-existing, not changed here).
- Tests for it, in the same file (10 new; 6 earlier ones now let a sign-in's read of the session answer before they
  look, where they held the session reads or counted token or full reads right after the event, and they still pass
  against 947186341's store): holding B, another tab's SIGNED_IN or USER_UPDATED for A rejoins and reloads as B, and a
  sign-in as A then leaves none of B's games in the cache, the feed or the saved copy and rejoins as A; after a
  sign-out, such an event for A and then a sign-in as A reloads and rejoins as A; holding B, B's own SIGNED_IN after
  such an event changes nothing; while the store does not know whose session it holds (a failed read), another tab's
  SIGNED_IN for A is read as the session too; a sign-in as A while such an event's read is out is a change with its own
  read, and the older read's answer sets nothing; a sign-in's full read and fresh channel wait for the read of the
  session; another tab's SIGNED_IN seen first is corrected by this tab's INITIAL_SESSION (this one also passes against
  947186341's store: it pins the sentence in 5a). `src/lib/hosted-games-store.send-order.test.tsx`'s test double now has
  `getSession` too. Against 947186341's store 9 of the 10 new tests fail and the other 115 in the 6 hosted-games-store
  files and game-participants-store pass; the same 9 fail against ef7ef4037's store. The store against the real
  supabase-js, realtime-js and auth-js 2.116 (fake WebSocket and fetch, a probe kept out of the repo, the event passed
  on as auth-js's BroadcastChannel handler does), for SIGNED_IN and for USER_UPDATED: holding B, such an event for A and
  then `setSession` as A leaves A's game and the public one in the cache and the saved copy, joins one fresh channel as
  A, sends both reads as A, and B's change lands nowhere (947186341: B's private game in the cache and the saved copy,
  no join, no read, the channel joined as B moved to A's token); after a sign-out, such an event and then `setSession`
  as A joins as A and loads A's game (947186341: no join, no load); holding B, another tab's SIGNED_IN for B after such
  an event joins nothing and reads nothing (947186341: one more join and reload). A sign-in in this tab, one in another
  tab (the session in storage changed, then its SIGNED_IN), and one from signed out each join one fresh channel as the
  new user and read as that user, as at 947186341. The round-2 probe scenarios still leave no other user's games.
- Mutation checks for it: 11 app-code mutants of the change (the round-2 condition back; USER_UPDATED, or SIGNED_IN,
  left out of the held path; the held path also for the user seen; for a counted event, from signed out or while not
  knowing whose session it holds, the event's user taken; the read's answer ignored for the event's user; no wait for
  the read; nothing forgotten; the event's user taken until the read answers; a USER_UPDATED for the user seen sent the
  held path), run in a copy of the tree against the 6 hosted-games-store test files and game-participants-store; all
  11 fail a named test.

### Sending a claim on a slow network (branch claude/pay-submit-precheck-deadline, 2026-12-03)

- App only, no database change (section 3e). Unit tests: `src/lib/payments-submission.test.ts` (49, 22 new: each
  deadline and what happens past it, the shared budget of the two wording reads, an age read with no answer in the
  time left or an error sending the claim for the trigger to word, a failed session read never taken as signed out,
  the wait for another form's send longer than a send, the look-up by id and player and its
  outcomes, a failed request whatever its code, a lost connection (PGRST001, 57P01, 08006) or a gateway page looked
  up, coded refusals and PGRST000/002/003 not, a throwing insert call looked up, the primary key read back and never
  success on its own, a found claim returned with its status, a claim sent before looked up on a refusal, the session
  read's deadline, `claimMatchesProof` on the stored forms of an amount and a date and on each changed field),
  `src/hooks/use-payment-claim-send.test.tsx` (29: one send at a time, the id kept after an unknown outcome, a refusal
  leaving it as sent as it was, across a closed form, per viewer and game, let go when recorded or listed in any
  status, this form's claim listed after an unknown outcome or a refusal of a re-send making it sent with `onListed`
  once and no second claim, a closed form's claim the page's to report (no form open, or a fresh one, which stays as
  it is and sends a new claim after), a never-sent held id let go with nothing to report, a listing during a send
  waiting for it and looked at again when the send ends, a tap waiting for a closed form's send then sending the same
  claim whatever its outcome, the wait's bound, taps waiting on one send going one at a time under one id (whether
  the send ends or is waited out), a waited-out send holding up no listing and no later tap, a form's own unknown claim
  re-sent under its id after another send got it in, a send refused after a later send leaving the claim as sent, a
  send ending unknown while listed ending as listed, the slow notice; and `useHeldPaymentClaimListing`: a held, sent
  claim reported once in any status, nothing for another viewer or before there is a viewer, an open form's own claim
  left to the form), `src/lib/payment-claim-report.test.ts` (6: "Submitted" and one host alert with what is on file,
  once per claim; the earlier-proof message for every tap it answers; a settled claim said once with no alert; each
  claim its own; a failed alert only logged), `src/lib/image-metadata.client.test.ts` (one more: the same picture
  uploaded again is the same proof under its new path, another picture or a path not uploaded in this session is not)
  and `src/routes/pay-claim-send-wiring.test.ts` (7, the page's wiring, read from the source; the seventh: a send
  that ends after the player went on to another game's pay page leaves that page's list and form alone, and fails
  with the check removed).
  `supabase/tests/990_payment_claim_same_id.test.sql` (13, with a control: no chosen id, two claims).
- Mutation checks: 11 mutants of `usePaymentClaimSend` (no single flight, the id not held before the write, a refusal
  marking the id as sent, only reviewed listings letting the id go, a listing never making the form sent, a listing
  acted on during a send, an unknown send ignoring the listing, a recorded claim keeping its id, `sentBefore` lost, a
  closed form's listed id kept, `onListed` more than once): 10 fail a named test; the last survives because the busy
  flag already stops a second call, so it changes nothing observable. After the second review, 11 more, of the hook
  and `createPaymentSubmission` (no wait for a closed form's send, a listing acted on while it is out, a claim it got
  in sent again, the waiting form's own listing ignored, a closed form's claim not taken over, a never-sent held id
  reported, a finished send left marked as out, the wait unbounded, a failed or throwing session read taken as signed
  out, an age read with no answer taken as the general refusal): all 11 fail a named test. After the third review, 24
  more, of the hook, `reportPaymentClaimIn` and the screenshot comparison (one wait instead of a loop, no wait, a
  waited-out send not marked, the waited-for claim or the form's own unknown claim not taken, a waited-for claim taken
  as never sent, a refusal undoing a later send's mark, the form taking over a closed form's claim, the form or the
  page acting on a listing while a send is out, the page not looking again when a send ends, a send's end not
  signalled, the page reporting a never-sent claim, keeping a reported claim held or acting with no viewer, "Submitted"
  or the host alert or the settled message repeated, the earlier-proof message only once, a settled claim alerting
  the host, screenshots compared by path only, any two digested screenshots matching, two undigested paths matching,
  no digest kept): all 24 fail a named test.
- E2E on the local stack, `e2e/pay-claim-slow-network.spec.ts` (10): `game_payments_allowed` held for good, the claim
  still goes out and the page reaches "Payment sent"; the POST lands but its answer is lost (aborted), the claim is read
  back by id and player, the success toast, one POST, one claim, one host alert; the first POST held for good, "Still
  sending…" at 6 s, "We couldn't confirm…" after the insert's 15 s and the look-up, then the next tap sends the same id
  and the page reaches "Payment sent" with one claim and one host alert; the POST lands, its answer and the look-up
  are lost, then the page's list shows the claim: the success toast and "Payment sent" with no tap, one POST, one host
  alert with the amount on file; the same, then the player changes the amount from $15 to $20 and taps again: 23505,
  the look-up finds the $15 version, the earlier-proof message (not the success toast), one claim at $15 and one host
  alert saying $15; the same, but the re-send's look-up is lost too and the page's list shows the $15 claim: the
  earlier-proof message, one host alert saying $15; the POST lands, its answer and look-up are lost, the player
  closes the form and the page opens a fresh one, then the list shows the claim: the success toast and one host alert
  with no tap, one POST, and the fresh form stays open; with two methods (Venmo and Cash App), the same send, then X
  shows the picker and the list shows the claim: the success toast and one host alert while the picker shows, and
  tapping Cash App opens its form, which stays open with no second toast or alert; a screenshot sent with the claim,
  the answer and first look-up lost, X, the same picture attached to the fresh form (a second upload, a new path) and
  sent: 23505, the look-up finds the claim with the first path, and the success toast (not the earlier-proof message),
  one claim, one host alert; the same with another picture: the earlier-proof message. Negative controls: against
  origin/main's app code the first 3 fail (no POST while the check is held; no look-up after a lost answer; no slow
  notice); with the page's `onListed` removed the fourth fails; with a found claim always reported as this proof, or
  with the host alert taking the form's amount, the fifth fails; with a listed claim always reported as this proof the
  sixth fails; with the page's listing of a closed form's claim turned off the seventh and eighth fail; against the
  second review's app code the eighth and ninth fail, and with screenshots compared by path only the ninth fails (the
  tenth passes in both, as it should). Every pay spec, 69 of 69, passes locally.
- After the fourth review, the seventh test types into the fresh form and checks it is kept (a form that took the
  claim over would close, and the one the page opens again would not have it), and two more tests: with two methods,
  Cash App's form open and typed into when the list shows Venmo's claim, the success toast and one host alert, and
  the Cash App form still open with what was typed; a claim sent from one game's pay page, held, the player goes on in
  the app to another game's pay page (`router.navigate({ href })`, as a notification's link does) and types into its
  form, then the claim lands: the success toast and one host alert, one claim for the first game, and on the second
  game's page no claim shown and its form as it was. These three were not run on the local stack before they were
  pushed (the owner chose to push without that run); CI runs them.

