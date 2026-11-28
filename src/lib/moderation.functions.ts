import { createServerFn } from "@tanstack/react-start";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { z } from "zod";
import type { AuditAction } from "@/lib/audit-actions";
import { assertModerator } from "@/lib/moderation.server";
import { postEditedSinceReport } from "@/lib/post-fingerprint.server";
import {
  ACTED_ON_STATUSES,
  ACTION_SUMMARY,
  RESTORE_KEEPS,
  RESTORE_READ_FAILED,
  keptAccount,
  notesClaimAccountAction,
  planRestore,
  restoreKeeps,
  restoreSummary,
  undoneLabel,
  type ContentTarget,
  type RestoreFacts,
  type RestoreKept,
} from "@/lib/moderation-restore";
import { reportStatusesFor } from "@/lib/report-status";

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
) {
  const { logAdminAction } = await import("@/lib/audit-log.server");
  await logAdminAction(admin, actorId, entry);
}

export const moderationCheck = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const { data } = await context.supabase.rpc("is_moderator", {
      _user_id: context.userId,
    });
    return { isModerator: !!data, userId: context.userId };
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

type QueryResult = { data: unknown; error: { code?: string; message?: string } | null };

/**
 * The query-builder calls these reads and writes make, for what the generated client types do not know yet
 * (user_reports.post_id, the posts table).
 */
type LooseQuery = PromiseLike<QueryResult> & {
  select(columns: string): LooseQuery;
  eq(column: string, value: unknown): LooseQuery;
  in(column: string, values: readonly unknown[]): LooseQuery;
  like(column: string, pattern: string): LooseQuery;
  order(column: string, options: { ascending: boolean }): LooseQuery;
  limit(count: number): LooseQuery;
  update(values: Record<string, unknown>): LooseQuery;
  maybeSingle(): PromiseLike<QueryResult>;
};
const looseFrom = (admin: unknown, table: string): LooseQuery =>
  (admin as { from(table: string): LooseQuery }).from(table);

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
  /** What Restore on this report would leave in place, each with why (moderation-restore.ts); empty when nothing. */
  restoreKeeps: string[];
};

/** The notes of a report whose action suspended or banned its account start with "Account " (moderation-restore.ts). */
const ACCOUNT_NOTES_LIKE = "Account %";

const REPORT_COLUMNS =
  "id, subject_type, reason, details, status, created_at, reviewed_at, resolution_notes, reporter_id, reported_id, game_id, conversation_id, message_id, reel_id";
const POST_COLUMNS =
  "id, body, posted_as, team_id, org_id, audience, hidden_at, deleted_at, moderation_status";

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

    const userIds = Array.from(
      new Set(list.flatMap((r) => [r.reporter_id, r.reported_id]).filter(Boolean)),
    ) as string[];
    const gameIds = Array.from(new Set(list.map((r) => r.game_id).filter(Boolean))) as string[];
    const messageIds = Array.from(
      new Set(list.map((r) => r.message_id).filter(Boolean)),
    ) as string[];
    const reelIds = Array.from(new Set(list.map((r) => r.reel_id).filter(Boolean))) as string[];
    const postIds = Array.from(new Set(list.map((r) => r.post_id).filter(Boolean))) as string[];
    const reportedIds = Array.from(
      new Set(list.map((r) => r.reported_id).filter(Boolean)),
    ) as string[];
    const noRows = Promise.resolve<QueryResult>({ data: [], error: null });

    const [
      profiles,
      games,
      messages,
      reels,
      posts,
      actedOn,
      gamesActedOn,
      reelsActedOn,
      accountsActedOn,
    ] = await Promise.all([
      userIds.length
        ? supabaseAdmin
            .from("profiles")
            .select("id, display_name, moderation_state, suspended_at")
            .in("id", userIds)
        : Promise.resolve({ data: [] as any[] }),
      gameIds.length
        ? supabaseAdmin.from("hosted_games").select("id, title, hidden_at").in("id", gameIds)
        : Promise.resolve({ data: [] as any[] }),
      messageIds.length
        ? supabaseAdmin
            .from("messages")
            .select("id, body, deleted_at, conversation_id")
            .in("id", messageIds)
        : Promise.resolve({ data: [] as any[] }),
      reelIds.length
        ? supabaseAdmin.from("highlight_reels").select("id, title, hidden_at").in("id", reelIds)
        : Promise.resolve({ data: [] as any[] }),
      postIds.length
        ? looseFrom(supabaseAdmin, "posts").select(POST_COLUMNS).in("id", postIds)
        : Promise.resolve<QueryResult>({ data: [], error: null }),
      // Every report about these posts, games, reels and accounts that a moderator acted on, whatever the filter:
      // what Restore must not overturn (moderation-restore.ts).
      postIds.length
        ? looseFrom(supabaseAdmin, "user_reports")
            .select("id, post_id")
            .in("post_id", postIds)
            .in("status", ACTED_ON_STATUSES)
        : noRows,
      gameIds.length
        ? looseFrom(supabaseAdmin, "user_reports")
            .select("id, game_id")
            .in("game_id", gameIds)
            .eq("subject_type", "game")
            .in("status", ACTED_ON_STATUSES)
        : noRows,
      reelIds.length
        ? looseFrom(supabaseAdmin, "user_reports")
            .select("id, reel_id")
            .in("reel_id", reelIds)
            .eq("subject_type", "reel")
            .in("status", ACTED_ON_STATUSES)
        : noRows,
      reportedIds.length
        ? looseFrom(supabaseAdmin, "user_reports")
            .select("id, reported_id, resolution_notes")
            .in("reported_id", reportedIds)
            .in("status", ACTED_ON_STATUSES)
            .like("resolution_notes", ACCOUNT_NOTES_LIKE)
        : noRows,
    ]);

    const pMap = new Map((profiles.data ?? []).map((p: any) => [p.id, p]));
    const gMap = new Map((games.data ?? []).map((g: any) => [g.id, g]));
    const mMap = new Map((messages.data ?? []).map((m: any) => [m.id, m]));
    const rMap = new Map((reels.data ?? []).map((r: any) => [r.id, r]));
    const postMap = new Map(((posts.data ?? []) as PostRow[]).map((p) => [p.id, p]));
    type ActedOn = {
      id: string;
      post_id?: string;
      game_id?: string;
      reel_id?: string;
      reported_id?: string;
      resolution_notes?: string | null;
    };
    const rowsOf = (res: { data: unknown }) => (res.data ?? []) as ActedOn[];
    /** Other reports, acted on, about the same thing as this one: `key` names it. */
    const otherActedOn = (
      rows: ActedOn[],
      r: ReportRow,
      key: "post_id" | "game_id" | "reel_id" | "reported_id",
    ) => rows.filter((a) => a.id !== r.id && a[key] === r[key]).length;
    const postsActed = rowsOf(actedOn);
    const gamesActed = rowsOf(gamesActedOn);
    const reelsActed = rowsOf(reelsActedOn);
    const accountsActed = rowsOf(accountsActedOn).filter((a) =>
      notesClaimAccountAction(a.resolution_notes ?? null),
    );

    const reports: ModerationReport[] = list.map((r) => {
      const reporter = pMap.get(r.reporter_id);
      const reported = pMap.get(r.reported_id);
      const game = r.game_id ? gMap.get(r.game_id) : null;
      const msg = r.message_id ? mMap.get(r.message_id) : null;
      const reel = r.reel_id ? rMap.get(r.reel_id) : null;
      const post = r.post_id ? postMap.get(r.post_id) : null;
      const facts: RestoreFacts = {
        resolutionNotes: r.resolution_notes,
        reviewedAt: r.reviewed_at,
        account: reported
          ? {
              suspendedAt: reported.suspended_at ?? null,
              moderationState: reported.moderation_state ?? "active",
            }
          : null,
        otherAccountReports: otherActedOn(accountsActed, r, "reported_id"),
        content: [
          ...(game
            ? [
                {
                  target: "game" as const,
                  hiddenAt: game.hidden_at ?? null,
                  otherReports: otherActedOn(gamesActed, r, "game_id"),
                },
              ]
            : []),
          ...(reel
            ? [
                {
                  target: "reel" as const,
                  hiddenAt: reel.hidden_at ?? null,
                  otherReports: otherActedOn(reelsActed, r, "reel_id"),
                },
              ]
            : []),
          ...(post
            ? [
                {
                  target: "post" as const,
                  hiddenAt: post.hidden_at,
                  otherReports: otherActedOn(postsActed, r, "post_id"),
                },
              ]
            : []),
        ],
        messageRemoved: !!msg?.deleted_at,
      };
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
        restoreKeeps: restoreKeeps(facts),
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
    const { data: before } = await supabaseAdmin
      .from("user_reports")
      .select("id, status, resolution_notes")
      .eq("id", data.reportId)
      .maybeSingle();
    const { error } = await supabaseAdmin
      .from("user_reports")
      .update({
        status: data.status,
        resolution_notes: data.notes?.trim() || before?.resolution_notes || null,
        reviewed_by: context.userId,
        reviewed_at: new Date().toISOString(),
      })
      .eq("id", data.reportId);
    if (error) throw new Error(error.message);
    await audit(supabaseAdmin, context.userId, {
      action: REPORT_STATUS_AUDIT_ACTION[data.status] ?? "report.status",
      targetType: "report",
      metadata: { status: data.status },
      targetId: data.reportId,
      reason: data.notes?.trim() || null,
      before: before ? { status: before.status } : null,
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
>;

/** The table and row each content target of a report names. */
const CONTENT_ROW: Record<
  ContentTarget,
  { table: string; id: (r: ActionReport) => string | null | undefined }
> = {
  game: { table: "hosted_games", id: (r) => r.game_id },
  reel: { table: "highlight_reels", id: (r) => r.reel_id },
  post: { table: "posts", id: (r) => r.post_id },
};

/**
 * Restore: reads what this report's action changed and what has happened since, then undoes only what the rule allows
 * (planRestore). Every write is guarded on the value it read, so a suspension, ban or hide made in between is kept.
 */
async function restoreOwnAction(
  admin: unknown,
  report: ActionReport,
): Promise<{
  summary: string;
  lifted: { what: string; state: string }[];
  kept: { what: string; state: string; why: string }[];
}> {
  const none = Promise.resolve<QueryResult>({ data: null, error: null });
  const contentTargets = (["game", "reel", "post"] as const).filter((t) =>
    CONTENT_ROW[t].id(report),
  );
  const actedOn = (target: ContentTarget) => {
    const q = looseFrom(admin, "user_reports").select("id");
    // A post report is the only kind that names post_id; a game or reel id can ride on other kinds of report.
    return target === "post"
      ? q.eq("post_id", report.post_id).in("status", ACTED_ON_STATUSES)
      : q
          .eq(`${target}_id`, CONTENT_ROW[target].id(report))
          .eq("subject_type", target)
          .in("status", ACTED_ON_STATUSES);
  };
  const [profile, accountActed, message, ...content] = await Promise.all([
    looseFrom(admin, "profiles")
      .select("id, suspended_at, moderation_state")
      .eq("id", report.reported_id)
      .maybeSingle(),
    looseFrom(admin, "user_reports")
      .select("id, resolution_notes")
      .eq("reported_id", report.reported_id)
      .in("status", ACTED_ON_STATUSES)
      .like("resolution_notes", ACCOUNT_NOTES_LIKE),
    report.message_id
      ? looseFrom(admin, "messages")
          .select("id, deleted_at")
          .eq("id", report.message_id)
          .maybeSingle()
      : none,
    ...contentTargets.flatMap((t) => [
      looseFrom(admin, CONTENT_ROW[t].table)
        .select("id, hidden_at")
        .eq("id", CONTENT_ROW[t].id(report))
        .maybeSingle(),
      actedOn(t),
    ]),
  ]);
  if ([profile, accountActed, message, ...content].some((r) => r.error)) {
    throw new Error(RESTORE_READ_FAILED);
  }

  const others = (res: QueryResult) =>
    ((res.data ?? []) as { id: string; resolution_notes?: string | null }[]).filter(
      (r) => r.id !== report.id,
    );
  const p = profile.data as { suspended_at: string | null; moderation_state: string | null } | null;
  const facts: RestoreFacts = {
    resolutionNotes: report.resolution_notes,
    reviewedAt: report.reviewed_at,
    account: p
      ? { suspendedAt: p.suspended_at ?? null, moderationState: p.moderation_state ?? "active" }
      : null,
    otherAccountReports: others(accountActed).filter((r) =>
      notesClaimAccountAction(r.resolution_notes ?? null),
    ).length,
    content: contentTargets.flatMap((target, i) => {
      const row = content[2 * i].data as { hidden_at: string | null } | null;
      return row
        ? [
            {
              target,
              hiddenAt: row.hidden_at ?? null,
              otherReports: others(content[2 * i + 1]).length,
            },
          ]
        : [];
    }),
    messageRemoved: !!(message.data as { deleted_at: string | null } | null)?.deleted_at,
  };

  const plan = planRestore(facts);
  const undone: string[] = [];
  const lifted: { what: string; state: string }[] = [];
  const keeps: RestoreKept[] = [...plan.keeps];
  for (const step of plan.steps) {
    if (step.target === "account") {
      const { data: rows, error } = await looseFrom(admin, "profiles")
        .update({ suspended_at: null, suspended_reason: null, moderation_state: "active" })
        .eq("id", report.reported_id)
        .eq("suspended_at", step.changedAt)
        .select("id");
      if (!error && ((rows ?? []) as unknown[]).length) {
        undone.push(undoneLabel(step));
        lifted.push({ what: "account", state: step.state });
      } else {
        keeps.push(
          keptAccount(step.state, error ? "lifting it failed" : RESTORE_KEEPS.account.changedSince),
        );
      }
    } else if (step.target === "warning") {
      // Only while the account is still just warned: a suspension or ban that lands meanwhile is never overwritten.
      const { data: rows, error } = await looseFrom(admin, "profiles")
        .update({ moderation_state: "active" })
        .eq("id", report.reported_id)
        .eq("moderation_state", "warned")
        .select("id");
      if (!error && ((rows ?? []) as unknown[]).length) {
        undone.push(undoneLabel(step));
        lifted.push({ what: "warning", state: "warned" });
      }
    } else {
      const { data: rows, error } = await looseFrom(admin, CONTENT_ROW[step.target].table)
        .update({ hidden_at: null })
        .eq("id", CONTENT_ROW[step.target].id(report))
        .eq("hidden_at", step.changedAt)
        .select("id");
      if (!error && ((rows ?? []) as unknown[]).length) {
        undone.push(undoneLabel(step));
        lifted.push({ what: step.target, state: "hidden" });
      } else {
        keeps.push({
          target: step.target,
          state: "hidden",
          why: error ? "unhiding it failed" : RESTORE_KEEPS[step.target].changedSince,
        });
      }
    }
  }
  return {
    summary: restoreSummary(undone, keeps),
    lifted,
    kept: keeps.map((k) => ({ what: k.target, state: k.state, why: k.why })),
  };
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
      "id, reported_id, subject_type, game_id, message_id, reel_id, reason, resolution_notes, reviewed_at";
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
    // One timestamp for the change an action makes (suspended_at, hidden_at, deleted_at) and this report's reviewed_at
    // (below): Restore undoes the change only while the two still match (moderation-restore.ts).
    const now = new Date().toISOString();
    let summary = "";

    if (data.action === "warn") {
      await supabaseAdmin
        .from("profiles")
        .update({ moderation_state: "warned" })
        .eq("id", report.reported_id);
      await supabaseAdmin.from("notifications").insert({
        user_id: report.reported_id,
        type: "moderation",
        title: "Community guidelines warning",
        body:
          reason ??
          "A moderator reviewed activity on your account and issued a warning. Please review the community guidelines.",
        link: "/terms",
      });
      summary = ACTION_SUMMARY.warn;
    }

    if (data.action === "remove_content") {
      if (report.subject_type === "game" && report.game_id) {
        await supabaseAdmin
          .from("hosted_games")
          .update({ hidden_at: now })
          .eq("id", report.game_id);
        summary = ACTION_SUMMARY.game;
      } else if (report.subject_type === "message" && report.message_id) {
        await supabaseAdmin
          .from("messages")
          .update({ deleted_at: now })
          .eq("id", report.message_id);
        summary = ACTION_SUMMARY.message;
      } else if (report.subject_type === "reel" && report.reel_id) {
        await supabaseAdmin
          .from("highlight_reels")
          .update({ hidden_at: now })
          .eq("id", report.reel_id);
        summary = ACTION_SUMMARY.reel;
      } else if (report.subject_type === "post" && report.post_id) {
        // The same hide the superadmin content queue uses (hidden_at, written with the service role).
        await looseFrom(supabaseAdmin, "posts").update({ hidden_at: now }).eq("id", report.post_id);
        summary = ACTION_SUMMARY.post;
      } else {
        throw new Error("This report has no removable content attached");
      }
    }

    if (data.action === "suspend" || data.action === "ban") {
      await supabaseAdmin
        .from("profiles")
        .update({
          suspended_at: now,
          suspended_reason: reason ?? `Moderation action: ${data.action}`,
          moderation_state: data.action === "ban" ? "banned" : "suspended",
        })
        .eq("id", report.reported_id);
      summary = data.action === "ban" ? ACTION_SUMMARY.ban : ACTION_SUMMARY.suspend;
    }

    let restoreMeta: Record<string, unknown> | undefined;
    if (data.action === "restore") {
      // Restore undoes only this report's own action, never what anyone else did (moderation-restore.ts).
      const restored = await restoreOwnAction(supabaseAdmin, report);
      summary = restored.summary;
      restoreMeta = { restore: { lifted: restored.lifted, kept: restored.kept } };
    }

    await supabaseAdmin
      .from("user_reports")
      .update({
        status: data.action === "restore" ? "dismissed" : "resolved",
        reviewed_by: context.userId,
        reviewed_at: now,
        resolution_notes: [summary, reason].filter(Boolean).join(" — "),
      })
      .eq("id", data.reportId);

    await audit(supabaseAdmin, context.userId, {
      action: MODERATION_AUDIT_ACTION[data.action],
      targetType: report.subject_type,
      targetId:
        report.subject_type === "game"
          ? report.game_id
          : report.subject_type === "message"
            ? report.message_id
            : report.subject_type === "reel"
              ? report.reel_id
              : report.subject_type === "post" && report.post_id
                ? report.post_id
                : report.reported_id,
      reason,
      before: { reportId: report.id, reportReason: report.reason },
      after: { summary, reportedUserId: report.reported_id },
      ...(restoreMeta ? { metadata: restoreMeta } : {}),
    });

    return { ok: true, summary };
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
    const { data: profiles } = actorIds.length
      ? await supabaseAdmin
          .from("profiles")
          .select("id, display_name")
          .in("id", actorIds as string[])
      : { data: [] as any[] };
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
