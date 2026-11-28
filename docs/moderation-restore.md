# Restore in the moderation queue

Status: **app code only, no migration.** Owner decisions 2026-11-28 (a) for post reports and (b) for every report type.
The rule lives in `src/lib/moderation-restore.ts`. `applyModerationAction` in `src/lib/moderation.functions.ts` runs
it, and the queue card (`/admin/moderation`) runs the same rule.

## The rule

**Restore undoes only what this report's own action did, and only while nobody has changed it since.** A suspension,
ban or hide that another report, a superadmin or anything else made stays exactly as it is.

Restore may undo a change only when all three hold:

1. **This report's action made it.** The report's notes start with that action's summary. Every action writes
   `"<summary> — <reason>"`, with these summaries: "Account suspended", "Account banned", "Game hidden", "Reel hidden",
   "Post hidden".
2. **Nothing has changed it since.** The row's timestamp is exactly the report's `reviewed_at`, to the microsecond.
   For an account that is `profiles.suspended_at`; for content it is `hidden_at`. Each action writes both values from
   one timestamp, so any later suspension, ban, lift or hide moves the row's value away. `timestampMicros` compares
   them, so "…123Z" and "…123+00:00" match.
3. **No other report about the same thing has its action in force.** That is a report with status resolved or
   actioned:
   - for the account: another report about the same user whose notes say it suspended or banned them;
   - for a game or reel: another report of that type about it;
   - for a post: any other report about it.

Anything that changes the report's `reviewed_at` after its action also keeps the change in place. These all re-stamp
`reviewed_at`:

- a status change from the queue (Investigating, Escalate, Resolve, Dismiss);
- a second action on the same report;
- a direct API update of the report, which the trigger `guard_report_moderation_update` stamps.

The rule fails safe: Restore cannot tell such a report from one whose change was replaced. The superadmin Content >
Reports actions (resolve, dismiss, reopen) change only `status`, so they leave `reviewed_at` alone.

## What Restore does, per report type

Every Restore marks the report dismissed and writes an audit entry (`user.restore`). Each write is guarded on the value
Restore read, so a change made between the read and the write is kept.

- **Account (any report type).** Restore lifts a suspension or ban only by the rule above. A lift clears `suspended_at`
  and `suspended_reason` and sets `moderation_state` to 'active', and only while `suspended_at` still holds the value
  Restore read. In every other case the suspension, the ban and `moderation_state` stay exactly as they are. Restore
  on a game, reel, post or message report no longer lifts anything. Before this change, Restore lifted any suspension
  on every report.

  An account counts as restricted when `suspended_at` is set or `moderation_state` is 'suspended' or 'banned'. That is
  the test the database's own gates use. A superadmin lifts the suspension on `/superadmin`, Users & profiles, then
  Restore account (`superadminSuspendUser`). That clears only `suspended_at` and `suspended_reason`.

- **Warning.** A 'warned' state limits nothing. No database gate or app gate reads it; it only shows a badge in the
  queue. The warning notification has already gone out, and the audit log keeps the `user.warn` entry. So Restore
  still clears it, as before, whatever issued it. It does this only while the state is still 'warned', so it never
  overwrites a suspension or ban that lands meanwhile.

- **Game, reel, post.** Restore unhides it only by the rule above, and only while `hidden_at` still holds the value it
  read. Nothing is written to content that is not hidden.

  For a game, unhiding clears only the moderators' hide. The trigger `sync_listing_hidden` keeps the host's own hide
  (`owner_hidden_at`).

  Superadmins unhide games on `/superadmin`, Content, Games, and network posts on `/superadmin`, Content, Network
  posts. No superadmin screen unhides a reel.

- **Message.** Restore never brings a removed message back. This is unchanged.

If any read fails, Restore changes nothing, leaves the report as it was, and says so.

## What the moderator sees

Before Restore runs, every queue card lists what Restore would keep in place, under "Restore keeps in place". Each
item gives the reason and, where a screen exists, where a superadmin undoes it. For example: "The account stays banned:
another report about this account suspended or banned it. A superadmin lifts the suspension on /superadmin, Users &
profiles, Restore account."

The reasons:

- **Account:**
  - "another report about this account suspended or banned it"
  - "this report did not suspend or ban it"
  - "the suspension was changed, or this report was updated, after this report's action"
- **Game, reel or post:**
  - "another report about this game was acted on" (or reel, or post)
  - "this report did not hide it"
  - "it was hidden again, or this report was updated, after this report hid it"
- **Message:** "Restore never brings a message back"
- **A guarded write that failed:** "lifting it failed" or "unhiding it failed"

Restore's summary (the toast, the report's notes, the audit entry's `after.summary`) has two parts. It starts with what
Restore undid: "Ban lifted.", "Suspension lifted.", "Warning cleared, post unhidden.", "Nothing undone." or "Nothing to
undo.". Then it gives each kept item as the card words it. A summary never starts with an action's summary, so a second
Restore of the same report undoes nothing more.

The audit entry's metadata records both parts:

```json
{
  "restore": {
    "lifted": [{ "what": "game", "state": "hidden" }],
    "kept": [{ "what": "account", "state": "banned", "why": "this report did not suspend or ban it" }]
  }
}
```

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
  - Remove content;
  - the superadmin content queue's Hide and Unhide;
  - the host's own hide, through `set_listing_hidden` (`owner_hidden_at`, combined by `sync_listing_hidden`).
- **`hidden_at` on `highlight_reels`:**
  - Remove content;
  - `superadminHideReels`;
  - the child-safety quarantine;
  - the reel pipeline's screening, and the text screen holding a reel's copy (`applyReelCopy`, `postReel`);
  - the owner's own hide and show (`setReelHidden`, `setReelsHidden`);
  - the guardian controls: `revoke_parental_consent`, and setting media to private. Both use
    `COALESCE(hidden_at, now())`.
- **`hidden_at` on `posts`:**
  - Remove content;
  - the superadmin content queue's Hide and Unhide.
