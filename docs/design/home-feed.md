# Home feed: one place for everything you can join, plus news from what you follow

Status: **owner decisions recorded 2026-11-07.** Built in slices; every slice with a database change goes to the E2E
sandbox first and to production only with the owner's approval, as with P2-1.

## Owner decisions (2026-11-07)

- **F1. Three buckets.** The Home feed shows things you can join on a date, from anyone: pickup games, tryouts,
  clinics, camps, tournaments, open gym. News (announcements, recaps, venue and trainer updates) appears only under a
  **Following** chip. Standing listings (player availability, a trainer's 1-on-1 openings, venue hours) stay in
  Discover, not the feed.
- **F2. News under Following.** Team announcements and recaps are shown only for teams the viewer follows or belongs
  to. Posts from people, teams and venues the viewer follows also appear there (the `posts` work of #321 to #323).
- **F3. Venue events.** Venues can create clinics, camps, tournaments and open gym as events (events stage 5). They
  appear in the feed with the venue's name and badge.
- **F4. Trainer group sessions.** Trainers can post group sessions (a clinic, a camp) as events, shown in the feed.
  Their 1-on-1 openings stay booking requests in Discover. **This replaces P2-1 decision D3**, which kept trainer
  sessions out of the events model entirely.
- **F5. Youth rules apply to every card, whoever posted it.** A youth event's venue stays hidden from people who may
  not see it (D0), signed-out visitors see adult-only events only, seat counts are true, and the minors' caps on posts
  (#321) hold.

## Slices

| Slice | What                                                                                                                                                                                                                | Built on         |
| ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------- |
| A     | `posts` table (person, team and facility posts with audiences and minor caps), brought onto current `main`; the `followers` audience counts entity follows (#317) for team and facility posts                       | #321             |
| B     | App: composer, the Home posts section, posts in the moderation queue                                                                                                                                                | #322             |
| C     | **Following** chip: posts from people, teams and facilities you follow, plus team announcements and recaps for teams you follow or belong to                                                                        | #323, extended   |
| D     | **Type chips** on Home: All · Pickup · Tryouts · Clinics (Camps, Tournaments and Open gym appear once E/F exist). Tryouts and clinics come from `events` (`events_v2`), with the D0 venue rule and true seat counts | new              |
| E     | Venue events: `create_event` for facilities (host kind `facility`), venue staff rules, the create form on the venue page                                                                                            | events stage 5   |
| F     | Trainer group sessions as events (host kind `trainer`); the create form on the trainer page                                                                                                                         | new; replaces D3 |

Status (2026-11-07): A (#363), C (#365) and E (#367) are on production with `network_posts` and `venue_events` on;
B (#364) and D (#366) are merged. F (trainer group sessions) is built on the E2E sandbox behind a new
`trainer_events` switch (off); production waits for the owner's approval.

Slice E notes: venues create events from the venue page ("Clinics, camps & open gym"); the text is AI-screened like
posts, and an event is listed only once approved (held ones go to the superadmin Events queue). The feed shows them
with the venue's name and badge, and a sport filter keeps them (venues list no sports). Waivers stay per team (D2).

Order: A → B → C, and D in parallel (it needs no new tables). E and F follow D, so their events already have a place in
the feed when they can be created.

Slice F notes: a trainer (a `teams` row with kind `coach`) lists group clinics and camps from its page ("Group clinics
& camps"), stored as events with host kind `trainer` and no team, so they never appear on a team's pages. Screening and
moderation work as for venue events. Sign-ups ask for the trainer's own published waiver: `get_event_waiver` shows its
text to a signed-in member, and `register_for_event` signs it with the sign-up. 1-on-1 sessions stay booking requests
(D7). The feed shows them with the trainer's name, and a sport filter uses the trainer's sports.

## The order of Home

One order for everyone, top to bottom (`src/routes/_tabs.feed.tsx`):

1. "I'm available" (WP 1.6), "Needs you now", the family's upcoming games, the shortcuts (Find players, Find games, My
   games, Invitations) and the type chips.
2. The games' heading, the place with the number of games and the Map button, the search and filters, the sport chips and
   the day chips.
3. **The first three games.**
4. The next three tryouts and clinics ("Coming up"), when there are any, then **Posts**: one line "Share an update", the
   newest three posts, the latest highlights and "See all posts" (`src/components/home/HomeInsert.tsx`).
5. "More games": the rest of them, more as the end comes near.

What the member asked for stays in one piece, with step 4 after it: the results of a search, the games they host or
joined, and the map. Pickup shows the games alone; Tryouts, Clinics and the like show their own list and no games, under
the sport chips it goes by; the finished games have none of the blocks.

- **One place for every distance** (`src/lib/geo.ts`): this browser's position, or a place the member typed, else the
  middle of the city on their profile (`src/hooks/use-area-origin.ts`). The line above the search names it, with
  "Change", and the cards, the distance filter, "Nearest first", Find players, Teams, Trainers and the game page measure
  from it. Without one it says "Set location", and a distance that is set hides nothing and is not counted as a filter.
  The place is kept per person in this browser: signing out forgets it, and nobody who signs in after them sees it.
- **The distance** a member sets stays set (it is saved with the filters). Setup asks for it once, "Show games within",
  and an address without one leaves it alone.
- **What a link asks for** holds for that visit, on the way back from a game and after a reload too, and is never saved:
  the sports of "Find tennis games", and from a copied Home address also the order, the distance and the sections of
  whoever copied it. What the member changes there is theirs from then on, and a tap on Home shows their own settings
  again (`useShownFeedPrefs` in `src/lib/default-sports.ts`).
- **How far a member travels** is on their profile and their posts once they chose a distance, in setup or in Edit
  profile: a post says 25 miles while they chose none, or any. The 9 miles that setup used to save for everybody who did
  not touch its slider count as none (`src/lib/distance.ts`). Changing it on the profile changes the distance on Home too,
  and never the other way round, so Edit profile speaks of travelling and not of the games Home shows.
- **The heading** says "Games near you" only when that is true of the first games shown: each is in the member's city, or
  within the distance they set (their filter, else how far they travel, else 25 miles; 50 at most). Otherwise it says
  "Upcoming games" (`src/lib/feed-heading.ts`).
- **The order of the games** is soonest first; games that need players now still lead. "Nearest first" stays in the
  filters. A "nearest" saved before this was the default nobody had to choose, so it counts only once it is picked
  (`sortPicked` beside `sortBy`, as `sportsPicked` for the sports; `src/lib/user-prefs-store.ts`).
- **The day chips** (Any day, Today, Tomorrow, This weekend) go by the calendar of the times on the cards, New York's. A
  game that runs past midnight belongs to the evening it started; a game over several days counts on each of them; a
  series shows its session on that day (`src/lib/feed-day.ts`). The day is a choice for one visit: it is in the address
  (`?day=`) and never among the saved filters, and it counts as a filter, so "Clear all" ends it. The short list of
  tryouts and clinics goes by no day, so it steps aside while one is chosen.
- **The page keeps its place** when a sport, a day or a search changes. A tap on Home, and the switch to or from the
  finished games, start at the top (`src/hooks/use-feed-address.ts`). Back, Forward and a reload find it as it was left,
  with as many games loaded, however long ago that was: the place belongs to that visit in the browser's history
  (`src/hooks/use-scroll-restore.ts`). It is a game, not a number of pixels: the one that was opened, else the first in
  view. The page holds that game where it was for up to three seconds while the rest of Home answers, unless the member
  scrolls, types, or taps on something first. If that takes them away before the game was found, the place is still there
  the next time they come back.
- **Step 4 never pushes the games down under someone reading them.** Each of its parts comes in once it has something to
  show, however long that takes, and only where it moves nothing in view: at the top of the page, while its place is still
  below the screen, or while the page is being held at its place. A part that has nothing to show takes no room, and one
  that is there stays while it is read again, also when that fails.
- **Posts say nothing about having none.** A failed read says so on one line, with "Try again". "Share an update" is not
  there for an account that may not post; its form opens in place with the choice of who sees the post, and closing it
  keeps what was typed until the member leaves Home.

## Post reports

Backlog P1-2a (migration `20261205100000_network_post_reports`, test `565_network_post_reports`). A signed-in member
can report a post on Home with the **Report** (flag) button on someone else's post. The button is not shown on the
member's own posts, on team announcements merged into Following (those are team posts, not network posts), or to
signed-out visitors, who see no posts section. The dialog offers the same reasons, in the same words, as a reported
message, and an optional note of up to 1,000 characters.

The report goes through `public.report_post(_post, _reason, _details)`, never a direct insert (a trigger refuses a
post report written straight into `user_reports` by an API role):

- The member must be able to read the post under the `posts` read rules (audience, a block either way, a hidden team
  or venue, the author's age cap, and approved, not hidden, not deleted). A post that does not exist and one they
  cannot read get the same answer, "That post isn't available.", so a report never tells whether a post exists.
- Nobody reports their own post, including one they wrote as a team or venue ("You can't report your own post.").
- The reason must be one `user_reports` allows. The reported user is the post's author: for a post made as a team or
  venue, the person who wrote it. The report is stored with subject `post`, the post's id (`user_reports.post_id`,
  cleared once the post is deleted for good, by its author, a manager of its team, or with its team, venue or author,
  so the report stays), and the md5 of the post's text at that moment (`user_reports.post_body_md5`). Only that
  fingerprint is kept, never a copy of the text.
- Reporting the same post again while the member's earlier report of it is still open (any status but resolved,
  actioned or dismissed) files nothing only when it adds nothing: the same reason, about the same text, with no new
  note. The dialog then says "You already reported this post for that reason. Our moderators will review it." Anything
  else is a new report, and the dialog says "Report submitted": a different reason (a follow-up such as a child-safety
  report), a new note, or a post edited since. Once a moderator closes a report, the same report again is a new one.
- Only the reporter and moderators read a report; the author never does (the `user_reports` read rules are unchanged).

In the moderation queue (`/admin/moderation`) a post report shows the post as it is now: its text, who it is shared
with, whether it is hidden, deleted by its author or waiting for its check, and a link to the team or venue it was
posted as; the author is linked as the reported user. The author can edit a post after it is reported, so the card
compares the text now with the report's fingerprint and says "Edited after this report: this is not the text that was
reported." when they differ. The reported words themselves are not on the card once the post is edited or deleted;
the reporter's note may describe them. A post that is gone shows "(the post was deleted for good)", without saying
who deleted it. When the queue's read of the posts fails, the card says "Couldn't load the post, so it may still be up.
Reload the queue to check again." rather than that the post is gone.

The existing actions follow one rule for every report type (owner decisions 2026-11-28 a and b: Restore undoes only what
this report's own action did; owner decision 2026-11-29: only as its audit entry records it). It is in
`src/lib/moderation-restore.ts`, and `docs/moderation-restore.md` says how it applies to accounts, games, reels and
messages. For a post report:

- **Remove content** hides the post only while it is not hidden yet (`hidden_at` empty), and resolves the report. On a
  post that is already hidden (a superadmin's hide, or another report's) it changes nothing, and the summary says
  "Post already hidden", so this report never takes over a hide someone else made first. If the hide fails, the action
  fails and the report is not resolved.
- **Suspend** and **Ban** restrict the author only while nobody has (`suspended_at` empty and `moderation_state`
  'active' or 'warned'). On an account that is already suspended or banned (by a superadmin, for an abusive image
  upload, or by another report) they keep that suspension's `suspended_at` and reason, fill in `suspended_at` only
  where it is empty, raise a suspension to a ban, and never lower anything; the summary then ends with "(it was already
  restricted)". **Warn** never lowers a suspension or ban to a warning: on an account that is suspended or banned it
  writes nothing, and its summary is "Warning issued (it was already restricted)" (the warning notification is still
  sent). If a write fails, the action fails and the report is not resolved. That includes the write that resolves the
  report (owner decision 2026-11-29): if it fails and a read of the report shows it is not resolved and as the action
  found it, the action fails with "The action was applied, but this report could not be marked resolved, so the report
  was left as it was. Use Resolve to close it."; if the read shows someone changed it meanwhile (another status or
  `reviewed_at`, or no report), it says the report changed while it ran and to check its status; if that read fails
  too, it says it could not confirm the report was resolved. The queue then reloads. What it wrote stays in place,
  recorded in its audit entry (`metadata.reportResolved: false`), which it writes before it checks again, without
  rewriting the notes; what that check writes gets a second entry. So its Restore can undo it, and another report's
  Restore that undid what it found in place either puts that back or is caught by the check. If no entry could be
  written at all, even one that records no change, the action says Restore on this report cannot undo any change it
  made and Restore on another report may not count this report as having chosen it (on this path only its entries
  record that choice, and Resolve writes no entry of the action). If one entry was written but one that records a
  change (the first for the action's own write, the second for its check's) could not be, the action says Restore
  cannot undo it; a lost entry that records no change, while the other was written, does not change the message. A
  check that rewrites the notes of a resolved report and fails says so after the summary. Suspend, Ban and Warn do the
  same on every report type (`docs/moderation-restore.md`, "What the actions write").
- Each of these records what it wrote in its audit entry: Remove content the `hidden_at` it wrote (`after.hiddenAt`);
  Suspend or Ban the `suspended_at` it wrote, on an account nobody had restricted or filled in where it was empty
  (`after.suspendedAt`), the `moderation_state` it wrote, on an account nobody had restricted or raised to a ban
  (`after.moderationState`), the state that write replaced (`after.previousState`), whether it found the account
  unrestricted (`after.fresh`), and when it ran (`after.actedAt`); Warn when it ran (`after.actedAt`) and, when it
  wrote the warning, `after.moderationState` 'warned'. That is how Restore knows this report's own changes, whatever
  happened to the report since: a second action on it (Remove content then Warn or Ban, or the other way round), a
  status change, or an earlier Restore. A report acted on before this was recorded has only its notes ("Post hidden",
  "Account suspended", "Account banned") and its `reviewed_at`, which its action wrote from the same timestamp, to tie
  it to its change, and such an action could overwrite a hide or suspension someone else made first. Restore no longer
  undoes such a change (owner decision 2026-11-29, stricter than main): it keeps it, writes nothing for it, leaves the
  report as it is, and says where a superadmin undoes it.
- **Restore** on a post report reads everything it needs first: the post, every report about the post and every report
  about the author that is not dismissed, the author's profile, and the audit entries of every moderation action about
  the author (a post report always names the post's author, so these include every Remove content on the post). It
  reads every row of each list, page by page in id order, each page with an exact count of the rows still to come, so a
  server that cuts a response short (PostgREST's max-rows) never hides a report that keeps a change: a flood of reports
  about the author or the post cannot push it out. If any read fails, is cut short and cannot be read on, or needs more
  than 25 pages of 1,000 rows, it changes nothing, leaves the report as it was, and says "Couldn't read what this report
  changed, so Restore changed nothing. Please try again."

  It unhides the post only when this report owns the hide (an audit entry of its own Remove content holds exactly the
  post's `hidden_at`) and no other report keeps it: one resolved or actioned (as before), or one not dismissed that
  chose Remove content (its notes, or its audit entry). A hide that only an older report's notes tie to it (they are
  exactly "Post hidden" or "Post hidden — <reason>" and `hidden_at` is exactly its `reviewed_at`, to the microsecond)
  stays, whatever other reports say: "The post stays hidden: only this report's notes say its Remove content hid it (no
  audit entry records that), and Restore undoes only what the audit log records. A superadmin unhides it on
  /superadmin, Content, Network posts."

  It clears the author's `suspended_at` and `suspended_reason` only by the same rule: this report owns the suspension by
  its audit entry. A suspension or ban that only an older report's notes and `reviewed_at` tie to it stays, with its
  `moderation_state`, whatever other reports say ("The account stays banned: only this report's notes say its Suspend or
  Ban made it (no audit entry records that), and Restore undoes only what the audit log records. A superadmin lifts the
  suspension on /superadmin, Users & profiles, Restore account, but that leaves its moderation state banned, which some
  database checks still treat as restricted (game series copies, availability posts, regular invites, invites back after
  a removal, invite pushes),
  and nothing in the app resets that state."). It sets `moderation_state` to 'active' (or back to 'warned' while another
  report's warning stands, or when the state this report's own action replaced was 'warned' and that warning is not this
  report's) only when this report's own action set it: its latest Suspend or Ban that recorded a state wrote exactly the
  state the account has, and no other Suspend or Ban about the author may have written it since (one that recorded a
  state, or one recorded before actions recorded what they wrote). This also holds once `suspended_at` is cleared: a
  superadmin's Restore account leaves `moderation_state` 'banned', which some of the database's checks still read, and
  Restore on the report whose Ban set it resets it. A `suspended_at` this report filled in on an account already banned
  is cleared, and the ban state, which was there before, stays (the summary says so). A suspension that is not this
  report's keeps everything, its state included. When the state it keeps is this report's own and Restore would reset it
  once that suspension is lifted (its Suspend or Ban raised it on that suspension, or the suspension was made again
  after its own), the summary says so and what to do next: "The account stays banned: its suspension is not this
  report's, but its moderation state is (this report's own Ban set it to banned). Once a superadmin lifts that
  suspension on /superadmin, Users & profiles, Restore account, Restore this report again to reset the moderation
  state." Restore then leaves the report as it is, even when it undid something else (the post), so the report keeps
  counting and keeps its place in the queue. Either way only while no other report not dismissed chose Suspend or Ban
  (its notes, with or without "(it was already restricted)", or its audit entry); otherwise Restore is refused. When
  every action this report owns by found the account unrestricted, another report whose last change came before is left
  out: whatever it did had been lifted by then. Otherwise every such report counts, however old. A state Restore keeps
  names no screen, since none resets it.

  It clears a warning only when this report's own Warn wrote it (its notes are "Warning issued" or start with "Warning
  issued — ", or its audit entry records `moderationState` 'warned'; a Warn that found the account suspended or banned
  owns no warning; notes alone do not count against an audit entry of another report's Warn that records writing it)
  and no other report not dismissed chose Warn, and only while the state is still 'warned'.

  When this report owns a hide, suspension or state that another report keeps, Restore is refused: it changes nothing, leaves
  the report as it is, and says why, naming that report by the reference on its card ("Restore changed nothing and
  left this report as it is. … (report 22222222). Dismiss that report first if its action no longer applies, then
  Restore this one again."). Restore on that other report, when it owns nothing, changes nothing either; the moderator
  dismisses it, and the owner's Restore then undoes its own change, in either order. Each write applies only while
  `hidden_at`, `suspended_at` or `moderation_state` still holds the value Restore read, so a change made in between is
  kept; a post that is not hidden is not written at all. Once it has written, Restore reads everything again and puts
  back anything it undid that another report now keeps (one acted on while Restore ran); if that read fails, it puts
  back everything it undid. An action that found the change in place repeats its own guarded write once its report is
  resolved, so a Restore that read just before is caught from that side.

  Restore marks the report dismissed and writes its summary into the notes only when it undid something, holds nothing
  this report owns (a moderation state its own action set, and an older action's change it keeps, included) and put
  nothing back, and only while the report is as Restore read it (`reviewed_at` unchanged); if another moderator acted on
  it meanwhile, its status and notes stay, and the summary says so. Otherwise the report keeps its status, notes and
  `reviewed_at`, the summary ends "Restore left this report as it is.", and a later Restore can still undo this report's
  own action. If a write fails, the report keeps its status and notes so Restore can run again.

  Restore's summary (the toast, the report's notes, the audit entry) says what it undid ("Ban lifted.", "Post
  unhidden.", "Warning cleared.", "Nothing undone." or "Nothing to undo."), then each thing it kept and why, then, when
  it left the report as it is, "Restore left this report as it is.":
  - the post: "this report's latest action did not hide it", "it was already hidden when this report's Remove content
    ran", "it was hidden again, or this report was updated, after this report hid it", or, for an older action, "only
    this report's notes say its Remove content hid it (no audit entry records that), and Restore undoes only what the
    audit log records";
  - the account: "this report's latest action did not suspend or ban it", "it was already suspended or banned when this
    report's action ran", "the suspension was changed, or this report was updated, after this report's action", or
    (put back) "another report about this account that is not dismissed chose Suspend or Ban", chosen from this
    report's own Suspend and Ban audit entries before its notes (a later action or status change rewrites the notes);
    or, when the state is this report's own, the sentence above; or, for an older action, "only this report's notes
    say its Suspend or Ban made it (no audit entry records that), and Restore undoes only what the audit log records";
  - the moderation state, once `suspended_at` is cleared: "The account stays banned: its suspension is lifted, but its
    moderation state is still banned, and …" "this report's latest action did not suspend or ban it", "Restore cannot
    tell that this report's own Suspend or Ban set it", "it was already suspended or banned when this report's action
    ran", or "another action may have set it after this report's own Suspend or Ban";
  - the warning: "this report's latest action did not issue it", "another report about this account that is not
    dismissed issued a warning", or "only this report's notes say its Warn issued it, and the audit log records another
    report's Warn issuing it".

  The "latest action" wording is deliberate: for a report acted on before its actions were recorded, the rule can read
  only its notes, which its latest action wrote. A summary never starts with an action's summary. Restore's audit entry
  records what it cleared (`metadata.restore.lifted`: the post's `hidden_at`; the account's `suspended_at`,
  `suspended_reason` and `moderation_state`), what it kept (`metadata.restore.kept`) and what it put back
  (`metadata.restore.putBack`), and an account lift gets a second entry on the user. Before Restore runs, the card lists under "Restore keeps in place" what Restore would leave
  hidden, restricted or warned and why, or says that Restore changes nothing while another report keeps this report's
  own action, naming that report; if the card cannot read what it needs (a failed read, or a list cut short that it
  cannot read on), it says so (Restore checks again). A
  superadmin unhides such a post from the content queue (`/superadmin`, Content, Network posts), and lifts a suspension
  on `/superadmin`, Users & profiles, Restore account (`superadminSuspendUser`, which clears `suspended_at` and
  `suspended_reason` only, and leaves `moderation_state` as it is).

  Only Remove content and the superadmin content queue write `posts.hidden_at`: no guardian, consent or screening hide
  does (a post's reach is capped by its author's age when it is read, and the screen's hold is `moderation_status`,
  which Restore never touches), so Restore cannot undo any of those.

- Resolve and Dismiss act on the report as before.

### Known gaps (post reports)

Post reports share Restore's known gaps with every report type; they are listed in `docs/moderation-restore.md`
("Known gaps"): older actions left to a superadmin (owner decision 2026-11-29: stricter than main, and a superadmin's
Restore account leaves the moderation state such an action set, which nothing in the app then resets), a flood of
reports past 25 pages (for the card, across the whole queue page), the audit-log index (deferred, owner decision
2026-11-29: no migration), the audit log as the record of who wrote what, the two clocks, a warning's lack of a
timestamp, a warning owned by notes, and an action's check again overriding a superadmin's lift or unhide made in the
same milliseconds. A change
made while Restore runs is caught by Restore's second read and the action's own check again (see "Restore checks again
after it writes" there), and Suspend and Ban record the state they replaced (`after.previousState`), so Restore goes
back to it rather than to 'active'.

The queue reads `post_id` and `post_body_md5` only where the columns exist, so it keeps working before the migration is
applied and after its rollback (`docs/rollbacks/20261205100000_network_post_reports.down.sql`, which refuses while any
post report exists).
