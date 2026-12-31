# Held push notifications (minor curfew) and the flush call

A push for a minor that arrives inside their quiet window is not sent. It is
stored in `scheduled_notifications` with a `deliver_after` time (the in-app
notification is written at once). So is any push whose minor-safety check could
not be made: it is held with `deliver_after` set to now, and checked again
before it goes out. Nothing sends a held push later unless something calls the
flush endpoint, so **a scheduler must call it**; without one, held pushes never
go out.

## Before a push goes out (`deliverPush`, `src/lib/push.server.ts`)

The app's pushes go out through `deliverPush` (game reminders, notifications
sent from the app, guardian prompts; the test push in the superadmin Ops tab
(`PushTester`, `sendTestPushToSelf`) and the flush below send on their own). It
first asks `curfewGateFor`
(`src/lib/push-curfew.server.ts`), which reads the active age policy
(`app_settings`), the recipient's profile (age cohort, time zone) and their
guardian controls (`child_controls`):

- Guardian switched the child's notifications off: not sent.
- A minor inside their quiet window: held until the window ends
  (`reason` `minor_notification_curfew`).
- **Any of the three reads fails** (answers with an error, or throws): the gate
  fails closed. The push is held with `deliver_after` = now (`reason`
  `curfew_check_failed`) and the flush below reads the settings again before
  sending it. A failed read cannot tell a minor from an adult, so this holds
  anyone's push, adults' included; it is never sent on a guess. (Before, a
  failed profile read made a minor look like an adult and the push was sent.)
- If the hold itself cannot be written to `scheduled_notifications`, the push is
  not sent and the log row says `failed`, `queue_failed`.
- A push with `expiresAt` that would be delivered at or after it (now, or when
  its hold ends) is dropped: not sent, not held. Game reminders pass the game's
  start. The flush does not check the expiry again (`scheduled_notifications`
  has no column for it), so a held push can still arrive late when:
  - its quiet window moves, and the flush waits for the new end;
  - its settings check keeps failing through the flush's retries;
  - it was held because the settings check failed: held with `deliver_after` =
    now, it passes the expiry check, and if the flush then finds the minor
    inside their quiet window, it moves the push to the end of that window
    without checking the expiry.

Each outcome writes a `notification_delivery_log` row: `sent`, `failed`, or
`skipped` with the reason in `error` (`guardian_notifications_off`,
`minor_notification_curfew`, `curfew_check_failed`, `expired`,
`no_subscribers`, `not_configured`). When the caller names the in-app
notification (game reminders do), the row's `notification_id` links to it.

### What the member sees

The notifications panel shows a "Push delivery issue" banner for failed and
skipped pushes of the last 7 days (`src/lib/push-delivery.ts`). Held pushes
(`minor_notification_curfew`, `curfew_check_failed`) and `expired` ones are left
out: they are not a problem the member can fix. `no_subscribers` still shows: it
tells them to turn push on.

## The scheduler (P2-7)

`supabase/migrations/20261108160000_scheduled_jobs.sql` schedules it with pg_cron every 5 minutes
(`flush-held-notifications`), next to `send-game-reminders` (`/api/public/reminders/run`, game
reminders, below) and a daily `purge-app-error-events`. The jobs call the app through
`private_sec.worker_post`, which reads the secret from Vault and the app's address from the
`worker_base_url` setting or, when that is empty, from the existing reels job. pg_net waits 5
seconds for the answer.

## Game reminders (`src/lib/game-reminders.server.ts`)

`send-game-reminders` runs the same sweep the app runs for a signed-in player (on load and every
5 minutes while the app is open). A run:

1. Reads the games that start in the next 8 days, soonest first, then those games' reminders: 50
   games a request and six requests at the same time, so 300 games take as long as one. Cancelled
   games are skipped. Every read is paged, so the API's 1000-row cap never cuts one short, and
   rows left by past games are never read. The first page asks for the total, so a read that fits
   in one page is one request. The soonest 300 games' reminders are always read; after half the
   run's time no more are, to leave time for sending, and the games not reached are reported. The
   app's own sweep starts from the player's reminders, past ones included, and then reads their
   games in the same way.
2. Finds each reminder's due window: the **smallest** window that has opened and was not sent. A
   player who joins 100 minutes before a game with reminders at 1 day and 2 hours gets one
   reminder, for the 2-hour window; the 1-day window passes with it. A smaller window that opens
   soon goes with it too: within 15 minutes, or a ninth of the window when that is longer
   (2 hours 40 minutes for 1 day, as far as "starts in 1 day" still reads true). A player who joins 125 minutes before that game gets
   "starts in 2 hours" once, not again 5 minutes later when the 2-hour window opens; one who
   joins 25 hours before a game with 1 week and 1 day gets "starts in 1 day" once. Nothing is
   sent before a window has opened. The app saves and offers only the lead times still ahead
   (`remindersAhead`, `src/lib/game-reminders.ts`), so a player who joins 100 minutes before a
   game no longer has a window that had passed before they joined; this rule covers rows saved
   earlier, and windows that pass while a request waits.
3. Takes on at most 100 due reminders, soonest game first, and reads with one query each: the
   games' roster (`game_participants`), their open join requests (`join_requests` with status
   `pending` or `approved`), the games' payment settings (`game_payment_settings`), the players'
   active guardian links (`guardian_links`), and the players' notification preferences.
4. Decides who gets a reminder:
   - a place in the game, or a request the host approved for a game with no fee: the in-app
     reminder and a push. The fee is the app's: the entry fee in the newest payment settings of
     the game's payee (its host), or else the game's price. Nothing on the server puts an
     approved player of a free game on the roster (the game page does when they next open it),
     and they were told "You're in". A player with an active guardian link also needs their
     guardian's approval on the request (`guardian_approved_at`), as the game page and the roster
     gate require;
   - any other open request (pending, or approved with a fee to pay or a guardian still to
     approve): the in-app reminder only;
   - neither (declined, withdrew, left, removed): nothing, and their reminder row for that game
     is deleted, unless they saved it again after the run read it.

   If the roster, the requests, the payment settings or the guardian links cannot be read, the
   run fails without sending or deleting anything, and the reminders stay due.

5. Goes through the reminders in order until the run has taken 3 seconds. For each, it claims
   it (so the scheduler and the app, or two runs, send it once; the claim passes the larger
   windows too) and writes the in-app notification: `<game> starts in <time left>`, worded from
   the minutes actually left ("1 hour 40 minutes", "2 hours", "1 day"), the start time, the
   venue, and a link to the game. If the write fails, the claim is given back, nothing is pushed,
   and the next run tries again. Reminders it did not reach stay due for the next run.
6. Then pushes, 4 at a time, with `deliverPush`: the same title; the start as weekday, date and
   time in New York time, never "Today" or "Tomorrow" (`Mon, Nov 9 · 6:00 PM`, or
   `Tue, Nov 10 (all day)`); the game link; and the game's start as `expiresAt`. The venue is left
   out, so a lock screen does not show it (the title is the host's, as written). No push when the
   player switched Game reminders push off (`notification_preferences.prefs.gameReminders.push`,
   read with the app's own merge rules from `src/lib/notification-prefs-core.ts`; on when not
   set), or when the preferences cannot be read.
7. `deliverPush` then applies the checks above: quiet hours, the guardian's switch, the fail-closed
   hold, and the expiry, so a minor's reminder held past the game's start is dropped.

The response is `{ ok, sent, checked, pushed, removed, deferred }`: in-app reminders written,
reminders with a game ahead, pushes handed to `deliverPush`, rows deleted, and due reminders left
for the next run.

Three more counts appear only when they are not 0, and each makes the run answer 500 with a code,
so it is filed in the superadmin error view: `failed` (`reminder_write_failed`), a claim or an
in-app notification that could not be written, tried again on the next run (unless the claim went
through and only its answer was lost); `lost` (`reminder_lost`), a claim that could not be given
back after a failed write, so that reminder may never be sent; and `unreadGames`
(`reminder_reads_incomplete`). An attendance prompt that could not be sent counts as
`attendancePrompts.failed` (`attendance_prompt_failed`) in the same way. The app's own sweep for a
signed-in player files `reminder_write_failed` and `reminder_lost` too, as `flushMyDueGameReminders`
and also at most once every 30 minutes: the scheduled run can't see a reminder that sweep claimed
and did not write.

The server runs in UTC. The push's day and time are formatted in `America/New_York`, the zone the
app uses for every game time (`src/lib/format.ts`), with no zone label, as on the game page. The
in-app reminder's body uses the same dated line, because it is stored and may be read on a later
day.

A reminder reaches a phone while the app is closed only when the player has a push subscription
on it; without one, the log row says `no_subscribers`. A push sent straight away that fails is not
retried (a held one retries as below). Either way the reminder is in the app's notifications. A
held reminder keeps the title worded when it was due ("starts in 2 hours").

## The call

- `POST /api/public/notifications/flush`
- Header `x-worker-secret: <the worker secret>` (or `Authorization: Bearer <secret>`).
  The secret is `REELS_WORKER_SECRET` on the site or the `reels_worker_secret`
  entry in Vault. It is shared with the reels and payment-hold workers.
- Every 5 minutes is enough: a push goes out at most about 5 minutes after its
  quiet window ends.
- Safe to retry or to run from two schedulers: each row is claimed before it is
  sent, so overlapping calls send it once.

## What a call does (`src/lib/notification-flush.server.ts`)

For each queued row that is due (up to 50 per call), oldest first:

1. Claims it. If another call got there first, it is skipped. If the claim itself fails (the
   update answers with an error, a network failure or a gateway 502/504 included, or the call
   throws), the row is not sent and nothing else is
   written to it: it stays queued and due, and the next call takes it again (`claimFailed`, below).
   The call then goes on with the rest of the batch in the same run, and sends each row only after
   that row's own claim succeeds. (Before `claimFailed` was added, a claim that threw ended the
   call, and the rest of the batch waited for the next run.)
2. Checks the recipient's settings **now**, not as they were when queued:
   - guardian switched notifications off: the row is `cancelled`, nothing is sent;
   - still inside a quiet window (or the window moved): the row waits for the new time;
   - the settings lookup failed (any of the reads answers with an error or throws): the row is
     held and retried, never sent on a guess.
3. Sends through OneSignal. A failure, or a failed settings lookup, retries after 5, 10, 20, 40
   minutes, then the row is `failed`.
4. Records the outcome in `notification_delivery_log`.

## The response, for monitoring

```json
{
  "ok": true,
  "processed": 3,
  "sent": 2,
  "rescheduled": 1,
  "cancelled": 0,
  "retrying": 0,
  "failed": 0,
  "skipped": 0,
  "claimFailed": 0,
  "overdue": 0,
  "unsettled": 0
}
```

- `skipped` counts rows another call claimed first (two schedulers, or a call that overlapped the
  last one), or whose claim answered with no rows and no error. That call handles them; it is not
  a failure. Nothing is sent for a skipped row.
- `claimFailed` counts rows whose claim failed: the update answered with an error or threw. They
  were not sent and nothing else was written to them; they stay queued and due, and the next call
  takes them again. Any failed claim, an error answer or a throw, may already have been applied
  with its answer lost: supabase-js returns a network failure as an error answer, and a `502` or
  `504` can come after the database applied the update. Such a row has one more attempt, is still
  queued and due, and is taken again by the next call. The attempt is not given back, because that
  write could undo another call's winning claim and let a third call send the row twice. A failed
  claim does not end the call: the rest of the batch is handled in the same run, each row only
  after its own claim succeeds (before `claimFailed` was added, a claim that threw ended the call;
  see step 1 above).
- `overdue` counts queued rows more than an hour past due (a count only, not capped). It is
  `null`, never 0, when the count could not be read (an error answer, a throw, or an answer
  whose count is missing or not a whole number).
- `unsettled` counts rows whose status write failed (a sent row's is tried twice). They stay
  queued and a later call takes them again, so a sent one can be pushed twice.

A call with any `unsettled`, any `claimFailed`, or `overdue: null` answers `500` with these counts
and `"ok": false`. Its `error` names each failure that applies, in this order, joined by `; `:
`settle_failed`, `claim_failed`, `overdue_read_failed` (for example
`"settle_failed; claim_failed"`). The rows the call did handle stay handled. The caller is pg_cron
through pg_net, which does not retry: the next call is the next 5-minute run, so a `500` adds no
calls, and a row whose claim failed was not sent, so taking it again sends it once.

Alert when `overdue` is above 0 on consecutive calls (queued rows more than an
hour past due: the scheduler or the provider is down), when `overdue` is `null`
(the count is unknown, not 0; the call answers `500`), when `claimFailed` or
`failed` rises, or when the call stops arriving. A `401` means the secret is
wrong; `500` carries the error text. A `500` is also filed in the superadmin
error view as `flush-held-notifications: <error>` (scrubbed), under the endpoint's path, the
same error at most once every 30 minutes; a `401` and a call that works are
not. `send-game-reminders` does the same for `/api/public/reminders/run`: one
row per failed run, `send-game-reminders: <error>`, where `<error>` lists each
failed job's message, separated by `; `. See "Worker failures in the error
view" in `docs/scheduled-jobs-health.md`.

## Needs ONESIGNAL_REST_API_KEY

Without it, due rows are marked `failed` with `not_configured`.
