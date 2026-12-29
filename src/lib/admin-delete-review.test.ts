import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * adminDeleteReview: the Delete button on /admin > Reviews. A failed read or delete is an error in fixed words (the
 * reporter keeps the database's failure), a review that is already gone says so, and only a delete that removed the
 * row is audited, with what was removed (findings F2, W9).
 */

// A server function is its handler for these tests: validate the input, then run it with the
// context the auth middleware would have given it.
vi.mock("@tanstack/react-start", () => ({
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
        return async (arg: { data?: unknown; context?: unknown } = {}) =>
          fn({ data: validate(arg.data), context: arg.context });
      },
    };
    return b;
  },
}));
vi.mock("@tanstack/react-start/server", () => ({ getRequest: () => null }));
vi.mock("@/integrations/supabase/auth-middleware", () => ({ requireSupabaseAuth: {} }));

type Row = Record<string, unknown>;
type Result = { data: unknown; error: { message: string } | null };

const db = vi.hoisted(() => ({
  /** The review rows that exist. */
  reviews: [] as Record<string, unknown>[],
  /** Every operation the service-role client receives, in order. */
  ops: [] as { table: string; op: string; row?: Record<string, unknown> }[],
  readError: null as { message: string } | null,
  deleteError: null as { message: string } | null,
  /** Runs just before the delete: the review removed by someone else meanwhile. */
  beforeDelete: null as null | (() => void),
}));

/** Awaitable like a supabase-js query: resolves to `{ data, error }`. */
const settled = <T extends object>(q: T, result: () => Result) =>
  Object.assign(q, {
    then: (resolve: (r: Result) => unknown, reject?: (e: unknown) => unknown) =>
      Promise.resolve(result()).then(resolve, reject),
  });

vi.mock("@/integrations/supabase/client.server", () => ({
  supabaseAdmin: {
    from: (table: string) => {
      const filters: Row = {};
      const q: Row = {};
      q.eq = (col: string, value: unknown) => {
        filters[col] = value;
        return q;
      };
      const matching = () =>
        db.reviews.filter((r) => Object.entries(filters).every(([c, v]) => r[c] === v));
      q.select = (columns: string) => {
        db.ops.push({ table, op: "select" });
        q.maybeSingle = async (): Promise<Result> => {
          if (db.readError) return { data: null, error: db.readError };
          const [found] = matching();
          return {
            data: found ? Object.fromEntries(columns.split(", ").map((c) => [c, found[c]])) : null,
            error: null,
          };
        };
        return q;
      };
      q.delete = () => {
        db.ops.push({ table, op: "delete" });
        let returning = false;
        const d: Row = {};
        d.eq = (col: string, value: unknown) => {
          filters[col] = value;
          return d;
        };
        // As in PostgREST, the removed rows come back only when asked for with .select().
        d.select = () => {
          returning = true;
          return d;
        };
        return settled(d, () => {
          db.beforeDelete?.();
          if (db.deleteError) return { data: null, error: db.deleteError };
          const removed = matching();
          db.reviews = db.reviews.filter((r) => !removed.includes(r));
          return { data: returning ? removed.map((r) => ({ id: r.id })) : null, error: null };
        });
      };
      q.insert = (row: Row) => {
        db.ops.push({ table, op: "insert", row });
        return settled({}, () => ({ data: null, error: null }));
      };
      return q;
    },
  },
}));

import { adminDeleteReview } from "@/lib/admin.functions";
import { failureBehind } from "@/lib/error-report";
import { auditActionLabel } from "@/lib/audit-actions";

type Context = { supabase: { rpc: (...args: unknown[]) => Promise<unknown> }; userId: string };
const del = adminDeleteReview as unknown as (arg: {
  data: { id: string };
  context: Context;
}) => Promise<unknown>;

const ACTOR = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const REVIEW = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const review = () => ({
  id: REVIEW,
  reviewer_id: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
  reviewee_name: "Coach Al",
  rating: 1,
  title: "Rude",
  body: "Some text",
  flagged: true,
  created_at: "2026-12-01T10:00:00Z",
});

/** An admin's context: has_role(caller, 'admin') answers true. */
const admin = (): Context => ({
  supabase: { rpc: vi.fn(async (..._args: unknown[]) => ({ data: true, error: null })) },
  userId: ACTOR,
});
const run = () => del({ data: { id: REVIEW }, context: admin() });
const auditRows = () =>
  db.ops.filter((o) => o.table === "admin_audit_log").map((o) => o.row as Row);
const deletes = () => db.ops.filter((o) => o.table === "reviews" && o.op === "delete");

beforeEach(() => {
  db.reviews = [review()];
  db.ops = [];
  db.readError = null;
  db.deleteError = null;
  db.beforeDelete = null;
});

describe("adminDeleteReview", () => {
  it("deletes the review, then records who removed what", async () => {
    await expect(run()).resolves.toEqual({ ok: true });
    expect(db.reviews).toEqual([]);
    expect(auditRows()).toEqual([
      {
        actor_id: ACTOR,
        action: "review.delete",
        target_type: "review",
        target_id: REVIEW,
        reason: null,
        before: {
          reviewerId: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
          revieweeName: "Coach Al",
          rating: 1,
          title: "Rude",
          flagged: true,
          createdAt: "2026-12-01T10:00:00Z",
        },
        after: null,
        metadata: { source: "admin_panel" },
      },
    ]);
    // The audit row follows the change it records, and reads as words in the audit log.
    expect(db.ops.map((o) => `${o.table}.${o.op}`)).toEqual([
      "reviews.select",
      "reviews.delete",
      "admin_audit_log.insert",
    ]);
    expect(auditActionLabel("review.delete")).toBe("Review deleted");
  });

  it("stops on a failed read with fixed words, deleting and auditing nothing", async () => {
    db.readError = { message: 'relation "reviews" does not exist' };
    const thrown = await run().catch((e: unknown) => e);
    expect((thrown as Error).message).toBe("Couldn't delete this review.");
    expect(failureBehind(thrown)).toEqual(db.readError);
    expect(deletes()).toEqual([]);
    expect(auditRows()).toEqual([]);
  });

  it("says a review that is already gone was removed, deleting and auditing nothing", async () => {
    db.reviews = [];
    await expect(run()).rejects.toThrow(/^This review was already removed\.$/);
    expect(deletes()).toEqual([]);
    expect(auditRows()).toEqual([]);
  });

  it("is an error in fixed words when the delete fails, never a success, and audits nothing", async () => {
    db.deleteError = { message: "canceling statement due to statement timeout" };
    const thrown = await run().catch((e: unknown) => e);
    expect((thrown as Error).message).toBe("Couldn't delete this review.");
    expect(failureBehind(thrown)).toEqual(db.deleteError);
    expect(db.reviews).toHaveLength(1);
    expect(auditRows()).toEqual([]);
  });

  it("refuses a delete that removed no row (gone meanwhile), and audits nothing", async () => {
    db.beforeDelete = () => {
      db.reviews = [];
    };
    await expect(run()).rejects.toThrow(/^This review was already removed\.$/);
    expect(auditRows()).toEqual([]);
  });

  it("refuses a caller who is not an admin before reading anything", async () => {
    const notAdmin: Context = {
      supabase: { rpc: vi.fn(async () => ({ data: false, error: null })) },
      userId: ACTOR,
    };
    await expect(del({ data: { id: REVIEW }, context: notAdmin })).rejects.toThrow("Forbidden");
    expect(db.ops).toEqual([]);
    expect(db.reviews).toHaveLength(1);
  });
});
