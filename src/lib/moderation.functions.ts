import { createServerFn } from "@tanstack/react-start";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { z } from "zod";
import type { AuditAction } from "@/lib/audit-actions";
import { assertModerator } from "@/lib/moderation.server";
import { errorInsteadOf } from "@/lib/error-report";
import { postEditedSinceReport } from "@/lib/post-fingerprint.server";
import {
  ACTION_NOT_RECORDED,
  ACTION_NOT_RESOLVED,
  ACTION_NOTES_NOT_UPDATED,
  ACTION_NOTHING_RECORDED,
  ACTION_REPORT_CHANGED,
  ACTION_RESOLVE_UNKNOWN,
  ACTION_SUMMARY,
  ALREADY_HIDDEN_SUMMARY,
  ALREADY_RESTRICTED_NOTE,
  CONSENT_NOT_APPROVED,
  GUARDIAN_MADE_MEDIA_PRIVATE,
  REPORT_ACTION_AUDITS,
  RESTORE_CHECK_FAILED,
  RESTORE_KEEPS,
  RESTORE_KEEPS_STATE,
  RESTORE_LEFT_AS_IS,
  RESTORE_LEFT_REPORT,
  RESTORE_PUT_BACK_FAILED,
  RESTORE_READ_FAILED,
  RESTORE_RECHECK_FAILED,
  RESTORE_REPORT_CHANGED,
  RESTORE_REPORT_UPDATE_FAILED,
  keptAccount,
  keptAfter,
  keptPutBack,
  keptState,
  keptWarning,
  moreRestrictiveState,
  planRestore,
  reportActionFromAudit,
  planKeeps,
  planTouches,
  byReports,
  restoreRefusal,
  restoreSummary,
  stepsToPutBack,
  timestampMicros,
  undoneLabel,
  type ContentFacts,
  type ContentTarget,
  type GuardianHold,
  type OtherReport,
  type PutBack,
  type RestoreFacts,
  type RestoreKept,
  type ReportAction,
  type RestoreStep,
} from "@/lib/moderation-restore";
import { reportStatusesFor } from "@/lib/report-status";

/** setReportStatus's words for a read that failed (the browser never gets the database's text). */
const REPORT_NOT_UPDATED = "Couldn't update the report. Please try again.";

/** Warn's summary when the warning was written but the member's notice could not be (after.notified false). */
export const WARN_NOT_NOTIFIED = "Warning recorded, but the member couldn't be notified.";

/** Canonical audit action for each moderation outcome. */
const MODERATION_AUDIT_ACTION = {
  warn: "user.warn",
  remove_content: "content.remove",
  suspend: "user.suspend",
  ban: "user.ban",
  restore: "user.restore",
} as const;

const REPORT_STATUS_AUDIT_ACTION: Record<string, AuditAction> = {
  resolved: "report.resolve",
  dismissed: "report.dismiss",
  new: "report.status",
  investigating: "report.status",
  escalated: "report.status",
};

async function audit(
  admin: any,
  actorId: string,
  entry: {
    action: AuditAction;
    targetType: string;
    targetId?: string | null;
    reason?: string | null;
    before?: unknown;
    after?: unknown;
    metadata?: Record<string, unknown>;
  },
): Promise<boolean> {
  const { logAdminAction } = await import("@/lib/audit-log.server");
  // Whether the entry was written: logAdminAction never throws, and says logged false when its insert failed.
  return (await logAdminAction(admin, actorId, entry))?.logged === true;
}

/** Files a failure a handler answers with words instead of throwing (the error middleware never sees it). */
async function reportCaught(failure: unknown, fn: string): Promise<void> {
  try {
    const { reportServerFnError } = await import("@/lib/server-fn-report.server");
    await reportServerFnError(failure, `/_serverFn/${fn}`);
  } catch {
    // Reporting never changes the answer.
  }
}

export const moderationCheck = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const { data, error } = await context.supabase.rpc("is_moderator", {
      _user_id: context.userId,
    });
    // A failed read is not a "no". Throwing lets the moderation pages offer "Try again" (after retrying a first check;
    // a failed re-check offers it at once), instead of sending a moderator home as if they were a member. Only an
    // explicit true grants access.
    if (error) throw new Error(error.message);
    return { isModerator: data === true, userId: context.userId };
  });

const STATUS = z.enum(["new", "investigating", "resolved", "dismissed", "escalated"]);

/** The report kinds the queue filters by. */
export const REPORT_SUBJECT_FILTERS = ["user", "game", "message", "reel", "post"] as const;

/**
 * user_reports.post_id and post_body_md5 come with 20261205100000. Before that migration is applied (and after its
 * rollback) the columns are missing and a read that names them fails, so the queue reads them only where they exist: on
 * this error it reads again without them.
 */
export function isMissingPostIdColumn(
  error: { code?: string; message?: string } | null | undefined,
): boolean {
  return (
    !!error &&
    (error.code === "42703" || error.code === "PGRST204") &&
    /\bpost_(id|body_md5)\b/.test(error.message ?? "")
  );
}

type QueryResult = {
  data: unknown;
  error: { code?: string; message?: string } | null;
  /** The rows the read matched in all, with `{ count: "exact" }`; may be more than `data` holds (max-rows). */
  count?: number | null;
};

/**
 * The query-builder calls these reads and writes make, for what the generated client types do not know yet
 * (user_reports.post_id, the posts table, JSON paths into admin_audit_log).
 */
type LooseQuery = PromiseLike<QueryResult> & {
  select(columns: string, options?: { count: "exact" }): LooseQuery;
  eq(column: string, value: unknown): LooseQuery;
  gt(column: string, value: unknown): LooseQuery;
  neq(column: string, value: unknown): LooseQuery;
  is(column: string, value: null): LooseQuery;
  in(column: string, values: readonly unknown[]): LooseQuery;
  order(column: string, options: { ascending: boolean }): LooseQuery;
  limit(count: number): LooseQuery;
  update(values: Record<string, unknown>): LooseQuery;
  maybeSingle(): PromiseLike<QueryResult>;
};
const looseFrom = (admin: unknown, table: string): LooseQuery =>
  (admin as { from(table: string): LooseQuery }).from(table);

/** The rows a read or a write's `.select("id")` returned. */
const rowsOf = (res: QueryResult): unknown[] => (res.data ?? []) as unknown[];

/** Two timestamptz values as Postgres compares them: one instant, to the microsecond, whatever the spelling; two empty. */
const sameTimestamp = (a: string | null | undefined, b: string | null | undefined): boolean => {
  if (a == null || b == null) return a == null && b == null;
  const x = timestampMicros(a);
  return x !== null && x === timestampMicros(b);
};

/** An admin_audit_log row as the queue reads it back (moderation-restore.ts reportActionFromAudit). */
type AuditRow = Parameters<typeof reportActionFromAudit>[0];
/** With its id: a list of audit entries is read page by page in id order (readAllRows). */
const AUDIT_COLUMNS = "id, action, before, after, created_at";
/** A Remove content entry, with the content it is on: the card gives each report only its own content's (listReports). */
const REMOVAL_COLUMNS = `${AUDIT_COLUMNS}, target_id`;

/**
 * The audit entries of these reads as the rule takes them, each once: an entry read twice (a Remove content on a game
 * or reel is about its user too) counts once.
 */
function actionsOf(...rows: readonly AuditRow[][]): ReportAction[] {
  const seen = new Set<unknown>();
  return rows.flat().flatMap((row) => {
    const id = (row as { id?: unknown }).id;
    if (id != null) {
      if (seen.has(id)) return [];
      seen.add(id);
    }
    return [reportActionFromAudit(row)];
  });
}

/** The `{ count: "exact" }` a paged list read passes to select (readAllRows); none for a single read. */
type Count = { count: "exact" } | undefined;

/** Rows per page of a list read (PostgREST cuts a response at its max-rows, 1000 by default, and may cut it shorter). */
const PAGE_ROWS = 1000;
/** A list read gives up after this many pages: Restore then changes nothing, and the card says it could not check. */
const MAX_PAGES = 25;

/**
 * Every row a list read matches, page by page in id order: `read` builds the filtered query, and each page asks for an
 * exact count of the rows still to come, so a response the server cut short (max-rows) is never taken for the whole
 * list: a flood of reports about an account or its content cannot push the one that keeps a change out of what Restore
 * reads. A failed page, a page without a count, an empty page while rows remain, or more than MAX_PAGES pages returns
 * an error instead: Restore fails closed on it (RESTORE_READ_FAILED), and the card says it could not check.
 */
async function readAllRows(read: (count: Count) => LooseQuery): Promise<QueryResult> {
  const rows: unknown[] = [];
  let after: unknown = null;
  for (let page = 0; page < MAX_PAGES; page++) {
    let q = read({ count: "exact" });
    if (after !== null) q = q.gt("id", after);
    const res = await q.order("id", { ascending: true }).limit(PAGE_ROWS);
    if (res.error) return res;
    const got = rowsOf(res);
    rows.push(...got);
    if (typeof res.count !== "number") {
      return { data: null, error: { message: "The read did not say how many rows it matched." } };
    }
    if (got.length >= res.count) return { data: rows, error: null };
    after = (got.at(-1) as { id?: unknown } | undefined)?.id ?? null;
    if (after === null) {
      return { data: null, error: { message: "The read was cut short." } };
    }
  }
  return { data: null, error: { message: "Too many rows to read." } };
}

/** Runs `read` naming post_id, and again without it while the column does not exist. */
async function withPostIdIfPresent(
  read: (withPostId: boolean) => PromiseLike<QueryResult>,
): Promise<QueryResult> {
  const first = await read(true);
  return isMissingPostIdColumn(first.error) ? read(false) : first;
}

type ReportRow = {
  id: string;
  subject_type: string;
  reason: string;
  details: string | null;
  status: string;
  created_at: string;
  reviewed_at: string | null;
  resolution_notes: string | null;
  reporter_id: string;
  reported_id: string;
  game_id: string | null;
  conversation_id: string | null;
  message_id: string | null;
  reel_id: string | null;
  /** Missing before 20261205100000 and after its rollback. */
  post_id?: string | null;
  /** md5 of the post's text when it was reported; missing before 20261205100000 and after its rollback. */
  post_body_md5?: string | null;
};

type PostRow = {
  id: string;
  body: string;
  posted_as: ModerationPost["postedAs"];
  team_id: string | null;
  org_id: string | null;
  audience: string;
  hidden_at: string | null;
  deleted_at: string | null;
  moderation_status: string;
};

/** A reported network post as a moderator sees it (read with the service role: RLS does not hide it here). */
export type ModerationPost = {
  id: string;
  body: string;
  postedAs: "person" | "team" | "org";
  teamId: string | null;
  orgId: string | null;
  audience: string;
  hidden: boolean;
  deleted: boolean;
  moderationStatus: string;
  /** The text changed after this report (true), is what was reported (false), or nobody can tell (null). */
  editedSinceReport: boolean | null;
};

export type ModerationReport = {
  id: string;
  subjectType: string;
  reason: string;
  details: string | null;
  status: string;
  createdAt: string;
  reviewedAt: string | null;
  resolutionNotes: string | null;
  reporter: { id: string; name: string } | null;
  reported: {
    id: string;
    name: string;
    moderationState: string;
    suspendedAt: string | null;
  } | null;
  gameId: string | null;
  gameTitle: string | null;
  conversationId: string | null;
  messageId: string | null;
  messageBody: string | null;
  messageDeleted: boolean;
  reelId: string | null;
  reelTitle: string | null;
  reelHidden: boolean;
  /** The reported network post (subject 'post') as it is now; null once it was deleted for good. */
  postId: string | null;
  post: ModerationPost | null;
  /**
   * What Restore on this report would do that the moderator should know first (moderation-restore.ts restoreKeeps):
   * each thing it would leave in place and why, or that it would change nothing while another report keeps this
   * report's own action, or that the card could not check. Empty when there is nothing to say.
   */
  restoreKeeps: string[];
  /**
   * The posts read failed, so `post` is null for a post that may still be there (and visible): the card says it could
   * not load it, never that it is gone.
   */
  postReadFailed: boolean;
};

const REPORT_COLUMNS =
  "id, subject_type, reason, details, status, created_at, reviewed_at, resolution_notes, reporter_id, reported_id, game_id, conversation_id, message_id, reel_id";
const POST_COLUMNS =
  "id, body, posted_as, team_id, org_id, audience, hidden_at, deleted_at, moderation_status";

/** The table and row each content target of a report names, and the column holding the hide Restore may undo. */
const CONTENT_ROW: Record<
  ContentTarget,
  {
    table: string;
    idColumn: "game_id" | "reel_id" | "post_id";
    /** On a game, the moderators' hide: the host's own (owner_hidden_at) is never Restore's to lift. */
    hideColumn: "hidden_at" | "moderator_hidden_at";
  }
> = {
  post: { table: "posts", idColumn: "post_id", hideColumn: "hidden_at" },
  game: { table: "hosted_games", idColumn: "game_id", hideColumn: "moderator_hidden_at" },
  reel: { table: "highlight_reels", idColumn: "reel_id", hideColumn: "hidden_at" },
};
const CONTENT_ORDER = ["post", "game", "reel"] as const;

/**
 * The other reports about a post, game or reel, any status but dismissed. A post report is the only kind that names
 * post_id; a game or reel id can ride on other kinds of report, which never hid it, so those count by their subject.
 */
function reportsAbout(
  admin: unknown,
  target: ContentTarget,
  ids: readonly string[],
  count?: Count,
): LooseQuery {
  const { idColumn } = CONTENT_ROW[target];
  const q = looseFrom(admin, "user_reports")
    .select(`id, ${idColumn}, status, resolution_notes`, count)
    .in(idColumn, ids);
  return (target === "post" ? q : q.eq("subject_type", target)).neq("status", "dismissed");
}

/**
 * Every Remove content on these posts, games or reels, with the hide it wrote. A game or reel report names the user it
 * is about as the reporter chose (submitReport), so another report's Remove content may be filed under another user than
 * this report's: read by the content too. A post report always names the post's author (report_post).
 */
function removalsOf(
  admin: unknown,
  target: ContentTarget,
  ids: readonly string[],
  count?: Count,
): LooseQuery {
  return looseFrom(admin, "admin_audit_log")
    .select(REMOVAL_COLUMNS, count)
    .eq("action", "content.remove")
    .eq("target_type", target)
    .in("target_id", ids);
}

const unique = (values: (string | null | undefined)[]) =>
  Array.from(new Set(values.filter(Boolean))) as string[];

/** What Restore and the card read of a reel owner's guardian controls and parental consents (guardianHoldsOf). */
const CONTROLS_COLUMNS = "child_user_id, media_visibility, updated_at";
const CONSENT_COLUMNS = "child_user_id, status, updated_at";

/**
 * The guardian holds on a reel of `userId` (moderation-restore.ts guardianHold): its owner's guardian controls while
 * their media is private, and each parental consent of theirs that is not approved, with when that row last changed
 * (updated_at, which child_controls_touch and parental_consents_touch set on every write). A reel whose owner is unknown
 * is held, at a time unknown (fail closed).
 */
function guardianHoldsOf(
  userId: unknown,
  controls: readonly Record<string, unknown>[],
  consents: readonly Record<string, unknown>[],
): GuardianHold[] {
  if (!userId) return [{ why: GUARDIAN_MADE_MEDIA_PRIVATE, changedAt: null }];
  const at = (x: Record<string, unknown>) =>
    typeof x.updated_at === "string" ? x.updated_at : null;
  return [
    ...controls
      .filter((x) => x.child_user_id === userId && x.media_visibility === "private")
      .map((x): GuardianHold => ({ why: GUARDIAN_MADE_MEDIA_PRIVATE, changedAt: at(x) })),
    ...consents
      .filter((x) => x.child_user_id === userId && x.status !== "approved")
      .map((x): GuardianHold => ({ why: CONSENT_NOT_APPROVED, changedAt: at(x) })),
  ];
}

/** What the queue's reads throw when a lookup fails (errorInsteadOf): words, never the database's text. */
const REPORTS_READ_FAILED = "Couldn't load the reports.";

export const listReports = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: { status?: string; subjectType?: string } | undefined) =>
    z
      .object({
        status: z.union([STATUS, z.literal("all")]).default("all"),
        subjectType: z.union([z.enum(REPORT_SUBJECT_FILTERS), z.literal("all")]).default("all"),
      })
      .parse(d ?? {}),
  )
  .handler(async ({ context, data }) => {
    await assertModerator(context);
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");

    const { data: rows, error } = await withPostIdIfPresent((withPostId) => {
      let q = looseFrom(supabaseAdmin, "user_reports")
        .select(withPostId ? `${REPORT_COLUMNS}, post_id, post_body_md5` : REPORT_COLUMNS)
        .order("created_at", { ascending: false })
        .limit(300);
      if (data.status !== "all") q = q.in("status", reportStatusesFor(data.status));
      if (data.subjectType !== "all") q = q.eq("subject_type", data.subjectType);
      return q;
    });
    if (error) throw new Error(error.message);
    const list = (rows ?? []) as ReportRow[];

    const userIds = unique(list.flatMap((r) => [r.reporter_id, r.reported_id]));
    const reportedIds = unique(list.map((r) => r.reported_id));
    const ids: Record<ContentTarget, string[]> = {
      post: unique(list.map((r) => r.post_id)),
      game: unique(list.map((r) => r.game_id)),
      reel: unique(list.map((r) => r.reel_id)),
    };
    const messageIds = unique(list.map((r) => r.message_id));
    const noRows = Promise.resolve<QueryResult>({ data: [], error: null });
    const when = (cond: unknown, read: () => PromiseLike<QueryResult>) => (cond ? read() : noRows);

    // What Restore must not overturn, whatever the queue's filter: every report about these posts, games, reels and
    // accounts that is not dismissed, and the audit entries of the moderation actions about them (moderation-restore.ts).
    // All of them, page by page (readAllRows), or the card says it could not check.
    const [
      profiles,
      games,
      messages,
      reels,
      posts,
      postReports,
      postAudit,
      gameReports,
      gameAudit,
      reelReports,
      reelAudit,
      accountReports,
      accountAudit,
    ] = await Promise.all([
      when(userIds.length, () =>
        looseFrom(supabaseAdmin, "profiles")
          .select("id, display_name, moderation_state, suspended_at")
          .in("id", userIds),
      ),
      when(ids.game.length, () =>
        looseFrom(supabaseAdmin, "hosted_games")
          .select("id, title, hidden_at, moderator_hidden_at, owner_hidden_at")
          .in("id", ids.game),
      ),
      when(messageIds.length, () =>
        looseFrom(supabaseAdmin, "messages")
          .select("id, body, deleted_at, conversation_id")
          .in("id", messageIds),
      ),
      when(ids.reel.length, () =>
        looseFrom(supabaseAdmin, "highlight_reels")
          .select("id, title, hidden_at, user_id")
          .in("id", ids.reel),
      ),
      when(ids.post.length, () =>
        looseFrom(supabaseAdmin, "posts").select(POST_COLUMNS).in("id", ids.post),
      ),
      when(ids.post.length, () =>
        readAllRows((count) => reportsAbout(supabaseAdmin, "post", ids.post, count)),
      ),
      when(ids.post.length, () =>
        readAllRows((count) => removalsOf(supabaseAdmin, "post", ids.post, count)),
      ),
      when(ids.game.length, () =>
        readAllRows((count) => reportsAbout(supabaseAdmin, "game", ids.game, count)),
      ),
      when(ids.game.length, () =>
        readAllRows((count) => removalsOf(supabaseAdmin, "game", ids.game, count)),
      ),
      when(ids.reel.length, () =>
        readAllRows((count) => reportsAbout(supabaseAdmin, "reel", ids.reel, count)),
      ),
      when(ids.reel.length, () =>
        readAllRows((count) => removalsOf(supabaseAdmin, "reel", ids.reel, count)),
      ),
      when(reportedIds.length, () =>
        readAllRows((count) =>
          looseFrom(supabaseAdmin, "user_reports")
            .select("id, reported_id, status, resolution_notes, reviewed_at", count)
            .in("reported_id", reportedIds)
            .neq("status", "dismissed"),
        ),
      ),
      when(reportedIds.length, () =>
        readAllRows((count) =>
          looseFrom(supabaseAdmin, "admin_audit_log")
            .select(AUDIT_COLUMNS, count)
            .in("after->>reportedUserId", reportedIds)
            .in("action", REPORT_ACTION_AUDITS),
        ),
      ),
    ]);
    // The names and evidence on each card: a failed lookup would read as "Unknown", "(attachment only)" or a reel that
    // is not hidden, so the queue fails instead. A failed posts read is shown as such (postReadFailed).
    const lookupError = profiles.error ?? games.error ?? messages.error ?? reels.error;
    if (lookupError) throw errorInsteadOf(lookupError, REPORTS_READ_FAILED);

    type Row = Record<string, any>;
    const byId = (res: QueryResult) =>
      new Map((rowsOf(res) as Row[]).map((x) => [x.id as string, x]));
    const pMap = byId(profiles);
    const gMap = byId(games);
    const mMap = byId(messages);
    const rMap = byId(reels);
    const postMap = byId(posts) as Map<string, PostRow>;

    // A reel's guardian hide keeps the reel's earlier hidden_at, so the card reads its owner's guardian controls
    // (child_controls) and parental consents, with when each last changed, for every hidden reel (guardianHoldsOf).
    const reelOwners = unique(
      (rowsOf(reels) as Row[]).filter((x) => x.hidden_at).map((x) => x.user_id),
    );
    const [controls, consents] = await Promise.all([
      when(reelOwners.length, () =>
        looseFrom(supabaseAdmin, "child_controls")
          .select(CONTROLS_COLUMNS)
          .in("child_user_id", reelOwners),
      ),
      when(reelOwners.length, () =>
        looseFrom(supabaseAdmin, "parental_consents")
          .select(CONSENT_COLUMNS)
          .in("child_user_id", reelOwners),
      ),
    ]);

    // Each card gets exactly the audit entries Restore on that report reads (readRestoreFacts): those about its reported
    // user, and the Remove content entries on its game or reel (a post report always names the post's author, so its
    // user's entries hold every Remove content on the post; the posts' removals are read for the card to fail closed on).
    // Grouped once, so a card never reads another user's Suspend or Ban, and a page of reports about one user does not
    // scan every entry once per card.
    const group = (res: QueryResult, key: (x: Row) => unknown) => {
      const out = new Map<unknown, Row[]>();
      for (const x of rowsOf(res) as Row[]) {
        const k = key(x);
        const list = out.get(k);
        if (list) list.push(x);
        else out.set(k, [x]);
      }
      return out;
    };
    const auditByUser = group(accountAudit, (x) => (x.after as Row | null)?.reportedUserId);
    const removalsOn: Record<"game" | "reel", Map<unknown, Row[]>> = {
      game: group(gameAudit, (x) => x.target_id),
      reel: group(reelAudit, (x) => x.target_id),
    };
    const RESTORE_REMOVALS = ["game", "reel"] as const;
    const actionsFor = new Map<string, ReportAction[]>();
    const actionsOfReport = (r: ReportRow) => {
      const key = [r.reported_id, r.game_id ?? "", r.reel_id ?? ""].join("|");
      let list = actionsFor.get(key);
      if (!list) {
        list = actionsOf(
          (auditByUser.get(r.reported_id) ?? []) as AuditRow[],
          ...RESTORE_REMOVALS.map(
            (t) =>
              (r[CONTENT_ROW[t].idColumn]
                ? (removalsOn[t].get(r[CONTENT_ROW[t].idColumn]) ?? [])
                : []) as AuditRow[],
          ),
        );
        actionsFor.set(key, list);
      }
      return list;
    };
    // The other reports about each user and each piece of content, grouped once (not once per card).
    const reportsOn = {
      post: group(postReports, (x) => x.post_id),
      game: group(gameReports, (x) => x.game_id),
      reel: group(reelReports, (x) => x.reel_id),
      account: group(accountReports, (x) => x.reported_id),
    };
    const about = (on: keyof typeof reportsOn, value: unknown) =>
      (value ? (reportsOn[on].get(value) ?? []) : []) as (OtherReport & Row)[];
    // The card is advice; Restore reads everything again and fails closed. Without these it cannot advise.
    const failed = (...results: QueryResult[]) => results.some((x) => !!x.error);
    const accountUnread = failed(profiles, accountReports, accountAudit);
    const unread: Record<ContentTarget, boolean> = {
      post: failed(posts, postReports, postAudit),
      game: failed(games, gameReports, gameAudit),
      reel: failed(reels, reelReports, reelAudit, controls, consents),
    };

    const reports: ModerationReport[] = list.map((r) => {
      const reporter = pMap.get(r.reporter_id);
      const reported = pMap.get(r.reported_id);
      const game = r.game_id ? gMap.get(r.game_id) : null;
      const msg = r.message_id ? mMap.get(r.message_id) : null;
      const reel = r.reel_id ? rMap.get(r.reel_id) : null;
      const post = r.post_id ? postMap.get(r.post_id) : null;
      const content: ContentFacts[] = [
        ...(post
          ? [
              {
                target: "post" as const,
                hiddenAt: post.hidden_at ?? null,
                reports: about("post", r.post_id),
              },
            ]
          : []),
        ...(game
          ? [
              {
                target: "game" as const,
                hiddenAt: game.moderator_hidden_at ?? null,
                reports: about("game", r.game_id),
                hostHidden: !!game.owner_hidden_at,
              },
            ]
          : []),
        ...(reel
          ? [
              {
                target: "reel" as const,
                hiddenAt: reel.hidden_at ?? null,
                reports: about("reel", r.reel_id),
                guardianHolds: guardianHoldsOf(
                  reel.user_id,
                  rowsOf(controls) as Row[],
                  rowsOf(consents) as Row[],
                ),
              },
            ]
          : []),
      ];
      const facts: RestoreFacts = {
        reportId: r.id,
        subjectType: r.subject_type,
        resolutionNotes: r.resolution_notes,
        reviewedAt: r.reviewed_at,
        account: reported
          ? {
              suspendedAt: reported.suspended_at ?? null,
              moderationState: reported.moderation_state ?? "active",
            }
          : null,
        accountReports: about("account", r.reported_id),
        actions: actionsOfReport(r),
        content,
        messageRemoved: !!msg?.deleted_at,
      };
      // A failed read for this report: say so wherever Restore would touch or keep anything, or the row is unknown.
      const checkFailed =
        accountUnread ||
        CONTENT_ORDER.some((t) => !!r[CONTENT_ROW[t].idColumn] && unread[t]) ||
        (!!r.message_id && failed(messages));
      // The card runs the rule once (planRestore) for what it says and whether it must say it could not check.
      const plan = planRestore(facts);
      const rowUnknown =
        (!!r.reported_id && !!profiles.error) ||
        (!!r.post_id && !!posts.error) ||
        (!!r.game_id && !!games.error) ||
        (!!r.reel_id && !!reels.error) ||
        (!!r.message_id && !!messages.error);
      return {
        id: r.id,
        subjectType: r.subject_type,
        reason: r.reason,
        details: r.details,
        status: r.status,
        createdAt: r.created_at,
        reviewedAt: r.reviewed_at,
        resolutionNotes: r.resolution_notes,
        reporter: reporter ? { id: reporter.id, name: reporter.display_name } : null,
        reported: reported
          ? {
              id: reported.id,
              name: reported.display_name,
              moderationState: reported.moderation_state ?? "active",
              suspendedAt: reported.suspended_at ?? null,
            }
          : null,
        gameId: r.game_id,
        gameTitle: game?.title ?? null,
        conversationId: r.conversation_id ?? msg?.conversation_id ?? null,
        messageId: r.message_id,
        messageBody: msg?.body ?? null,
        messageDeleted: !!msg?.deleted_at,
        reelId: r.reel_id,
        reelTitle: reel?.title ?? null,
        reelHidden: !!reel?.hidden_at,
        postId: r.post_id ?? null,
        post: post
          ? {
              id: post.id,
              body: post.body,
              postedAs: post.posted_as,
              teamId: post.team_id ?? null,
              orgId: post.org_id ?? null,
              audience: post.audience,
              hidden: !!post.hidden_at,
              deleted: !!post.deleted_at,
              moderationStatus: post.moderation_status,
              editedSinceReport: postEditedSinceReport(post.body, r.post_body_md5),
            }
          : null,
        restoreKeeps:
          checkFailed && (rowUnknown || planTouches(plan))
            ? [RESTORE_CHECK_FAILED]
            : planKeeps(plan),
        postReadFailed: !!r.post_id && !!posts.error,
      };
    });

    const counts: Record<string, number> = {};
    for (const r of reports) counts[r.status] = (counts[r.status] ?? 0) + 1;
    return { reports, counts };
  });

export const setReportStatus = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: { reportId: string; status: string; notes?: string }) =>
    z
      .object({
        reportId: z.string().uuid(),
        status: STATUS,
        notes: z.string().max(1000).optional(),
      })
      .parse(d),
  )
  .handler(async ({ context, data }) => {
    await assertModerator(context);
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { data: before, error: beforeErr } = await supabaseAdmin
      .from("user_reports")
      .select("id, status, resolution_notes")
      .eq("id", data.reportId)
      .maybeSingle();
    // A failed read is not an empty note: writing on would erase the notes an action left.
    if (beforeErr) throw errorInsteadOf(beforeErr, REPORT_NOT_UPDATED);
    if (!before) throw new Error("Report not found");
    const { data: updated, error } = await supabaseAdmin
      .from("user_reports")
      .update({
        status: data.status,
        resolution_notes: data.notes?.trim() || before.resolution_notes || null,
        reviewed_by: context.userId,
        reviewed_at: new Date().toISOString(),
      })
      .eq("id", data.reportId)
      .select("id");
    if (error) throw new Error(error.message);
    // Matched no row: the report is gone, so nothing changed and nothing is audited.
    if (!updated?.length) throw new Error("Report not found");
    await audit(supabaseAdmin, context.userId, {
      action: REPORT_STATUS_AUDIT_ACTION[data.status] ?? "report.status",
      targetType: "report",
      metadata: { status: data.status },
      targetId: data.reportId,
      reason: data.notes?.trim() || null,
      before: { status: before.status },
      after: { status: data.status },
    });
    return { ok: true };
  });

type ActionReport = Pick<
  ReportRow,
  | "id"
  | "reported_id"
  | "subject_type"
  | "game_id"
  | "message_id"
  | "reel_id"
  | "post_id"
  | "reason"
  | "resolution_notes"
  | "reviewed_at"
  | "status"
>;

/** The states an account put-back writes over: writing this report's own suspension or ban back only raises them. */
const UNRESTRICTED = ["active", "warned"];

/** Content Restore unhid that was hidden again before Restore could put its own hide back (the recheck read failed). */
const RESTORE_HIDDEN_AGAIN = "it was hidden again while Restore ran";

/**
 * A lift another report now keeps that Restore could not put back, because the account changed again since Restore
 * wrote (it is suspended, banned or gone): Restore says so, names that report, and asks the moderator to check.
 */
function putBackMissed(by: readonly string[]): string {
  const keeps = by.length ? `, although another report keeps it${byReports(by)}` : "";
  return `The account changed again after Restore lifted it, so Restore did not put the suspension or ban back${keeps}; please check this report.`;
}

/** What Restore did: its summary, what it undid with the values it cleared, and how to record it. */
type RestoreOutcome = {
  summary: string;
  /** Each change Restore undid, with the values it cleared, for the audit entry. */
  lifted: Record<string, unknown>[];
  /** Each thing Restore left in place, and why, for the audit entry. */
  kept: { what: string; state: string; why: string }[];
  /** Each change Restore undid and then put back, because another report acted while it ran. */
  putBack: Record<string, unknown>[];
  /** The account lift (the values it cleared), for an audit entry on the user; null when none. */
  accountLift: Record<string, unknown> | null;
  /**
   * What it undid and did not put back ("account", "warning", "game", "reel", "post"), recorded as after.undid: a report
   * whose own Restore undid its warning or its suspension or ban no longer keeps one (undoneByOwnRestore).
   */
  undid: string[];
  /**
   * Whether Restore marks the report dismissed and writes its summary into the notes: only when it undid something and
   * holds nothing this report owns, and no write failed. Otherwise the report keeps its status, notes and reviewed_at,
   * so a later Restore can still undo this report's own action.
   */
  updateReport: boolean;
};

/**
 * Everything Restore reads before it writes (and again after it wrote), as the rule takes it: the report's post, game or
 * reel and every report about it that is not dismissed, the reported user's profile and every report about them that is
 * not dismissed, the audit entries of every moderation action about them (and, for a game or reel, about it), the
 * reported message, and for a reel its owner's guardian controls and parental consents. Every row of each list is
 * read, page by page (readAllRows). Any failed read, or a list cut short that cannot be read in full, throws
 * RESTORE_READ_FAILED: without every row of every read, Restore cannot tell whose change it would undo.
 */
async function readRestoreFacts(admin: unknown, report: ActionReport): Promise<RestoreFacts> {
  const none = Promise.resolve<QueryResult>({ data: null, error: null });
  const targets = CONTENT_ORDER.filter((t) => report[CONTENT_ROW[t].idColumn]);
  const idOf = (t: ContentTarget) => report[CONTENT_ROW[t].idColumn] as string;
  const contentReads = targets.map((t) =>
    Promise.all([
      looseFrom(admin, CONTENT_ROW[t].table)
        .select(
          t === "game"
            ? "id, hidden_at, moderator_hidden_at, owner_hidden_at"
            : t === "reel"
              ? "id, hidden_at, user_id"
              : "id, hidden_at",
        )
        .eq("id", idOf(t))
        .maybeSingle(),
      readAllRows((count) => reportsAbout(admin, t, [idOf(t)], count)),
      t === "post" ? none : readAllRows((count) => removalsOf(admin, t, [idOf(t)], count)),
    ]),
  );
  const [content, profile, accountRows, authorAudit, message] = await Promise.all([
    Promise.all(contentReads),
    looseFrom(admin, "profiles")
      .select("id, suspended_at, suspended_reason, moderation_state")
      .eq("id", report.reported_id)
      .maybeSingle(),
    readAllRows((count) =>
      looseFrom(admin, "user_reports")
        .select("id, status, resolution_notes, reviewed_at", count)
        .eq("reported_id", report.reported_id)
        .neq("status", "dismissed"),
    ),
    // Every moderation action on any report about the reported user, with what it wrote (this report's own among them).
    readAllRows((count) =>
      looseFrom(admin, "admin_audit_log")
        .select(AUDIT_COLUMNS, count)
        .eq("after->>reportedUserId", report.reported_id)
        .in("action", REPORT_ACTION_AUDITS),
    ),
    report.message_id
      ? looseFrom(admin, "messages")
          .select("id, deleted_at")
          .eq("id", report.message_id)
          .maybeSingle()
      : none,
  ]);
  // Fail closed: without every row of every read, Restore cannot tell whose change it would undo.
  if ([...content.flat(), profile, accountRows, authorAudit, message].some((r) => r.error)) {
    throw new Error(RESTORE_READ_FAILED);
  }
  type Row = Record<string, any>;
  const rowOf = (i: number) => content[i][0].data as Row | null;

  // A guardian's hide on a reel (media made private, or consent revoked) keeps the reel's earlier hidden_at: read its
  // owner's guardian controls and parental consents, with when each last changed (guardianHoldsOf). Whether the reel is
  // hidden or not: after its unhide, Restore reads again to catch a guardian's hide made while it ran.
  const reelAt = targets.indexOf("reel");
  const reel = reelAt >= 0 ? rowOf(reelAt) : null;
  let guardianHolds: GuardianHold[] = [];
  if (reel) {
    if (!reel.user_id) guardianHolds = guardianHoldsOf(null, [], []);
    else {
      const [controls, consents] = await Promise.all([
        looseFrom(admin, "child_controls")
          .select(CONTROLS_COLUMNS)
          .eq("child_user_id", reel.user_id)
          .maybeSingle(),
        looseFrom(admin, "parental_consents")
          .select(CONSENT_COLUMNS)
          .eq("child_user_id", reel.user_id),
      ]);
      if (controls.error || consents.error) throw new Error(RESTORE_READ_FAILED);
      guardianHolds = guardianHoldsOf(
        reel.user_id,
        controls.data ? [controls.data as Row] : [],
        rowsOf(consents) as Row[],
      );
    }
  }

  const p = profile.data as {
    suspended_at: string | null;
    suspended_reason: string | null;
    moderation_state: string | null;
  } | null;
  return {
    reportId: report.id,
    subjectType: report.subject_type,
    resolutionNotes: report.resolution_notes,
    reviewedAt: report.reviewed_at,
    account: p
      ? {
          suspendedAt: p.suspended_at ?? null,
          suspendedReason: p.suspended_reason ?? null,
          moderationState: p.moderation_state ?? "active",
        }
      : null,
    accountReports: rowsOf(accountRows) as OtherReport[],
    actions: actionsOf(
      ...[authorAudit, ...content.map((c) => c[2])].map((res) => rowsOf(res) as AuditRow[]),
    ),
    content: targets.flatMap((target, i) => {
      const row = rowOf(i);
      return row
        ? [
            {
              target,
              hiddenAt: row[CONTENT_ROW[target].hideColumn] ?? null,
              reports: rowsOf(content[i][1]) as OtherReport[],
              hostHidden: target === "game" && !!row.owner_hidden_at,
              ...(target === "reel" ? { guardianHolds } : {}),
            },
          ]
        : [];
    }),
    messageRemoved: !!(message.data as { deleted_at: string | null } | null)?.deleted_at,
  };
}

/**
 * Restore, for every report type (owner decisions 2026-11-28 a and b): undoes only this report's own actions, never what
 * anyone else did (moderation-restore.ts planRestore). It reads everything first (readRestoreFacts), and a failed read
 * changes nothing. When this report owns a hide or suspension that another report keeps, Restore is refused: it throws
 * restoreRefusal, which names that report, writes nothing, and leaves the report as it is, so it can undo its own action
 * once that report is dismissed. Each write applies only while the row still holds the value read, so a change made in
 * between is kept. Once it has written, it reads everything again and puts back any change it undid that another report
 * now keeps (stepsToPutBack): one acted on while Restore ran. If that read fails, it puts back everything it undid.
 */
async function restoreOwnAction(admin: unknown, report: ActionReport): Promise<RestoreOutcome> {
  const idOf = (t: ContentTarget) => report[CONTENT_ROW[t].idColumn] as string;
  const plan = planRestore(await readRestoreFacts(admin, report));
  // This report's own action is in force, but another report keeps it: change nothing, keep the report as it is.
  if (plan.refusals.length) throw new Error(restoreRefusal(plan.refusals));

  const done: { step: RestoreStep; lifted: Record<string, unknown> }[] = [];
  const keeps: RestoreKept[] = [...plan.keeps];
  let failed = false;
  for (const step of plan.steps) {
    if (step.target === "account") {
      // Clears this report's own suspended_at, and resets a moderation_state this report's own action set (a state it
      // did not set stays as it is). Only while suspended_at and moderation_state still hold what was read: a
      // suspension, ban or lift made since is kept.
      let q = looseFrom(admin, "profiles")
        .update({
          ...(step.changedAt !== null ? { suspended_at: null, suspended_reason: null } : {}),
          ...(step.resetState ? { moderation_state: step.to } : {}),
        })
        .eq("id", report.reported_id);
      q =
        step.changedAt === null ? q.is("suspended_at", null) : q.eq("suspended_at", step.changedAt);
      const res = await q.eq("moderation_state", step.state).select("id");
      // With suspended_at already clear there is no suspension for a superadmin to lift: say what stays as it is.
      const keptNow = (why: string, state: string) =>
        step.changedAt === null ? keptState(step.state, state) : keptAccount(step.state, why);
      if (res.error) {
        failed = true;
        keeps.push(keptNow("lifting it failed", "resetting it failed"));
      } else if (!rowsOf(res).length) {
        keeps.push(keptNow(RESTORE_KEEPS.account.changedSince, RESTORE_KEEPS_STATE.changedSince));
      } else {
        done.push({
          step,
          lifted: {
            what: "account",
            suspended_at: step.changedAt,
            suspended_reason: step.reason,
            moderation_state: step.state,
            moderation_state_after: step.to,
          },
        });
      }
    } else if (step.target === "warning") {
      // Only while the account is still just warned: a suspension or ban that lands meanwhile is never overwritten.
      const res = await looseFrom(admin, "profiles")
        .update({ moderation_state: "active" })
        .eq("id", report.reported_id)
        .eq("moderation_state", "warned")
        .select("id");
      if (res.error) {
        failed = true;
        keeps.push(keptWarning("clearing it failed"));
      } else if (rowsOf(res).length) {
        done.push({ step, lifted: { what: "warning", moderation_state: "warned" } });
      }
    } else {
      // Only while the hide still holds what was read: a hide made since then is kept. On a game this clears the
      // moderators' hide only; sync_listing_hidden keeps the host's own.
      const { table, hideColumn } = CONTENT_ROW[step.target];
      const res = await looseFrom(admin, table)
        .update({ [hideColumn]: null })
        .eq("id", idOf(step.target))
        .eq(hideColumn, step.changedAt)
        .select("id");
      const kept = (why: string): RestoreKept => ({ target: step.target, state: "hidden", why });
      if (res.error) {
        failed = true;
        keeps.push(kept("unhiding it failed"));
      } else if (!rowsOf(res).length) {
        keeps.push(kept(RESTORE_KEEPS[step.target].changedSince));
      } else {
        done.push({ step, lifted: { what: step.target, [hideColumn]: step.changedAt } });
      }
    }
  }

  // Check again now that it has written: another report acted on while Restore ran keeps the change, so it goes back.
  // Each put-back applies only while the row still holds what Restore wrote.
  const putBack: Record<string, unknown>[] = [];
  let putBackFailed = false;
  // The steps Restore tried to put back, and the account lifts it could not put back because the account changed again.
  const triedPutBack = new Set<RestoreStep>();
  const notUndone = new Set<RestoreStep>();
  const notices: string[] = [];
  if (done.length) {
    let again: RestoreFacts | null = null;
    try {
      again = await readRestoreFacts(admin, report);
    } catch {
      again = null;
    }
    const backs: PutBack[] = again
      ? stepsToPutBack(
          done.map((d) => d.step),
          again,
        )
      : done.map((d) => ({ step: d.step, put: "change" as const, by: [] }));
    for (const b of backs) {
      const { step } = b;
      triedPutBack.add(step);
      let q: LooseQuery;
      if (step.target === "account" && b.put === "change") {
        // What it cleared goes back: this report's own suspended_at, and the state it reset. Over 'active' or 'warned'
        // alike: a warning another report issued since Restore wrote does not stop it (writing it back only raises).
        q = looseFrom(admin, "profiles")
          .update({
            ...(step.changedAt !== null
              ? { suspended_at: step.changedAt, suspended_reason: step.reason }
              : {}),
            ...(step.resetState ? { moderation_state: step.state } : {}),
          })
          .eq("id", report.reported_id)
          .is("suspended_at", null);
        q = UNRESTRICTED.includes(step.to)
          ? q.in("moderation_state", UNRESTRICTED)
          : q.eq("moderation_state", step.to);
      } else if (step.target === "account" || step.target === "warning") {
        q = looseFrom(admin, "profiles")
          .update({ moderation_state: "warned" })
          .eq("id", report.reported_id)
          .is("suspended_at", null)
          .eq("moderation_state", "active");
      } else {
        const { table, hideColumn } = CONTENT_ROW[step.target];
        q = looseFrom(admin, table)
          .update({ [hideColumn]: step.changedAt })
          .eq("id", idOf(step.target))
          .is(hideColumn, null);
      }
      const res = await q.select("id");
      const back = !res.error && rowsOf(res).length > 0;
      putBack.push({ what: step.target, put: b.put, by: b.by, putBack: back, failed: !!res.error });
      if (res.error) putBackFailed = true;
      const i = done.findIndex((d) => d.step === step);
      if (!back && !res.error && b.put === "change") {
        // It matched nothing: the row changed again since Restore wrote. Content that is hidden again (by another
        // report's or a guardian's hide) stays hidden, and Restore no longer says it unhid it. An account that changed
        // again is not put back: the summary names the report that keeps it, and Restore does not record the lift as
        // undone (after.undid), so this report keeps counting.
        if (step.target === "account") {
          notUndone.add(step);
          notices.push(putBackMissed(b.by));
        } else if (step.target !== "warning") {
          done.splice(i, 1);
          keeps.push(
            again
              ? keptPutBack(b)
              : { target: step.target, state: "hidden", why: RESTORE_HIDDEN_AGAIN, screen: false },
          );
        }
        continue;
      }
      // Not put back (the write failed, or a lift back to 'warned' found the account changed): Restore did undo it.
      if (!back) continue;
      if (b.put === "warning") {
        // The lift stands, back to 'warned' for that other report's warning.
        done[i].lifted.moderation_state_after = "warned";
        keeps.push(keptPutBack(b));
      } else {
        done.splice(i, 1);
        keeps.push(keptPutBack(b, again ? undefined : RESTORE_RECHECK_FAILED));
      }
    }
  }

  const undone = done.map((d) => undoneLabel(d.step));
  // What it undid and did not put back (after.undid). An account reset to 'active' over a warning this report's own Warn
  // wrote undid that warning too, when nothing was put back over it.
  const undid = new Set(done.filter((d) => !notUndone.has(d.step)).map((d) => d.step.target));
  for (const d of done) {
    if (
      d.step.target === "account" &&
      d.step.clearsOwnWarning &&
      !triedPutBack.has(d.step) &&
      d.lifted.moderation_state_after === "active"
    ) {
      undid.add("warning");
    }
  }
  // What else stays: another report's warning after a lift back to 'warned', the host's own hide on a game.
  for (const d of done) keeps.push(...keptAfter(d.step));
  const accountDone = done.find((d) => d.step.target === "account");
  const updateReport =
    done.length > 0 &&
    !failed &&
    !putBackFailed &&
    !putBack.some((b) => b.put === "change") &&
    !keeps.some((k) => k.held);
  const summary = [restoreSummary(undone, keeps), ...notices].join(" ");
  return {
    summary: failed
      ? `${summary} ${RESTORE_LEFT_REPORT}`
      : putBackFailed
        ? `${summary} ${RESTORE_PUT_BACK_FAILED}`
        : updateReport
          ? summary
          : `${summary} ${RESTORE_LEFT_AS_IS}`,
    lifted: done.map((d) => d.lifted),
    kept: keeps.map((k) => ({ what: k.target, state: k.state, why: k.why })),
    putBack,
    accountLift: accountDone
      ? (({ what: _what, ...cleared }) => cleared)(accountDone.lifted)
      : null,
    undid: Array.from(undid),
    updateReport,
  };
}

/** What a Suspend or Ban wrote on the reported user's profile, as its audit entry records it (moderation-restore.ts). */
type AccountWrite = {
  /** The suspended_at it wrote: on an account nobody had restricted, or filled in where it was empty. */
  suspendedAt?: string;
  /** The moderation_state it wrote: on an account nobody had restricted, or a suspension (or none) raised to a ban. */
  moderationState?: string;
  /** The moderation_state that write replaced ('active', 'warned' or 'suspended'), with moderationState. */
  previousState?: string;
  /** It found the account unrestricted (suspended_at empty, 'active' or 'warned'). */
  fresh: boolean;
  /** Its `now`, before it wrote: entries with it record every profile write they made. */
  actedAt: string;
};

/**
 * Suspend or Ban: restricts the reported user only where nobody has (suspended_at empty, moderation_state 'active' or
 * 'warned'), so a report owns only a suspension it made. On an account that is already restricted (by a superadmin, for
 * an abusive image upload, or by another report) it keeps that suspension's suspended_at and reason, fills suspended_at
 * only where it is empty (the gates that read only it), raises a suspension to a ban, and never lowers anything. Each
 * state write is guarded on one state at a time, so it knows the state it replaced (previousState): Restore goes back to
 * that, never further (a warning that was there stays). A failed write fails the action. Returns what it wrote, which its
 * audit entry records: Restore undoes only that.
 */
async function restrictAccount(
  admin: unknown,
  userId: string,
  action: "suspend" | "ban",
  now: string,
  suspendedReason: string,
): Promise<AccountWrite> {
  const state = action === "ban" ? "banned" : "suspended";
  for (const from of ["active", "warned"]) {
    const fresh = await looseFrom(admin, "profiles")
      .update({ suspended_at: now, suspended_reason: suspendedReason, moderation_state: state })
      .eq("id", userId)
      .is("suspended_at", null)
      .eq("moderation_state", from)
      .select("id");
    if (fresh.error) throw new Error(fresh.error.message);
    if (rowsOf(fresh).length) {
      return {
        suspendedAt: now,
        moderationState: state,
        previousState: from,
        fresh: true,
        actedAt: now,
      };
    }
  }
  const wrote: AccountWrite = { fresh: false, actedAt: now };
  const fill = await looseFrom(admin, "profiles")
    .update({ suspended_at: now, suspended_reason: suspendedReason })
    .eq("id", userId)
    .is("suspended_at", null)
    .select("id");
  if (fill.error) throw new Error(fill.error.message);
  if (rowsOf(fill).length) wrote.suspendedAt = now;
  for (const from of action === "ban" ? ["active", "warned", "suspended"] : ["active", "warned"]) {
    const raise = await looseFrom(admin, "profiles")
      .update({ moderation_state: state })
      .eq("id", userId)
      .eq("moderation_state", from)
      .select("id");
    if (raise.error) throw new Error(raise.error.message);
    if (rowsOf(raise).length) {
      wrote.moderationState = state;
      wrote.previousState = from;
      break;
    }
  }
  return wrote;
}

/**
 * Remove content on a game, reel or post: hides it only while it is not hidden yet (on a game, while the moderators'
 * hide is empty: the host's own hide is not one), so a hide someone else made first stays theirs and this report owns
 * nothing. A failed write fails the action. Returns the hide it wrote, or null when it was already hidden.
 */
async function hideContent(
  admin: unknown,
  target: ContentTarget,
  id: string,
  now: string,
): Promise<string | null> {
  const { table, hideColumn } = CONTENT_ROW[target];
  // The same hide the superadmin content queue uses (hidden_at, written with the service role); on a game the
  // moderators' hide too, which sync_listing_hidden combines with the host's.
  const res = await looseFrom(admin, table)
    .update(target === "game" ? { hidden_at: now, moderator_hidden_at: now } : { hidden_at: now })
    .eq("id", id)
    .is(hideColumn, null)
    .select("id");
  if (res.error) throw new Error(res.error.message);
  return rowsOf(res).length ? now : null;
}

const ACTION = z.enum(["warn", "remove_content", "suspend", "ban", "restore"]);
export type ModerationActionKind = z.infer<typeof ACTION>;

export const applyModerationAction = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: { reportId: string; action: string; reason?: string }) =>
    z
      .object({
        reportId: z.string().uuid(),
        action: ACTION,
        reason: z.string().max(1000).optional(),
      })
      .parse(d),
  )
  .handler(async ({ context, data }) => {
    await assertModerator(context);
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const ACTION_COLUMNS =
      "id, reported_id, subject_type, game_id, message_id, reel_id, reason, resolution_notes, reviewed_at, status";
    const { data: found, error: rErr } = await withPostIdIfPresent((withPostId) =>
      looseFrom(supabaseAdmin, "user_reports")
        .select(withPostId ? `${ACTION_COLUMNS}, post_id` : ACTION_COLUMNS)
        .eq("id", data.reportId)
        .maybeSingle(),
    );
    if (rErr) throw new Error(rErr.message);
    if (!found) throw new Error("Report not found");
    const report = found as ActionReport;

    const reason = data.reason?.trim() || null;
    // One timestamp for the change an action makes (suspended_at, hidden_at, deleted_at), this report's reviewed_at
    // (below) and what its audit entry records it wrote: Restore undoes only this report's own change
    // (moderation-restore.ts).
    const now = new Date().toISOString();
    let summary = "";
    // What the action wrote, recorded in its audit entry so Restore knows this report's own changes. notified false:
    // Warn's notice to the member could not be written.
    const wrote: { hiddenAt?: string; notified?: false } & Partial<AccountWrite> = {};
    const targetId =
      report.subject_type === "game"
        ? report.game_id
        : report.subject_type === "message"
          ? report.message_id
          : report.subject_type === "reel"
            ? report.reel_id
            : report.subject_type === "post" && report.post_id
              ? report.post_id
              : report.reported_id;

    if (data.action === "restore") {
      // Restore undoes only this report's own actions, never what anyone else did, whether or not its content still
      // exists (moderation-restore.ts).
      const out = await restoreOwnAction(supabaseAdmin, report);
      summary = out.summary;
      let reportUpdated = false;
      if (out.updateReport) {
        // Only while the report is as Restore read it: an action another moderator took on it meanwhile stays its own.
        let q = looseFrom(supabaseAdmin, "user_reports")
          .update({
            status: "dismissed",
            reviewed_by: context.userId,
            reviewed_at: now,
            resolution_notes: [summary, reason].filter(Boolean).join(" — "),
          })
          .eq("id", data.reportId);
        q =
          report.reviewed_at === null
            ? q.is("reviewed_at", null)
            : q.eq("reviewed_at", report.reviewed_at);
        const res = await q.select("id");
        reportUpdated = !res.error && rowsOf(res).length > 0;
        if (res.error) summary = `${summary} ${RESTORE_REPORT_UPDATE_FAILED}`;
        else if (!reportUpdated) summary = `${summary} ${RESTORE_REPORT_CHANGED}`;
      }
      await audit(supabaseAdmin, context.userId, {
        action: MODERATION_AUDIT_ACTION.restore,
        targetType: report.subject_type,
        targetId,
        reason,
        before: { reportId: report.id, reportReason: report.reason },
        after: { summary, reportedUserId: report.reported_id, undid: out.undid },
        metadata: {
          restore: {
            lifted: out.lifted,
            kept: out.kept,
            ...(out.putBack.length ? { putBack: out.putBack } : {}),
            reportUpdated,
          },
        },
      });
      if (out.accountLift) {
        // The account lift on the user too, with what it cleared, so it is found under the user and not the content.
        await audit(supabaseAdmin, context.userId, {
          action: MODERATION_AUDIT_ACTION.restore,
          targetType: "user",
          targetId: report.reported_id,
          reason,
          before: { reportId: report.id, ...out.accountLift },
          after: { summary, reportedUserId: report.reported_id },
        });
      }
      return { ok: true, summary };
    }

    // Warn never lowers a suspension or ban to a warning. It records whether it wrote the warning (after.moderationState,
    // with after.actedAt): one that found the account suspended or banned wrote nothing and owns none.
    const warnAccount = () =>
      looseFrom(supabaseAdmin, "profiles")
        .update({ moderation_state: "warned" })
        .eq("id", report.reported_id)
        .in("moderation_state", ["active", "warned"])
        .select("id");
    if (data.action === "warn") {
      const res = await warnAccount();
      if (res.error) throw new Error(res.error.message);
      wrote.actedAt = now;
      if (rowsOf(res).length) wrote.moderationState = "warned";
      const notice = await supabaseAdmin.from("notifications").insert({
        user_id: report.reported_id,
        type: "moderation",
        title: "Community guidelines warning",
        body:
          reason ??
          "A moderator reviewed activity on your account and issued a warning. Please review the community guidelines.",
        link: "/terms",
      });
      // The member's only notice of the warning. The warning stays; the entry and the moderator are told it went unsent.
      if (notice.error) {
        wrote.notified = false;
        await reportCaught(notice.error, "applyModerationAction");
      }
      summary = wrote.moderationState
        ? ACTION_SUMMARY.warn
        : `${ACTION_SUMMARY.warn}${ALREADY_RESTRICTED_NOTE}`;
    }

    const target = (["game", "reel", "post"] as const).find(
      (t) => report.subject_type === t && report[CONTENT_ROW[t].idColumn],
    );
    if (data.action === "remove_content") {
      if (target) {
        const hiddenAt = await hideContent(
          supabaseAdmin,
          target,
          report[CONTENT_ROW[target].idColumn] as string,
          now,
        );
        if (hiddenAt) wrote.hiddenAt = hiddenAt;
        summary = hiddenAt ? ACTION_SUMMARY[target] : ALREADY_HIDDEN_SUMMARY[target];
      } else if (report.subject_type === "message" && report.message_id) {
        const res = await looseFrom(supabaseAdmin, "messages")
          .update({ deleted_at: now })
          .eq("id", report.message_id);
        if (res.error) throw new Error(res.error.message);
        summary = ACTION_SUMMARY.message;
      } else {
        throw new Error("This report has no removable content attached");
      }
    }

    if (data.action === "suspend" || data.action === "ban") {
      const own = data.action === "ban" ? ACTION_SUMMARY.ban : ACTION_SUMMARY.suspend;
      const account = await restrictAccount(
        supabaseAdmin,
        report.reported_id,
        data.action,
        now,
        reason ?? `Moderation action: ${data.action}`,
      );
      Object.assign(wrote, account);
      summary = account.fresh ? own : `${own}${ALREADY_RESTRICTED_NOTE}`;
    }

    // The write that resolves the report with the action's summary: true only when it matched the report (checked like
    // the action's other writes, owner decision 2026-11-29, PR #491). Rewriting the notes after the check again uses it.
    const writeResolved = async () => {
      try {
        const res = await looseFrom(supabaseAdmin, "user_reports")
          .update({
            status: "resolved",
            reviewed_by: context.userId,
            reviewed_at: now,
            resolution_notes: [summary, reason].filter(Boolean).join(" — "),
          })
          .eq("id", data.reportId)
          .select("id");
        return !res.error && rowsOf(res).length > 0;
      } catch {
        return false;
      }
    };
    // Whether this action resolved the report. When the write did not say so (an error, a throw, no row), a read of the
    // report tells, since an error on the way back (a lost response, a gateway timeout) can follow a write the database
    // made: "resolved" when the report holds this action's write (resolved, with this action's `now` as reviewed_at),
    // "not" when it still has the status and reviewed_at the action read at its start (it was left as it was), "changed"
    // when it has others or is gone (someone changed it while the action ran), "unknown" when that read fails too.
    const resolveReport = async (): Promise<"resolved" | "not" | "changed" | "unknown"> => {
      if (await writeResolved()) return "resolved";
      try {
        const res = await looseFrom(supabaseAdmin, "user_reports")
          .select("status, reviewed_at")
          .eq("id", data.reportId)
          .maybeSingle();
        if (res.error) return "unknown";
        const row = res.data as { status?: string | null; reviewed_at?: string | null } | null;
        if (row?.status === "resolved" && sameTimestamp(row.reviewed_at, now)) return "resolved";
        return row &&
          row.status === report.status &&
          sameTimestamp(row.reviewed_at, report.reviewed_at)
          ? "not"
          : "changed";
      } catch {
        return "unknown";
      }
    };
    // An audit entry of this action, with what it wrote (`after` may replace the summary); false when it could not be
    // written (logAdminAction never throws).
    const auditEntry = (after: Record<string, unknown>, metadata?: Record<string, unknown>) =>
      audit(supabaseAdmin, context.userId, {
        action: MODERATION_AUDIT_ACTION[data.action],
        targetType: report.subject_type,
        targetId,
        reason,
        before: { reportId: report.id, reportReason: report.reason },
        after: { summary, reportedUserId: report.reported_id, ...after },
        ...(metadata ? { metadata } : {}),
      });
    // Check again what the action found in place: a Restore of another report that read before this report counted as
    // one that acted may have undone it since. Restore reads again after its own write too (moderation-restore.ts
    // stepsToPutBack): each side writes first (this action: the report resolved with its notes, or, when the report could
    // not be resolved, its audit entry) and checks after, so whichever checks last sees the other's write. The check is
    // the action's own guarded write again, and a change it makes is this report's own. Returns only what this check
    // wrote, the summary that then applies (null when it changed nothing), and whether it failed.
    const checkAgain = async () => {
      const again: {
        wrote: { hiddenAt?: string } & Partial<AccountWrite>;
        summary: string | null;
        failed: boolean;
      } = { wrote: {}, summary: null, failed: false };
      try {
        if (data.action === "warn") {
          const res = await warnAccount();
          if (res.error) again.failed = true;
          else if (rowsOf(res).length && !wrote.moderationState) {
            // A Restore of another report lowered the account meanwhile: this Warn wrote the warning after all.
            again.wrote = { moderationState: "warned", actedAt: now };
            again.summary = ACTION_SUMMARY.warn;
          }
        } else if (data.action === "remove_content" && target && !wrote.hiddenAt) {
          const hiddenAt = await hideContent(
            supabaseAdmin,
            target,
            report[CONTENT_ROW[target].idColumn] as string,
            now,
          );
          if (hiddenAt) {
            again.wrote = { hiddenAt };
            again.summary = ACTION_SUMMARY[target];
          }
        } else if ((data.action === "suspend" || data.action === "ban") && !wrote.fresh) {
          again.wrote = await restrictAccount(
            supabaseAdmin,
            report.reported_id,
            data.action,
            now,
            reason ?? `Moderation action: ${data.action}`,
          );
          if (again.wrote.fresh) {
            again.summary = data.action === "ban" ? ACTION_SUMMARY.ban : ACTION_SUMMARY.suspend;
          }
        }
      } catch {
        again.failed = true;
      }
      return again;
    };
    const wroteSomething = (w: { hiddenAt?: string } & Partial<AccountWrite>) =>
      !!(w.hiddenAt || w.suspendedAt || w.moderationState);

    const resolved = await resolveReport();
    if (resolved !== "resolved") {
      // The action fails visibly and the report is left as it is (owner decision 2026-11-29, PR #491). Its audit entry
      // is written first, so a Restore of another report that reads again from then on counts this report as one that
      // acted and puts back what it undid; then the action checks again, without rewriting the notes (the report is not
      // resolved), and what that check writes, or that it failed, gets a second entry (the audit log is append-only).
      // Whatever the action wrote stays in place and its entries record it: this report owns it, and Restore can undo
      // it. The entries are also, on this path, the only record that this report chose the action (the notes are not
      // written), which a Restore of another report counts even when they record no change (accountBlockers,
      // warningBlockers). So when no entry could be written at all, whether or not the action changed anything, the
      // message says Restore on this report cannot undo a change it made and Restore on another report may not count
      // this report (for a warning, suspension or ban Resolve does not repair that: it writes no entry of the action and
      // no notes of it; a resolved game, reel or post report counts by its status). When an entry was written but one
      // that records a change could not be, nothing records that change, so the message says Restore cannot undo it. A
      // lost entry that records no change, while the other entry was written, leaves the message for how the report was
      // left: this report still counts by the entry that was written.
      const resolvedAs = resolved === "unknown" ? "unknown" : false;
      const logged = await auditEntry(wrote, { reportResolved: resolvedAs });
      const again = await checkAgain();
      const wroteAgainEntry = wroteSomething(again.wrote) || again.failed;
      let loggedAgain = true;
      if (wroteAgainEntry) {
        loggedAgain = await auditEntry(
          {
            ...(again.summary ? { summary: again.summary } : {}),
            ...again.wrote,
            // A profile action's entry always says when it ran, so one that wrote no state is read as writing none.
            ...(data.action === "remove_content" ? {} : { actedAt: now }),
          },
          {
            reportResolved: resolvedAs,
            checkedAgain: true,
            ...(again.failed ? { recheckFailed: true } : {}),
          },
        );
      }
      if (!logged && !(wroteAgainEntry && loggedAgain)) throw new Error(ACTION_NOTHING_RECORDED);
      if ((!logged && wroteSomething(wrote)) || (!loggedAgain && wroteSomething(again.wrote))) {
        throw new Error(ACTION_NOT_RECORDED);
      }
      throw new Error(
        resolved === "not"
          ? ACTION_NOT_RESOLVED
          : resolved === "changed"
            ? ACTION_REPORT_CHANGED
            : ACTION_RESOLVE_UNKNOWN,
      );
    }

    // The report is resolved: check again, and record what the check wrote with the rest. A change it made is this
    // report's own, so the notes become the action's own summary; if rewriting them fails, the report stays resolved with
    // the notes its first write gave it, the entry says recheckFailed, and the moderator is told (owner decision
    // 2026-11-29: a failed write to the report is visible).
    const again = await checkAgain();
    let recheckFailed = again.failed;
    let notesFailed = false;
    if (again.wrote.hiddenAt) wrote.hiddenAt = again.wrote.hiddenAt;
    if (again.wrote.suspendedAt) wrote.suspendedAt = again.wrote.suspendedAt;
    if (again.wrote.moderationState) {
      wrote.moderationState = again.wrote.moderationState;
      // Both runs of a Suspend or Ban wrote a state: Restore goes back no further than the more restrictive state either
      // replaced. (Warn records none.)
      const prev = moreRestrictiveState(wrote.previousState, again.wrote.previousState);
      if (prev) wrote.previousState = prev;
    }
    if (again.wrote.fresh) wrote.fresh = true;
    if (again.summary) {
      summary = again.summary;
      if (!(await writeResolved())) {
        recheckFailed = true;
        notesFailed = true;
      }
    }

    await auditEntry(wrote, recheckFailed ? { recheckFailed: true } : undefined);

    // The notes keep Warn's own summary (Restore reads them); the moderator is told the notice went unsent, after Warn's
    // summary when that says the account was already restricted, so neither is lost.
    const told =
      wrote.notified !== false
        ? summary
        : summary.endsWith(ALREADY_RESTRICTED_NOTE)
          ? `${summary}. ${WARN_NOT_NOTIFIED}`
          : WARN_NOT_NOTIFIED;
    return {
      ok: true,
      summary: notesFailed ? `${told.replace(/\.?$/, ".")} ${ACTION_NOTES_NOT_UPDATED}` : told,
      ...(wrote.notified === false ? { notified: false as const } : {}),
    };
  });

export const listModerationAudit = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    await assertModerator(context);
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { data, error } = await supabaseAdmin
      .from("admin_audit_log")
      .select("id, actor_id, action, target_type, target_id, reason, after, created_at")
      .order("created_at", { ascending: false })
      .limit(200);
    if (error) throw new Error(error.message);
    const actorIds = Array.from(new Set((data ?? []).map((r) => r.actor_id).filter(Boolean)));
    const { data: profiles, error: namesError } = actorIds.length
      ? await supabaseAdmin
          .from("profiles")
          .select("id, display_name")
          .in("id", actorIds as string[])
      : { data: [] as any[], error: null };
    // A failed name lookup would show every actor as "Unknown admin".
    if (namesError) throw errorInsteadOf(namesError, "Couldn't load the audit log.");
    const map = new Map((profiles ?? []).map((p: any) => [p.id, p.display_name]));
    return {
      entries: (data ?? []).map((r) => ({
        id: r.id,
        actorId: r.actor_id,
        actorName: r.actor_id ? (map.get(r.actor_id) ?? "Unknown admin") : "System",
        action: r.action,
        targetType: r.target_type,
        targetId: r.target_id,
        reason: r.reason,
        summary: (r.after as any)?.summary ?? null,
        createdAt: r.created_at,
      })),
    };
  });
