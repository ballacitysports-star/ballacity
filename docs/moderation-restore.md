# Restore in the moderation queue

Status: **app code only, no migration.** Owner decisions 2026-11-28 (a) for post reports and (b) for every report type.
Owner decision 2026-11-29 (PR #491, "Implement as you'd recommend"): an older action is no longer undone by its notes
(below), the action's own write that resolves the report is checked like its other writes, and the audit-log index stays
deferred. The rule lives in `src/lib/moderation-restore.ts`. `applyModerationAction` in
`src/lib/moderation.functions.ts` runs it, and the queue card (`/admin/moderation`) runs the same rule. Post reports are
described in detail in `docs/design/home-feed.md` ("Post reports"); they follow this rule exactly.

## The rule

**Restore undoes only what this report's own action did, and only while nobody has changed it since.** A suspension,
ban, warning or hide that another report (not dismissed), a superadmin or anything else made stays as it is. A hide or
suspension is this report's own only as its audit entry records it: one that only a report's notes and `reviewed_at`
tie to it (an action taken before actions recorded what they wrote, which could overwrite an earlier hide or
suspension) stays too, for a superadmin (owner decision 2026-11-29, "Older actions" below). That is stricter than main,
which undoes it.

A report **owns** a change when its own action made it and the row still holds exactly that value:

- **Audit entry.** Every action records what it wrote in its audit entry: Remove content records the hide it wrote
  (`after.hiddenAt`). Suspend or Ban record the `suspended_at` they wrote, on an account nobody had restricted or
  filled in where it was empty (`after.suspendedAt`), the `moderation_state` they wrote, on an account nobody had
  restricted or raised to a ban (`after.moderationState`), the state that write replaced (`after.previousState`:
  'active', 'warned' or 'suspended'), whether they found the account unrestricted (`after.fresh`), and when they ran
  (`after.actedAt`). Warn records when it ran (`after.actedAt`) and, only when it wrote the warning,
  `after.moderationState` 'warned'. An entry with `actedAt` records every profile write its action made, so one without
  `moderationState` wrote none. Ownership by audit entry survives a second action on the same report, a status change,
  and an earlier Restore.
- **Moderation state.** A report owns the account's `moderation_state` ('suspended' or 'banned') when its latest
  Suspend or Ban that recorded a state wrote exactly that state, and no other Suspend or Ban may have written it since:
  one that recorded a state, or one recorded before actions recorded what they wrote (compared by `created_at`, which
  comes after the write; one with no time counts). Warn never writes a restricted state, and nothing else writes
  `moderation_state`. Restore sets it back only to the state that action replaced (`stateBefore`): through this
  report's own Suspend when a Ban of the same report raised it, but not past another action that may have written the
  state in between. A state it replaced that another report's Suspend set ('suspended') stays: Restore then leaves the
  state as it is ("it was already suspended or banned when this report's action ran").
- **Older actions (owner decision 2026-11-29).** A report acted on before actions recorded what they wrote has only its
  notes and its `reviewed_at` to tie it to a hide or suspension. Its notes are exactly the action's summary, or
  `"<summary> — <reason>"` (the summaries are "Account suspended", "Account banned", "Game hidden", "Reel hidden" and
  "Post hidden"), and the row's value is exactly its `reviewed_at`, to the microsecond, because the action wrote both
  from one timestamp (`timestampMicros` compares them, so "…123Z" and "…123+00:00" match). Such a report **does not
  own the change for Restore**: an action taken then could overwrite an earlier hide or suspension (a superadmin's, an
  image-upload suspension, or another report's), and nothing records whether it did. Restore keeps the change, writes
  nothing for it (its `moderation_state` included), leaves the report as it is, and says where a superadmin undoes it.
  It is never refused for it: another report that keeps it does not matter, since dismissing that report would not let
  Restore undo it either. The queue card says the same before Restore runs. The same holds for a newer action whose
  audit insert failed, which only its notes then tie to its change. Every change a report owns by an audit entry is
  undone as before. This is stricter than main, which undoes the change by id. A warning is not covered: it was never
  tied by `reviewed_at`, and no superadmin screen clears one. A report's notes still make a warning its own (below),
  except against an audit entry of another report's Warn that records writing it.

Content counts only for the report's own subject. A user report that carries a `game_id` never owns the game's hide.

Restore may undo a change only when this report owns it **and no other report keeps it**. Ownership is checked first.
Other reports are read in any status but dismissed:

- **Account:** another report about the same user that chose Suspend or Ban. That can show in its notes ("Account
  suspended" or "Account banned", with or without "(it was already restricted)") or in its audit entry. A report whose
  own Restore lifted that suspension or ban since (its Restore entry's `after.undid` holds "account", and the report has
  not changed or acted since) no longer counts, even while that Restore left it as it is. When every
  action this report owns the account by (the one that wrote `suspended_at`, the one that set `moderation_state`)
  found the account unrestricted (`after.fresh`), another report whose last change came before is left out: what it
  did had been lifted by then. Otherwise every such report counts, however old: a fill or a raise found the account
  restricted.
- **Game, reel or post:** another report about it (of that subject) that is resolved or actioned, or that chose Remove
  content (its notes, including "… already hidden", or its audit entry). A resolved report counts even if its action
  was only Warn, or none, and even if it was closed before this report hid the content, while nothing was hidden: owner
  decision (a) counts every resolved or actioned report, and Restore keeps to it (fail safe; see "Known gaps"). For
  games and reels, Restore also reads every Remove content audit entry on the content itself. That is because a game
  or reel report names the user the reporter chose.
- **Warning:** another report about the same user that chose Warn (its notes, "Warning issued" with or without "(it
  was already restricted)", or its audit entry), unless its own Restore cleared that warning since (`after.undid` holds
  "warning", and the report has not changed or acted since). This report's own warning is one its own Warn wrote: its
  notes are exactly "Warning issued" or "Warning issued — <reason>", or an audit entry of its Warn records
  `moderationState` 'warned' (or predates Warn recording that). A Warn that found the account suspended or banned wrote
  nothing and owns no warning. Once its own Restore cleared its warning, a warning there now is not its own. Notes alone
  do not outweigh the audit log: when no entry of this report's own Warn records the warning, and an entry of another
  report's Warn (in any status, dismissed too) records writing it, and that report's own Restore has not cleared it
  since, the warning is not this report's ("The warning stays: only this report's notes say its Warn issued it, and the
  audit log records another report's Warn issuing it (report 22222222)."). A moderator can type any notes with
  Resolve, so typed notes "Warning issued" never clear a warning another report's recorded Warn wrote.

### When another report keeps this report's own change

**Restore is refused.** It writes nothing, adds no audit entry, leaves the report as it is, and names the other reports
by the reference every queue card shows ("Report 22222222"): "Restore changed nothing and left this report as it is.
The post stays hidden: another report about this post was acted on (report 22222222). Dismiss that report first if
its action no longer applies, then Restore this one again."

Stacked actions can be undone in either order. Restoring the report that owns the change is refused while the other
stands. Restoring the other report, which owns nothing, changes nothing and leaves it as it is. Either way the
moderator dismisses the report the refusal names (Dismiss), then Restores the owner, which still owns its change.

Dismiss writes the dismissed report's `reviewed_at`. Ownership of a hide or suspension rests only on audit entries
(owner decision 2026-11-29), so dismissing a report, or changing its status, never loses its undo of either. An older
action's change was never Restore's to undo, so rewriting that report's `reviewed_at` changes only the reason the card
gives ("this report was updated").

### When Restore undoes nothing

**Restore changes the report only when it undid something and holds nothing this report owns.** Otherwise it leaves
the report's status, notes and `reviewed_at` as they are and ends its summary with "Restore left this report as it
is." It still writes its audit entry (`reportUpdated: false`). Five cases:

- it undid nothing ("Nothing undone." or "Nothing to undo.");
- it keeps one of this report's own changes for now, while a reel's owner's guardian holds it (below);
- it keeps a moderation state this report's own Suspend or Ban set on a suspension that is not this report's (below);
- it put a change back, because another report acted while it ran (below);
- it keeps an older action's hide or suspension, which only this report's notes and `reviewed_at` tie to it, for a
  superadmin (owner decision 2026-11-29), even when it undid another change this report owns by an audit entry.

A later Restore of the same report can then still undo this report's own recorded action, and the report keeps counting
as one that acted. Use Dismiss to close a report whose Restore had nothing to undo.

## What the actions write (every report type)

- **Remove content** hides a game, reel or post only while it is not hidden yet. On a game that means the moderators'
  hide (`moderator_hidden_at`) is empty; a host's own hide is not one. On content that is already hidden it writes
  nothing, says "Game already hidden", "Reel already hidden" or "Post already hidden", and owns nothing. A message is
  removed as before.
- **Suspend** and **Ban** restrict the account only while nobody has (`suspended_at` empty, `moderation_state` 'active'
  or 'warned'). On an account that is already restricted they keep its `suspended_at` and reason. They fill
  `suspended_at` only where it is empty, raise a suspension to a ban, and never lower anything. The summary then ends
  with "(it was already restricted)". What they filled in or raised is still their own, and recorded. Each state write
  is guarded on one state at a time ('active', then 'warned', and for a raise by Ban 'suspended'), so the entry records
  the state it replaced. When the action's second run writes a state too, the entry keeps the more restrictive of the
  two replaced states.
- **Warn** never lowers a suspension or ban to a warning. On an account that is suspended or banned it writes nothing,
  says "Warning issued (it was already restricted)" (the warning notification is still sent), and owns no warning.

If the action's write fails, the action fails and the report is not resolved.

**The write that resolves the report is checked too** (owner decision 2026-11-29). If it returns an error, throws or
matches no row (the report is gone), the action reads the report: an error on the way back (a lost response, a gateway
timeout) can follow a write the database made. When the report holds this action's write (resolved, with the action's
own timestamp as `reviewed_at`), the action goes on as below. Otherwise it fails visibly, and the queue reloads:

- the report still has the status and `reviewed_at` the action read at its start: "The action was applied, but this
  report could not be marked resolved, so the report was left as it was. Use Resolve to close it." The report keeps its
  status, notes and `reviewed_at` (`metadata.reportResolved: false`);
- the report has another status or `reviewed_at`, or is gone: it changed while the action ran (another action, Resolve,
  Dismiss, a status change, or its deletion), so it was not left as it was and may already be closed: "The action was
  applied, but this report changed while it ran, so its status and notes were left as they are now. Check its status,
  and use Resolve to close it if it is still open." (`metadata.reportResolved: false`), as Restore says when its report
  changed;
- the read failed or threw too, so whether the report was resolved is not known: "The action was applied, but it could
  not be confirmed that this report was marked resolved. Check its status, and use Resolve to close it if it is still
  open." (`metadata.reportResolved: "unknown"`).

Either way the action writes its audit entry first, with what it wrote, and then checks again, as below, without
rewriting the notes. Writing the entry first matters: a Restore of another report that read before this action counted
it may have undone what the action found in place (a hide or suspension it kept, a warning), and from the moment the
entry exists, that Restore's own read again (below) counts this report as one that acted and puts back what it undid;
the check then catches a Restore that read again before. What the check writes, or that it failed, gets a second entry
for the same report (`metadata.checkedAgain: true`; the audit log is append-only), and a Suspend, Ban or Warn entry
always says when it ran (`after.actedAt`), so an entry that wrote nothing is read as writing nothing. What the action
and its check wrote stays in place and these entries record it, so this report owns that change and its Restore can
undo it. Since the notes are not written on this path, the entries are also the only record that this report chose
the action, and a Restore of another report counts this report by them even when they record no change: a Suspend that
found the account suspended owns nothing, but its entry keeps another report's Restore from lifting that suspension.
So when no entry of the action could be written at all (`logAdminAction` answered `logged: false`), whether or not the
action changed anything, the action says: "The action was applied, but this report may not be marked resolved and its
audit entry could not be written, so Restore on this report cannot undo any change it made, and Restore on another
report may not count this report as having chosen it. Check the report's status, the account and the content."
Resolve does not repair that for a warning, suspension or ban: it writes no entry of the action, and the only notes it
writes are the ones the moderator types, so another report's Restore can still undo what this report found in place.
A game, reel or post report counts once it is resolved or actioned. When one entry was written but an entry that
records a change could not be (the first when the action's own write changed something, the second when its check
did), nothing records that change, so the action says: "The action was applied, but this report may not be marked
resolved and its audit entry could not be written, so Restore on this report cannot undo any change it made. Check the
report's status, the account and the content." A lost entry that records no change, while the other entry was
written, leaves one of the three sentences above: the report still counts by the entry that was written. When the
action found its change in place and its check then made it, the second entry records that, and Restore on this report
undoes it.

Once the report is resolved, the action **checks again** by repeating its own guarded write: Remove content hides
again if the content is not hidden, Suspend or Ban restrict again if nobody has, and Warn warns again (a Warn that
wrote nothing the first time and writes the warning then owns it, and says "Warning issued"). That catches a
Restore of another report that read before this report was resolved and then undid what this action found in place.
A change made then is this report's own: it is recorded in the audit entry, and the notes become the action's own
summary. If that check fails, the action still stands and its audit entry says `metadata.recheckFailed: true`. That
includes rewriting the notes after the check made a change: the report stays resolved with the notes its first write
gave it, the audit entry still records what the check wrote, and the moderator is told, after the action's summary:
"This report's notes could not be updated to say so, and may still say what the action found first."

## What Restore does

Restore reads everything first:

- the report's game, reel or post, and every report about it that is not dismissed;
- the reported user's profile, and every report about them that is not dismissed;
- the audit entries of every moderation action about the user, and, for a game or reel, about the content;
- the reported message;
- for a reel, hidden or not, its owner's guardian controls (`child_controls`) and parental consents
  (`parental_consents`), each with its `updated_at`.

Every list (the reports, the audit entries) is read in full, page by page in id order, and each page asks for an exact
count of the rows still to come. A server that cuts a response short (PostgREST's max-rows) therefore never hides a
report that keeps a change: a flood of reports about an account or its content cannot push it out of what Restore
reads. The card pages its lists the same way, but reads them once for every report on the queue's page (every user and
piece of content on it), so its cap of 25 pages covers the whole page (see "Known gaps"). It groups what it read by user
and by content, and gives each card exactly the audit entries Restore on that report reads: those about its reported
user, and the Remove content entries on its game or reel. So another user's Suspend or Ban on the same page never
changes what a card says.

**If any read fails, or a list is cut short and cannot be read on, or needs more than 25 pages of 1,000 rows, Restore
changes nothing**, leaves the report as it was, and says "Couldn't read what this report changed, so Restore changed
nothing. Please try again."

Then, by the rule:

- **Account.** A `suspended_at` this report owns by an audit entry is cleared, with `suspended_reason`. One that only
  its notes and `reviewed_at` tie to it stays, with its `moderation_state` ("The account stays banned: only this
  report's notes say its Suspend or Ban made it (no audit entry records that), and Restore undoes only what the audit
  log records. A superadmin lifts the suspension on /superadmin, Users & profiles, Restore account, but that leaves its
  moderation state banned, which some database checks still treat as restricted (game series copies, availability
  posts, regular invites, invites back after a removal, invite pushes), and nothing in the app resets that state.";
  with a state that is not
  restricted, the usual superadmin sentence), and the report is left as it is. `moderation_state` is set back only when
  this report owns it (above). It goes to 'warned' while another report's warning stands ("The warning stays: another
  report …"), or when the state this report's own action replaced was 'warned' and that warning is not this report's own
  ("The warning stays: the account was already warned when this report's Suspend or Ban ran"), for example one a report
  since dismissed issued (Dismiss leaves the warning in place). Otherwise it goes to 'active'. That holds with
  `suspended_at` already cleared too: a superadmin's Restore account leaves `moderation_state` 'banned', which some of
  the database's checks still read, and Restore on the report whose Ban set it resets it ("Ban lifted."). A
  `suspended_at` this report filled in on an account already banned is cleared, and the ban state, which was there
  before, stays ("Suspension lifted. The account stays banned: its suspension is lifted, but its moderation state is
  still banned, and it was already suspended or banned when this report's action ran."). A suspension that is not this
  report's keeps everything, its state included. When that state is this report's own (its Suspend or Ban raised it on
  that suspension, or the suspension was made again after its own) and Restore would reset it once the suspension is
  lifted, the summary says so and what to do next: "The account stays banned: its suspension is not this report's, but
  its moderation state is (this report's own Ban set it to banned). Once a superadmin lifts that suspension on
  /superadmin, Users & profiles, Restore account, Restore this report again to reset the moderation state." Restore then
  leaves the report as it is, even when it undid something else, so the report keeps counting and keeps its own undo.
  Each write applies only while `suspended_at` and `moderation_state` still hold what Restore read. A state Restore
  keeps names no screen, since none resets it. A reset to 'active' over a warning this report's own Warn wrote (a Warn,
  then a Suspend or Ban, on one report) clears that warning too, and Restore records that it undid it (`after.undid`
  holds "warning" as well as "account"), unless it then put something back over the account (below).
- **Warning.** It is cleared only when this report's own Warn wrote it and no other report chose Warn, and only while
  the state is still 'warned'. A warning that stays because another report issued it names that report ("The warning
  stays: another report about this account that is not dismissed issued a warning (report 22222222).").
- **Game, reel, post.** Each is unhidden only when this report owns its hide by an audit entry (`after.hiddenAt`), and
  only while its hide still holds what Restore read. Nothing is written to content that is not hidden. A hide that only
  this report's notes and `reviewed_at` tie to it stays, for a superadmin, and the report is left as it is ("The post
  stays hidden: only this report's notes say its Remove content hid it (no audit entry records that), and Restore undoes
  only what the audit log records. A superadmin unhides it on /superadmin, Content, Network posts."; on a reel the
  sentence ends "No superadmin screen unhides a reel.").
  - On a game, Restore clears only the moderators' hide (`moderator_hidden_at`). The trigger `sync_listing_hidden`
    keeps the host's own hide. The summary then says "Moderators' hide on the game lifted." and "The game stays
    hidden: its host hid it as well, and only the host can show it again."
  - A reel this report hid stays hidden while its owner's guardian has made their media private
    (`child_controls.media_visibility` 'private'), or while a parental consent of theirs is not approved
    (`parental_consents.status` other than 'approved'), when that row changed at or after this report's hide, or less
    than 10 seconds before it (`updated_at`, which the touch triggers set on every write; a time that cannot be read
    holds too). The margin is there because the hide's `hidden_at` comes from the Worker's clock and `updated_at` from
    the database's `now()`, which is when the guardian's transaction began: one that began just before the hide and hid
    the reels just after keeps this report's `hidden_at` too. Setting media to
    private and revoking consent both hide reels with `COALESCE(hidden_at, now())`. That keeps the earlier
    `hidden_at`, so the timestamp alone cannot tell the guardian's hide from this report's. A setting that changed
    before the hide did not hide the reel: it was visible until this report hid it (Remove content writes only on a
    reel that is not hidden). That matters because every minor cohort gets a `child_controls` row with media private
    by default, and a 16-17-year-old's reels are shown to members whatever it says. Revoking consent sets media to
    private only where a `child_controls` row exists, so Restore reads the consent too. A reel whose owner is unknown
    stays hidden too. This is a hold on this report's own hide: the report is left as it is, and Restore unhides the
    reel once the hold ends.
- **Message.** Restore never brings a removed message back.

### Restore checks again after it writes

Once it has written, Restore reads everything again. A change it undid that another report now keeps goes back, only
while the row still holds what Restore wrote (for an account, `suspended_at` still clear and the state still 'active'
or 'warned': a warning another report issued in between does not stop it, since writing the suspension or ban back only
raises the state). That other report acted while Restore ran: a status change, or an action
that found the change still in place. A lift whose only new blocker is another report's warning goes back to 'warned'
instead. A reel it unhid goes back hidden too when its owner's guardian made the media private or a consent was
revoked while Restore ran (a setting that changed at or after the hide it undid): `COALESCE(hidden_at, now())` kept
this report's `hidden_at`, so the guarded unhide still matched. The reel is then held as above ("The reel stays hidden:
the player's guardian has made their media private"). If this second read fails, Restore puts back everything it undid
("Restore could not check it again after undoing it, so it put it back").

Between them, the action's check and Restore's check cover each other. Each side writes first and checks after, so
whichever checks last sees the other's write. A status-only change (Resolve, Escalate) of another report that lands after Restore's second read
has the same effect as one made just after Restore. If a put-back write fails, the change stays undone and the summary
ends "Putting back what Restore undid failed; please check this report." If a put-back matches nothing because the row
changed again, Restore does not claim what it can no longer see: content hidden again (by another hide, or a guardian's)
"stays hidden" with the reason, and is not listed as undone; an account restricted again is not put back, and the
summary says "The account changed again after Restore lifted it, so Restore did not put the suspension or ban back,
although another report keeps it (report 22222222); please check this report." Neither is recorded in `after.undid`,
so the report keeps counting.

### The report

When Restore undid something and holds nothing this report owns, it marks the report dismissed and writes its summary
into the notes, but only while the report's `reviewed_at` is still what Restore read. If another moderator acted on it
meanwhile, its status and notes stay, and the summary says so. If a write fails, the report keeps its status and notes
so Restore can run again.

## What the moderator sees

Every queue card shows its reference ("Report 22222222") next to its date. Before Restore runs, every card lists under
"Restore keeps in place" what Restore would leave hidden, restricted or warned, with the reason. Where a screen exists,
it also says where a superadmin undoes it. When another report keeps this report's own action, the card instead says
that Restore changes nothing while it does, and names that report. If the card cannot read what it needs, it says
"Couldn't check what Restore would leave in place. Restore checks again, and changes nothing it cannot account for."

The reasons:

- **Account:**
  - "another report about this account that is not dismissed chose Suspend or Ban" (Restore is refused, or the lift
    was put back)
  - "this report's latest action did not suspend or ban it"
  - "it was already suspended or banned when this report's action ran"
  - "the suspension was changed, or this report was updated, after this report's action"
  - "only this report's notes say its Suspend or Ban made it (no audit entry records that), and Restore undoes only
    what the audit log records" (an older action, owner decision 2026-11-29)
- **Moderation state**, once `suspended_at` is cleared ("The account stays banned: its suspension is lifted, but its
  moderation state is still banned, and …"):
  - "this report's latest action did not suspend or ban it"
  - "Restore cannot tell that this report's own Suspend or Ban set it" (only its notes, or entries recorded before
    actions recorded what they wrote)
  - "it was already suspended or banned when this report's action ran"
  - "another action may have set it after this report's own Suspend or Ban"
- **Warning:**
  - "another report about this account that is not dismissed issued a warning", naming that report
  - "this report's latest action did not issue it"
  - "only this report's notes say its Warn issued it, and the audit log records another report's Warn issuing it",
    naming that report
  - "the account was already warned when this report's Suspend or Ban ran" (after a lift that goes back to 'warned')
- **Game, reel or post:**
  - "another report about this game was acted on" (or reel, or post; Restore is refused, or the hide was put back)
  - "this report's latest action did not hide it"
  - "it was already hidden when this report's Remove content ran"
  - "it was hidden again, or this report was updated, after this report hid it"
  - "only this report's notes say its Remove content hid it (no audit entry records that), and Restore undoes only what
    the audit log records" (an older action, owner decision 2026-11-29)
  - for a game its host hid too, "its host hid it as well, and only the host can show it again"
  - for a reel, "the player's guardian has made their media private" or "the player's parental consent is not
    approved"
- **Message:** "Restore never brings a message back"
- **A guarded write that failed:** "lifting it failed", "resetting it failed", "clearing it failed" or "unhiding it
  failed"
- **A second read that failed:** "Restore could not check it again after undoing it, so it put it back"

When this report does not own a change, its notes and its own audit entries decide the reason. For the account its
own Suspend and Ban entries come first, since a later action or status change rewrites the notes: one that wrote a
`suspended_at` that is not there now means it changed since, and recorded ones that wrote none mean "already". Then
notes or an entry saying it found the change already there mean "already". Notes of the action itself, or an entry that
hid the content or restricted the account (including one written before hides and suspensions were recorded), mean it
changed since. The "latest action" wording is deliberate: for a report with no audit entry of that action, the rule can
read only its notes, and only its latest action wrote them. When the account's state is this report's own on a
suspension that is not, the sentence above says so instead.

The superadmin hints:

- **Account:** "A superadmin lifts the suspension on /superadmin, Users & profiles, Restore account, which leaves its
  moderation state as it is." (`superadminSuspendUser` clears `suspended_at` and `suspended_reason` only. Restore on
  the report whose own Suspend or Ban set that state then resets it.) For an older action's suspension with a
  restricted state, which no report's Restore can reset, the sentence says so: "A superadmin lifts the suspension on
  /superadmin, Users & profiles, Restore account, but that leaves its moderation state banned, which some database
  checks still treat as restricted (game series copies, availability posts, regular invites, invites back after a
  removal, invite pushes), and nothing in the app resets that state." Most of the database's gates read `suspended_at`
  alone, so the lift frees the account there; only `series_host_still_eligible`, `availability_post_visible`,
  `regular_invitable`, `game_invite_player` (its way back for a player removed from the game, `20261207100000`) and
  `invite_pushes_allowed` also read `moderation_state`.
- **Game:** "A superadmin lifts the moderators' hide on /superadmin, Content, Games." (Unhide there clears
  `moderator_hidden_at` only.)
- **Post:** "A superadmin unhides it on /superadmin, Content, Network posts."
- **Reel:** none. No superadmin screen unhides a reel. For an older action's hide on a reel, which Restore keeps for a
  superadmin, the sentence says so: "No superadmin screen unhides a reel."

Restore's summary (the toast, the report's notes, the audit entry's `after.summary`) has up to three parts. It starts
with what Restore undid: "Ban lifted.", "Suspension lifted.", "Warning cleared, post unhidden.", "Nothing undone." or
"Nothing to undo.". Then it gives each kept item as the card words it. When the report was left as it is, it ends with
that. A summary never starts with an action's summary.

The audit entry's metadata records what Restore cleared, what it kept and what it put back:

```json
{
  "restore": {
    "lifted": [{ "what": "game", "moderator_hidden_at": "2026-11-27T11:00:00.123+00:00" }],
    "kept": [
      {
        "what": "account",
        "state": "banned",
        "why": "this report's latest action did not suspend or ban it"
      }
    ],
    "reportUpdated": true
  }
}
```

The entry's `after` also lists what Restore undid and did not put back (`undid`: "account", "warning", "game", "reel"
or "post"; "warning" also when the account's reset to 'active' cleared this report's own warning). Restore reads these
entries back: a report whose own Restore undid its warning or its suspension or ban no longer counts as keeping one
(above).

An account lift records `suspended_at`, `suspended_reason`, `moderation_state` and `moderation_state_after`. It also
gets a second audit entry on the user. `putBack` appears only when Restore put something back. Each entry there lists
`what`, `put` ('change' or 'warning'), `by` (the other reports), `putBack` and `failed`.

## What else writes these fields (checked 2026-11-28)

- **`user_reports.reviewed_at`:**
  - `setReportStatus`;
  - `applyModerationAction`;
  - the trigger `guard_report_moderation_update`, for anon or authenticated writes.
- **`profiles.suspended_at`:**
  - `applyModerationAction` (Suspend, Ban, Restore);
  - `superadminSuspendUser`;
  - the superadmin image moderation "remove and suspend owner" action (`superadmin-images.functions.ts`).

  The last two do not touch `moderation_state`. Suspend and Ban never overwrite what they write.

- **`profiles.moderation_state`:** only `applyModerationAction` (Suspend and Ban raise it, never lower it; Warn sets
  'warned' only from 'active' or 'warned', and records whether it did; Restore resets a state this report's own action
  set, and puts it back when another report acted while it ran). The trigger `guard_profile_moderation_fields` keeps users from writing it, and
  the profile insert guard starts it at 'active'.

- **`hidden_at` on `hosted_games`:**
  - Remove content, through `moderator_hidden_at`;
  - the superadmin content queue's Hide and Unhide;
  - the host's own hide, through `set_listing_hidden` (`owner_hidden_at`, combined by `sync_listing_hidden`).
- **`hidden_at` on `highlight_reels`:**
  - Remove content;
  - `superadminHideReels`;
  - the child-safety quarantine;
  - the reel pipeline's screening, and the text screen holding a reel's copy (`applyReelCopy`, `postReel`);
  - the owner's own hide and show (`setReelHidden`, `setReelsHidden`);
  - the guardian controls: `revoke_parental_consent`, and setting media to private. Both use
    `COALESCE(hidden_at, now())`, which is why Restore reads the guardian controls and the consent.

  Remove content never overwrites any of these, so a report never owns them. Each of the others writes a new
  timestamp, or clears the hide, so a hide this report owns stops being its own once any of them writes.

- **`hidden_at` on `posts`:**
  - Remove content;
  - the superadmin content queue's Hide and Unhide.

## Known gaps (for the owner)

- **Older actions stay for a superadmin (owner decision 2026-11-29).** Remove content, Suspend and Ban used to
  overwrite an existing hide or suspension, and recorded nothing of what they wrote. Restore no longer undoes a change
  that only a report's notes and `reviewed_at` tie to it, so it never undoes an earlier hide or suspension such an
  action overwrote (this used to be the one case where Restore undid someone else's change, as main does for every
  report). It is stricter than main, and it leaves these to a superadmin, with what that means:
  - **A reel** an older action hid stays hidden: no superadmin screen unhides a reel, and the card says so.
  - **A suspension** an older Suspend or Ban made: a superadmin's Restore account clears `suspended_at` and
    `suspended_reason` only, and leaves `moderation_state` 'suspended' or 'banned'. Restore on that report then cannot
    tell its own action set the state ("Restore cannot tell that this report's own Suspend or Ban set it"), so nothing
    in the app resets it. The few database checks that read `moderation_state` as well as `suspended_at` (game series
    copies, availability posts, regular invites, invites back after a removal, invite pushes) keep treating the
    account as restricted; every other
    gate reads `suspended_at` alone, so the lift frees the account there. A newer report's Restore resets only a
    state its own recorded action set. The card and Restore's summary say so before anyone lifts it (above). Undoing
    it fully waits for the owner: either Restore on that report resets the state once a superadmin has cleared
    `suspended_at` and no other Suspend or Ban may have written it since its `reviewed_at` (which goes back to undoing
    by notes), or the superadmin's Restore account resets a restricted state too.
  - An older report left as it is keeps counting as one that acted: once a superadmin has undone its change, it still
    keeps a later report's hide on the same content (owner decision a, below) until it is dismissed.
  - An older report is never refused: what other reports say does not matter, since Restore keeps its change anyway.
- **A flood of reports past 25 pages.** Restore and the card read at most 25 pages of 1,000 rows per list. Past that
  (more than 25,000 reports not dismissed about one user or one piece of content, which any signed-in member can file)
  Restore changes nothing and the card says it could not check, until enough of them are dismissed. That fails closed:
  it can keep a restriction, never lift one. The card reads each list once for the whole queue page (up to 300 reports,
  and every user and piece of content they name), so for the card the cap covers all of them together: past 25,000
  such rows across the page, every card on it that touches anything says it could not check, not only the flooded
  user's. Restore itself still reads per report. Reading the card's lists per user would take up to 300 reads each.
- **Old resolved reports about content.** For a game, reel or post, every other report that is resolved or actioned
  keeps this report's hide, even one closed before this report hid the content (owner decision a). Its Restore is then
  refused until that report is dismissed, which rewrites that report's own decision. The same holds for a report left
  as it is after its own Restore unhid the content (its status still says resolved). Leaving out a report closed
  before an audit-owned hide, as the account rule does, would undo more, so it waits for the owner.
- **A Ban raised over another report's suspension state.** When this report's Ban raised a 'suspended' state another
  report's Suspend set, Restore leaves 'banned' as it is (it was restricted before this report's action). Once a
  superadmin has cleared `suspended_at` and the other report is dismissed, nothing in the app resets that state.
- **Guardian holds go by when the row last changed.** `child_controls.updated_at` changes with any guardian setting,
  so a guardian's unrelated change after the hide (or less than 10 seconds before it), while media is private, holds
  the reel too (fail closed).
- **Older entries and the moderation state.** A report whose Suspend or Ban has an audit entry from before actions
  recorded the state they wrote cannot show it set the state, so once `suspended_at` is cleared, Restore on it leaves
  'suspended' or 'banned' as it is ("Restore cannot tell…"). Restore on any newer report that set it resets it.
- **Performance.** `listReports` reads the audit log by `after->>reportedUserId` for every user on the page, and
  Restore reads it again after it writes. That JSON path is not indexed. The index stays deferred (owner decision
  2026-11-29): an index needs a migration, and this change adds none. The card's rule looks up each report's audit
  entries by report (indexed once per list) and runs once per card, so a flood of reports about one user costs about
  one pass over those reports per card (300 cards over 25,000 reports and 2,000 entries: under half a second in Node).
- **The audit log as the record of who wrote what.** An action's audit insert never fails the action (a failed insert
  is only logged), so a Suspend or Ban can write `moderation_state` without an entry. When another report's entry is
  missing, Restore cannot see that it wrote the state, and once `suspended_at` is cleared and that report is
  dismissed, Restore on the report whose own Ban set the state earlier resets it. Main's Restore always resets it. When
  this report's own entry is missing, only its notes tie it to its change, and Restore keeps that change for a
  superadmin, as for an older action; the action that resolved its report does not say at the time that its entry was
  lost (for a hide or suspension, the card says so before Restore runs). When the write resolving the report fails and
  the insert of an entry that records a change fails too (the first entry, for what the action wrote; the second, for
  what its check wrote), that change stays with no notes and no entry, so no report owns it, and the action says
  Restore cannot undo it ("…its audit entry could not be written, so Restore on this report cannot undo any change it
  made…"). When no entry of the action could be written at all, even one that records no change, nothing records that
  this report chose the action either: a Restore of another report then counts it for a warning, suspension or ban
  only by notes a moderator types (Resolve writes no entry of the action), and for a game, reel or post once it is
  resolved or actioned. The action says so ("…and Restore on another report may not count this report as having chosen
  it…").
  What is left is then for a superadmin only where a screen does it: a game's or post's hide, or a suspension (whose
  moderation state stays). No screen unhides a reel, clears a warning or resets a moderation state left this way.
- **A Suspend or Ban whose later write fails.** Its writes go one after another (the fresh write, then the fill, then
  the raise). If a later one fails after an earlier one succeeded, the action fails before its audit entry, so the
  earlier write (a filled `suspended_at`) stays with no entry and no notes: Restore does not see it as this report's,
  and a superadmin lifts it.
- **Two clocks.** `after.actedAt`, `reviewed_at` and a hide's `hidden_at` come from the Worker's clock; an audit
  entry's `created_at` and a guardian row's `updated_at` from the database's. Restore compares them to tell whether
  another report's action came after this one's, so skew between the two clocks could misorder two actions taken a few
  milliseconds apart, and Restore could then reset a state another report wrote just after (once `suspended_at` is
  cleared and that report is dismissed). For a guardian's setting, a margin of 10 seconds covers the skew and a
  guardian's transaction that began just before the hide (it holds the reel, fail closed); a skew larger than that
  would not be covered.
- **A warning has no timestamp.** A Warn that found the account already 'warned' counts as writing the warning, so it
  owns it alongside the report that wrote it first (while that report is dismissed, Restore on this one clears it). A
  Warn that found the account suspended or banned owns nothing, but still counts as another report's warning: Restore
  on another report puts 'warned' back for it when it lifts a ban, and nothing on this report then clears it.
- **A warning by its notes.** A report's notes ("Warning issued", or "Warning issued — <reason>") still make a warning
  its own when no audit entry of another report's Warn records writing it, as for a Warn whose own entry was lost or one
  taken before Warn recorded its writes. Notes typed with Resolve can say that too, and only the audit log tells them
  apart. Against another report's recorded Warn the notes do not count (above), which can keep a warning nobody can then
  clear (a report whose own Warn's entry was lost, after a later recorded Warn of a report since dismissed); that fails
  closed. Owning a warning only by an audit entry, as for a hide or suspension, waits for the owner.
- **The action's check again can override a superadmin's lift or unhide.** An action repeats its own guarded write,
  which cannot tell a superadmin's Unhide or Restore account from another report's Restore. If a superadmin unhides the
  content (or lifts the suspension) between the action's first write, which found it already hidden or restricted, and
  that check, the check hides or restricts it again, and this report then owns that change. Once its report is resolved,
  that window is the write resolving the report, usually a few milliseconds (longer when that write's answer was lost
  and the report was read to tell), and the change is recorded in the audit entry and the notes (they become the
  action's own summary). When that write fails, the window also holds the failed write (which can be a gateway timeout),
  the read of the report and the first entry's insert, so it can last seconds; the change is then recorded only in the
  second entry (`metadata.checkedAgain`), since the notes are not rewritten. Either way its Restore undoes it. This only
  ever keeps a restriction a moderator just chose, and main's unconditional write has the same last-writer-wins outcome.
  Limiting the check to undoing a Restore would need that Restore's audit entry, which it writes only after its own
  writes, so the check would miss the race it is there for.
