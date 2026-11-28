/**
 * What Restore in the moderation queue undoes (owner decisions 2026-11-28 a and b): only what this report's own action
 * did, never a hide, suspension, ban or warning that anyone else made, for every report type. Pure, so the queue's server
 * functions and the queue card share one rule and the client bundle can import it.
 *
 * A report owns a change when its own action made it and the row still holds exactly that value: the hidden_at its
 * Remove content wrote on its reel or post (on a game, the moderators' hide, moderator_hidden_at), or the suspended_at its
 * Suspend or Ban wrote on the reported account. Every action records what it wrote in its audit entry (after.hiddenAt,
 * after.suspendedAt), so a later action, status change or Restore on the same report never makes it lose its earlier
 * action. A report acted on before that was recorded owns a change by its notes and reviewed_at, which its action wrote
 * from one timestamp; anything that changed either since keeps the change (the rule fails safe). Remove content, Suspend
 * and Ban never overwrite a hide or suspension that is already there, so a report never takes over a change someone
 * else made.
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

/** The audit actions of the moderation actions Restore reads back (moderation.functions.ts MODERATION_AUDIT_ACTION). */
export const REPORT_ACTION_AUDITS = [
  "content.remove",
  "user.suspend",
  "user.ban",
  "user.warn",
] as const;

/** Report statuses that mean a moderator acted on the report (report-status.ts: the Resolved queue). */
export const ACTED_ON_STATUSES = ["resolved", "actioned"] as const;

/** A profile in these states is restricted, as the database's own gates read it (with suspended_at set). */
const RESTRICTED_STATES: readonly string[] = ["suspended", "banned"];

/**
 * Why Restore leaves a change in place:
 * - otherReport: this report owns the change, but another report keeps it (Restore is then refused, see restoreRefusal);
 * - notThisReport: this report's latest action did not make it;
 * - already: it was there before this report's action, which kept it and so owns nothing;
 * - changedSince: this report made it, but it, or this report, changed after.
 */
export type RestoreBlock = "otherReport" | "notThisReport" | "already" | "changedSince";

const NOT_HIDDEN_BY_THIS = "this report's latest action did not hide it";
const ALREADY_HIDDEN = "it was already hidden when this report's Remove content ran";
const HIDDEN_SINCE = "it was hidden again, or this report was updated, after this report hid it";

/**
 * Why Restore leaves a change in place, in the words the summary and the queue card both use. Each is true whenever it
 * is given. notThisReport says "latest action": a report acted on before its actions were recorded in the audit log is
 * judged by its notes, which only its latest action (or status change with notes) wrote.
 */
export const RESTORE_KEEPS: Record<RestoreTarget, Record<RestoreBlock, string>> = {
  account: {
    otherReport: "another report about this account that is not dismissed suspended or banned it",
    notThisReport: "this report's latest action did not suspend or ban it",
    already: "it was already suspended or banned when this report's action ran",
    changedSince:
      "the suspension was changed, or this report was updated, after this report's action",
  },
  game: {
    otherReport: "another report about this game was acted on",
    notThisReport: NOT_HIDDEN_BY_THIS,
    already: ALREADY_HIDDEN,
    changedSince: HIDDEN_SINCE,
  },
  reel: {
    otherReport: "another report about this reel was acted on",
    notThisReport: NOT_HIDDEN_BY_THIS,
    already: ALREADY_HIDDEN,
    changedSince: HIDDEN_SINCE,
  },
  post: {
    otherReport: "another report about this post was acted on",
    notThisReport: NOT_HIDDEN_BY_THIS,
    already: ALREADY_HIDDEN,
    changedSince: HIDDEN_SINCE,
  },
};

/** Why Restore leaves the reported user's warning in place. */
export const RESTORE_KEEPS_WARNING = {
  otherReport: "another report about this account that is not dismissed issued a warning",
  notThisReport: "this report's latest action did not issue it",
} as const;

/**
 * A reel this report hid whose owner's guardian has since made their media private (set_child_controls, or a revoked
 * consent): those hides keep the earlier hidden_at (COALESCE(hidden_at, now())), so the reel's hidden_at alone cannot
 * tell them apart from this report's. Restore keeps it hidden while the media is private.
 */
export const GUARDIAN_MADE_MEDIA_PRIVATE = "the player's guardian has made their media private";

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

/** How a refused Restore starts: this report's own action is in force, but another report stands behind it. */
export const RESTORE_REFUSED_PREFIX = "Restore changed nothing and left this report as it is.";

/** The queue card could not read what Restore would keep. */
export const RESTORE_CHECK_FAILED =
  "Couldn't check what Restore would leave in place. Restore checks again, and changes nothing it cannot account for.";

/** Whether the queue shows an error from Restore as it is: its own sentences, never a database's. */
export function restoreMessageShownAsIs(text: string): boolean {
  return text === RESTORE_READ_FAILED || text.startsWith(RESTORE_REFUSED_PREFIX);
}

/** Where a superadmin undoes what Restore keeps, when a screen does. No superadmin screen unhides a reel. */
const SUPERADMIN_UNDOES: Partial<Record<RestoreTarget, string>> = {
  account: "A superadmin lifts the suspension on /superadmin, Users & profiles, Restore account.",
  game: "A superadmin unhides it on /superadmin, Content, Games.",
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
  /** The suspended_at this action's Suspend or Ban wrote on an unrestricted account; null otherwise. */
  suspendedAt: string | null;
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

const actionsBy = (actions: readonly ReportAction[], reportId: string, names: readonly string[]) =>
  actions.filter((a) => a.reportId === reportId && names.includes(a.action));

/**
 * The other reports about a game, reel or post that keep its hide in place: every one resolved or actioned (owner
 * decision a), and every one not dismissed that hid it or chose to (Remove content, by its notes or its audit entries).
 */
export function otherContentReports(
  target: ContentTarget,
  rows: readonly OtherReport[],
  actions: readonly ReportAction[],
  selfId: string,
): number {
  return rows.filter(
    (r) =>
      r.id !== selfId &&
      r.status !== "dismissed" &&
      ((ACTED_ON_STATUSES as readonly string[]).includes(r.status ?? "") ||
        startsWithAny(r.resolution_notes, [
          ACTION_SUMMARY[target],
          ALREADY_HIDDEN_SUMMARY[target],
        ]) ||
        actionsBy(actions, r.id, ["content.remove"]).length > 0),
  ).length;
}

/**
 * The other reports about the reported user, not dismissed, that suspended or banned the account or chose to (by their
 * notes or their audit entries). With `since` (the suspended_at this report's own Suspend or Ban wrote on an account
 * nobody had restricted), a report whose last change was before it is left out: whatever it did had been lifted by then.
 */
export function otherAccountReports(
  rows: readonly OtherReport[],
  actions: readonly ReportAction[],
  selfId: string,
  since: string | null,
): number {
  const from = timestampMicros(since);
  return rows.filter((r) => {
    if (r.id === selfId || r.status === "dismissed") return false;
    const own = actionsBy(actions, r.id, ["user.suspend", "user.ban"]);
    if (!startsWithAny(r.resolution_notes, ACCOUNT_ACTION_SUMMARIES) && !own.length) return false;
    if (from === null) return true;
    // Its last change: its reviewed_at, or a later audit entry. Unknown counts (fail closed).
    const times = [r.reviewed_at ?? null, ...own.map((a) => a.createdAt)].map(timestampMicros);
    return times.some((t) => t === null || t >= from);
  }).length;
}

/** The other reports about the reported user, not dismissed, that warned them (by their notes or audit entries). */
export function otherWarningReports(
  rows: readonly OtherReport[],
  actions: readonly ReportAction[],
  selfId: string,
): number {
  return rows.filter(
    (r) =>
      r.id !== selfId &&
      r.status !== "dismissed" &&
      (startsWithAny(r.resolution_notes, [ACTION_SUMMARY.warn]) ||
        actionsBy(actions, r.id, ["user.warn"]).length > 0),
  ).length;
}

/** The hidden_at values this report's own Remove content wrote, from its audit entries. */
export function ownHides(actions: readonly ReportAction[], reportId: string): string[] {
  return actionsBy(actions, reportId, ["content.remove"]).flatMap((a) =>
    a.hiddenAt ? [a.hiddenAt] : [],
  );
}

/** How many times this report's own Warn ran, from its audit entries. */
export function ownWarnings(actions: readonly ReportAction[], reportId: string): number {
  return actionsBy(actions, reportId, ["user.warn"]).length;
}

/** The suspended_at values this report's own Suspend or Ban wrote, from its audit entries. */
export function ownSuspensions(actions: readonly ReportAction[], reportId: string): string[] {
  return actionsBy(actions, reportId, ["user.suspend", "user.ban"]).flatMap((a) =>
    a.suspendedAt ? [a.suspendedAt] : [],
  );
}

/**
 * Why Restore must leave a hidden game, reel or post hidden, or null when it may unhide it. It may only when:
 * - it is the content this report is about (its subject): no other action hides anything;
 * - this report owns the hide: an audit entry of its own Remove content recorded exactly the hide (`hiddenAt`), or (for
 *   a report acted on before that was recorded) its notes are its Remove content's and the hide is exactly its
 *   reviewed_at (Remove content writes both from one `now`; anything that changes either later keeps the hide);
 * - and no other report keeps it (otherContentReports).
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
    if (notes.startsWith(ALREADY_HIDDEN_SUMMARY[input.target])) return "already";
    if (notes.startsWith(summary) || input.ownHides.length) return "changedSince";
    return "notThisReport";
  }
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
 * already restricted)") and suspended_at is exactly its reviewed_at, else null.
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
 * the suspension (suspensionOwnership) and no other report keeps it (otherAccountReports). Ownership is judged first, as
 * for content. For an account with suspended_at set only.
 */
export function accountRestoreBlocker(input: {
  resolutionNotes: string | null;
  reviewedAt: string | null;
  suspendedAt: string | null;
  ownSuspensions: readonly string[];
  otherReports: number;
}): RestoreBlock | null {
  if (!suspensionOwnership(input)) {
    const notes = input.resolutionNotes ?? "";
    if (ACCOUNT_ACTION_SUMMARIES.some((s) => notes.startsWith(`${s}${ALREADY_RESTRICTED_NOTE}`))) {
      return "already";
    }
    if (notesClaimAccountAction(notes) || input.ownSuspensions.length) return "changedSince";
    return "notThisReport";
  }
  if (input.otherReports > 0) return "otherReport";
  return null;
}

/**
 * Why Restore must leave the reported user's warning ('warned') in place, or null when it may clear it: this report
 * warned them (its notes, or an audit entry of its own Warn) and no other report did (otherWarningReports). A warning has
 * no timestamp, so this is as close as Restore can tell.
 */
export function warningRestoreBlocker(input: {
  resolutionNotes: string | null;
  ownWarnings: number;
  otherReports: number;
}): keyof typeof RESTORE_KEEPS_WARNING | null {
  if (!(input.resolutionNotes ?? "").startsWith(ACTION_SUMMARY.warn) && !input.ownWarnings) {
    return "notThisReport";
  }
  if (input.otherReports > 0) return "otherReport";
  return null;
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
  /** A reel whose owner's guardian has made their media private (child_controls.media_visibility). */
  guardianPrivate?: boolean;
};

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
      /** moderation_state as read: 'banned' lifts a ban, anything else a suspension. */
      state: string;
      changedAt: string;
      reason: string | null;
      /** Back to 'warned' while another report's warning stands, else 'active'. */
      to: "active" | "warned";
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
 * The account Restore keeps when its suspended_at is already cleared but moderation_state still says suspended or banned
 * (a superadmin's lift leaves moderation_state as it was): no screen lifts what is left, so the sentence names none.
 */
export function keptState(moderationState: string): RestoreKept {
  const state = moderationState === "banned" ? "banned" : "suspended";
  return {
    target: "account",
    state,
    why: `its suspension was lifted already, but its moderation state is still ${state}, and Restore does not change that`,
    screen: false,
  };
}

/** The warning Restore keeps. */
export function keptWarning(why: string): RestoreKept {
  return { target: "warning", state: "warned", why };
}

/**
 * What Restore would do with these facts, before any write:
 * - the account's suspension or ban is lifted only when this report owns it and no other report keeps it (a lift clears
 *   suspended_at and suspended_reason, and sets moderation_state to 'active', or back to 'warned' while another report's
 *   warning stands); with suspended_at cleared but moderation_state still suspended or banned, nothing is lifted;
 * - the warning is cleared only when this report issued it and no other report did;
 * - the report's game, reel or post is unhidden only when this report owns the hide and no other report keeps it, and a
 *   reel only while its owner's guardian has not made their media private;
 * - a removed message stays removed.
 */
export function planRestore(f: RestoreFacts): RestorePlan {
  const steps: RestoreStep[] = [];
  const keeps: RestoreKept[] = [];
  const refusals: RestoreKept[] = [];
  const { account } = f;
  if (account) {
    const state = account.moderationState;
    const otherWarnings = otherWarningReports(f.accountReports, f.actions, f.reportId);
    let lifting = false;
    if (account.suspendedAt === null && RESTRICTED_STATES.includes(state)) {
      keeps.push(keptState(state));
    } else if (account.suspendedAt !== null) {
      const base = {
        resolutionNotes: f.resolutionNotes,
        reviewedAt: f.reviewedAt,
        suspendedAt: account.suspendedAt,
        ownSuspensions: ownSuspensions(f.actions, f.reportId),
      };
      const since = suspensionOwnership(base) === "audit" ? account.suspendedAt : null;
      const block = accountRestoreBlocker({
        ...base,
        otherReports: otherAccountReports(f.accountReports, f.actions, f.reportId, since),
      });
      if (block === "otherReport") refusals.push(keptAccount(state, RESTORE_KEEPS.account[block]));
      else if (block) keeps.push(keptAccount(state, RESTORE_KEEPS.account[block]));
      else {
        lifting = true;
        steps.push({
          target: "account",
          state,
          changedAt: account.suspendedAt,
          reason: account.suspendedReason ?? null,
          to: otherWarnings > 0 ? "warned" : "active",
        });
      }
    }
    if (!lifting && state === "warned") {
      const block = warningRestoreBlocker({
        resolutionNotes: f.resolutionNotes,
        ownWarnings: ownWarnings(f.actions, f.reportId),
        otherReports: otherWarnings,
      });
      if (block) keeps.push(keptWarning(RESTORE_KEEPS_WARNING[block]));
      else steps.push({ target: "warning" });
    }
  }
  for (const c of f.content) {
    if (!c.hiddenAt) continue;
    const block = contentRestoreBlocker({
      target: c.target,
      subjectType: f.subjectType,
      resolutionNotes: f.resolutionNotes,
      reviewedAt: f.reviewedAt,
      hiddenAt: c.hiddenAt,
      ownHides: ownHides(f.actions, f.reportId),
      otherReports: otherContentReports(c.target, c.reports, f.actions, f.reportId),
    });
    const kept = (why: string, screen?: boolean): RestoreKept => ({
      target: c.target,
      state: "hidden",
      why,
      ...(screen === false ? { screen } : {}),
    });
    if (block === "otherReport") refusals.push(kept(RESTORE_KEEPS[c.target][block]));
    else if (block) keeps.push(kept(RESTORE_KEEPS[c.target][block]));
    else if (c.guardianPrivate) keeps.push(kept(GUARDIAN_MADE_MEDIA_PRIVATE, false));
    else steps.push({ target: c.target, changedAt: c.hiddenAt, hostHidden: !!c.hostHidden });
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
  if (k.target === "warning") return `The warning stays: ${k.why}.`;
  const where =
    k.target === "message" || k.screen === false ? undefined : SUPERADMIN_UNDOES[k.target];
  return `${NOUN[k.target]} stays ${k.state}: ${k.why}.${where ? ` ${where}` : ""}`;
}

/** What one write undid, in the summary's words. */
export function undoneLabel(step: RestoreStep): string {
  if (step.target === "account")
    return step.state === "banned" ? "ban lifted" : "suspension lifted";
  if (step.target === "warning") return "warning cleared";
  return `${step.target} unhidden`;
}

/** What else stays once a step succeeded: the warning another report issued, the host's own hide on a game. */
export function keptAfter(step: RestoreStep): RestoreKept[] {
  if (step.target === "account" && step.to === "warned") {
    return [keptWarning(RESTORE_KEEPS_WARNING.otherReport)];
  }
  if (step.target === "game" && step.hostHidden) {
    return [{ target: "game", state: "hidden", why: HOST_HIDE_STAYS, screen: false }];
  }
  return [];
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
  const plan = planRestore(f);
  if (plan.refusals.length) {
    return plan.refusals.map(
      (k) =>
        `Restore changes nothing while ${k.why}: this report's own ${k.target === "account" ? "suspension or ban" : "hide"} stays, and so does the report. Dismiss that report first if its action no longer applies.`,
    );
  }
  return [...plan.keeps, ...plan.steps.flatMap(keptAfter)].map(keptSentence);
}

/** Whether Restore with these facts would write, keep or refuse anything: what the card must not guess at. */
export function restoreTouches(f: RestoreFacts): boolean {
  const plan = planRestore(f);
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
