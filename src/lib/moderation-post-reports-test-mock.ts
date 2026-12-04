/**
 * Test helper for moderation.functions.post-reports.test.ts (not a test file itself): a service-role client stand-in
 * that records every query's calls (`h.calls`) and answers each table from a list (`h.answers`, in order, the last one
 * repeating), and the moderator check and audit log as spies. The test file mocks @/integrations/supabase/client.server,
 * @/lib/moderation.server and @/lib/audit-log.server with these, and @tanstack/react-start with the server-function
 * stand-in in moderation-restore-test-db.ts.
 */
import { vi } from "vitest";

export type Result = {
  data: unknown;
  error: { code?: string; message?: string } | null;
  count?: number | null;
};
export type Call = { table: string; ops: [string, ...unknown[]][] };

export const h = {
  calls: [] as Call[],
  /** Answers per table, in order; the last one repeats. */
  answers: {} as Record<string, Result[]>,
  assertModerator: vi.fn(async (..._args: unknown[]) => undefined),
  /** logAdminAction: written, as the real one answers when its insert succeeds. */
  audit: vi.fn(async (..._args: unknown[]) => ({ logged: true })),
};

const answer = (table: string): Result => {
  const list = h.answers[table] ?? [];
  return (list.length > 1 ? list.shift() : list[0]) ?? { data: [], error: null };
};
export const supabaseAdmin = {
  from(table: string) {
    const call: Call = { table, ops: [] };
    h.calls.push(call);
    const q: Record<string, unknown> = {};
    for (const m of [
      "select",
      "eq",
      "neq",
      "gt",
      "is",
      "in",
      "like",
      "order",
      "limit",
      "update",
      "insert",
    ]) {
      q[m] = (...args: unknown[]) => {
        call.ops.push([m, ...args]);
        return q;
      };
    }
    q.maybeSingle = () => {
      call.ops.push(["maybeSingle"]);
      const r = answer(table);
      return Promise.resolve({
        ...r,
        data: Array.isArray(r.data) ? (r.data[0] ?? null) : r.data,
      });
    };
    // A read with { count: "exact" } is told how many rows it matched: all it got, unless the answer says more.
    const counted = (r: Result): Result => {
      const select = call.ops.find((o) => o[0] === "select");
      const wantsCount = (select?.[2] as { count?: string } | undefined)?.count === "exact";
      if (!wantsCount || "count" in r) return r;
      return { ...r, count: Array.isArray(r.data) ? r.data.length : r.data ? 1 : 0 };
    };
    q.then = (resolve: (r: Result) => unknown, reject?: (e: unknown) => unknown) =>
      Promise.resolve(counted(answer(table))).then(resolve, reject);
    return q;
  },
};
