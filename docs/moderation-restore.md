# Restore in the moderation queue

Status: **app code only, no migration.** Owner decisions 2026-11-28 (a) for post reports and (b) for every report type.
The rule lives in `src/lib/moderation-restore.ts`. `applyModerationAction` in `src/lib/moderation.functions.ts` runs
it, and the queue card (`/admin/moderation`) runs the same rule. Post reports are described in detail in
`docs/design/home-feed.md` ("Post reports"); they follow this rule exactly.

## The rule

**Restore undoes only what this report's own action did, and only while nobody has changed it since.** A suspension,
ban, warning or hide that another report, a superadmin or anything else made stays as it is.

A report **owns** a change when its own action made it and the row still holds exactly that value:

- **Audit entry.** Every action records what it wrote in its audit entry: Remove content records the hide it wrote
  (`after.hiddenAt`), and Suspend or Ban record the `suspended_at` they wrote on an account nobody had restricted
  (`after.suspendedAt`). Ownership by audit entry survives a second action on the same report, a status change, and an
  earlier Restore.
- **Older reports.** A report acted on before this was recorded owns a change by its notes and its `reviewed_at`. Its
  notes must be exactly the action's summary, or `"<summary> — <reason>"`. The summaries are "Account suspended",
  "Account banned", "Game hidden", "Reel hidden" and "Post hidden". The row's value must also be exactly its
  `reviewed_at`, to the microsecond, because the action wrote both from one timestamp. Anything that changed either
  since keeps the change in place (fail safe). `timestampMicros` compares them, so "…123Z" and "…123+00:00" match.

Content counts only for the report's own subject. A user report that carries a `game_id` never owns the game's hide.

Restore may undo a change only when this report owns it **and no other report keeps it**. Ownership is checked first.
Other reports are read in any status but dismissed:

- **Account:** another report about the same user that suspended or banned them, or chose to. That can show in its
  notes ("Account suspended" or "Account banned", with or without "(it was already restricted)") or in its audit
  entry. When this report owns the suspension by its audit entry, its Suspend or Ban found the account unrestricted. So
  another report whose last change came before that is left out: what it did had been lifted by then. An older report
  that owns by its notes counts every such report, however old.
- **Game, reel or post:** another report about it (of that subject) that is resolved or actioned, or that chose Remove
  content (its notes, including "… already hidden", or its audit entry). For games and reels, Restore also reads every
  Remove content audit entry on the content itself. That is because a game or reel report names the user the reporter
  chose.
- **Warning:** another report about the same user that issued a warning (its notes or its audit entry).

When this report owns a hide or suspension that another report keeps, **Restore is refused**. It writes nothing, adds
no audit entry, leaves the report as it is, and says: "Restore changed nothing and left this report as it is. … Dismiss
that report first if its action no longer applies, then Restore this one again." The report keeps its undo, so stacked
reports can be restored in either order.

## What the actions write (every report type)

- **Remove content** hides a game, reel or post only while it is not hidden yet. On a game that means the moderators'
  hide (`moderator_hidden_at`) is empty; a host's own hide is not one. On content that is already hidden it writes
  nothing, says "Game already hidden", "Reel already hidden" or "Post already hidden", and owns nothing. A message is
  removed as before.
- **Suspend** and **Ban** restrict the account only while nobody has (`suspended_at` empty, `moderation_state` 'active'
  or 'warned'). On an account that is already restricted they keep its `suspended_at` and reason. They fill
  `suspended_at` only where it is empty, raise a suspension to a ban, and never lower anything. The summary then ends
  with "(it was already restricted)".
- **Warn** never lowers a suspension or ban to a warning.

A failed write fails the action, and the report is not resolved.

## What Restore does

Restore reads everything first:

- the report's game, reel or post, and every report about it that is not dismissed;
- the reported user's profile, and every report about them that is not dismissed;
- the audit entries of every moderation action about the user, and, for a game or reel, about the content;
- the reported message;
- for a hidden reel, its owner's guardian controls.

**If any read fails, Restore changes nothing**, leaves the report as it was, and says "Couldn't read what this report
changed, so Restore changed nothing. Please try again."

Then, by the rule:

- **Account.** A lift clears `suspended_at` and `suspended_reason`. It sets `moderation_state` to 'active', or back to
  'warned' while another report's warning stands. It applies only while `suspended_at` and `moderation_state` still hold
  what Restore read. With `suspended_at` already cleared but `moderation_state` still 'suspended' or 'banned', nothing
  is lifted. A superadmin's lift leaves the state like that. The summary names no screen in that case, since none
  resets it.
- **Warning.** It is cleared only when this report issued it and no other report did, and only while the state is
  still 'warned'.
- **Game, reel, post.** Each is unhidden only while its hide still holds what Restore read. Nothing is written to
  content that is not hidden.
  - On a game, Restore clears only the moderators' hide (`moderator_hidden_at`). The trigger `sync_listing_hidden`
    keeps the host's own hide, and the summary says so ("its host hid it as well, and only the host can show it
    again").
  - A reel stays hidden while its owner's guardian has made their media private (`child_controls.media_visibility`
    'private'). Setting media to private and revoking consent both hide reels with `COALESCE(hidden_at, now())`. That
    keeps the earlier `hidden_at`, so the timestamp alone cannot tell the guardian's hide from this report's.
- **Message.** Restore never brings a removed message back.

Restore then marks the report dismissed and writes its summary into the notes, but only while the report's
`reviewed_at` is still what Restore read. If another moderator acted on it meanwhile, its status and notes stay, and
the summary says so. If a write fails, the report keeps its status and notes so Restore can run again.

One window remains: a report resolved between Restore's read and its write, a matter of milliseconds, is not seen. The
guarded writes do not cover a status-only change.

## What the moderator sees

Before Restore runs, every queue card lists under "Restore keeps in place" what Restore would leave hidden, restricted
or warned, with the reason. Where a screen exists, it also says where a superadmin undoes it. When another report keeps
this report's own action, the card instead says that Restore changes nothing while it does. If the card cannot read
what it needs, it says "Couldn't check what Restore would leave in place. Restore checks again, and changes nothing it
cannot account for."

The reasons:

- **Account:**
  - "another report about this account that is not dismissed suspended or banned it" (Restore is refused)
  - "this report's latest action did not suspend or ban it"
  - "it was already suspended or banned when this report's action ran"
  - "the suspension was changed, or this report was updated, after this report's action"
- **Warning:**
  - "another report about this account that is not dismissed issued a warning"
  - "this report's latest action did not issue it"
- **Game, reel or post:**
  - "another report about this game was acted on" (or reel, or post; Restore is refused)
  - "this report's latest action did not hide it"
  - "it was already hidden when this report's Remove content ran"
  - "it was hidden again, or this report was updated, after this report hid it"
  - for a reel, "the player's guardian has made their media private"
- **Message:** "Restore never brings a message back"
- **A guarded write that failed:** "lifting it failed", "clearing it failed" or "unhiding it failed"

The "latest action" wording is deliberate. For a report acted on before its actions were recorded, the rule can read
only its notes, and only its latest action wrote them.

Restore's summary (the toast, the report's notes, the audit entry's `after.summary`) has two parts. It starts with what
Restore undid: "Ban lifted.", "Suspension lifted.", "Warning cleared, post unhidden.", "Nothing undone." or "Nothing to
undo.". Then it gives each kept item as the card words it. A summary never starts with an action's summary.

The audit entry's metadata records what Restore cleared and what it kept:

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

An account lift records `suspended_at`, `suspended_reason`, `moderation_state` and `moderation_state_after`. It also
gets a second audit entry on the user.

## What else writes these fields (checked 2026-11-28)

- **`user_reports.reviewed_at`:**
  - `setReportStatus`;
  - `applyModerationAction`;
  - the trigger `guard_report_moderation_update`, for anon or authenticated writes.
- **`profiles.suspended_at`:**
  - `applyModerationAction` (Suspend, Ban, Restore);
  - `superadminSuspendUser`;
  - the superadmin image moderation "remove and suspend owner" action (`superadmin-images.functions.ts`).

  The last two do not touch `moderation_state`.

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
    `COALESCE(hidden_at, now())`, which is why Restore reads the guardian controls.

  Remove content never overwrites any of these, so a report never owns them.

- **`hidden_at` on `posts`:**
  - Remove content;
  - the superadmin content queue's Hide and Unhide.
