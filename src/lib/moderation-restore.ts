/**
 * What Restore in the moderation queue undoes (owner decisions 2026-11-28 a and b): only what this report's own action
 * did, never a hide, suspension, ban or warning that anyone else made, for every report type. Pure, so the queue's server
 * functions and the queue card share one rule and the client bundle can import it.
 *
 * A report owns a change when its own action made it and the row still holds exactly that value: the hidden_at its
 * Remove content wrote on its reel or post (on a game, the moderators' hide, moderator_hidden_at), or the suspended_at its
 * Suspend or Ban wrote on the reported account. Every action records what it wrote in its audit entry (after.hiddenAt,
 * after.suspendedAt), so a later action, status change or Restore on the same report never makes it lose its earlier
 * action. Remove content, Suspend and Ban never overwrite a hide or suspension that is already there, so a report never
 * takes over a change someone else made.
 *
 * Owner decision 2026-11-29 (PR #491, "Older actions"): Restore undoes only a change an audit entry records. A report
 * whose claim to a change rests only on its notes and reviewed_at (one acted on before actions recorded what they wrote,
 * when Remove content, Suspend and Ban could still overwrite an earlier hide or suspension, or one whose action's audit
 * insert failed) no longer undoes it: Restore keeps it, changes nothing for it, leaves the report as it is, and says
 * where a superadmin undoes it (RESTORE_KEEPS[target].olderAction, then the screen in SUPERADMIN_UNDOES; no screen
 * unhides a reel). That is stricter than main, which undid it. Every change a report owns by an audit entry is undone as
 * before.
 *
 * Restore changes the report only when it undid something and holds nothing this report owns: a Restore that undoes
 * nothing, or keeps this report's own change for now (a guardian's hold on a reel, another report acted on while it ran)
 * or for a superadmin (an older action's change), leaves the report's status, notes and reviewed_at as they are, so a
 * later Restore can still undo its own recorded action and the report keeps counting.
 *
 * Suspend and Ban also record the moderation_state they wrote (after.moderationState) and the one it replaced
 * (after.previousState), whether they found the account unrestricted (after.fresh), and when they ran (after.actedAt). A
 * superadmin's lift clears suspended_at and leaves moderation_state, which some of the database's checks still read
 * (OLDER_STATE_CHECKS); Restore resets that state only when this report's own action wrote it and nothing else may have
 * written it since (stateOwnership), and only back to the state that action replaced (stateBefore). Warn records the
 * same way whether it wrote the warning: one that found the account suspended or banned wrote nothing and owns no
 * warning.
 *
 * Restore records what it undid (after.undid). A report whose own Restore undid its warning or its suspension or ban,
 * and that has not changed since, no longer keeps one, even while it is left as it is (undoneByOwnRestore).
 */

/** The summary each moderation action writes at the start of the report's resolution_notes ("<summary> — <reason>"). */
export const ACTION_SUMMARY = {
  warn: "Warning issued",
  suspend: "Account suspended",
  ban: "Account banned",
  game: "Game hidden",
  message: "Message removed",
  reel: "Reel hidden",
  post: "Post hidden",
} as const;

/** What can be hidden: the game, reel or post a report names. */
export type ContentTarget = "game" | "reel" | "post";
/** What Restore can undo: the reported account's suspension or ban, or the hide on the report's game, reel or post. */
export type RestoreTarget = "account" | ContentTarget;

/** The summary Remove content writes when the content was already hidden: it changed nothing, so it owns nothing. */
export const ALREADY_HIDDEN_SUMMARY: Record<ContentTarget, string> = {
  game: "Game already hidden",
  reel: "Reel already hidden",
  post: "Post already hidden",
};

/** The summaries Remove content writes on a post report. */
export const POST_HIDDEN_SUMMARY = ACTION_SUMMARY.post;
export const POST_ALREADY_HIDDEN_SUMMARY = ALREADY_HIDDEN_SUMMARY.post;

/** The summaries Suspend and Ban write when they suspended or banned an account nobody had restricted. */
export const ACCOUNT_ACTION_SUMMARIES = [ACTION_SUMMARY.suspend, ACTION_SUMMARY.ban] as const;

/**
 * Added to the Suspend or Ban summary when the account was already suspended or banned: the action kept that suspension
 * (and raised a suspension to a ban), so this report does not own it. The summary still starts with the action's, so the
 * report still counts as another report that suspended or banned the account.
 */
export const ALREADY_RESTRICTED_NOTE = " (it was already restricted)";

/**
 * The audit actions Restore reads back: the moderation actions (moderation.functions.ts MODERATION_AUDIT_ACTION), and
 * Restore's own entries, which record what each Restore undid (after.undid).
 */
export const REPORT_ACTION_AUDITS = [
  "content.remove",
  "user.suspend",
  "user.ban",
  "user.warn",
  "user.restore",
] as const;

/** Report statuses that mean a moderator acted on the report (report-status.ts: the Resolved queue). */
export const ACTED_ON_STATUSES = ["resolved", "actioned"] as const;

/** A profile in these states is restricted where a database check reads moderation_state (suspended_at set or not). */
const RESTRICTED_STATES: readonly string[] = ["suspended", "banned"];

/** moderation_state from least to most restrictive. */
const STATE_ORDER: readonly string[] = ["active", "warned", "suspended", "banned"];

/** The more restrictive of two moderation states (an unknown one counts as the most restrictive); null when both are. */
export function moreRestrictiveState(
  a: string | null | undefined,
  b: string | null | undefined,
): string | null {
  if (!a) return b ?? null;
  if (!b) return a;
  const rank = (s: string) =>
    STATE_ORDER.includes(s) ? STATE_ORDER.indexOf(s) : STATE_ORDER.length;
  return rank(a) >= rank(b) ? a : b;
}

/** The audit actions that may write moderation_state to suspended or banned. */
const RESTRICTING_AUDITS: readonly string[] = ["user.suspend", "user.ban"];

/**
 * Why Restore leaves a change in place:
 * - otherReport: this report owns the change, but another report keeps it (Restore is then refused, see restoreRefusal);
 * - notThisReport: this report's latest action did not make it;
 * - already: it was there before this report's action, which kept it and so owns nothing;
 * - changedSince: this report made it, but it, or this report, changed after;
 * - olderAction: only this report's notes and reviewed_at say its action made it (no audit entry records it), so
 *   Restore keeps it for a superadmin (owner decision 2026-11-29). The report is left as it is.
 */
export type RestoreBlock =
  "otherReport" | "notThisReport" | "already" | "changedSince" | "olderAction";

const NOT_HIDDEN_BY_THIS = "this report's latest action did not hide it";
const ALREADY_HIDDEN = "it was already hidden when this report's Remove content ran";
const HIDDEN_SINCE = "it was hidden again, or this report was updated, after this report hid it";
/**
 * A hide that only this report's notes and reviewed_at tie to its Remove content (owner decision 2026-11-29). keptSentence
 * adds the superadmin screen where there is one; for a reel, NO_REEL_SCREEN.
 */
const HIDDEN_BY_NOTES_ONLY =
  "only this report's notes say its Remove content hid it (no audit entry records that), and Restore undoes only what the audit log records";

/** Said after an older action's hide on a reel (olderAction) in place of a superadmin screen: there is none. */
export const NO_REEL_SCREEN = "No superadmin screen unhides a reel.";

/**
 * Why Restore leaves a change in place, in the words the summary and the queue card both use. Each is true whenever it
 * is given. notThisReport says "latest action": a report acted on before its actions were recorded in the audit log is
 * judged by its notes, which only its latest action (or status change with notes) wrote.
 */
export const RESTORE_KEEPS: Record<RestoreTarget, Record<RestoreBlock, string>> = {
  account: {
    otherReport: "another report about this account that is not dismissed chose Suspend or Ban",
    notThisReport: "this report's latest action did not suspend or ban it",
    already: "it was already suspended or banned when this report's action ran",
    changedSince:
      "the suspension was changed, or this report was updated, after this report's action",
    olderAction:
      "only this report's notes say its Suspend or Ban made it (no audit entry records that), and Restore undoes only what the audit log records",
  },
  game: {
    otherReport: "another report about this game was acted on",
    notThisReport: NOT_HIDDEN_BY_THIS,
    already: ALREADY_HIDDEN,
    changedSince: HIDDEN_SINCE,
    olderAction: HIDDEN_BY_NOTES_ONLY,
  },
  reel: {
    otherReport: "another report about this reel was acted on",
    notThisReport: NOT_HIDDEN_BY_THIS,
    already: ALREADY_HIDDEN,
    changedSince: HIDDEN_SINCE,
    olderAction: HIDDEN_BY_NOTES_ONLY,
  },
  post: {
    otherReport: "another report about this post was acted on",
    notThisReport: NOT_HIDDEN_BY_THIS,
    already: ALREADY_HIDDEN,
    changedSince: HIDDEN_SINCE,
    olderAction: HIDDEN_BY_NOTES_ONLY,
  },
};

/**
 * Why Restore leaves the reported user's moderation_state 'suspended' or 'banned' once suspended_at is cleared (a
 * superadmin's lift, or this Restore's lift of a suspended_at this report filled in on an account already banned).
 */
export const RESTORE_KEEPS_STATE = {
  notThisReport: "this report's latest action did not suspend or ban it",
  unknown: "Restore cannot tell that this report's own Suspend or Ban set it",
  already: "it was already suspended or banned when this report's action ran",
  changedSince: "another action may have set it after this report's own Suspend or Ban",
} as const;

/** Why Restore leaves the reported user's warning in place. */
export const RESTORE_KEEPS_WARNING = {
  otherReport: "another report about this account that is not dismissed issued a warning",
  notThisReport: "this report's latest action did not issue it",
  /**
   * Only this report's notes say its Warn wrote the warning, and the audit log records another report's Warn writing it
   * (recordedWarners): the notes do not outweigh that entry (a moderator can type any notes with Resolve).
   */
  recordedByOther:
    "only this report's notes say its Warn issued it, and the audit log records another report's Warn issuing it",
  /** The account was warned (by a report since dismissed, say) before this report's own Suspend or Ban replaced it. */
  already: "the account was already warned when this report's Suspend or Ban ran",
} as const;

/**
 * A reel this report hid whose owner's guardian has since made their media private (set_child_controls, or a revoked
 * consent): those hides keep the earlier hidden_at (COALESCE(hidden_at, now())), so the reel's hidden_at alone cannot
 * tell them apart from this report's. Restore keeps it hidden while the media is private (guardianHold).
 */
export const GUARDIAN_MADE_MEDIA_PRIVATE = "the player's guardian has made their media private";

/**
 * A reel this report hid whose owner has a parental consent record that is not approved (revoke_parental_consent hides
 * reels with COALESCE(hidden_at, now()) too, and sets media private only where child_controls has a row). Restore keeps
 * it hidden until the consent is approved again.
 */
export const CONSENT_NOT_APPROVED = "the player's parental consent is not approved";

/** A game whose host hid it too: Restore lifts only the moderators' hide, and the host's own stays. */
export const HOST_HIDE_STAYS = "its host hid it as well, and only the host can show it again";

/** Restore never brings back a removed message (it did not before either). */
export const MESSAGE_STAYS_REMOVED = "Restore never brings a message back";

/** Restore could not read what it needs, so it changed nothing; the moderator can try again. */
export const RESTORE_READ_FAILED =
  "Couldn't read what this report changed, so Restore changed nothing. Please try again.";

/** A write of Restore's failed: the report keeps its status and notes, so Restore can run again. */
export const RESTORE_LEFT_REPORT =
  "A change failed, so this report was left as it was and Restore can run again.";

/** Restore's update of the report matched nothing: the report changed while Restore ran (another moderator acted). */
export const RESTORE_REPORT_CHANGED =
  "This report changed while Restore ran, so its status and notes were left as they are.";

/** Restore's update of the report failed: what it undid stays undone, and the report keeps its status and notes. */
export const RESTORE_REPORT_UPDATE_FAILED =
  "Couldn't update this report, so its status and notes were left as they are.";

/** A Restore that undid nothing, or keeps this report's own change for now, leaves the report as it is. */
export const RESTORE_LEFT_AS_IS = "Restore left this report as it is.";

/** Restore could not read again after it wrote, so it put back what it undid. */
export const RESTORE_RECHECK_FAILED =
  "Restore could not check it again after undoing it, so it put it back";

/** Putting back an undone change failed: it stays undone although another report now keeps it. */
export const RESTORE_PUT_BACK_FAILED =
  "Putting back what Restore undid failed; please check this report.";

/** How a refused Restore starts: this report's own action is in force, but another report stands behind it. */
export const RESTORE_REFUSED_PREFIX = "Restore changed nothing and left this report as it is.";

/** The queue card could not read what Restore would keep. */
export const RESTORE_CHECK_FAILED =
  "Couldn't check what Restore would leave in place. Restore checks again, and changes nothing it cannot account for.";

/**
 * Warn, Remove content, Suspend or Ban ran, but its write that resolves the report failed (an error, a throw, or it
 * matched no row) and a read of the report then showed it is not resolved, with the status and reviewed_at the action
 * read at its start: the action fails visibly and the report is left as it was (owner decision 2026-11-29, PR #491: that
 * write is checked like the action's other writes). Its audit entry is written first (metadata.reportResolved false) and
 * the action then checks again, as it does once its report is resolved, without rewriting the notes; what that writes
 * gets a second entry. Whatever the action wrote stays in place and its entries record it, so this report owns it as any
 * action's: Restore can undo it. Resolve closes the report; applying the action again would find its own change in place
 * and say "already".
 */
export const ACTION_NOT_RESOLVED =
  "The action was applied, but this report could not be marked resolved, so the report was left as it was. Use Resolve to close it.";

/**
 * As ACTION_NOT_RESOLVED, but the read of the report showed a status or reviewed_at other than the action read at its
 * start (or no report): it changed while the action ran (another action, Resolve, Dismiss, a status change, or its
 * deletion), so it was not left as it was and may already be closed. The action leaves it as it is now
 * (metadata.reportResolved false), as Restore does when its report changed (RESTORE_REPORT_CHANGED).
 */
export const ACTION_REPORT_CHANGED =
  "The action was applied, but this report changed while it ran, so its status and notes were left as they are now. Check its status, and use Resolve to close it if it is still open.";

/**
 * As ACTION_NOT_RESOLVED, but the read of the report after the failed write failed too, so whether the write reached the
 * database is not known (a lost response can follow a write the database made): the message does not say the report was
 * left as it was (metadata.reportResolved "unknown").
 */
export const ACTION_RESOLVE_UNKNOWN =
  "The action was applied, but it could not be confirmed that this report was marked resolved. Check its status, and use Resolve to close it if it is still open.";

/**
 * The write resolving the report failed (ACTION_NOT_RESOLVED, ACTION_REPORT_CHANGED or ACTION_RESOLVE_UNKNOWN), another
 * audit entry of the action was written, but an entry that records a change could not be (logAdminAction returned
 * logged false): the first entry when the action's own write changed something, or the second when its check again did.
 * No entry records that change, so Restore on this report cannot undo it. The message says so, rather than suggest
 * Restore can. The entry that was written still counts this report as one that chose the action. A lost entry that
 * records no change, while the other entry was written, leaves the message that applies without it.
 */
export const ACTION_NOT_RECORDED =
  "The action was applied, but this report may not be marked resolved and its audit entry could not be written, so Restore on this report cannot undo any change it made. Check the report's status, the account and the content.";

/**
 * The write resolving the report failed and no audit entry of the action could be written at all, whether or not the
 * action changed anything. On this path the notes are not written either, so nothing records that this report chose the
 * action: Restore on this report cannot undo a change it made, and a Restore of another report may not count this
 * report as one that chose it. accountBlockers and warningBlockers count a report only by its notes or its entries, so
 * a Suspend that found the account suspended owns nothing, but its entry still keeps another report's Restore from
 * lifting that suspension; without it, that Restore lifts it. Resolve does not repair that for a warning, suspension or
 * ban, since it writes no notes of the action and no entry of it; for a game, reel or post a resolved or actioned report
 * counts (contentBlockers), and an open one counts only by its notes or entries. Restore never undoes a message's
 * removal. This holds even when the action changed nothing, so the action says it whenever it wrote no entry.
 */
export const ACTION_NOTHING_RECORDED =
  "The action was applied, but this report may not be marked resolved and its audit entry could not be written, so Restore on this report cannot undo any change it made, and Restore on another report may not count this report as having chosen it. Check the report's status, the account and the content.";

/**
 * Said after the action's summary when the action's check again made a change (so the summary is now the action's own)
 * but rewriting the report's notes to say so failed: the report stays resolved with the notes its first write gave it.
 */
export const ACTION_NOTES_NOT_UPDATED =
  "This report's notes could not be updated to say so, and may still say what the action found first.";

/**
 * Whether the queue shows an error from Restore or an action as it is: our own sentences (Restore's read failure and
 * refusals, an action that could not resolve its report or record itself), never a database's.
 */
export function restoreMessageShownAsIs(text: string): boolean {
  return (
    text === RESTORE_READ_FAILED ||
    text === ACTION_NOT_RESOLVED ||
    text === ACTION_REPORT_CHANGED ||
    text === ACTION_RESOLVE_UNKNOWN ||
    text === ACTION_NOT_RECORDED ||
    text === ACTION_NOTHING_RECORDED ||
    text.startsWith(RESTORE_REFUSED_PREFIX)
  );
}

/** Where a superadmin undoes what Restore keeps, when a screen does. No superadmin screen unhides a reel. */
const SUPERADMIN_UNDOES: Partial<Record<RestoreTarget, string>> = {
  account:
    "A superadmin lifts the suspension on /superadmin, Users & profiles, Restore account, which leaves its moderation state as it is.",
  game: "A superadmin lifts the moderators' hide on /superadmin, Content, Games.",
  post: "A superadmin unhides it on /superadmin, Content, Network posts.",
};

const TIMESTAMP =
  /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2})(?:\.(\d{1,6}))?(Z|[+-]\d{2}(?::?\d{2})?)$/i;

/**
 * A timestamptz as PostgREST returns it ("2026-11-28T10:00:00.123+00:00") or toISOString writes it
 * ("2026-11-28T10:00:00.123Z"), in whole microseconds since the epoch, so two spellings of one instant compare equal
 * and two instants a microsecond apart do not. null for anything else.
 */
export function timestampMicros(ts: string | null | undefined): number | null {
  const m = TIMESTAMP.exec(ts ?? "");
  if (!m) return null;
  const [, date, time, fraction = "", zone] = m;
  const offset =
    zone.toUpperCase() === "Z"
      ? "Z"
      : `${zone.slice(0, 3)}:${zone.length > 3 ? zone.slice(-2) : "00"}`;
  const ms = Date.parse(`${date}T${time}${offset}`);
  return Number.isNaN(ms) ? null : ms * 1000 + Number(fraction.padEnd(6, "0"));
}

/** One moderation action a report took, as its audit entry records it. */
export type ReportAction = {
  reportId: string | null;
  action: string;
  /** The hidden_at this action's Remove content wrote; null when it wrote none (or before this was recorded). */
  hiddenAt: string | null;
  /** The suspended_at this action's Suspend or Ban wrote (on an unrestricted account, or filled in); null otherwise. */
  suspendedAt: string | null;
  /**
   * The moderation_state this action's Suspend, Ban or Warn wrote; null when it wrote none (or before this was
   * recorded).
   */
  moderationState?: string | null;
  /** Its Suspend or Ban found the account unrestricted (suspended_at empty, 'active' or 'warned'). */
  fresh?: boolean;
  /**
   * When its Suspend, Ban or Warn ran (its `now`, before it wrote); null before this was recorded. An entry with it
   * records every profile write it made, so one without moderationState wrote none.
   */
  actedAt?: string | null;
  /**
   * The moderation_state its Suspend or Ban replaced, recorded with moderationState; null when it wrote none (or before
   * this was recorded).
   */
  previousState?: string | null;
  /** A Restore's entry: what it undid and did not put back ("account", "warning", "game", "reel", "post"). */
  undid?: readonly string[];
  /** The summary the action wrote (after.summary), e.g. "Post already hidden"; null when none. */
  summary?: string | null;
  createdAt: string | null;
};

const text = (v: unknown): string | null => (typeof v === "string" ? v : null);

/** An admin_audit_log row (action, before, after, created_at) as a ReportAction. */
export function reportActionFromAudit(row: {
  action?: unknown;
  before?: unknown;
  after?: unknown;
  created_at?: unknown;
}): ReportAction {
  const before = (row.before ?? {}) as Record<string, unknown>;
  const after = (row.after ?? {}) as Record<string, unknown>;
  return {
    reportId: text(before.reportId),
    action: text(row.action) ?? "",
    hiddenAt: text(after.hiddenAt),
    suspendedAt: text(after.suspendedAt),
    moderationState: text(after.moderationState),
    previousState: text(after.previousState),
    fresh: after.fresh === true,
    actedAt: text(after.actedAt),
    undid: Array.isArray(after.undid)
      ? after.undid.filter((x): x is string => typeof x === "string")
      : [],
    summary: text(after.summary),
    createdAt: text(row.created_at),
  };
}

/** Another report as Restore and the card read it: any status but dismissed. */
export type OtherReport = {
  id: string;
  status: string | null;
  resolution_notes: string | null;
  reviewed_at?: string | null;
};

const startsWithAny = (notes: string | null, prefixes: readonly string[]) =>
  prefixes.some((p) => (notes ?? "").startsWith(p));

/** Whether notes are exactly an action's summary, or "<summary> — <reason>": that action, and no other wording. */
const notesAre = (notes: string | null, summary: string) =>
  notes === summary || (notes ?? "").startsWith(`${summary} — `);

/** Each list of actions indexed by report once (the card runs the rule for up to 300 reports over one list). */
const indexes = new WeakMap<
  readonly ReportAction[],
  { length: number; byReport: Map<string | null, ReportAction[]> }
>();

const actionsBy = (
  actions: readonly ReportAction[],
  reportId: string,
  names: readonly string[],
) => {
  let index = indexes.get(actions);
  if (!index || index.length !== actions.length) {
    const byReport = new Map<string | null, ReportAction[]>();
    for (const a of actions) {
      const list = byReport.get(a.reportId);
      if (list) list.push(a);
      else byReport.set(a.reportId, [a]);
    }
    index = { length: actions.length, byReport };
    indexes.set(actions, index);
  }
  return (index.byReport.get(reportId) ?? []).filter((a) => names.includes(a.action));
};

const unique = (ids: readonly string[]) => Array.from(new Set(ids));

/**
 * Whether this report's own Restore undid `what` ("account" or "warning") after everything this report did: after each
 * of its own `actions` that made it, and after its last change (reviewed_at). What it did there is gone, so it no longer
 * keeps anything there, even while that Restore left it as it is (it held another of its own changes). A time that
 * cannot be read counts as later (fail closed).
 */
export function undoneByOwnRestore(
  all: readonly ReportAction[],
  report: Pick<OtherReport, "id" | "reviewed_at">,
  what: "account" | "warning",
  actions: readonly ReportAction[],
): boolean {
  const restores = actionsBy(all, report.id, ["user.restore"])
    .filter((a) => a.undid?.includes(what))
    .map((a) => timestampMicros(a.createdAt))
    .filter((t): t is number => t !== null);
  if (!restores.length) return false;
  const last = Math.max(...restores);
  const changes = [
    ...(report.reviewed_at == null ? [] : [report.reviewed_at]),
    ...actions.map((a) => a.createdAt),
  ].map(timestampMicros);
  return changes.every((t) => t !== null && t < last);
}

/** A report as the queue card names it (its id's first eight characters, shown on every card). */
export function reportRef(id: string): string {
  return id.slice(0, 8);
}

/** " (report 22222222)" or " (reports 22222222, 33333333)": the other reports a refusal is about. */
export function byReports(ids: readonly string[] | undefined): string {
  if (!ids?.length) return "";
  return ` (${ids.length === 1 ? "report" : "reports"} ${ids.map(reportRef).join(", ")})`;
}

/**
 * The other reports about a game, reel or post that keep its hide in place: every one resolved or actioned (owner
 * decision a), and every one not dismissed that hid it or chose to (Remove content, by its notes or its audit entries).
 */
export function contentBlockers(
  target: ContentTarget,
  rows: readonly OtherReport[],
  actions: readonly ReportAction[],
  selfId: string,
): string[] {
  return unique(
    rows
      .filter(
        (r) =>
          r.id !== selfId &&
          r.status !== "dismissed" &&
          ((ACTED_ON_STATUSES as readonly string[]).includes(r.status ?? "") ||
            startsWithAny(r.resolution_notes, [
              ACTION_SUMMARY[target],
              ALREADY_HIDDEN_SUMMARY[target],
            ]) ||
            actionsBy(actions, r.id, ["content.remove"]).length > 0),
      )
      .map((r) => r.id),
  );
}

/** How many other reports keep a game's, reel's or post's hide (contentBlockers). */
export function otherContentReports(
  target: ContentTarget,
  rows: readonly OtherReport[],
  actions: readonly ReportAction[],
  selfId: string,
): number {
  return contentBlockers(target, rows, actions, selfId).length;
}

/**
 * The other reports about the reported user, not dismissed, that suspended or banned the account or chose to (by their
 * notes or their audit entries), unless their own Restore lifted it since (undoneByOwnRestore). With `since` (the
 * suspended_at this report's own Suspend or Ban wrote on an account nobody had restricted), a report whose last change
 * was before it is left out: whatever it did had been lifted by then.
 */
export function accountBlockers(
  rows: readonly OtherReport[],
  actions: readonly ReportAction[],
  selfId: string,
  since: string | null,
): string[] {
  const from = timestampMicros(since);
  return unique(
    rows
      .filter((r) => {
        if (r.id === selfId || r.status === "dismissed") return false;
        const own = actionsBy(actions, r.id, ["user.suspend", "user.ban"]);
        if (!startsWithAny(r.resolution_notes, ACCOUNT_ACTION_SUMMARIES) && !own.length)
          return false;
        // Its own Restore lifted what it did, and it has not changed since: it keeps nothing.
        if (undoneByOwnRestore(actions, r, "account", own)) return false;
        if (from === null) return true;
        // Its last change: its reviewed_at, or a later audit entry. Unknown counts (fail closed).
        const times = [r.reviewed_at ?? null, ...own.map((a) => a.createdAt)].map(timestampMicros);
        return times.some((t) => t === null || t >= from);
      })
      .map((r) => r.id),
  );
}

/** How many other reports keep the reported user's suspension or ban (accountBlockers). */
export function otherAccountReports(
  rows: readonly OtherReport[],
  actions: readonly ReportAction[],
  selfId: string,
  since: string | null,
): number {
  return accountBlockers(rows, actions, selfId, since).length;
}

/**
 * The other reports about the reported user, not dismissed, that warned them (by their notes or audit entries), unless
 * their own Restore cleared that warning since (undoneByOwnRestore).
 */
export function warningBlockers(
  rows: readonly OtherReport[],
  actions: readonly ReportAction[],
  selfId: string,
): string[] {
  return unique(
    rows
      .filter((r) => {
        if (r.id === selfId || r.status === "dismissed") return false;
        const own = actionsBy(actions, r.id, ["user.warn"]);
        if (!startsWithAny(r.resolution_notes, [ACTION_SUMMARY.warn]) && !own.length) return false;
        return !undoneByOwnRestore(actions, r, "warning", own);
      })
      .map((r) => r.id),
  );
}

/** How many other reports keep the reported user's warning (warningBlockers). */
export function otherWarningReports(
  rows: readonly OtherReport[],
  actions: readonly ReportAction[],
  selfId: string,
): number {
  return warningBlockers(rows, actions, selfId).length;
}

/** The hidden_at values this report's own Remove content wrote, from its audit entries. */
export function ownHides(actions: readonly ReportAction[], reportId: string): string[] {
  return actionsBy(actions, reportId, ["content.remove"]).flatMap((a) =>
    a.hiddenAt ? [a.hiddenAt] : [],
  );
}

/**
 * How many times this report's own Warn wrote the warning, from its audit entries: one that records its writes (actedAt)
 * counts only when it wrote 'warned'; one recorded before that counts, as before.
 */
export function ownWarnings(actions: readonly ReportAction[], reportId: string): number {
  return actionsBy(actions, reportId, ["user.warn"]).filter(
    (a) => !a.actedAt || a.moderationState === "warned",
  ).length;
}

/** The suspended_at values this report's own Suspend or Ban wrote, from its audit entries. */
export function ownSuspensions(actions: readonly ReportAction[], reportId: string): string[] {
  return actionsBy(actions, reportId, ["user.suspend", "user.ban"]).flatMap((a) =>
    a.suspendedAt ? [a.suspendedAt] : [],
  );
}

/** This report's own Remove content entries, whatever they recorded (one acted on before hides were recorded too). */
export function ownRemovals(actions: readonly ReportAction[], reportId: string): ReportAction[] {
  return actionsBy(actions, reportId, ["content.remove"]);
}

/** This report's own Suspend and Ban entries, whatever they recorded. */
export function ownAccountActions(
  actions: readonly ReportAction[],
  reportId: string,
): ReportAction[] {
  return actionsBy(actions, reportId, ["user.suspend", "user.ban"]);
}

/** When an action ran: its actedAt (before it wrote), else its audit entry's created_at. */
const ranAt = (a: ReportAction) => a.actedAt ?? a.createdAt;

/**
 * This report's own latest Suspend or Ban that recorded the moderation_state it wrote, or null when none did (or when
 * one of them has no time, so the latest cannot be told).
 */
export function ownStateWrite(
  actions: readonly ReportAction[],
  reportId: string,
): ReportAction | null {
  const writes = actionsBy(actions, reportId, RESTRICTING_AUDITS).filter((a) => a.moderationState);
  const times = writes.map((a) => timestampMicros(ranAt(a)));
  if (!writes.length || times.some((t) => t === null)) return null;
  const at = times as number[];
  return writes[at.indexOf(Math.max(...at))];
}

/**
 * Whether an action other than `write` (when given) may have written moderation_state at or after `at`: a Suspend or Ban (of any
 * report, this one included) whose audit entry recorded a state it wrote, or one that does not say (recorded before
 * this was). An entry that records its writes and wrote no state did not write it. Warn never writes suspended or banned;
 * Restore writes one back only as it puts back its own report's change (guarded on the state it left), and nothing
 * else writes moderation_state. Entries are compared by created_at, which comes after their write; one with no time
 * counts.
 */
export function stateWrittenSince(
  actions: readonly ReportAction[],
  write: ReportAction | null,
  at: string | null,
): boolean {
  const from = timestampMicros(at);
  return actions.some((a) => {
    if (a === write || !RESTRICTING_AUDITS.includes(a.action)) return false;
    if (a.actedAt && !a.moderationState) return false;
    const t = timestampMicros(a.createdAt);
    return from === null || t === null || t >= from;
  });
}

/**
 * This report's own Suspend or Ban that set the reported user's moderation_state as it is now ('suspended' or
 * 'banned'), or null: its latest one that recorded a state wrote exactly this state, and no other action may have
 * written it since (stateWrittenSince). With suspended_at cleared (a superadmin's lift leaves moderation_state as it
 * was), this is what lets Restore reset the state this report's own action left, and nothing else.
 */
export function stateOwnership(
  actions: readonly ReportAction[],
  reportId: string,
  moderationState: string,
): ReportAction | null {
  if (!RESTRICTED_STATES.includes(moderationState)) return null;
  const write = ownStateWrite(actions, reportId);
  if (!write || write.moderationState !== moderationState) return null;
  return stateWrittenSince(actions, write, ranAt(write)) ? null : write;
}

/**
 * The moderation_state the account had before this report's own Suspend or Ban set the state it has now (`write`, from
 * stateOwnership): the state that write replaced (after.previousState), followed back through this report's own earlier
 * Suspend or Ban when that is what set it (a Suspend, then a Ban, on one report), and only while no other action may have
 * written the state since that earlier one ran (a raise over another report's suspension stops there). null when an entry
 * did not record the state it replaced.
 */
export function stateBefore(
  actions: readonly ReportAction[],
  reportId: string,
  write: ReportAction,
): string | null {
  const own = actionsBy(actions, reportId, RESTRICTING_AUDITS).filter((a) => a.moderationState);
  let w = write;
  for (let step = 0; step <= own.length; step++) {
    const prev = w.previousState ?? null;
    if (prev === null || !RESTRICTED_STATES.includes(prev)) return prev;
    const t = timestampMicros(ranAt(w));
    if (t === null) return prev;
    const earlier = own
      .filter((a) => a !== w && a.moderationState === prev)
      .map((a) => ({ a, at: timestampMicros(ranAt(a)) }))
      .filter((x): x is { a: ReportAction; at: number } => x.at !== null && x.at < t)
      .sort((x, y) => y.at - x.at)[0];
    if (!earlier) return prev;
    const between = actions.filter((a) => a !== w);
    if (stateWrittenSince(between, earlier.a, ranAt(earlier.a))) return prev;
    w = earlier.a;
  }
  return w.previousState ?? null;
}

/** Why Restore leaves moderation_state suspended or banned once suspended_at is clear (RESTORE_KEEPS_STATE). */
export function stateKeptReason(input: {
  resolutionNotes: string | null;
  actions: readonly ReportAction[];
  reportId: string;
}): string {
  const own = actionsBy(input.actions, input.reportId, RESTRICTING_AUDITS);
  if (own.some((a) => a.moderationState)) return RESTORE_KEEPS_STATE.changedSince;
  if (own.some((a) => a.actedAt)) return RESTORE_KEEPS_STATE.already;
  if (own.length || notesClaimAccountAction(input.resolutionNotes)) {
    return RESTORE_KEEPS_STATE.unknown;
  }
  return RESTORE_KEEPS_STATE.notThisReport;
}

/**
 * When the other reports about the account start to count (accountBlockers' `since`): the earliest time of the actions
 * this report owns the account by (the one that wrote suspended_at, the one that set moderation_state), when every one
 * of them found the account unrestricted; whatever an older report did had been lifted by then. Otherwise null, and
 * every other report counts, however old.
 */
function ownedSince(owning: readonly ReportAction[]): string | null {
  const times = owning.map((a) => timestampMicros(ranAt(a)));
  return owning.length > 0 && owning.every((a) => a.fresh) && times.every((t) => t !== null)
    ? ranAt(owning[times.indexOf(Math.min(...(times as number[])))])
    : null;
}

/**
 * Why Restore must leave a hidden game, reel or post hidden, or null when it may unhide it. It may only when:
 * - it is the content this report is about (its subject): no other action hides anything;
 * - this report owns the hide: an audit entry of its own Remove content recorded exactly the hide (`hiddenAt`);
 * - and no other report keeps it (otherContentReports).
 * A hide that only this report's notes and reviewed_at tie to it (its notes are its Remove content's and the hide is
 * exactly its reviewed_at, which Remove content writes from the same `now`, but no audit entry records it: a report
 * acted on before that was recorded, when Remove content could overwrite an earlier hide) is "olderAction": Restore
 * leaves it to a superadmin and the report as it is (owner decision 2026-11-29; it used to undo it, as main does).
 * Ownership is judged first: otherReport is given only for a hide this report owns, which Restore can undo once that
 * other report is dismissed. For hidden content only (hiddenAt set): content that is not hidden has nothing to unhide.
 */
export function contentRestoreBlocker(input: {
  target: ContentTarget;
  subjectType: string;
  resolutionNotes: string | null;
  reviewedAt: string | null;
  hiddenAt: string | null;
  ownHides: readonly string[];
  /**
   * This report's own Remove content entries (ownRemovals), to give the true reason when it does not own the hide: one
   * that hid it, or ran before hides were recorded, means the hide changed since ("changedSince"); one that found it
   * hidden means it was already hidden ("already").
   */
  ownRemovals?: readonly Pick<ReportAction, "summary">[];
  otherReports: number;
}): RestoreBlock | null {
  if (input.subjectType !== input.target) return "notThisReport";
  const hidden = timestampMicros(input.hiddenAt);
  const summary = ACTION_SUMMARY[input.target];
  const byAudit = hidden !== null && input.ownHides.some((h) => timestampMicros(h) === hidden);
  const byNotes =
    notesAre(input.resolutionNotes, summary) &&
    hidden !== null &&
    hidden === timestampMicros(input.reviewedAt);
  if (!byAudit && !byNotes) {
    const notes = input.resolutionNotes ?? "";
    const already = ALREADY_HIDDEN_SUMMARY[input.target];
    const removals = input.ownRemovals ?? [];
    if (notes.startsWith(already)) return "already";
    if (
      notes.startsWith(summary) ||
      input.ownHides.length ||
      removals.some((a) => !(a.summary ?? "").startsWith(already))
    ) {
      return "changedSince";
    }
    if (removals.length) return "already";
    return "notThisReport";
  }
  // Owned by its notes and reviewed_at only: kept, for a superadmin (owner decision 2026-11-29).
  if (!byAudit) return "olderAction";
  if (input.otherReports > 0) return "otherReport";
  return null;
}

/** Whether a report's notes say it suspended or banned its account (with or without ALREADY_RESTRICTED_NOTE). */
export function notesClaimAccountAction(notes: string | null): boolean {
  return startsWithAny(notes, ACCOUNT_ACTION_SUMMARIES);
}

/**
 * How this report owns the reported user's suspension: "audit" when an audit entry of its own Suspend or Ban recorded
 * exactly the suspended_at (written on an account nobody had restricted), "notes" when (for a report acted on before
 * that was recorded) its notes say its Suspend or Ban made it (the summary alone, or "<summary> — …", never "(it was
 * already restricted)") and suspended_at is exactly its reviewed_at, else null. Only "audit" lets Restore lift it:
 * "notes" keeps the suspension and its moderation state, for a superadmin (owner decision 2026-11-29, olderAction).
 */
export function suspensionOwnership(input: {
  resolutionNotes: string | null;
  reviewedAt: string | null;
  suspendedAt: string | null;
  ownSuspensions: readonly string[];
}): "audit" | "notes" | null {
  const at = timestampMicros(input.suspendedAt);
  if (at === null) return null;
  if (input.ownSuspensions.some((s) => timestampMicros(s) === at)) return "audit";
  if (
    ACCOUNT_ACTION_SUMMARIES.some((s) => notesAre(input.resolutionNotes, s)) &&
    at === timestampMicros(input.reviewedAt)
  ) {
    return "notes";
  }
  return null;
}

/**
 * Why Restore must leave the reported user's suspension or ban in place, or null when it may lift it: this report owns
 * the suspension by an audit entry (suspensionOwnership "audit") and no other report keeps it (otherAccountReports).
 * One it owns only by its notes and reviewed_at is "olderAction" (owner decision 2026-11-29). Ownership is judged first,
 * as for content. For an account with suspended_at set only.
 */
export function accountRestoreBlocker(input: {
  resolutionNotes: string | null;
  reviewedAt: string | null;
  suspendedAt: string | null;
  ownSuspensions: readonly string[];
  /**
   * This report's own Suspend and Ban entries (ownAccountActions), to give the true reason when it does not own the
   * suspension. They are read before its notes, which a later action or status change rewrites: one that wrote a
   * suspended_at that is not there now means it changed since; recorded ones (actedAt) that wrote none each found the
   * account restricted already; one that restricted the account, or ran before suspensions were recorded, means it
   * changed since.
   */
  ownAccountActions?: readonly Pick<ReportAction, "summary" | "actedAt">[];
  otherReports: number;
}): RestoreBlock | null {
  const owned = suspensionOwnership(input);
  if (!owned) {
    const notes = input.resolutionNotes ?? "";
    const acts = input.ownAccountActions ?? [];
    if (input.ownSuspensions.length) return "changedSince";
    if (acts.length && acts.every((a) => a.actedAt)) return "already";
    if (ACCOUNT_ACTION_SUMMARIES.some((s) => notes.startsWith(`${s}${ALREADY_RESTRICTED_NOTE}`))) {
      return "already";
    }
    if (
      notesClaimAccountAction(notes) ||
      acts.some((a) => !(a.summary ?? "").includes(ALREADY_RESTRICTED_NOTE))
    ) {
      return "changedSince";
    }
    if (acts.length) return "already";
    return "notThisReport";
  }
  // Owned by its notes and reviewed_at only: kept, for a superadmin (owner decision 2026-11-29).
  if (owned === "notes") return "olderAction";
  if (input.otherReports > 0) return "otherReport";
  return null;
}

/**
 * Why Restore must leave the reported user's warning ('warned') in place, or null when it may clear it: this report
 * warned them (its notes say its Warn wrote it, "Warning issued" or "Warning issued — <reason>", or an audit entry of its
 * own Warn that wrote it: ownWarnings) and no other report did (otherWarningReports). A Warn that found the account
 * suspended or banned wrote nothing ("Warning issued (it was already restricted)"), so it owns no warning. A warning has
 * no timestamp, so this is as close as Restore can tell. The owner decision of 2026-11-29 (olderAction) does not apply
 * here: it is about a hide or suspension that only a report's notes and reviewed_at tie to it, which an action taken
 * before this change could have written over someone else's. A warning was never tied by reviewed_at, and no superadmin
 * screen clears a warning. Its notes still count, but not against the audit log: when no audit entry of this report's
 * own Warn records the warning and another report's Warn recorded writing it (recordedWarners, dismissed reports among
 * them), the notes alone do not make it this report's ("recordedByOther"), since a moderator can type any notes with
 * Resolve.
 */
export function warningRestoreBlocker(input: {
  resolutionNotes: string | null;
  ownWarnings: number;
  otherReports: number;
  /** This report's own Restore cleared its warning since (undoneByOwnRestore): the warning now is not its own. */
  undoneByOwnRestore?: boolean;
  /** The other reports whose own Warn's audit entry records writing the warning (recordedWarners). */
  recordedByOthers?: readonly string[];
}): Exclude<keyof typeof RESTORE_KEEPS_WARNING, "already"> | null {
  if (
    input.undoneByOwnRestore ||
    (!notesAre(input.resolutionNotes, ACTION_SUMMARY.warn) && !input.ownWarnings)
  ) {
    return "notThisReport";
  }
  if (input.otherReports > 0) return "otherReport";
  // Only its notes claim the warning, and another report's Warn recorded writing it.
  if (!input.ownWarnings && input.recordedByOthers?.length) return "recordedByOther";
  return null;
}

/**
 * The other reports, in any status (dismissed among them), whose own Warn's audit entry records that it wrote the warning
 * (moderationState 'warned', which only entries that record their writes carry), unless their own Restore cleared that
 * warning since (undoneByOwnRestore, by their entries alone: a dismissed report is not read). Against such an entry a
 * report's notes alone do not own the warning (warningRestoreBlocker).
 */
export function recordedWarners(actions: readonly ReportAction[], selfId: string): string[] {
  const ids = unique(
    actions
      .filter(
        (a) =>
          a.action === "user.warn" &&
          a.reportId !== null &&
          a.reportId !== selfId &&
          a.moderationState === "warned",
      )
      .map((a) => a.reportId as string),
  );
  return ids.filter(
    (id) =>
      !undoneByOwnRestore(
        actions,
        { id, reviewed_at: null },
        "warning",
        actionsBy(actions, id, ["user.warn"]),
      ),
  );
}

/** A hidden game, reel or post a report names, as Restore and the card read it. */
export type ContentFacts = {
  target: ContentTarget;
  /** The hide Restore may undo: hidden_at on a reel or post, the moderators' hide (moderator_hidden_at) on a game. */
  hiddenAt: string | null;
  /** Other reports about it, any status but dismissed (this report among them is left out). */
  reports: readonly OtherReport[];
  /** A game whose host hid it too (owner_hidden_at): that hide stays whatever Restore does. */
  hostHidden?: boolean;
  /**
   * A reel's guardian holds: its owner's guardian controls while their media is private (child_controls), and each
   * parental consent of theirs that is not approved (parental_consents), with when each last changed (guardianHold).
   */
  guardianHolds?: readonly GuardianHold[];
};

/**
 * A guardian's setting that may have hidden a reel with COALESCE(hidden_at, now()): media made private, or a parental
 * consent that is not approved, and when that row last changed (its updated_at, which every write of it sets; null when
 * that is unknown).
 */
export type GuardianHold = {
  why: typeof GUARDIAN_MADE_MEDIA_PRIVATE | typeof CONSENT_NOT_APPROVED;
  changedAt: string | null;
};

/**
 * How long before this report's hide a guardian's setting still counts as made at or after it (guardianHold). The hide's
 * hidden_at is the Worker's clock; a setting's updated_at is the database's now(), which is when its transaction began:
 * set_child_controls or revoke_parental_consent can begin just before Remove content writes and hide the reels just
 * after (COALESCE then keeps this report's hidden_at), and the two clocks can drift apart. Within this margin the
 * setting holds the reel (fail closed: the reel stays hidden).
 */
export const GUARDIAN_HOLD_MARGIN_MS = 10_000;

/**
 * Why a guardian keeps this report's own hide `hide` on a reel, or null. Making media private and revoking consent both
 * hide reels with COALESCE(hidden_at, now()), which keeps this report's hidden_at, so a guardian's setting that changed at
 * or after the hide, or less than GUARDIAN_HOLD_MARGIN_MS before it (or at a time that cannot be read), holds it. One
 * that changed earlier did not hide the reel: it was visible until this report hid it (Remove content writes only on a
 * reel that is not hidden), so it holds nothing (a guardian control row starts with media private, for every minor
 * cohort).
 */
export function guardianHold(
  holds: readonly GuardianHold[] | undefined,
  hide: string | null,
): GuardianHold["why"] | null {
  const at = timestampMicros(hide);
  const hold = (holds ?? []).find((g) => {
    const t = timestampMicros(g.changedAt);
    return at === null || t === null || t >= at - GUARDIAN_HOLD_MARGIN_MS * 1000;
  });
  return hold ? hold.why : null;
}

/** Everything Restore reads before it writes. */
export type RestoreFacts = {
  reportId: string;
  subjectType: string;
  resolutionNotes: string | null;
  reviewedAt: string | null;
  /** The reported user's profile now; null when it is gone. */
  account: {
    suspendedAt: string | null;
    suspendedReason?: string | null;
    moderationState: string;
  } | null;
  /** Other reports about the reported user, any status but dismissed (this report among them is left out). */
  accountReports: readonly OtherReport[];
  /** The audit entries of the moderation actions about the reported user and the content (this report's own among them). */
  actions: readonly ReportAction[];
  /** The game, reel or post the report names, as it is now (only those that exist). */
  content: readonly ContentFacts[];
  /** The message the report names was removed. */
  messageRemoved: boolean;
};

/** A write Restore may make; each is guarded on the value it read, so a change made since is kept. */
export type RestoreStep =
  | {
      target: "account";
      /** moderation_state as read: resetting 'banned' lifts a ban, anything else a suspension. */
      state: string;
      /** The suspended_at it clears (this report's own); null when suspended_at is already clear (a state reset only). */
      changedAt: string | null;
      reason: string | null;
      /** Whether it resets moderation_state: only one this report's own action set (stateOwnership). */
      resetState: boolean;
      /**
       * The state after: 'warned' while another report's warning stands, or when the account was warned before this
       * report's own action replaced it (stateBefore), else 'active'; the state as read otherwise.
       */
      to: string;
      /** Why `to` is 'warned': another report's warning, or the warning that was there before this report's action. */
      warnedBy?: "otherReport" | "already";
      /** The other reports whose warning sends `to` back to 'warned' (warnedBy "otherReport"). */
      warnedByReports?: readonly string[];
      /**
       * The reset to 'active' also clears a warning this report's own Warn wrote (a Warn, then a Suspend or Ban, on one
       * report): Restore records that it undid the warning too (after.undid), so the report no longer keeps one.
       */
      clearsOwnWarning?: boolean;
      /** accountBlockers' `since` (ownedSince); null when every other report counts. */
      since: string | null;
      /** When suspended_at is cleared and a restricted state this report did not set stays: why (RESTORE_KEEPS_STATE). */
      stateStays: string | null;
    }
  | { target: "warning" }
  | { target: ContentTarget; changedAt: string; hostHidden: boolean };

/** A change Restore leaves in place, and why. */
export type RestoreKept = {
  target: RestoreTarget | "warning" | "message";
  /** What stays: "banned" or "suspended" for the account, "warned", "hidden" or "removed". */
  state: string;
  why: string;
  /** false when no superadmin screen undoes it, so the sentence names none. */
  screen?: boolean;
  /**
   * This report's own change, which Restore keeps: the report is left as it is, so it keeps counting. Restore can undo
   * it later (a guardian's hold, another report acting while Restore ran, a state on someone else's suspension), or,
   * for one known only by its notes (olderAction), never: a superadmin does (owner decision 2026-11-29).
   */
  held?: boolean;
  /** The other reports that keep it (refusals, and a change put back after Restore wrote). */
  by?: readonly string[];
  /** Said in place of a superadmin screen: what to do next (keptOwnState), or that no screen undoes it (NO_REEL_SCREEN). */
  next?: string;
};

/**
 * What Restore would do: the writes it may make, what it leaves in place, and the changes this report owns that another
 * report keeps (refusals). With any refusal Restore changes nothing at all and leaves the report as it is.
 */
export type RestorePlan = { steps: RestoreStep[]; keeps: RestoreKept[]; refusals: RestoreKept[] };

/** The account Restore keeps: banned when its moderation state says so, otherwise suspended. */
export function keptAccount(moderationState: string, why: string): RestoreKept {
  return { target: "account", state: moderationState === "banned" ? "banned" : "suspended", why };
}

/**
 * The account Restore keeps when its suspended_at is cleared but moderation_state still says suspended or banned (a
 * superadmin's lift leaves moderation_state as it was), and why (RESTORE_KEEPS_STATE): no screen resets what is left,
 * so the sentence names none.
 */
export function keptState(moderationState: string, why: string): RestoreKept {
  const state = moderationState === "banned" ? "banned" : "suspended";
  return {
    target: "account",
    state,
    why: `its suspension is lifted, but its moderation state is still ${state}, and ${why}`,
    screen: false,
  };
}

/** The warning Restore keeps, and the other reports that issued it when that is why. */
export function keptWarning(why: string, by?: readonly string[]): RestoreKept {
  return { target: "warning", state: "warned", why, ...(by?.length ? { by } : {}) };
}

/** What to do next when the account's moderation state is this report's own on someone else's suspension. */
export const OWN_STATE_NEXT =
  "Once a superadmin lifts that suspension on /superadmin, Users & profiles, Restore account, Restore this report again to reset the moderation state.";

/**
 * The account Restore keeps when its suspended_at is someone else's but its moderation_state is this report's own (its
 * Suspend or Ban raised the state on that suspension, or the suspension was made again after its own), and Restore on
 * this report would reset it once that suspension is lifted. A superadmin's lift clears suspended_at only, so the state
 * stays until this report's Restore runs again: the sentence says so, rather than ending at the superadmin's lift, and
 * the report is left as it is (held), so it keeps counting and keeps its own undo.
 */
export function keptOwnState(moderationState: string): RestoreKept {
  const [state, own] = moderationState === "banned" ? ["banned", "Ban"] : ["suspended", "Suspend"];
  return {
    target: "account",
    state,
    why: `its suspension is not this report's, but its moderation state is (this report's own ${own} set it to ${state})`,
    screen: false,
    held: true,
    next: OWN_STATE_NEXT,
  };
}

/**
 * What to do next for an older action's suspension (olderAction) whose moderation state is 'suspended' or 'banned': a
 * superadmin's Restore account clears suspended_at only and leaves that state, and nothing in the app resets it (Restore
 * on this report cannot tell its own action set it). Most of the database's gates read suspended_at alone, so the lift
 * frees the account there; the few that read moderation_state too (OLDER_STATE_CHECKS) still treat it as restricted.
 */
export function olderAccountNext(moderationState: string): string | undefined {
  if (!RESTRICTED_STATES.includes(moderationState)) return undefined;
  return `A superadmin lifts the suspension on /superadmin, Users & profiles, Restore account, but that leaves its moderation state ${moderationState}, which some database checks still treat as restricted (${OLDER_STATE_CHECKS}), and nothing in the app resets that state.`;
}

/**
 * The database checks that read moderation_state as well as suspended_at, so a state left 'suspended' or 'banned' after a
 * superadmin's lift still restricts there: private_sec.series_host_still_eligible (20261122100000),
 * private_sec.availability_post_visible (20261114100000), private_sec.regular_invitable (20261123100000),
 * public.game_invite_player's way back for a player removed from the game (20261207100000) and
 * public.invite_pushes_allowed (20261129100000). Every other gate reads suspended_at alone.
 */
const OLDER_STATE_CHECKS =
  "game series copies, availability posts, regular invites, invites back after a removal, invite pushes";

/**
 * The account Restore keeps when only this report's notes and reviewed_at tie its suspension to this report's Suspend or
 * Ban (olderAction, owner decision 2026-11-29): held, so the report is left as it is, with where a superadmin lifts the
 * suspension and, when the moderation state is restricted, that the state stays after that lift (olderAccountNext).
 */
export function keptOlderAccount(moderationState: string): RestoreKept {
  const next = olderAccountNext(moderationState);
  return {
    ...keptAccount(moderationState, RESTORE_KEEPS.account.olderAction),
    held: true,
    ...(next ? { next } : {}),
  };
}

/**
 * What Restore would do with these facts, before any write:
 * - the account: a suspended_at that is not this report's own stays, and so does the moderation_state with it; one this
 *   report owns by an audit entry is cleared (with suspended_reason); moderation_state is set back only when this
 *   report's own action set it (stateOwnership), also once a superadmin cleared suspended_at: to 'warned' while another
 *   report's warning stands or when the account was warned before that action (stateBefore), else 'active'; a state that
 *   action raised over another report's suspension stays; and only while no other report keeps it (accountBlockers,
 *   from ownedSince), or Restore is refused. A suspended_at this report filled in on an account already banned is
 *   cleared, and the ban state stays (`stateStays`). A suspension known only by this report's notes and reviewed_at
 *   stays, with its state, for a superadmin (olderAction, `held`; owner decision 2026-11-29);
 * - the warning is cleared only when this report issued it (and its own Restore has not cleared it since) and no other
 *   report did;
 * - the report's game, reel or post is unhidden only when this report owns the hide by an audit entry and no other
 *   report keeps it, and a reel only while no guardian setting that changed at or after the hide holds it (guardianHold:
 *   media private, or a parental consent not approved), which keeps this report's own hide for now (`held`). A hide
 *   known only by its notes and reviewed_at stays, for a superadmin (olderAction, `held`; owner decision 2026-11-29);
 * - a removed message stays removed.
 * Each refusal names the other reports that keep the change (`by`).
 */
export function planRestore(f: RestoreFacts): RestorePlan {
  const steps: RestoreStep[] = [];
  const keeps: RestoreKept[] = [];
  const refusals: RestoreKept[] = [];
  const { account } = f;
  if (account) {
    const state = account.moderationState;
    const suspendedAt = account.suspendedAt;
    const warnedBy = warningBlockers(f.accountReports, f.actions, f.reportId);
    const otherWarnings = warnedBy.length;
    const selfReport = { id: f.reportId, reviewed_at: f.reviewedAt };
    const ownWarn = actionsBy(f.actions, f.reportId, ["user.warn"]);
    const warning = {
      resolutionNotes: f.resolutionNotes,
      ownWarnings: ownWarnings(f.actions, f.reportId),
      otherReports: otherWarnings,
      undoneByOwnRestore: undoneByOwnRestore(f.actions, selfReport, "warning", ownWarn),
      recordedByOthers: recordedWarners(f.actions, f.reportId),
    };
    const restricted = RESTRICTED_STATES.includes(state);
    const base = {
      resolutionNotes: f.resolutionNotes,
      reviewedAt: f.reviewedAt,
      suspendedAt,
      ownSuspensions: ownSuspensions(f.actions, f.reportId),
    };
    const suspension = suspensionOwnership(base);
    let priorRestricted = false;
    const stateStays = () =>
      priorRestricted
        ? RESTORE_KEEPS_STATE.already
        : stateKeptReason({
            resolutionNotes: f.resolutionNotes,
            actions: f.actions,
            reportId: f.reportId,
          });
    let resetting = false;
    const isRestricted = (s: string | null) => s !== null && RESTRICTED_STATES.includes(s);
    if (suspension === "notes") {
      // Known only by its notes and reviewed_at (no audit entry records it): the suspension stays, and its moderation
      // state with it, for a superadmin to lift (owner decision 2026-11-29). The report is left as it is. A superadmin's
      // lift clears suspended_at only, and Restore on this report still cannot tell its own action set the state then
      // (stateKeptReason "unknown"), so the state stays, and the sentence says so (keptOlderAccount;
      // docs/moderation-restore.md, Known gaps).
      keeps.push(keptOlderAccount(state));
    } else if (suspendedAt !== null && !suspension) {
      // Not this report's suspension: everything stays, its moderation_state too. When that state is this report's own
      // (a raise on that suspension) and Restore would reset it once the suspension is lifted, say so and hold the report.
      const ownState = stateOwnership(f.actions, f.reportId, state);
      if (ownState && !isRestricted(stateBefore(f.actions, f.reportId, ownState))) {
        keeps.push(keptOwnState(state));
      } else {
        const block =
          accountRestoreBlocker({
            ...base,
            ownAccountActions: ownAccountActions(f.actions, f.reportId),
            otherReports: 0,
          }) ?? "notThisReport";
        keeps.push(keptAccount(state, RESTORE_KEEPS.account[block]));
      }
    } else {
      // This report owns suspended_at by an audit entry, or suspended_at is clear.
      const stateWrite = stateOwnership(f.actions, f.reportId, state);
      // The state this report's own action replaced: one another report's Suspend set stays (fail closed).
      const prior = stateWrite ? stateBefore(f.actions, f.reportId, stateWrite) : null;
      priorRestricted = isRestricted(prior);
      // A warning that was there before this report's own action, and is not this report's own.
      const notOwnWarning = warningRestoreBlocker(warning);
      const warnedBefore =
        prior === "warned" &&
        (notOwnWarning === "notThisReport" || notOwnWarning === "recordedByOther");
      const resetState = stateWrite !== null && !priorRestricted;
      if (suspendedAt === null && !resetState) {
        if (restricted) keeps.push(keptState(state, stateStays()));
      } else {
        // This report owns the suspension, its moderation state, or both.
        const at = timestampMicros(suspendedAt);
        const since = ownedSince([
          ...(suspension === "audit"
            ? ownAccountActions(f.actions, f.reportId).filter(
                (a) => at !== null && timestampMicros(a.suspendedAt) === at,
              )
            : []),
          ...(stateWrite ? [stateWrite] : []),
        ]);
        const by = accountBlockers(f.accountReports, f.actions, f.reportId, since);
        if (by.length) {
          refusals.push({ ...keptAccount(state, RESTORE_KEEPS.account.otherReport), by });
        } else {
          resetting = resetState;
          const why =
            otherWarnings > 0
              ? ("otherReport" as const)
              : warnedBefore
                ? ("already" as const)
                : null;
          const to = !resetState ? state : why ? "warned" : "active";
          steps.push({
            target: "account",
            state,
            changedAt: suspendedAt,
            reason: account.suspendedReason ?? null,
            resetState,
            to,
            ...(resetState && why ? { warnedBy: why } : {}),
            ...(resetState && why === "otherReport" ? { warnedByReports: warnedBy } : {}),
            // Back to 'active' over a warning this report's own Warn wrote: that warning is undone too.
            ...(resetState && to === "active" && warningRestoreBlocker(warning) === null
              ? { clearsOwnWarning: true }
              : {}),
            since,
            stateStays: !resetState && restricted ? stateStays() : null,
          });
        }
      }
    }
    if (!resetting && state === "warned") {
      const block = warningRestoreBlocker(warning);
      if (block) {
        keeps.push(
          keptWarning(
            RESTORE_KEEPS_WARNING[block],
            block === "otherReport"
              ? warnedBy
              : block === "recordedByOther"
                ? warning.recordedByOthers
                : undefined,
          ),
        );
      } else steps.push({ target: "warning" });
    }
  }
  for (const c of f.content) {
    if (!c.hiddenAt) continue;
    const by = contentBlockers(c.target, c.reports, f.actions, f.reportId);
    const block = contentRestoreBlocker({
      target: c.target,
      subjectType: f.subjectType,
      resolutionNotes: f.resolutionNotes,
      reviewedAt: f.reviewedAt,
      hiddenAt: c.hiddenAt,
      ownHides: ownHides(f.actions, f.reportId),
      ownRemovals: ownRemovals(f.actions, f.reportId),
      otherReports: by.length,
    });
    const kept = (why: string, extra: Partial<RestoreKept> = {}): RestoreKept => ({
      target: c.target,
      state: "hidden",
      why,
      ...extra,
    });
    const guardian = c.target === "reel" ? guardianHold(c.guardianHolds, c.hiddenAt) : null;
    if (block === "otherReport") refusals.push(kept(RESTORE_KEEPS[c.target][block], { by }));
    else if (block === "olderAction") {
      // A hide known only by this report's notes is its own, kept for a superadmin: the report is left as it is (owner
      // decision 2026-11-29). No superadmin screen unhides a reel, so its sentence says so.
      keeps.push(
        kept(RESTORE_KEEPS[c.target][block], {
          held: true,
          ...(c.target === "reel" ? { next: NO_REEL_SCREEN } : {}),
        }),
      );
    } else if (block) {
      keeps.push(kept(RESTORE_KEEPS[c.target][block]));
    } else if (guardian) {
      keeps.push(kept(guardian, { screen: false, held: true }));
    } else steps.push({ target: c.target, changedAt: c.hiddenAt, hostHidden: !!c.hostHidden });
    // A game its host hid too stays hidden whatever Restore does with the moderators' hide.
    if (block && block !== "otherReport" && c.target === "game" && c.hostHidden) {
      keeps.push(hostHideStays());
    }
  }
  if (f.messageRemoved) {
    keeps.push({ target: "message", state: "removed", why: MESSAGE_STAYS_REMOVED });
  }
  return { steps, keeps, refusals };
}

const NOUN: Record<Exclude<RestoreKept["target"], "warning">, string> = {
  account: "The account",
  game: "The game",
  reel: "The reel",
  post: "The post",
  message: "The message",
};

/** One thing Restore keeps, as the card and the summary say it, with where a superadmin undoes it when a screen does. */
export function keptSentence(k: RestoreKept): string {
  if (k.target === "warning") return `The warning stays: ${k.why}${byReports(k.by)}.`;
  const where =
    k.next ??
    (k.target === "message" || k.screen === false ? undefined : SUPERADMIN_UNDOES[k.target]);
  return `${NOUN[k.target]} stays ${k.state}: ${k.why}${byReports(k.by)}.${where ? ` ${where}` : ""}`;
}

/** What one write undid, in the summary's words. */
export function undoneLabel(step: RestoreStep): string {
  if (step.target === "account")
    return step.resetState && step.state === "banned" ? "ban lifted" : "suspension lifted";
  if (step.target === "warning") return "warning cleared";
  // The host's own hide keeps the game hidden: only the moderators' hide was lifted.
  if (step.target === "game" && step.hostHidden) return "moderators' hide on the game lifted";
  return `${step.target} unhidden`;
}

/** The host's own hide on a game, which only the host can lift. */
export function hostHideStays(): RestoreKept {
  return { target: "game", state: "hidden", why: HOST_HIDE_STAYS, screen: false };
}

/**
 * What else stays once a step succeeded: the warning another report issued (or that was there before this report's
 * action), a ban state this report did not set, the host's own hide on a game.
 */
export function keptAfter(step: RestoreStep): RestoreKept[] {
  if (step.target === "account" && step.resetState && step.to === "warned") {
    return [
      keptWarning(RESTORE_KEEPS_WARNING[step.warnedBy ?? "otherReport"], step.warnedByReports),
    ];
  }
  if (step.target === "account" && step.stateStays) return [keptState(step.state, step.stateStays)];
  if (step.target === "game" && step.hostHidden) return [hostHideStays()];
  return [];
}

/** An undone change that another report now keeps, and what Restore puts back (stepsToPutBack). */
export type PutBack = {
  step: RestoreStep;
  /** "change": the hide, suspension or warning goes back; "warning": the lift stands, but the account goes back to 'warned'. */
  put: "change" | "warning";
  by: string[];
  /** A reel a guardian now holds (guardianHold): why it goes back hidden, when no other report keeps it. */
  why?: GuardianHold["why"];
};

/**
 * What Restore puts back once it has written, from everything read again then: each change it undid that another report
 * now keeps. Its first read saw no such report (or it would have refused), so that report acted while Restore ran: a
 * status change, or an action that found the change still in place. An action re-checks after resolving its report too
 * (applyModerationAction): each side writes first and checks after, so whichever checks last sees the other's write. A
 * lift whose only new blocker is another report's warning goes back to 'warned'. A reel goes back hidden too when a
 * guardian setting that changed at or after the hide Restore undid now holds it (guardianHold): making media private or
 * revoking consent while Restore ran keeps this report's hidden_at (COALESCE(hidden_at, now())), so Restore's guarded
 * unhide still matched.
 */
export function stepsToPutBack(done: readonly RestoreStep[], f: RestoreFacts): PutBack[] {
  const out: PutBack[] = [];
  for (const step of done) {
    if (step.target === "account") {
      const by = accountBlockers(f.accountReports, f.actions, f.reportId, step.since);
      const warned = warningBlockers(f.accountReports, f.actions, f.reportId);
      if (by.length) out.push({ step, put: "change", by });
      else if (step.resetState && step.to === "active" && warned.length)
        out.push({ step, put: "warning", by: warned });
    } else if (step.target === "warning") {
      const by = warningBlockers(f.accountReports, f.actions, f.reportId);
      if (by.length) out.push({ step, put: "change", by });
    } else {
      const c = f.content.find((x) => x.target === step.target);
      const by = c ? contentBlockers(step.target, c.reports, f.actions, f.reportId) : [];
      const guardian =
        c && step.target === "reel" ? guardianHold(c.guardianHolds, step.changedAt) : null;
      if (by.length) out.push({ step, put: "change", by });
      else if (guardian) out.push({ step, put: "change", by: [], why: guardian });
    }
  }
  return out;
}

/**
 * What Restore keeps once it put a change back: this report's own change, held while the other report stands (`why`
 * replaces the reason when Restore could not read again). A lift that went back to 'warned' keeps the other report's
 * warning, which is not this report's.
 */
export function keptPutBack(b: PutBack, why?: string): RestoreKept {
  const extra: Partial<RestoreKept> = why ? { screen: false } : { by: b.by };
  if (b.put === "warning") return { ...keptWarning(RESTORE_KEEPS_WARNING.otherReport), by: b.by };
  const own = { ...extra, held: true };
  if (b.step.target === "warning") {
    return { ...keptWarning(why ?? RESTORE_KEEPS_WARNING.otherReport), ...own };
  }
  if (b.step.target === "account") {
    // A state reset put back has no suspension for a superadmin to lift.
    const screen = b.step.changedAt === null ? { screen: false } : {};
    return {
      ...keptAccount(b.step.state, why ?? RESTORE_KEEPS.account.otherReport),
      ...own,
      ...screen,
    };
  }
  if (b.why && !why)
    return { target: b.step.target, state: "hidden", why: b.why, screen: false, held: true };
  return {
    target: b.step.target,
    state: "hidden",
    why: why ?? RESTORE_KEEPS[b.step.target].otherReport,
    ...own,
  };
}

/**
 * Restore refused: this report's own hide or suspension is in force, but another report stands behind it. Nothing is
 * changed and the report stays as it is, so Restore can undo its action once that report is dismissed.
 */
export function restoreRefusal(refusals: readonly RestoreKept[]): string {
  return [
    RESTORE_REFUSED_PREFIX,
    ...refusals.map((k) => keptSentence({ ...k, screen: false })),
    "Dismiss that report first if its action no longer applies, then Restore this one again.",
  ].join(" ");
}

/**
 * What the queue card says before Restore runs, from the same rule Restore runs: when another report keeps this
 * report's own action, that Restore changes nothing; otherwise each thing Restore would leave in place.
 */
export function restoreKeeps(f: RestoreFacts): string[] {
  return planKeeps(planRestore(f));
}

/** What the card says for a plan (restoreKeeps), so the card runs the rule once per report. */
export function planKeeps(plan: RestorePlan): string[] {
  if (plan.refusals.length) {
    return plan.refusals.map(
      (k) =>
        `Restore changes nothing while ${k.why}${byReports(k.by)}: this report's own ${k.target === "account" ? "suspension or ban" : "hide"} stays, and so does the report. Dismiss that report first if its action no longer applies.`,
    );
  }
  return [...plan.keeps, ...plan.steps.flatMap(keptAfter)].map(keptSentence);
}

/** Whether Restore with these facts would write, keep or refuse anything: what the card must not guess at. */
export function restoreTouches(f: RestoreFacts): boolean {
  return planTouches(planRestore(f));
}

/** Whether a plan writes, keeps or refuses anything (restoreTouches). */
export function planTouches(plan: RestorePlan): boolean {
  return plan.steps.length + plan.keeps.length + plan.refusals.length > 0;
}

/**
 * Restore's summary (the toast, the report's notes, the audit entry): what it undid ("ban lifted", "post unhidden"), then
 * each thing it kept. It never starts with an action's summary.
 */
export function restoreSummary(undone: string[], keeps: readonly RestoreKept[]): string {
  const head = undone.length
    ? `${undone.join(", ")}.`
    : keeps.length
      ? "nothing undone."
      : "nothing to undo.";
  return [head.charAt(0).toUpperCase() + head.slice(1), ...keeps.map(keptSentence)].join(" ");
}
