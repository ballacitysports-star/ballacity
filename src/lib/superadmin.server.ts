/**
 * Server-only helpers for the superadmin control center.
 * Never import this from client code — it is loaded inside server-fn handlers.
 */
import { errorInsteadOf } from "@/lib/error-report";

export type SuperadminCtx = { supabase: any; userId: string };

export async function assertSuperadmin(ctx: SuperadminCtx) {
  const { data, error } = await ctx.supabase.rpc("is_superadmin", {
    _user_id: ctx.userId,
  });
  if (error) throw new Error(error.message);
  if (data !== true) throw new Error("Forbidden");
}

export async function getAdmin() {
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  return supabaseAdmin;
}

export async function writeAudit(
  admin: any,
  actorId: string,
  entry: {
    action: string;
    targetType: string;
    targetId?: string | null;
    reason?: string | null;
    before?: unknown;
    after?: unknown;
    metadata?: Record<string, unknown>;
  },
) {
  const { logAdminAction } = await import("@/lib/audit-log.server");
  await logAdminAction(admin, actorId, entry as never);
}

/** Content kinds the moderation tab can act on. */
export const CONTENT_KINDS = {
  games: {
    table: "hosted_games",
    idCol: "id",
    label: "Game",
    select:
      "id, title, sport, date, all_day, location, host_id, status, joined, max_players, joins_closed, is_private, hidden_at, created_at",
    searchCols: ["title", "location", "sport", "neighborhood"],
    orderBy: "created_at",
    hideCol: "hidden_at",
  },
  teams: {
    table: "teams",
    idCol: "id",
    label: "Team / trainer",
    select: "id, name, handle, kind, city, owner_id, verified, hidden_at, created_at",
    searchCols: ["name", "handle", "city"],
    orderBy: "created_at",
    hideCol: "hidden_at",
  },
  gyms: {
    table: "trainer_orgs",
    idCol: "id",
    label: "Gym / organization",
    select: "id, name, handle, city, owner_id, verified, category, hidden_at, created_at",
    searchCols: ["name", "handle", "city"],
    orderBy: "created_at",
    hideCol: "hidden_at",
  },
  posts: {
    table: "team_posts",
    idCol: "id",
    label: "Team post",
    select:
      "id, team_id, author_id, kind, title, body, pinned, hidden_at, moderation_status, created_at",
    searchCols: ["title", "body"],
    orderBy: "created_at",
    hideCol: "hidden_at",
    textStatusCol: "moderation_status",
  },
  network_posts: {
    table: "posts",
    idCol: "id",
    label: "Network post",
    select:
      "id, author_id, posted_as, team_id, org_id, kind, audience, body, hidden_at, deleted_at, moderation_status, created_at",
    searchCols: ["body"],
    orderBy: "created_at",
    hideCol: "hidden_at",
    textStatusCol: "moderation_status",
  },
  events: {
    table: "events",
    idCol: "id",
    label: "Event",
    select:
      "id, host_kind, host_ref, team_id, kind, title, body, starts_at, min_age, max_age, author_id, hidden_at, moderation_status, created_at",
    searchCols: ["title", "body"],
    orderBy: "created_at",
    hideCol: "hidden_at",
    textStatusCol: "moderation_status",
  },
  team_chat: {
    table: "team_chat_messages",
    idCol: "id",
    label: "Team chat message",
    select: "id, team_id, sender_id, body, moderation_status, hidden_at, created_at",
    searchCols: ["body"],
    orderBy: "created_at",
    hideCol: "hidden_at",
    textStatusCol: "moderation_status",
  },
  availability: {
    table: "player_availabilities",
    idCol: "id",
    label: "Availability post",
    select: "id, user_id, sports, skill_level, city, status, note, hidden_at, created_at",
    searchCols: ["city", "note", "skill_level"],
    orderBy: "created_at",
    hideCol: "hidden_at",
  },
  comments: {
    table: "post_comments",
    idCol: "id",
    label: "Comment",
    select:
      "id, subject_type, subject_id, author_id, body, hidden_at, deleted_at, moderation_status, created_at",
    searchCols: ["body"],
    orderBy: "created_at",
    hideCol: "hidden_at",
    textStatusCol: "moderation_status",
  },
  reviews: {
    table: "reviews",
    idCol: "id",
    label: "Review",
    select:
      "id, reviewer_id, reviewee_kind, reviewee_id, reviewee_name, rating, title, body, flagged, verified, created_at",
    searchCols: ["title", "body", "reviewee_name"],
    orderBy: "created_at",
    hideCol: "flagged",
  },
  reports: {
    table: "user_reports",
    idCol: "id",
    label: "User report",
    select: "id, reporter_id, reported_id, reason, details, status, created_at",
    searchCols: ["reason", "details"],
    orderBy: "created_at",
    hideCol: null,
  },
  blocks: {
    table: "user_blocks",
    idCol: "id",
    label: "Block",
    select: "id, blocker_id, blocked_id, created_at",
    searchCols: [],
    orderBy: "created_at",
    hideCol: null,
  },
  messages: {
    table: "messages",
    idCol: "id",
    label: "Message",
    select: "id, conversation_id, sender_id, body, is_request, deleted_at, created_at",
    searchCols: ["body"],
    orderBy: "created_at",
    hideCol: null,
  },
} as const;

export type ContentKind = keyof typeof CONTENT_KINDS;

export function contentConfig(kind: string) {
  const cfg = (CONTENT_KINDS as Record<string, any>)[kind];
  if (!cfg) throw new Error(`Unknown content kind: ${kind}`);
  return cfg;
}

export function buildOrFilter(cols: readonly string[], search: string) {
  const safe = search.replace(/[%,()]/g, " ").trim();
  if (!safe || cols.length === 0) return null;
  return cols.map((c) => `${c}.ilike.%${safe}%`).join(",");
}

/** Profile fields a superadmin may edit. */
export const EDITABLE_PROFILE_FIELDS = [
  "display_name",
  "username",
  "bio",
  "city",
  "sport",
  "account_type",
  "avatar_url",
  "cover_url",
  "graduating_class",
  "search_radius_mi",
] as const;

/**
 * The profile columns superadminUserDetail returns: what the user sheet in UsersTab shows (the name, the editable
 * fields, the suspension state). Named rather than `*`, so private columns (a birthday, a guardian's emergency
 * contact, anything added later) do not reach the superadmin's browser through this response.
 */
export const USER_DETAIL_PROFILE_COLUMNS = [
  "id",
  ...EDITABLE_PROFILE_FIELDS,
  "suspended_at",
  "suspended_reason",
] as const;

/**
 * A failed read is an error, not empty data: throws `words` for the browser and keeps the database error for
 * error-report-middleware (errorInsteadOf).
 */
export function throwIfFailed(error: unknown, words: string): void {
  if (error) throw errorInsteadOf(error, words);
}

/**
 * getUserById's answer for an id with no sign-in record (a profile whose auth user was deleted). GoTrue says 404
 * with code "user_not_found"; older versions send the 404 with no code and "User not found". Any other 404 (the
 * gateway's, say) is a failure.
 */
export function isAuthUserNotFound(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const { status, code, message } = error as {
    status?: unknown;
    code?: unknown;
    message?: unknown;
  };
  if (code === "user_not_found") return true;
  return status === 404 && code === undefined && message === "User not found";
}

export async function countRows(
  admin: any,
  table: string,
  apply?: (q: any) => any,
  words = "Couldn't load the counts.",
) {
  let q = admin.from(table).select("*", { count: "exact", head: true });
  if (apply) q = apply(q);
  const { count, error, status } = await q;
  // A failed count is not 0: the attention strip would read as nothing waiting.
  throwIfFailed(error, words);
  // A count that worked always has a number. postgrest-js reads no body for a HEAD, so a 404 (a missing table)
  // comes back with no error and no count; the report gets the table and status.
  if (typeof count !== "number") throwIfFailed({ table, status }, words);
  return count;
}

/**
 * How many rows of `table` hold each of `values` in `column`, one HEAD count each (countRows): a tally of every row
 * stops at PostgREST's max-rows (1000 by default). With `rest`, rows holding none of `values`, or no value, count under
 * that key. Values with no rows are left out, as a tally of the rows leaves them out. Any failed count throws `words`.
 */
export async function countByValue(
  admin: Parameters<typeof countRows>[0],
  table: string,
  column: string,
  values: readonly string[],
  opts: { rest?: string; words?: string } = {},
): Promise<Record<string, number>> {
  const keys = opts.rest ? [...values, opts.rest] : [...values];
  const counts = await Promise.all(
    keys.map((key, i) =>
      countRows(
        admin,
        table,
        i < values.length
          ? (q) => q.eq(column, key)
          : (q) => q.or(`${column}.is.null,${column}.not.in.(${values.join(",")})`),
        opts.words,
      ),
    ),
  );
  const out: Record<string, number> = {};
  keys.forEach((key, i) => {
    if (counts[i] > 0) out[key] = (out[key] ?? 0) + counts[i];
  });
  return out;
}
