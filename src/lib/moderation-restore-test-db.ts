/**
 * Test helper for the moderation Restore tests (not a test file itself): a small in-memory database that applies each
 * query's filters the way PostgREST does (and the hosted_games hide trigger, sync_listing_hidden), the audit log as
 * logAdminAction writes it, a server-function stand-in, and the rows and moments the tests use. The test files mock
 * @/integrations/supabase/client.server, @/lib/audit-log.server and @tanstack/react-start with these.
 */
import { vi } from "vitest";

// A server function is its handler for these tests: validate the input, then run it.
export const reactStart = {
  createServerFn: () => {
    let validate = (d: unknown) => d;
    const b = {
      middleware() {
        return b;
      },
      inputValidator(fn: (d: unknown) => unknown) {
        validate = fn;
        return b;
      },
      handler(fn: (ctx: { data: unknown; context: unknown }) => unknown) {
        return async (arg?: { data?: unknown }) =>
          fn({ data: validate(arg?.data), context: { userId: "mod-1", supabase: {} } });
      },
    };
    return b;
  },
};

export type Row = Record<string, unknown>;
type Filter = [kind: "eq" | "neq" | "is" | "in", column: string, value: unknown];
type Write = { table: string; set: Row; filters: Filter[] };

export const h = (() => {
  const state = {
    db: {} as Record<string, Record<string, unknown>[]>,
    writes: [] as { table: string; set: Record<string, unknown>; filters: unknown[] }[],
    /** Runs just before a write: what someone else does between Restore's read and its write. */
    beforeWrite: null as null | ((table: string) => void),
    failWrite: null as null | ((table: string) => boolean),
    failRead: null as null | ((table: string) => boolean),
  };
  return {
    ...state,
    // The audit log, as logAdminAction writes it: the actions read their own entries back.
    audit: async (_admin: unknown, actorId: string, entry: Record<string, unknown>) => {
      (h.db.admin_audit_log ??= []).push({
        actor_id: actorId,
        action: entry.action,
        target_type: entry.targetType,
        target_id: entry.targetId ?? null,
        before: entry.before ?? null,
        after: entry.after ?? null,
        metadata: entry.metadata ?? null,
        created_at: new Date().toISOString(),
      });
      return { logged: true };
    },
  };
})();

/** A timestamptz as Postgres compares it: one instant, to the microsecond, whatever its spelling. */
const instant = (v: unknown): string | null => {
  if (typeof v !== "string") return null;
  const m =
    /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2})(?:\.(\d{1,6}))?(Z|[+-]\d{2}(?::?\d{2})?)$/.exec(v);
  if (!m) return null;
  const z = m[4];
  const zone = z === "Z" ? "Z" : z.length === 3 ? `${z}:00` : `${z.slice(0, 3)}:${z.slice(-2)}`;
  return `${Date.parse(`${m[1]}T${m[2]}${zone}`)}.${(m[3] ?? "").padEnd(6, "0")}`;
};
const same = (a: unknown, b: unknown) => {
  const x = instant(a);
  const y = instant(b);
  return x !== null && y !== null ? x === y : a === b;
};
/** A column, or a JSON path into one ("after->>reportedUserId"). */
const value = (row: Row, col: string) => {
  const [c, key] = col.split("->>");
  const v = key === undefined ? row[c] : (row[c] as Row | null)?.[key];
  return v ?? null;
};
const matches = (row: Row, filters: Filter[]) =>
  filters.every(([kind, col, val]) => {
    const v = value(row, col);
    if (kind === "eq") return v !== null && same(v, val);
    if (kind === "neq") return v !== null && !same(v, val);
    if (kind === "is") return v === val;
    return (val as unknown[]).some((x) => v !== null && same(v, x));
  });
/** sync_listing_hidden on hosted_games: a write of hidden_at is the moderators' hide; hidden_at combines both. */
const syncListingHidden = (before: Row, row: Row) => {
  const mod = (r: Row) => r.moderator_hidden_at ?? null;
  if (
    ((row.hidden_at ?? null) !== (before.hidden_at ?? null) || mod(row) !== mod(before)) &&
    mod(row) === mod(before)
  ) {
    row.moderator_hidden_at = row.hidden_at ?? null;
  }
  row.hidden_at = row.moderator_hidden_at ?? row.owner_hidden_at ?? null;
};

export const supabaseAdmin = {
  from(table: string) {
    let op: "select" | "update" | "insert" = "select";
    let set: Row = {};
    let returning = false;
    const filters: Filter[] = [];
    const run = async (single: boolean) => {
      const rows = (h.db[table] ??= []);
      if (op === "insert") {
        rows.push({ ...set });
        return { data: null, error: null };
      }
      if (op === "select") {
        if (h.failRead?.(table)) return { data: null, error: { message: "read failed" } };
        const found = rows.filter((r) => matches(r, filters)).map((r) => structuredClone(r));
        return { data: single ? (found[0] ?? null) : found, error: null };
      }
      h.beforeWrite?.(table);
      h.writes.push({ table, set, filters: [...filters] });
      if (h.failWrite?.(table)) return { data: null, error: { message: "write failed" } };
      const hit = rows.filter((r) => matches(r, filters));
      for (const r of hit) {
        const before = { ...r };
        Object.assign(r, set);
        if (table === "hosted_games") syncListingHidden(before, r);
      }
      return { data: returning ? hit.map((r) => ({ id: r.id })) : null, error: null };
    };
    const q = {
      select() {
        if (op === "update") returning = true;
        return q;
      },
      update(values: Row) {
        op = "update";
        set = values;
        return q;
      },
      insert(values: Row) {
        op = "insert";
        set = values;
        return q;
      },
      eq(col: string, val: unknown) {
        filters.push(["eq", col, val]);
        return q;
      },
      neq(col: string, val: unknown) {
        filters.push(["neq", col, val]);
        return q;
      },
      is(col: string, val: unknown) {
        filters.push(["is", col, val]);
        return q;
      },
      in(col: string, vals: unknown[]) {
        filters.push(["in", col, vals]);
        return q;
      },
      order: () => q,
      limit: () => q,
      maybeSingle: () => run(true),
      then(resolve: (r: unknown) => unknown, reject?: (e: unknown) => unknown) {
        return run(false).then(resolve, reject);
      },
    };
    return q;
  },
};

/** This report's action: the change's timestamp and the report's reviewed_at, as PostgREST returns them. */
export const T_MINE = "2026-11-27T11:00:00.123+00:00";
/** Later: a superadmin, another moderator or another report, or a later change to this report. */
export const T_LATER = "2026-11-27T12:30:00.456+00:00";
/** Earlier: what was in place before this report's action. */
export const T_EARLIER = "2026-11-26T09:00:00.789+00:00";
export const ME = "11111111-1111-4111-8111-111111111111";
export const OTHER = "22222222-2222-4222-8222-222222222222";
export const THIRD = "33333333-3333-4333-8333-333333333333";

export const report = (over: Row = {}): Row => ({
  id: ME,
  subject_type: "user",
  reason: "harassment",
  details: null,
  status: "resolved",
  created_at: "2026-11-27T10:00:00Z",
  reviewed_at: T_MINE,
  resolution_notes: null,
  reporter_id: "reporter",
  reported_id: "author",
  game_id: null,
  conversation_id: null,
  message_id: null,
  reel_id: null,
  post_id: null,
  post_body_md5: null,
  ...over,
});
/** A report about the same account or content, filed before anyone acted on it. */
export const fresh = (over: Row = {}): Row => report({ status: "new", reviewed_at: null, ...over });
/** Another report about the same account or content that a moderator acted on. */
export const other = (over: Row = {}): Row => report({ id: OTHER, reviewed_at: T_LATER, ...over });
export const author = (over: Row = {}): Row => ({
  id: "author",
  display_name: "Coach Al",
  suspended_at: null,
  suspended_reason: null,
  moderation_state: "active",
  ...over,
});
export const banned = (at: string, state = "banned") =>
  author({ suspended_at: at, suspended_reason: "Moderation action: ban", moderation_state: state });

export const row = (table: string, id: unknown) => h.db[table]?.find((r) => r.id === id);
export const profileNow = () => row("profiles", "author");
export const reportNow = (id = ME) => row("user_reports", id);
export const writesTo = (table: string) => h.writes.filter((w) => w.table === table);
export const audits = () => h.db.admin_audit_log ?? [];
/** Restore's own audit entry (on the report's subject; an account lift also gets one on the user). */
export const restoreAudit = () =>
  audits()
    .filter((a) => a.action === "user.restore" && a.metadata)
    .at(-1)!;

/** The clock every action reads `now` from. */
export const at = (time: string) => vi.setSystemTime(new Date(time));

/** A fresh database and clock for each test: everything empty, `now` at T_LATER, nothing failing. */
export function resetDb() {
  vi.useFakeTimers({ toFake: ["Date"] });
  at(T_LATER);
  h.db = {};
  h.writes = [];
  h.beforeWrite = null;
  h.failWrite = null;
  h.failRead = null;
}
