# WP 1.0: availability privacy foundation

Status: **implemented on branch `claude/lucid-franklin-bxb02r`, tested on a scratch database. Not merged, not published, not applied to
production.** Migration `supabase/migrations/20261114100000_availability_privacy_foundation.sql`; test
`supabase/tests/840_availability_privacy_foundation.test.sql` (86 assertions); rollback
`docs/rollbacks/20261114100000_availability_privacy_foundation.down.sql`.

This is the first work package of the availability-first plan (Phase 1). Availability is about to become the main screen, so the rules
about who can read a post come first.

## What it changes

| Path                                                      | Before (main `0902b87`)                                                                                           | After                                                                                                                                                                                                                     |
| --------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Reading posts (table, Players tab, player page, Realtime) | every signed-in account reads every open post, minors' included; `hidden_at`, blocks and suspensions ignored      | the author and their verified guardian always; others only while open and not hidden, never across a block or from a suspended or banned author, and for a minor or unknown-age author only people who may know them (R2) |
| A minor's stored location and note                        | exact when the author chose it; any note text                                                                     | city at most; a note naming an address, map link or coordinates is refused (`LOCATION_IN_PUBLIC_TEXT`)                                                                                                                    |
| Contact requests and game invitations                     | only blocks and the recipient's privacy setting; triggers in name order, so the block guard answered for any pair | sender must be the signed-in user and able to read the post, addressed to its author; minor-messaging rules apply; every refusal about the recipient is `MINOR_MESSAGING_BLOCKED:recipient_restricted:other`              |
| Author edits to `status` / `hidden_at`                    | allowed (an author could unhide or reopen what BallaCity closed)                                                  | refused for signed-in clients (`AVAILABILITY_FIELD_FORBIDDEN`); server code and definer functions unaffected                                                                                                              |
| Revoking parental consent for a child with a post         | failed: `Invalid status: inactive`, whole revocation rolled back                                                  | works; the post becomes `inactive` and hidden, seen only by the child and the guardian                                                                                                                                    |
| A player changing their own position in a game            | failed: `relation "public.games" does not exist`                                                                  | works; other fields of their place stay locked                                                                                                                                                                            |

The app change in the same commit: `createContactRequest` turns a `MINOR_MESSAGING_BLOCKED` refusal into the one neutral line ("This player
can't receive messages from you right now."), so the contact dialog never shows a raw code.

## Relationship to R2 (#265) and the PRIV stack

R2 was stacked on the unmerged PRIV-2B/2D branches. This migration carries R2's design unchanged, plus the two helpers it needs from that
stack (`private_sec.can_see_minor_name`, `private_sec.text_discloses_location` / `location_tokens`), repointed at the `private_sec` helpers
SEC-2 introduced. Differences from R2: the hidden/block/suspension filters, the post-readability and identity checks on requests, and SEC-2b's
single refusal code instead of per-reason codes. **#265 should be closed as superseded** once this merges; its file must not be applied
after this one. The PRIV-2B/2D files redefine the two helpers with `CREATE OR REPLACE` and the same signatures, so they remain compatible.

## Behaviour change to expect

- Adults no longer see minors' availability unless they share a game, chat, team or organization with them, host or coach them, or are an
  accepted follower. Posts by accounts with no recorded birthday ("unknown age") are treated the same way, so some adults who never entered a
  birthday become invisible in Find Players until they do.
- Hidden posts disappear from the Players tab for everyone but their author.
- Contacting a closed post, a hidden post or a blocker's post gives the neutral line.

## Production apply (separate approval required)

App first (it handles the new code either way), then the migration, recorded in `docs/release/records/` as in batches 4-7: rehearsal on a
replay of `main`, negative control, pre- and post-fingerprint, ledger row. Read-only checks after the apply:

```sql
select polname from pg_policy where polrelid = 'public.player_availabilities'::regclass and polcmd in ('r', '*');
-- expect exactly: Availability visible to permitted viewers
select count(*) filter (where lat is not null or formatted_address is not null or place_id is not null) as with_precise, count(*) as total
  from public.player_availabilities a where coalesce(public.age_cohort_of(a.user_id), 'unknown') <> 'adult';
-- residue for the separately approved blanking run (docs/release/legacy-data-procedures.md, P1)
```

## Residuals

- Existing rows by minors keep stored coordinates until the separately approved blanking run; they are unreadable to unrelated accounts.
- A 16-17-year-old without guardian controls can still contact an adult through the adult's post (R7, #270, is unmerged).
- The note detector is a heuristic; moderators have the scan and scrub functions.
- A refusal still carries one bit (the request was not accepted). It no longer says why.

## WP 1.1: pickup intent and post lifecycle

Migration `20261114110000_availability_intent_and_lifecycle.sql`, test `850` (44 assertions), rollback
`docs/rollbacks/20261114110000_availability_intent_and_lifecycle.down.sql`. Apply after WP 1.0.

- `looking_for` also accepts `pickup` (listed first in the app).
- Statuses `paused` (the author's switch; listed to nobody else, takes no requests) and `expired` (set by server code, WP 1.2).
- `last_confirmed_at`: starts at the apply time for every existing post; the server stamps it when the author resumes, reconfirms or
  changes the times.
- A post stops being listed to others (author and guardian still see it): weekly posts 14 days after the last confirmation; dated posts
  when the last slot ends, in the post's timezone (America/New_York when missing or unknown); slot-less legacy posts at the end of
  `ends_on`, else 14 days after confirmation. A malformed legacy row is listed as before rather than breaking the listing.
- Authors can move their own post only between open and paused, or from expired back to open. `closed`, `inactive` and `hidden_at`
  stay BallaCity's and the guardian's.
- Expect on apply: dated posts whose last date has passed stop being listed at once; every other post has 14 days before it needs a
  reconfirm (WP 1.2 sends the reminder).

## WP 1.3: server-side player search

Migration `20261114120000_players_available_near.sql`, test `860` (26 assertions), rollback
`docs/rollbacks/20261114120000_players_available_near.down.sql`. Apply after WP 1.1. No screen calls it yet (WP 1.5).

- `public.players_available_near(...)` runs as the caller, so everything about who may be seen is the table's read policy (WP 1.0
  and 1.1). It also requires the post to be open, unhidden and not run out, so guardians and authors do not see closed posts in
  results, and it never lists the caller's own posts.
- Matching: sport; intent; skill tiers (a post with no tier for the sport matches any); the time window (default the next 7 days,
  at most 31), with dated and weekly slots turned into real times in each post's timezone; reach both ways (the caller's radius and
  the poster's own travel radius). A malformed slot or date is skipped, never an error.
- Output: one row per person (their earliest matching window), distance in whole miles rounded up (at least 1), nearest or soonest
  first, limit/offset paging with a stable tie-break. It adds no location precision beyond what the table already returns to the
  same caller.
- App: `listPlayersAvailableNear` wraps it. New and edited posts now store a point for their city, rounded to two decimals; the
  database still applies the author's location-privacy setting and stores no point for anyone under 18.

## WP 1.4: "I'm available" and My availability (app only)

No database change; it uses WP 1.1's pause and reconfirm.

- **"I'm available" sheet** (`src/components/availability/QuickAvailabilitySheet.tsx`, logic in `src/lib/quick-availability.ts`):
  sport, level and area come from the profile; the player picks Today, Tomorrow or a date, a time of day, and optionally
  "every <weekday>". It respects the existing posting gate (a player profile with a sport level). "More options" opens the
  full form. The Players tab's "+" and the Mine tab's new "I'm available" button open it.
  - Later change (`src/hooks/use-posting-area.ts`, `src/components/availability/AreaField.tsx`): both posting forms ask
    "Where can you play?", start from the area and the travel distance on the profile, and stop at the field when it is
    empty, because no host near the player finds a post without an area.
    - Only a confirmed adult who decides about their own account has to answer. For a minor, a managed child and an age
      that is not known or under review the area stays optional, as before: the database keeps no position for them. The
      full form does not fill it in for them, and in both forms the field tells them that it is optional and shown on
      the post.
    - A member whose location is set to Hidden is not asked. The field gives way to a line that says why their post has no
      area, and none is sent.
    - "Use my location" (adults only) fills in the name of the city and nothing finer. The device's position is never part
      of a post, which is placed by the name of its area as before.
    - The first area an adult posts with becomes the city on their profile if that has none, and the field says so. The
      update runs only where the city is empty, so it never replaces one. An area with digits in it (a street address,
      say) is not kept.
    - A post without an area reads "Area not given" instead of "Anywhere".
- **My availability** (`src/components/players/MineView.tsx`, rules in `src/lib/availability-lifecycle.ts`): each post shows
  Listed until <date>, Paused, Not listed (run out) or Closed; Pause and Resume; "Still available" for weekly posts within
  three days of running out or already run out; "Pick new dates" for dated posts whose dates passed. The expiry date mirrors
  `private_sec.availability_expires_at` (same test cases as SQL test 850); the database still decides visibility.
- **Install banner**: it sat above every sheet and dialog (z-60) and covered their buttons on phones; it now sits above the
  bottom nav and below dialogs (z-45).
  - Later change (the Home Screen and alerts offer; rules in `src/lib/install-offer.ts`, drawn by
    `src/components/pwa/PwaInstallPrompt.tsx`): the banner no longer opens by itself four seconds into every page, where
    it covered the game page's Join bar and setup's Continue button. It is one line, offered once per account in a
    browser, after a first success (availability posted, a spot requested, a game joined, an invitation accepted, or a
    game published), and only on `/feed`, `/players`, `/teams`, `/trainers`, `/availability` and `/profile`: never on a
    game page, in setup, on a form or on a page with a button bar at the bottom. A spot requested includes a waitlist
    sign-up and, on a paid game with no approval step, a payment claim sent to the host; a PayPal payment counts once
    it puts the player on the roster. On an iPhone browser tab it reads "Get
    game alerts: add BallaCity to your Home Screen" with "Show me how". Where the browser can be asked (Android, a
    computer, and an iPhone once BallaCity runs from the Home Screen) it first reads "Get game alerts on this device"
    with "Turn on", which goes through `requestPushPermission`; on Android the Home Screen line follows. The close
    button is 44 px and closes the whole offer for good; the Alerts tab's own prompt is untouched and stays the way
    back. A managed child's session is never offered it.
  - One exception to "after a first success": BallaCity opened from an iPhone's or iPad's Home Screen shows the
    alerts line once without a recorded success. That copy has its own storage and cannot see a success recorded in
    the browser tab, so it also asks a member who never had one in the browser.
  - The permission pop-up that signing in raised on any page (`OneSignal.Slidedown.promptPush` in
    `src/lib/onesignal.ts`) is removed, so a member is asked once. A prompt configured in the OneSignal dashboard, if
    there is one, is outside the code and has to be switched off there.
  - "Turn on" raises the browser's question at most once per tap (`requestPushPermission`): when the push SDK has
    put the question up and the member closes it without answering, the code no longer asks a second time straight
    after. The same holds when the SDK's opt-in breaks off, since it may have asked first; the next tap then asks
    the browser directly.
  - Every wait on the push SDK has a limit, so "Turn on" never stays busy for good (`src/lib/onesignal.ts`).
    Before the question, a tap waits at most 4 seconds for the SDK to be loaded, started and set up
    (`PUSH_SDK_START_DEADLINE_MS`); after that the SDK counts as out of reach for that tap, its opt-in never runs
    late, and the browser is asked directly. The limit is under five seconds because Safari, and any browser that
    only asks during a tap, counts a tap for about that long. Asked later, Safari answers "denied" without asking
    and leaves the permission unset; that is read as an unanswered question, not as blocked. Once the browser
    allows alerts, the push service has 10 seconds to make the subscription (`PUSH_OPT_IN_DEADLINE_MS`), whichever
    way the yes came: allowed before the tap, a yes to the question the app put up itself, or a yes to the SDK's own
    question (that yes is looked for twice a second while the SDK's opt-in is under way, so up to half a second
    more). After a yes to the SDK's own question, an attempt that broke off or ended with no subscription inside
    that time is made once more, with 10 seconds of its own; one that used the time up is not, since it would
    wait as long again on the same service. In the other two cases there is one attempt. So a tap ends about 10
    seconds after the yes when the push service does not answer, and about 20 at the latest where the attempt is
    repeated. An opt-in that is under way while the question may still be on screen is waited on for a minute
    (`PUSH_ANSWER_DEADLINE_MS`), then the tap ends as unanswered. One gap stays: if the SDK takes the opt-in
    without being set up, no question appears and the button is busy for that minute before the next tap asks the
    browser itself.
  - "Push notifications are on for this device." is said only when the device has a push subscription. Where the
    browser already allows alerts when the opt-in starts (an earlier yes, or the app's own question after the SDK
    was out of reach), the SDK's opt-in only records the choice and registers nothing, and the SDK then reads as
    opted in. `optInOneSignalPushOutcome` therefore has the SDK register the device as well in that case (a call
    that asks nothing once the browser has answered), and takes its answer from the browser (`deviceSubscribed`):
    the browser allows alerts and the site's service workers hold a push subscription
    (`pushManager.getSubscription()`). The SDK's "opted in" is not asked there. It is the member's choice plus
    the permission as the SDK last saw it: true for a device that was never registered, and false for a
    registered one when another open copy of BallaCity took the member's yes first (an older SDK does not catch
    up until the page is loaded again). BallaCity never opts a device out through the SDK, so nothing is lost by
    that. One thing the browser cannot know is whether the push service registered the subscription: where the
    SDK shows the id of one that its service has not taken (an id starting `local-`, which older SDKs show), the
    device is not subscribed. A newer SDK shows no id at all then, and a refusal by the push service after a
    first yes can still read as on there. The Alerts tab reads the device the same way
    (`devicePushSubscriptionState`), so a device that is allowed but was never registered is offered "Turn on"
    again, and that tap registers it. An older SDK can also go on showing that id after its service has taken the
    subscription: when BallaCity is closed or reloaded within seconds of the yes, the registration is sent on the
    next visit, and the id the SDK shows is not refreshed during that visit. The Alerts tab then offers "Turn on"
    once more although alerts arrive; a tap, or the visit after, ends it. (That is with auto-resubscribe off in
    the OneSignal dashboard, a setting the code cannot see. With it on, the SDK also tries to register an allowed
    device each time it starts, so what the tab shows on that visit can differ by version.) Where the browser
    cannot say (no service workers or Push API, or Safari on a Mac, which has an older push of its own that the
    SDK may be using), the SDK's word is taken, as before.
  - One opt-in at a time. A tap that was given up on leaves its opt-in running, and the SDK registers one device
    at a time: it answers a second call at once, with nothing done. Where the browser allows alerts, a later
    opt-in therefore waits for the ones still out, inside its own 10 seconds, and then registers the device or
    finds it registered. A stall that lasts ends as the push service out of reach, with the wording that names
    what helps, and not as "Please try again". Where the browser has still to be asked, the later opt-in does not
    wait: the earlier one may have the browser's question up, and the tap is told at once that alerts are still
    off.
  - Alerts are sent to a member, so the device is tied to one at sign-in (`OneSignal.login`). If the SDK could not
    be reached then, a later "Turn on" ties it after its opt-in (`linkSignedInMember`); before, the subscription
    it made belonged to nobody until BallaCity was next opened. It cannot mend a sign-in that the push service
    refused: the SDK keeps the member it was told about and does nothing when told the same one again. A managed
    child's session is never tied: that device is the guardian's. From the moment of signing out
    (`logoutOneSignal`), before the session itself has ended, nothing on the page ties the device to the member
    who left: not an opt-in that is still out, nor an SDK that is still loading.
  - Known gap, as it was before this change: the push service itself may not hear of a sign-out until someone
    next signs in on the device. The SDK queues its logout and sends it a moment later (up to about a second in
    newer versions, three to six seconds in older ones). Signing out from Settings, the Parent Center or the
    staff menu leaves the page for the sign-in screen, where the SDK is not loaded, and has usually left it by
    then. A logout the SDK has taken is kept in the browser and goes out when the SDK next starts there, which is
    at the next sign-in. Some sign-outs never reach the SDK at all. From a managed child's profile, and for a
    member who signs out before the SDK has loaded, there is nothing loaded to ask. While the SDK is still
    starting up on the page (setting up, then signing the member in), the logout waits its turn behind that and
    is lost when the page is left. "Sign out" on the account-type screen, deleting the account, a session the
    server has ended or refused (a sign-in that was rejected or has run out), and a switch back to the guardian
    whose own session can no longer be restored all end the session without telling the SDK. Until the service
    hears of it, it keeps the device under the member who left, and their alerts can go on arriving on it.
    Closing the gap is a decision of its own, outside this change: finish the logout on the signed-out page
    (which means loading the SDK there), or take the device off the member on the server at sign-out. Either way
    every path that ends a session has to go through it.
  - Once the SDK was out of reach and the browser's own question came back unanswered, or its opt-in broke off,
    every later tap on that page asks the browser first, until an opt-in shows the SDK runs again.
  - The offer's line goes away with a note that alerts can be turned on in Inbox, under Alerts, and a failed
    attempt says it can be tried again there. One failure needs more: when the browser allows alerts but the push
    service cannot be used from the device (a weak or dropped connection, an ad blocker, a privacy setting),
    tapping again on the same page rarely helps and the Alerts tab may have no button to offer while that lasts.
    The offer's note names what helps first and the way back after it: "Check your connection, close and reopen
    BallaCity, then try again in Inbox, under Alerts. An ad blocker or a privacy setting can also stop them."
    (the offer does not come back; opening BallaCity again registers the device by itself where the SDK had
    already saved the registration and only has to send it, or where auto-resubscribe is on in the OneSignal
    dashboard; otherwise it takes another tap). The Alerts tab and the operators' push button say "Check your
    connection, then close and reopen BallaCity. An ad blocker or a privacy setting can also stop them." for that
    failure, whether or not the browser allowed alerts before the tap: all three go through
    `requestPushPermission` and nothing else. These notes have three steps to read, so they stay up for 12 and 10
    seconds (`ALERTS_BLOCKED_NOTE_MS`, `PUSH_UNREACHABLE_NOTE_MS`), not a toast's usual four. The operators'
    button stays on screen. The Alerts tab's prompt stays where the browser allowed alerts before the tap. After
    a first yes with the push service not set up on the device, the prompt goes (what the device has is unknown
    then) and comes back once the service is ready: the tab goes on looking, every two seconds at first and then
    every five, for a little over two minutes, and each time BallaCity comes back to the front.
  - The offer says each answer in words it holds itself, so nothing is loaded between the answer and the note. A
    yes and a no are the Alerts tab's sentences, kept equal by a test. The other three (a closed question and the
    two failures) are its own: they name the way back, which the Alerts tab's do not need to. The Alerts tab's
    prompt stays up after a closed question, as before, and now says "Push notifications are still off. Tap Turn
    on to try again." so that a tap never ends with nothing said.
  - What it remembers is per account and per browser (`ballacity.install-offer.<user id>` in localStorage: three
    true/false values, nothing else) and is not saved to the account.
- Checked against the verified sandbox at iPhone size: post, listed-until date, pause, resume and remove all saved; the test
  account's profile was restored and the test post removed; no request reached the production host.

## WP 1.5: Find Players on the server search (app only)

No database change; it uses WP 1.3's `players_available_near`.

- With the viewer's location (device or a typed place), the Players list comes from the server search: real distance
  within both the viewer's radius (the distance filter, else 25 miles) and the poster's travel radius; the "When" filter as
  a real time window (`src/lib/availability-window.ts`: today to midnight, the next 7 days, the weekend, or two weeks ahead
  for "any"); intent; one sport when exactly one is picked. Nearest and Soonest keep the server's order. Pages of 30 with
  "Load more". Posts saved before locations were captured are still listed, after the located ones.
- The search, the sport and skill chips, the age filter and the text search still narrow the page in the browser; the
  card, the author details and the read rules are unchanged (`listAvailabilityNear` reads the posts the search returned,
  under the same read policy).
- Each card from the server search leads its location line with "N mi away" (whole miles, rounded up, as the search
  returns them); cards without a measured distance read as before.
- Checked end to end on the verified sandbox after WP 1.3 was applied there: a second test account's post near Buford was
  found 1 mile from a searcher, the list read "1 player available" and the card "1 mi away · Buford · up to 25 mi"; the
  test post was removed afterwards and no request reached the production host.
- Without a location the list is the newest posts, as before. If the search fails (an older database, a network error)
  the page falls back to that list for the visit instead of showing an error; checked on the sandbox before WP 1.3 was
  applied there (the search answered 404, the page listed posts, no error shown).
- Later change (one place for every distance, `src/lib/geo.ts`): without a position the search runs from the middle of the
  city on the viewer's profile, and the cards then say "about N mi away". The line under the title names the place the
  list is measured from, with "Change", or says "Newest posts" with "Set location". At the end of a list measured from a
  place, "Show players everywhere" lists the newest posts instead, until a distance or a place is set or the app is loaded
  anew. When the newest posts cannot be read either, the page says so, with "Try again". The viewer's place is kept in the
  browser alone (`src/lib/stored-location.ts`): it goes out with a search, no table holds it, and signing out forgets it.

## WP 1.2: expiry and "Still available?" reminders

Migration `20261118100000_availability_expiry_job.sql`, test `870` (33 assertions), rollback
`docs/rollbacks/20261118100000_availability_expiry_job.down.sql`. Apply after WP 1.1.

- An hourly job (`sweep-availability-lifecycle`, pg_cron, minute 23) runs `private_sec.sweep_availability_lifecycle`. Clients,
  visitors and server code cannot call it; only the scheduler does.
- **Reminder:** when a weekly or open-ended post is within three days of running out, its author gets one in-app notification,
  "Still available to play?", naming the sport and the day it stops being listed (in the post's timezone), linking to My
  availability. One per confirmation: tapping "Still available" starts a new cycle. Dated posts get none. It goes to the author
  only, minors included (it is about their own post), and follows the "Game reminders" switch. No push yet.
- **Expiry:** an open post that has run out becomes `expired`. Visibility does not change (WP 1.1's read policy already hides it);
  the author sees "Not listed" and can reopen it. Paused, closed, inactive and hidden-by-BallaCity states are never touched; a post
  whose run-out time cannot be computed is left as it is, and a legacy row a validation trigger refuses is skipped, not fatal.
- `private_sec.availability_reminders` records which confirmation was reminded; clients cannot read it, and rows go with their
  post.
- Expect on apply: production's posts were confirmed at the WP 1.1 apply (2026-11-14), so weekly ones get their reminder from
  2026-11-25 and are marked expired on 2026-11-28 unless the author confirms.

## WP 1.6: Home, availability first (app only)

No database change. `src/components/home/AvailabilityHome.tsx` at the top of Home (`/feed`): the card first, then "Needs you
now" and the family's upcoming games, then the shortcuts. Rules in `src/lib/home-availability.ts`.

- **Card:** with nothing listed, a large "I'm available" card that opens the quick sheet (or, without a player profile, My
  availability with its setup notice). Once listed, where the member's availability stands, with My availability's own rules
  (`listingFor`): "You're available · Basketball · Listed until …", or "Still available to play?" with "Still available" in one
  tap when a weekly post is about to run out or has run out. Dated posts whose dates passed are left to My availability.
- **Shortcuts:** Find players (the Players tab); Find games, which uses Home's own games list (`/discover` only redirects
  to Home): it sets the feed's "My games" filter back to everyone's, on any day, and scrolls to the list; My games, a link to the
  member's own "Upcoming" list on Me (`/profile#my-games`: the games they host, joined, were approved for, asked to join
  or wait on, by date), which never filters Home's list (left out for a guardian's account, whose Me tab is the Parent
  Center and has no such list); Invitations (My availability), with the number of pending invitations and contact
  requests to the member.
- **Who sees it:** signed-in members; not in parent mode. It reads only the member's own posts and requests, under the same
  read policies.
- **Switch:** `app_settings` `home_availability_first`, public, set in Super admin (Ops, "Availability-first Home", audit
  logged). On unless the row is `{"enabled": false}`; a failed read keeps it on. The feed below never changes.
- Checked against the verified sandbox at iPhone size: empty, about-to-run-out ("Still available" moved the end from Nov 19
  to Dec 1) and switched-off states; axe found no WCAG 2.1 A/AA violation in the section; the test post and the switch row
  were removed; no request reached the production host.
