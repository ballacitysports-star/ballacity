/**
 * superadminBroadcast (Ops tab, "Send announcement"). It read its recipients in one read with no range and no count,
 * which PostgREST cuts at its max-rows (1000 by default): past that, everyone else in the audience got nothing while
 * the toast and the audit said it went to 1000. And a chunk that failed partway threw the database's text, with nothing
 * audited, although the chunks before it had gone out.
 *
 * Now the recipients are read page by page in id order, each page counting the rows still to come, and a list that
 * does not add up to the first count is refused before anything is sent. A failed chunk audits how many were sent and
 * throws words that give that number. These run the real server function against a small in-memory database.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

type Row = Record<string, unknown>;
type Failure = Record<string, unknown>;

const h = vi.hoisted(() => ({
  profiles: [] as Row[],
  /** Each recipient page read: its filters and range. */
  pages: [] as string[],
  /** A page read's answer in place of the database's, by its index (0 is the first page). */
  pageAnswer: {} as Record<number, (real: Row) => Row>,
  /** The chunks inserted into notifications. */
  chunks: [] as Row[][],
  /** The chunk insert (by index) that fails, with this error. */
  failChunk: null as null | { at: number; error: Failure },
  audits: [] as Row[],
}));

/** PostgREST's max-rows: the most rows one GET answers. */
const MAX_ROWS = 1000;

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
        return (arg: { data: unknown; context: unknown }) =>
          fn({ data: validate(arg.data), context: arg.context });
      },
    };
    return b;
  },
}));
vi.mock("@/integrations/supabase/auth-middleware", () => ({ requireSupabaseAuth: {} }));
vi.mock("@/lib/reels-pipeline.server", () => ({ MAX_ATTEMPTS: 3, STUCK_AFTER_MS: 600_000 }));

vi.mock("@/integrations/supabase/client.server", () => {
  const profiles = () => {
    const filters: Array<(r: Row) => boolean> = [];
    const asked: string[] = [];
    let counted = false;
    let range: [number, number] = [0, Infinity];
    const answer = () => {
      const page = h.pages.length;
      h.pages.push(asked.join(" "));
      const rows = h.profiles
        .filter((r) => filters.every((f) => f(r)))
        .sort((a, b) => String(a.id).localeCompare(String(b.id)));
      const real: Row = {
        data: rows
          .slice(range[0], Math.min(range[1] + 1, range[0] + MAX_ROWS))
          .map((r) => ({ id: r.id })),
        count: counted ? rows.length : null,
        error: null,
        status: 200,
      };
      return h.pageAnswer[page]?.(real) ?? real;
    };
    const q = {
      select(_cols: string, opts?: { count?: string }) {
        counted = opts?.count === "exact";
        return q;
      },
      is(c: string, v: unknown) {
        asked.push(`is:${c}`);
        filters.push((r) => (r[c] ?? null) === v);
        return q;
      },
      eq(c: string, v: unknown) {
        asked.push(`eq:${c}=${String(v)}`);
        filters.push((r) => r[c] === v);
        return q;
      },
      gt(c: string, v: unknown) {
        asked.push(`gt:${c}`);
        filters.push((r) => String(r[c]) > String(v));
        return q;
      },
      order(c: string, o: { ascending: boolean }) {
        asked.push(`order:${c}:${o.ascending ? "asc" : "desc"}`);
        return q;
      },
      range(from: number, to: number) {
        asked.push(`range:${from}-${to}`);
        range = [from, to];
        return q;
      },
      then(resolve: (v: unknown) => unknown) {
        return resolve(answer());
      },
    };
    return q;
  };
  return {
    supabaseAdmin: {
      from(table: string) {
        if (table === "profiles") return profiles();
        if (table === "notifications") {
          return {
            async insert(chunk: Row[]) {
              const at = h.chunks.length;
              if (h.failChunk?.at === at) return { error: h.failChunk.error };
              h.chunks.push(chunk);
              return { error: null };
            },
          };
        }
        if (table === "admin_audit_log") {
          return {
            async insert(row: Row) {
              h.audits.push(row);
              return { error: null };
            },
          };
        }
        throw new Error(`unexpected table ${table}`);
      },
    },
  };
});

import { failureBehind } from "./error-report";
import { superadminBroadcast } from "./superadmin.functions";
import { broadcastFailedPartwayText } from "./announcement-broadcast";

const ACTOR = "22222222-2222-4222-8222-222222222222";
const context = {
  userId: ACTOR,
  supabase: { rpc: async () => ({ data: true, error: null }) },
};
type Run<T> = (arg: { data: unknown; context: unknown }) => Promise<T>;
const broadcast = (data: Record<string, unknown> = {}) =>
  (superadminBroadcast as unknown as Run<{ ok: boolean; sent: number }>)({
    data: { title: "Gym closed Monday", audience: "all", reason: "ops", ...data },
    context,
  });

const idOf = (i: number) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
/** `n` active accounts of `type`, ids from `start`. */
const accounts = (n: number, type = "player", start = 0): Row[] =>
  Array.from({ length: n }, (_, i) => ({
    id: idOf(start + i),
    account_type: type,
    suspended_at: null,
  }));

async function rejectionOf(run: Promise<unknown>): Promise<Error> {
  try {
    await run;
  } catch (e) {
    return e as Error;
  }
  throw new Error("expected a rejection");
}

const sentTo = () => h.chunks.flat().map((r) => r.user_id);

beforeEach(() => {
  h.profiles = [];
  h.pages = [];
  h.pageAnswer = {};
  h.chunks = [];
  h.failChunk = null;
  h.audits = [];
});

describe("superadminBroadcast recipients", () => {
  it("reaches every account past PostgREST's 1000-row cap, each once, in 500-row chunks", async () => {
    h.profiles = [
      ...accounts(2400),
      // Suspended: left out.
      { id: idOf(9000), account_type: "player", suspended_at: "2026-12-01T00:00:00Z" },
    ];
    await expect(broadcast()).resolves.toEqual({ ok: true, sent: 2400 });
    const ids = sentTo();
    expect(ids).toHaveLength(2400);
    expect(new Set(ids).size).toBe(2400);
    expect(ids).not.toContain(idOf(9000));
    expect(h.chunks.map((c) => c.length)).toEqual([500, 500, 500, 500, 400]);
    expect(h.chunks[0][0]).toMatchObject({ type: "announcement", title: "Gym closed Monday" });
    // Three pages in id order, each after the last id read.
    expect(h.pages).toEqual([
      "is:suspended_at order:id:asc range:0-999",
      "is:suspended_at gt:id order:id:asc range:0-999",
      "is:suspended_at gt:id order:id:asc range:0-999",
    ]);
    expect(h.audits).toHaveLength(1);
    expect(h.audits[0]).toMatchObject({
      action: "ops.broadcast",
      target_id: "all",
      after: { title: "Gym closed Monday", recipients: 2400 },
    });
  });

  it("keeps to the chosen audience", async () => {
    h.profiles = [...accounts(1200, "team"), ...accounts(30, "player", 5000)];
    await expect(broadcast({ audience: "team" })).resolves.toEqual({ ok: true, sent: 1200 });
    expect(h.pages[0]).toBe("is:suspended_at eq:account_type=team order:id:asc range:0-999");
  });

  it("sends nothing, and audits 0, for an empty audience", async () => {
    await expect(broadcast()).resolves.toEqual({ ok: true, sent: 0 });
    expect(h.chunks).toEqual([]);
    expect(h.pages).toHaveLength(1);
    expect(h.audits[0]).toMatchObject({ after: { recipients: 0 } });
  });

  it.each([
    [
      "a later page counts more rows still to come (the audience grew)",
      1,
      (real: Row) => ({ ...real, count: (real.count as number) + 1 }),
    ],
    [
      "a later page counts fewer rows still to come (the audience shrank)",
      1,
      (real: Row) => ({ ...real, count: (real.count as number) - 1 }),
    ],
    [
      "a page comes back empty while rows are still to come",
      1,
      (real: Row) => ({ ...real, data: [] }),
    ],
    ["a page answers more rows than its count", 0, (real: Row) => ({ ...real, count: 999 })],
  ])("refuses, sending nothing, when %s", async (_label, page, answer) => {
    h.profiles = accounts(1500);
    h.pageAnswer[page] = answer;
    const err = await rejectionOf(broadcast());
    expect(err.message).toBe("Couldn't send the announcement.");
    expect(failureBehind(err)).toMatchObject({ table: "profiles" });
    expect(h.chunks).toEqual([]);
    expect(h.audits).toEqual([]);
  });

  it("refuses, sending nothing, when a page comes back with no count", async () => {
    h.profiles = accounts(1500);
    h.pageAnswer[1] = (real) => ({ ...real, count: null });
    const err = await rejectionOf(broadcast());
    expect(err.message).toBe("Couldn't send the announcement.");
    expect(failureBehind(err)).toEqual({ table: "profiles", status: 200 });
    expect(h.chunks).toEqual([]);
  });

  it("refuses, sending nothing, when a page read fails, with no database text", async () => {
    h.profiles = accounts(1500);
    const failure = { message: "canceling statement due to statement timeout", code: "57014" };
    h.pageAnswer[1] = () => ({ data: null, count: null, error: failure, status: 500 });
    const err = await rejectionOf(broadcast());
    expect(err.message).toBe("Couldn't send the announcement.");
    expect(failureBehind(err)).toBe(failure);
    expect(h.chunks).toEqual([]);
    expect(h.audits).toEqual([]);
  });
});

describe("superadminBroadcast chunk failure", () => {
  it("audits how many were sent and says so when a later chunk fails", async () => {
    h.profiles = accounts(2400);
    const failure = { message: "connection reset", code: "08006" };
    h.failChunk = { at: 2, error: failure };
    const err = await rejectionOf(broadcast());
    expect(err.message).toBe("Sent to 1,000 of 2,400 accounts, then sending failed.");
    expect(err.message).not.toContain("connection reset");
    expect(failureBehind(err)).toBe(failure);
    // The Ops tab shows these words as they are.
    expect(broadcastFailedPartwayText(err.message)).toBe(err.message);
    expect(sentTo()).toHaveLength(1000);
    expect(h.audits).toHaveLength(1);
    expect(h.audits[0]).toMatchObject({
      action: "ops.broadcast",
      target_id: "all",
      reason: "ops",
      after: { title: "Gym closed Monday", recipients: 2400, sent: 1000, failed: true },
    });
  });

  it("audits 0 sent and says it couldn't send when the first chunk fails", async () => {
    h.profiles = accounts(700);
    const failure = { message: "permission denied for table notifications", code: "42501" };
    h.failChunk = { at: 0, error: failure };
    const err = await rejectionOf(broadcast());
    expect(err.message).toBe("Couldn't send the announcement.");
    expect(failureBehind(err)).toBe(failure);
    expect(h.chunks).toEqual([]);
    expect(h.audits[0]).toMatchObject({ after: { recipients: 700, sent: 0, failed: true } });
  });
});
