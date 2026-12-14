import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { errorInsteadOf } from "@/lib/error-report";

/**
 * Audit log reads run through the caller's own Supabase session, so RLS
 * ("moderators and superadmins only") is the enforcement point. The explicit
 * role check below produces a clean error instead of an empty list.
 */
async function assertAuditReader(ctx: { supabase: any; userId: string }) {
  const { data, error } = await ctx.supabase.rpc("is_moderator", { _user_id: ctx.userId });
  if (error) throw new Error(error.message);
  if (data !== true) throw new Error("Admin access required");
}

async function assertAuditExporter(ctx: { supabase: any; userId: string }) {
  const [admin, superadmin] = await Promise.all([
    ctx.supabase.rpc("has_role", { _user_id: ctx.userId, _role: "admin" }),
    ctx.supabase.rpc("has_role", { _user_id: ctx.userId, _role: "superadmin" }),
  ]);
  // A failed read throws, even when the other read said yes. Only an explicit true grants.
  if (admin.error) throw new Error(admin.error.message);
  if (superadmin.error) throw new Error(superadmin.error.message);
  if (admin.data !== true && superadmin.data !== true)
    throw new Error("Admin access required to export audit history");
}

/** Thrown in place of a failed read: the browser never gets the database's text. */
const LIST_READ_FAILED = "Couldn't load the audit log. Please try again.";
const FACETS_READ_FAILED = "Couldn't load the audit log filters. Please try again.";

export type AuditLogEntry = {
  id: string;
  createdAt: string;
  actorId: string | null;
  actorName: string;
  action: string;
  targetType: string;
  targetId: string | null;
  reason: string | null;
  summary: string | null;
  before: unknown;
  after: unknown;
  metadata: unknown;
};

const filterSchema = z.object({
  search: z.string().trim().max(200).optional(),
  actions: z.array(z.string().max(80)).max(40).optional(),
  targetType: z.string().max(60).optional(),
  actorId: z.string().uuid().optional(),
  /** Inclusive calendar day bounds, YYYY-MM-DD. */
  from: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional(),
  to: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional(),
  limit: z.number().int().min(1).max(200).optional(),
  offset: z.number().int().min(0).optional(),
});

export type AuditLogFilters = z.infer<typeof filterSchema>;

const SELECT =
  "id, created_at, actor_id, action, target_type, target_id, reason, before, after, metadata";

function escapeOr(term: string) {
  return term.replace(/[%,()]/g, " ").trim();
}

function applyFilters(query: any, f: AuditLogFilters) {
  let q = query;
  if (f.actions?.length) q = q.in("action", f.actions);
  if (f.targetType) q = q.eq("target_type", f.targetType);
  if (f.actorId) q = q.eq("actor_id", f.actorId);
  if (f.from) q = q.gte("created_at", `${f.from}T00:00:00.000Z`);
  if (f.to) q = q.lte("created_at", `${f.to}T23:59:59.999Z`);
  const search = escapeOr(f.search ?? "");
  if (search) {
    q = q.or(
      [
        `action.ilike.%${search}%`,
        `target_type.ilike.%${search}%`,
        `target_id.ilike.%${search}%`,
        `reason.ilike.%${search}%`,
      ].join(","),
    );
  }
  return q;
}

/** Given `failure`, a failed read throws those words rather than name every actor "Unknown admin". */
async function actorNames(supabase: any, rows: any[], failure?: string) {
  const ids = Array.from(new Set(rows.map((r) => r.actor_id).filter(Boolean))) as string[];
  if (!ids.length) return new Map<string, string>();
  const { data, error, status } = await supabase
    .from("profiles")
    .select("id, display_name")
    .in("id", ids);
  if (failure && (error || !Array.isArray(data)))
    throw errorInsteadOf(error ?? { status }, failure);
  return new Map<string, string>(
    (data ?? []).map((p: any) => [String(p.id), String(p.display_name ?? "Unknown admin")]),
  );
}

function toEntry(r: any, names: Map<string, string>): AuditLogEntry {
  return {
    id: r.id,
    createdAt: r.created_at,
    actorId: r.actor_id,
    actorName: r.actor_id ? (names.get(r.actor_id) ?? "Unknown admin") : "System",
    action: r.action,
    targetType: r.target_type,
    targetId: r.target_id,
    reason: r.reason,
    summary: (r.after as any)?.summary ?? null,
    before: r.before,
    after: r.after,
    metadata: r.metadata ?? {},
  };
}

/** Filtered, paginated audit history (moderators, admins, superadmins). */
export const listAuditLogs = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: unknown) => filterSchema.parse(d ?? {}))
  .handler(async ({ context, data }) => {
    await assertAuditReader(context);
    const limit = data.limit ?? 50;
    const offset = data.offset ?? 0;
    const base = context.supabase
      .from("admin_audit_log")
      .select(SELECT, { count: "exact" })
      .order("created_at", { ascending: false })
      .range(offset, offset + limit - 1);
    const { data: rows, count, error, status } = await applyFilters(base, data);
    // A read can fail with no error and no rows or count (a 404 answers 204): that is not an empty log or a total of 0.
    if (error || !Array.isArray(rows) || typeof count !== "number") {
      throw errorInsteadOf(error ?? { status }, LIST_READ_FAILED);
    }
    const names = await actorNames(context.supabase, rows, LIST_READ_FAILED);
    return {
      // any, as before: the return type check cannot type the database JSON in before, after and metadata.
      entries: rows.map((r) => toEntry(r, names)) as any[],
      total: count,
      limit,
      offset,
    };
  });

/** Distinct actions, target types and admins present in the log, for filters. */
export const auditLogFacets = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    await assertAuditReader(context);
    const { data, error, status } = await context.supabase.rpc("admin_audit_log_facets");
    // No rows with no error is a failed read too (the function returns a table), not a log with nothing to filter by.
    if (error || !Array.isArray(data))
      throw errorInsteadOf(error ?? { status }, FACETS_READ_FAILED);
    const rows = data as { kind: string; value: string; label: string; uses: number }[];
    const pick = (kind: string) =>
      rows
        .filter((r) => r.kind === kind)
        .map((r) => ({ value: r.value, label: r.label, uses: Number(r.uses) }))
        .sort((a, b) => b.uses - a.uses || a.label.localeCompare(b.label));
    return { actions: pick("action"), targetTypes: pick("target_type"), actors: pick("actor") };
  });

function csvCell(v: unknown) {
  const s =
    v === null || v === undefined ? "" : typeof v === "object" ? JSON.stringify(v) : String(v);
  return `"${s.replace(/"/g, '""')}"`;
}

/** CSV export of the current filter selection (admins and superadmins only). */
export const exportAuditLogs = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: unknown) => filterSchema.omit({ limit: true, offset: true }).parse(d ?? {}))
  .handler(async ({ context, data }) => {
    await assertAuditReader(context);
    await assertAuditExporter(context);
    const base = context.supabase
      .from("admin_audit_log")
      .select(SELECT)
      .order("created_at", { ascending: false })
      .limit(5000);
    const { data: rows, error } = await applyFilters(base, data);
    if (error) throw new Error(error.message);
    const names = await actorNames(context.supabase, rows ?? []);
    const header = [
      "created_at",
      "admin",
      "admin_id",
      "action",
      "target_type",
      "target_id",
      "reason",
      "before",
      "after",
      "metadata",
    ];
    const lines = [header.join(",")];
    for (const r of rows ?? []) {
      const e = toEntry(r, names);
      lines.push(
        [
          e.createdAt,
          e.actorName,
          e.actorId,
          e.action,
          e.targetType,
          e.targetId,
          e.reason,
          e.before,
          e.after,
          e.metadata,
        ]
          .map(csvCell)
          .join(","),
      );
    }

    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { logAdminAction } = await import("@/lib/audit-log.server");
    await logAdminAction(supabaseAdmin as never, context.userId, {
      action: "security.audit_export",
      targetType: "audit_log",
      metadata: { rows: rows?.length ?? 0, filters: data },
    });

    return { csv: lines.join("\n"), rows: rows?.length ?? 0 };
  });
