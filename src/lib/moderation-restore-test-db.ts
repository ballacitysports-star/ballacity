/**
 * Test helper for the moderation Restore tests (not a test file itself): a small in-memory database that applies each
 * query's filters the way PostgREST does, returns only the columns a read names (so a read that leaves out a column the
 * code needs fails its test, as it would against the database), applies the hosted_games hide trigger
 * (sync_listing_hidden), and keeps the audit log as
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
type Filter = [kind: "eq" | "neq" | "is" | "in" | "gt", column: string, value: unknown];
type Write = { table: string; set: Row; filters: Filter[] };

export const h = (() => {
  const state = {
    db: {} as Record<string, Record<string, unknown>[]>,
    writes: [] as { table: string; set: Record<string, unknown>; filters: unknown[] }[],
    /** Runs just before a write: what someone else does between Restore's read and its write. */
    beforeWrite: null as null | ((table: string) => void),
    failWrite: null as null | ((table: string) => boolean),
    failRead: null as null | ((table: string) => boolean),
    /** An insert into the table fails: it writes nothing and answers an error. */
    failInsert: null as null | ((table: string) => boolean),
    /** Runs just before a read: one that throws makes the read throw (a lost connection); failRead answers an error. */
    beforeRead: null as null | ((table: string) => void),
    /** PostgREST's max-rows: a read sends at most this many rows (its exact count still says how many matched). */
    maxRows: null as null | number,
    /** logAdminAction's insert fails: it writes nothing and answers logged false, as the real one does. */
    auditFails: false,
    /** Every read, with its table and filters: what the tests check paging by. */
    reads: [] as { table: string; filters: unknown[] }[],
  };
  return {
    ...state,
    // The audit log, as logAdminAction writes it: the actions read their own entries back. Ids sort in the order the
    // entries were written, as a list is paged by id.
    audit: async (_admin: unknown, actorId: string, entry: Record<string, unknown>) => {
      if (h.auditFails) return { logged: false };
      const log = (h.db.admin_audit_log ??= []);
      log.push({
        id: `audit-${String(log.length + 1).padStart(6, "0")}`,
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
/**
 * The columns a select names ("id, hidden_at"), or null for every column ("*", or none named). Only plain column names
 * are supported: anything else (an embedded resource, an alias, a cast) throws, so a test never passes on a read the
 * stand-in cannot answer like PostgREST.
 */
const columnsOf = (columns: string | undefined): string[] | null => {
  const list = (columns ?? "*").split(",").map((c) => c.trim());
  if (list.length === 1 && list[0] === "*") return null;
  for (const c of list) {
    if (!/^[a-z_][a-z0-9_]*$/.test(c)) throw new Error(`test db: unsupported select column "${c}"`);
  }
  return list;
};
/** A row as a read that names `columns` returns it: those columns only (a column the row has no value for is left out). */
const project = (row: Row, columns: string[] | null): Row =>
  columns ? Object.fromEntries(columns.filter((c) => c in row).map((c) => [c, row[c]])) : row;
const matches = (row: Row, filters: Filter[]) =>
  filters.every(([kind, col, val]) => {
    const v = value(row, col);
    if (kind === "eq") return v !== null && same(v, val);
    if (kind === "neq") return v !== null && !same(v, val);
    if (kind === "is") return v === val;
    if (kind === "gt") return v !== null && String(v) > String(val);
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
    let counted = false;
    let columns: string[] | null = null;
    let orderBy: { column: string; ascending: boolean } | null = null;
    let limit: number | null = null;
    const filters: Filter[] = [];
    const run = async (single: boolean) => {
      const rows = (h.db[table] ??= []);
      if (op === "insert") {
        if (h.failInsert?.(table)) return { data: null, error: { message: "insert failed" } };
        rows.push({ ...set });
        return { data: null, error: null };
      }
      if (op === "select") {
        h.reads.push({ table, filters: [...filters] });
        h.beforeRead?.(table);
        if (h.failRead?.(table)) return { data: null, error: { message: "read failed" } };
        let found = rows.filter((r) => matches(r, filters)).map((r) => structuredClone(r));
        const count = found.length;
        if (orderBy) {
          const { column, ascending } = orderBy;
          const sign = ascending ? 1 : -1;
          // Stable: rows that tie keep the order they were written in.
          found.sort((a, b) => {
            const [x, y] = [String(a[column]), String(b[column])];
            return x < y ? -sign : x > y ? sign : 0;
          });
        }
        const cap = Math.min(limit ?? Infinity, h.maxRows ?? Infinity);
        if (!single) found = found.slice(0, cap);
        found = found.map((r) => project(r, columns));
        return {
          data: single ? (found[0] ?? null) : found,
          error: null,
          ...(counted ? { count } : {}),
        };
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
      select(names?: string, options?: { count?: string }) {
        if (op === "update") returning = true;
        else columns = columnsOf(names);
        if (options?.count === "exact") counted = true;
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
      gt(col: string, val: unknown) {
        filters.push(["gt", col, val]);
        return q;
      },
      order(column: string, options?: { ascending?: boolean }) {
        orderBy = { column, ascending: options?.ascending !== false };
        return q;
      },
      limit(n: number) {
        limit = n;
        return q;
      },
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

let seeded = 0;
/**
 * An audit entry of a report's own action as applyModerationAction writes it now, with what it wrote in `after`:
 * Restore undoes only a change such an entry records (owner decision 2026-11-29). A report seeded with only its notes
 * and reviewed_at is an older action, whose change Restore keeps for a superadmin. Seeded ids sort before the ones the
 * actions write, as entries written earlier do.
 */
export const entry = (
  action: string,
  wrote: Row,
  {
    reportId = ME,
    when = T_MINE,
    targetType = "user",
    targetId = "author",
    reportedUserId = "author",
  }: {
    reportId?: string;
    when?: string;
    targetType?: string;
    targetId?: string | null;
    reportedUserId?: string;
  } = {},
): Row => ({
  id: `audit-000000-${String(++seeded).padStart(4, "0")}`,
  actor_id: "mod-1",
  action,
  target_type: targetType,
  target_id: targetId,
  before: { reportId, reportReason: "harassment" },
  after: { reportedUserId, ...wrote },
  metadata: null,
  created_at: when,
});
const NOUN: Record<string, string> = { game: "Game", reel: "Reel", post: "Post" };
/** A report's own Remove content on a game, reel or post, recording the hide it wrote. */
export const hidEntry = (
  target: string,
  targetId: string,
  { hiddenAt = T_MINE, reportId = ME, reportedUserId = "author" } = {},
): Row =>
  entry(
    "content.remove",
    { summary: `${NOUN[target]} hidden`, hiddenAt },
    { reportId, when: hiddenAt, targetType: target, targetId, reportedUserId },
  );
/** A report's own Suspend or Ban on an account nobody had restricted, recording what it wrote. */
export const restrictEntry = (
  action: "user.suspend" | "user.ban" = "user.ban",
  { at: when = T_MINE, reportId = ME, reportedUserId = "author", previousState = "active" } = {},
): Row =>
  entry(
    action,
    {
      summary: action === "user.ban" ? "Account banned" : "Account suspended",
      suspendedAt: when,
      moderationState: action === "user.ban" ? "banned" : "suspended",
      previousState,
      fresh: true,
      actedAt: when,
    },
    { reportId, when, targetId: reportedUserId, reportedUserId },
  );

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
  h.failInsert = null;
  h.beforeRead = null;
  h.maxRows = null;
  h.auditFails = false;
  h.reads = [];
  seeded = 0;
}
