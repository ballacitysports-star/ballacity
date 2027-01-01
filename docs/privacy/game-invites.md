# WP 2.0: game invitations the server stands behind

Status: **implemented on branch `claude/lucid-franklin-bxb02r`, tested on a scratch database. Not merged, not published, not applied
to production.** Migration `supabase/migrations/20261119100000_game_invites.sql`; test `supabase/tests/880_game_invites.test.sql`
(68 assertions); rollback `docs/rollbacks/20261119100000_game_invites.down.sql`.

First work package of Phase 2 (player-to-game matching). Owner decisions, 2026-11-18: accepting an invitation counts as the host's
approval; a pending invitation lets the invitee open that one private game.

## What was wrong

An invitation was a row in `availability_contact_requests` with `kind = 'invite'`. The server checked only that `game_id` was not
empty:

- anyone who could see a player's post could "invite" them to someone else's game, or to a game that does not exist;
- the title, time and place the player saw (`game_title`, `game_starts_at`, `game_location`, the message header) and the
  notification were whatever the sender's app sent;
- the recipient could rewrite those fields afterwards;
- accepting only flipped a status. The player then sent an ordinary request the host had to approve again;
- an invited player could not open a private game.

## What it changes

| Path                         | Before                                                             | After                                                                                                                                                                                                                                                                                                                                           |
| ---------------------------- | ------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Inviting                     | client insert, `game_id` free text                                 | `game_invite_player` / `game_invite_players` (up to 30): the caller must host the game; the game must be upcoming, listed, open to joins, before its cutoff and have a free place; the player must not already have a place                                                                                                                     |
| Who can be invited           | anyone whose post the sender could see, subject to `allow_invites` | the same post-visibility rule (blocks either way, suspended accounts, minors and unknown ages), `allow_invites`, the messaging rules for minors, a guardian's permission for games, and the game's age range; every refusal about the player is one neutral `INVITE_NOT_AVAILABLE`                                                              |
| Limits                       | none                                                               | one pending invitation per player and game (a repeat returns it); 50 pending per game; 100 a day per host; not again within 7 days of a decline                                                                                                                                                                                                 |
| Notification                 | written by the sender's app                                        | written by the database from the real game (title, sport, time in the game's timezone), linking to `/games/<id>?invite=1&from=<host>&inv=<invitation>&exp=<start>`; a minor's guardians are told                                                                                                                                                |
| Accepting                    | status flip                                                        | `game_respond_invite`: creates the place request if there is none (every insert check applies: declared age, a guardian's permission, the host's blocks) and approves it; roster, payment and per-game guardian approval follow as for any approved player. A game that closed marks it expired; a full one leaves it pending. The host is told |
| Private games                | invisible to the invitee                                           | readable by the invitee while the invitation is pending or accepted                                                                                                                                                                                                                                                                             |
| Old path (`kind = 'invite'`) | any `game_id`, details as sent, editable                           | must name an open game the sender hosts; details copied from the game; message and details fixed after insert                                                                                                                                                                                                                                   |

App: "Send invite" on the Players tab calls `game_invite_player` and shows the invitation's own status with "Withdraw"; the game page
shows Accept and Decline when opened from the invitation; My availability lists pending game invitations; Home's Invitations count
includes them.

## Checked on the sandbox

Applied to `qkukefvzwlyusvspablz` by the ledger route (md5 37c02c55, ledger 55). Leaving out one out-of-repo read rule on
`reputation_insights` that is on the sandbox only (migration `20261118021038`, not in the repository or in production), the sandbox
equals a local replay of the branch (a14ff623, 3360 objects).

At iPhone size with the test accounts, production host blocked (0 attempted): the host invited the player to two games from the
Players tab (reopening the dialog showed "Invite pending" with Withdraw); the player's notifications named the real games and
times; opening one showed Accept and Decline on the game page, and accepting put the player on the roster ("You're approved",
request approved "Invited by the host"); the other was declined from My availability; the host was told of the acceptance. The test
games, post, invitations and notifications were removed afterwards.

## Not in this package

- Bulk invite UI and the host's invited list on the game page (WP 2.1; the server side, `game_invite_players` and the host's read
  of `game_invites`, is here).
- Push notifications for invitations (in-app only, like the WP 1.2 reminders).
- `can_notify`: once any contact request exists between two people, the sender's app could still write arbitrary notifications to
  the other through `createNotificationForUser`. The app no longer does this for invitations; the channel itself is closed in
  `docs/privacy/insights-and-notifications.md`.

## WP 2.1: the host's side (app only)

No database change; it uses WP 2.0's `game_invite_players`, `game_cancel_invite` and the host's read of `game_invites`.

- On the game page, the host of an upcoming game sees "Invite players" (`src/components/game-detail/GameInvitesPanel.tsx`, rules
  in `src/lib/host-invites.ts`): a summary ("2 waiting · 1 accepted"), each invited player with their answer, and Withdraw while
  one waits. Nothing for a game that has started, ended or been cancelled.
- "Invite nearby" opens a sheet listing players whose availability overlaps the game's time, within 25 miles of its place, for its
  sport, nearest first, up to 30 (`players_available_near`, under the read policy: the host sees exactly whom Find Players would
  show them). Players on the roster, already invited or who accepted, and those who declined in the last 7 days are shown but
  cannot be picked. An optional note goes with the invitations; the result says how many were invited and why the rest were not
  (the server's neutral reasons).
- A game without a mapped place cannot be searched by distance; the panel says to add the address.
- Names come from `profiles` as the host may read them; a private profile reads "Player", as in Find Players.
- Checked on the verified sandbox at iPhone size: the sheet listed both test players (1 and 4 miles), "Select everyone available"
  and "Invite 2 players" invited both ("Invited 2 players."), the panel read "2 waiting", Withdraw moved one to "Withdrawn"; axe
  found no WCAG 2.1 A/AA violation in the sheet or the panel; the test game, posts, invitations and notifications were removed;
  no request reached the production host.

## Telling a hidden member how hosts see them (app only)

No database change, and no change to who can read a name. Every new account starts with a private profile, so on "Invite
nearby" and in Find Players most new players read "Player", and nothing told them. An adult whose profile is private is now
told where it matters (`src/components/profile/SeenAsNotice.tsx`): when posting availability ("Others see this post as
“Player”."), on what they posted, and before a first message, with "Show my name to signed-in members" and "Stay hidden".
Show saves `profile_visibility = 'members'` through the same code as the Privacy page. "Stay hidden" is an answer, not a
setting, and saves nothing, with the one exception below; nothing else is written.

- Adults only (the stored cohort, failing closed), and never a managed account: a younger member's visibility stays with their
  guardian's controls. Nothing is shown before the stored setting has been read.
- Before the tap the choice says what showing opens (the name, and a profile with the age, teams and upcoming games). After it,
  it says who can see the profile now.
- Everything said about who sees the member follows what is stored, never a save that is still on its way: the choice and
  the row on Me keep what they said, with "Saving…" on the button, until the save has answered. That includes a save
  that waits for a connection.
- A save that got no answer may or may not have been stored, so the setting is read again. If that read fails too, a notice
  the member has just used stays, says "Couldn't check who can see your profile." and offers "Try again"; it names neither
  "Player" nor the name. Before the member has used it, a failed read still shows nothing.
- Between a Show that got no answer and the read after it, the notice still offers both answers, on settings that may no
  longer be what is stored. "Stay hidden", tapped then, also saves `profile_visibility = 'private'`, so the member's last
  answer holds whatever became of the Show. For who can see the profile, that write can only hide. Like any privacy save
  by the member it also ends the hold on an account that has just turned 18, so that member's team listing opens although
  the profile stays hidden (`docs/age-cohort-at-18.md`, "One-tap saves release the hold as well"). If the save fails too,
  the notice says "Couldn't make sure your profile is still hidden." and then tells what the settings say once they are
  read: hidden (the answer is finished as given), visible to signed-in members (said, with the way to Privacy), or not
  readable ("Couldn't check…"). A Show the database refused changed nothing, so "Stay hidden" after it saves nothing.
- What the quick Show goes back to is the member's own pick, written down in the browser. A pick on the Privacy page is
  written down only for the members the quick Show is offered to (the stored cohort is adult, and the account is not
  managed). A pick of signed-in members there takes an earlier "Everyone" back at the tap, for any member and whether or
  not the save then succeeds. Show in the notice is the same pick and does the same.
- When asking a host for a spot, a hidden member is told "The host will see your name on this request": requests have always
  carried the name (`managed_profile_names`).
- The default for new accounts is unchanged. Whether new adults should start hidden is an open owner decision.

