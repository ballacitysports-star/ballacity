/**
 * What Restore in the moderation queue undoes (owner decisions 2026-11-28 a and b): only what this report's own action
 * did, and only while nobody has changed it since. A suspension, ban or hide that another report, a superadmin or anything
 * else made stays in place. Pure, so the queue's server functions and the queue card share one rule and the client bundle
 * can import it.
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

/** The summary Remove content writes on a post report. */
export const POST_HIDDEN_SUMMARY = ACTION_SUMMARY.post;

/** Report statuses that mean a moderator acted on the report (report-status.ts: the Resolved queue). */
export const ACTED_ON_STATUSES = ["resolved", "actioned"] as const;

/** A profile in these states is restricted, as the database's own gates read it (with suspended_at set). */
const RESTRICTED_STATES: readonly string[] = ["suspended", "banned"];

/** What Restore can undo: the reported account's suspension or ban, or the hide on the report's game, reel or post. */
export type RestoreTarget = "account" | "game" | "reel" | "post";
export type ContentTarget = Exclude<RestoreTarget, "account">;

/** Why Restore leaves a change in place. */
export type RestoreBlock = "otherReport" | "notThisReport" | "changedSince";

/** The actions whose change Restore may undo, per target: the summaries they write. */
const MADE_BY: Record<RestoreTarget, readonly string[]> = {
  account: [ACTION_SUMMARY.suspend, ACTION_SUMMARY.ban],
  game: [ACTION_SUMMARY.game],
  reel: [ACTION_SUMMARY.reel],
  post: [ACTION_SUMMARY.post],
};

const HIDDEN_SINCE = "it was hidden again, or this report was updated, after this report hid it";

/** Why Restore leaves a change in place, in the words the summary and the queue card both use. */
export const RESTORE_KEEPS: Record<RestoreTarget, Record<RestoreBlock, string>> = {
  account: {
    otherReport: "another report about this account suspended or banned it",
    notThisReport: "this report did not suspend or ban it",
    changedSince:
      "the suspension was changed, or this report was updated, after this report's action",
  },
  game: {
    otherReport: "another report about this game was acted on",
    notThisReport: "this report did not hide it",
    changedSince: HIDDEN_SINCE,
  },
  reel: {
    otherReport: "another report about this reel was acted on",
    notThisReport: "this report did not hide it",
    changedSince: HIDDEN_SINCE,
  },
  post: {
    otherReport: "another report about this post was acted on",
    notThisReport: "this report did not hide it",
    changedSince: HIDDEN_SINCE,
  },
};

/** Restore could not read what it needs, so it changed nothing; the moderator can try again. */
export const RESTORE_READ_FAILED =
  "Couldn't read what this report changed, so Restore changed nothing. Please try again.";

/** Restore never brings back a removed message (it did not before either). */
export const MESSAGE_STAYS_REMOVED = "Restore never brings a message back";

/** Where a superadmin undoes what Restore keeps, when a screen does. */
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

/**
 * The one rule, for every target: why Restore must leave a change in place, or null when it may undo it. It may only
 * when all three hold:
 * - no other report about the same thing has an action in force (resolved or actioned; for the account, one whose notes
 *   say it suspended or banned it);
 * - this report's own action made the change: its notes start with that action's summary;
 * - the change is still that action's: the row's timestamp (suspended_at, hidden_at) is exactly this report's
 *   reviewed_at. The action writes both from one `now`, so anything that changes it later (a superadmin, another
 *   moderator, another report) moves it away. Anything that changes this report's reviewed_at after its action (a
 *   status change, a second action, a direct update) also keeps the change: the rule fails safe.
 */
export function ownActionBlocker(input: {
  target: RestoreTarget;
  resolutionNotes: string | null;
  reviewedAt: string | null;
  /** When the change was made, as the row holds it now. */
  changedAt: string | null;
  /** Other reports about the same thing whose action is in force. */
  otherReports: number;
}): RestoreBlock | null {
  if (input.otherReports > 0) return "otherReport";
  const notes = input.resolutionNotes ?? "";
  if (!MADE_BY[input.target].some((summary) => notes.startsWith(summary))) return "notThisReport";
  const at = timestampMicros(input.changedAt);
  if (at === null || at !== timestampMicros(input.reviewedAt)) return "changedSince";
  return null;
}

/** Whether a report's notes say it suspended or banned its account: what counts as another report's ban in force. */
export function notesClaimAccountAction(notes: string | null): boolean {
  return MADE_BY.account.some((summary) => (notes ?? "").startsWith(summary));
}

/** Everything Restore reads before it writes. */
export type RestoreFacts = {
  resolutionNotes: string | null;
  reviewedAt: string | null;
  /** The reported user's profile now; null when it is gone. */
  account: { suspendedAt: string | null; moderationState: string } | null;
  /** Other reports about the reported user, resolved or actioned, whose notes say they suspended or banned it. */
  otherAccountReports: number;
  /** The game, reel or post the report names, as it is now (only those that exist). */
  content: { target: ContentTarget; hiddenAt: string | null; otherReports: number }[];
  /** The message the report names was removed. */
  messageRemoved: boolean;
};

/** A write Restore may make; each is guarded on the value it read, so a change made since is kept. */
export type RestoreStep =
  | { target: "account"; lift: "ban" | "suspension"; state: string; changedAt: string }
  | { target: "warning" }
  | { target: ContentTarget; changedAt: string };

/** A change Restore leaves in place, and why. */
export type RestoreKept = {
  target: RestoreTarget | "message";
  /** What stays: "banned" or "suspended" for the account, "hidden" or "removed" for content. */
  state: string;
  why: string;
};

export type RestorePlan = { steps: RestoreStep[]; keeps: RestoreKept[] };

/**
 * What Restore would do with these facts: the writes it may make and what it leaves in place.
 * - The account: lifted (suspended_at and suspended_reason cleared, moderation_state 'active') only by the rule above;
 *   otherwise its suspension, ban and moderation_state stay exactly as they are.
 * - A warning ('warned') limits nothing, so Restore still clears it whatever issued it, as before, but only while the
 *   state is 'warned' (never over a suspension or ban that lands meanwhile).
 * - The report's game, reel or post: unhidden only by the rule above. One that is not hidden is not written.
 * - A removed message stays removed.
 */
export function planRestore(f: RestoreFacts): RestorePlan {
  const steps: RestoreStep[] = [];
  const keeps: RestoreKept[] = [];
  const { account } = f;
  if (account) {
    const restricted =
      account.suspendedAt !== null || RESTRICTED_STATES.includes(account.moderationState);
    let lifting = false;
    if (restricted) {
      const block = ownActionBlocker({
        target: "account",
        resolutionNotes: f.resolutionNotes,
        reviewedAt: f.reviewedAt,
        changedAt: account.suspendedAt,
        otherReports: f.otherAccountReports,
      });
      if (block || account.suspendedAt === null) {
        keeps.push(
          keptAccount(account.moderationState, RESTORE_KEEPS.account[block ?? "changedSince"]),
        );
      } else {
        lifting = true;
        steps.push({
          target: "account",
          lift: (f.resolutionNotes ?? "").startsWith(ACTION_SUMMARY.ban) ? "ban" : "suspension",
          state: account.moderationState,
          changedAt: account.suspendedAt,
        });
      }
    }
    if (!lifting && account.moderationState === "warned") steps.push({ target: "warning" });
  }
  for (const c of f.content) {
    if (!c.hiddenAt) continue;
    const block = ownActionBlocker({
      target: c.target,
      resolutionNotes: f.resolutionNotes,
      reviewedAt: f.reviewedAt,
      changedAt: c.hiddenAt,
      otherReports: c.otherReports,
    });
    if (block)
      keeps.push({ target: c.target, state: "hidden", why: RESTORE_KEEPS[c.target][block] });
    else steps.push({ target: c.target, changedAt: c.hiddenAt });
  }
  if (f.messageRemoved) {
    keeps.push({ target: "message", state: "removed", why: MESSAGE_STAYS_REMOVED });
  }
  return { steps, keeps };
}

/** The account Restore keeps: banned when its moderation state says so, otherwise suspended. */
export function keptAccount(moderationState: string, why: string): RestoreKept {
  return { target: "account", state: moderationState === "banned" ? "banned" : "suspended", why };
}

const NOUN: Record<RestoreKept["target"], string> = {
  account: "The account",
  game: "The game",
  reel: "The reel",
  post: "The post",
  message: "The message",
};

/** One thing Restore keeps, as the card and the summary say it. */
export function keptSentence(k: RestoreKept): string {
  const where = k.target === "message" ? undefined : SUPERADMIN_UNDOES[k.target];
  return `${NOUN[k.target]} stays ${k.state}: ${k.why}.${where ? ` ${where}` : ""}`;
}

/** What the queue card says before Restore runs: each thing Restore would keep in place. */
export function restoreKeeps(f: RestoreFacts): string[] {
  return planRestore(f).keeps.map(keptSentence);
}

/** What one write undid, in the summary's words. */
export function undoneLabel(step: RestoreStep): string {
  if (step.target === "account") return `${step.lift} lifted`;
  if (step.target === "warning") return "warning cleared";
  return `${step.target} unhidden`;
}

/**
 * Restore's summary (the toast, the report's notes, the audit entry): what it undid, then each thing it kept. It never
 * starts with an action's summary, so a later Restore of the same report undoes nothing more.
 */
export function restoreSummary(undone: string[], keeps: RestoreKept[]): string {
  const head = undone.length
    ? `${undone.join(", ")}.`
    : keeps.length
      ? "nothing undone."
      : "nothing to undo.";
  return [head.charAt(0).toUpperCase() + head.slice(1), ...keeps.map(keptSentence)].join(" ");
}
