/* eslint-disable @typescript-eslint/no-explicit-any -- a hand-rolled in-memory Supabase stub */
import { describe, expect, it, vi } from "vitest";
import {
  MAX_ATTEMPTS,
  backoffMs,
  flushQueue,
  type FlushDeps,
  type Gate,
  type QueuedRow,
} from "./notification-flush.server";

const NOW = new Date("2026-10-28T12:00:00Z");
const ago = (ms: number) => new Date(NOW.getTime() - ms).toISOString();

type Row = QueuedRow & {
  status: string;
  deliver_after: string;
  last_error?: string | null;
  sent_at?: string | null;
};

type Refuse = (patch: Record<string, unknown>, matched: Row[]) => boolean | "throw";
/**
 * Picks a read, by the columns it selects, to answer { error } (true) or reject ("throw"), or to answer no error and no
 * rows with the given count ({ count }): what postgrest-js gives for a 404 with an empty body (null) or a Content-Range
 * total it cannot read (NaN).
 */
type RefuseRead = (columns: string) => boolean | "throw" | { count: number | null };

/**
 * Select/eq/lte/order/limit, update().eq()...select(), insert. Updates apply when awaited; one `refuse` picks answers
 * { error } (or rejects, for "throw") and changes nothing, unless `refuse` applies the patch itself (a claim the database
 * took whose answer was lost). `writes` lists every update tried, the claims included. A read with
 * { count: "exact", head: true } answers the count of every matching row and no rows; `refuseRead` changes a read's answer.
 */
function fakeAdmin(
  rows: Row[],
  refuse: Refuse = () => false,
  refuseRead: RefuseRead = () => false,
) {
  const log: any[] = [];
  const writes: Record<string, unknown>[] = [];
  const admin = {
    log,
    rows,
    writes,
    from(table: string) {
      if (table === "notification_delivery_log") {
        return { insert: async (r: any) => (log.push(r), { error: null }) };
      }
      // Filters are applied when the query runs, in one step, as a database
      // would: two overlapping updates cannot both match the same old value.
      const filters: ((r: any) => boolean)[] = [];
      let patch: Record<string, unknown> | null = null;
      let columns = "*";
      let head = false;
      let max = Infinity;
      const q: any = {
        select: (c?: string, o?: { count?: string; head?: boolean }) => {
          if (!patch) {
            columns = c ?? "*";
            head = o?.count === "exact" && o?.head === true;
          }
          return q;
        },
        update: (p: Record<string, unknown>) => ((patch = p), q),
        eq: (k: string, v: unknown) => (filters.push((r) => r[k] === v), q),
        lte: (k: string, v: string) => (filters.push((r) => String(r[k]) <= v), q),
        order: () => q,
        limit: (n: number) => ((max = n), q),
        then: (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) => {
          const all = rows.filter((r) => filters.every((f) => f(r)));
          const matched = all.slice(0, max);
          if (patch) {
            writes.push(patch);
            const refused = refuse(patch, matched);
            if (refused === "throw") return reject(new Error("fetch failed"));
            if (refused) {
              return resolve({ data: null, error: { message: "write failed" } });
            }
            for (const r of matched) Object.assign(r, patch);
            return resolve({ data: matched.map((r) => ({ id: r.id })), error: null });
          }
          const refusedRead = refuseRead(columns);
          if (refusedRead === "throw") return reject(new Error("fetch failed"));
          if (typeof refusedRead === "object") {
            return resolve({ data: null, count: refusedRead.count, error: null });
          }
          if (refusedRead) {
            return resolve({ data: null, count: null, error: { message: "read failed" } });
          }
          if (head) return resolve({ data: null, count: all.length, error: null });
          return resolve({ data: matched.map((r) => ({ ...r })), error: null });
        },
      };
      return q;
    },
  };
  return admin;
}

const row = (over: Partial<Row> = {}): Row => ({
  id: "n1",
  user_id: "kid",
  title: "Game tonight",
  body: "7pm",
  url: "/games/g1",
  attempts: 0,
  status: "queued",
  deliver_after: ago(60_000),
  ...over,
});

function deps(
  rows: Row[],
  over: Partial<FlushDeps> = {},
  refuse?: Refuse,
  refuseRead?: RefuseRead,
) {
  const admin = fakeAdmin(rows, refuse, refuseRead);
  const send = vi.fn(async () => ({ ok: true as const, recipients: 1 }));
  const gateFor = vi.fn(async (): Promise<Gate> => ({ action: "send" }));
  return {
    admin,
    send,
    gateFor,
    deps: { admin, now: NOW, configured: true, gateFor, send, ...over } as FlushDeps,
  };
}

describe("flushQueue", () => {
  it("sends a due row once and marks it sent", async () => {
    const rows = [row()];
    const d = deps(rows);
    const s = await flushQueue(d.deps);
    expect(d.send).toHaveBeenCalledTimes(1);
    expect(rows[0].status).toBe("sent");
    expect(rows[0].sent_at).toBe(NOW.toISOString());
    expect(s).toMatchObject({ processed: 1, sent: 1, failed: 0 });
    expect(d.admin.log[0]).toMatchObject({ user_id: "kid", status: "sent" });
  });

  it("ignores rows that are not yet due or already sent", async () => {
    const rows = [
      row({ id: "a", deliver_after: new Date(NOW.getTime() + 60_000).toISOString() }),
      row({ id: "b", status: "sent" }),
    ];
    const d = deps(rows);
    const s = await flushQueue(d.deps);
    expect(d.send).not.toHaveBeenCalled();
    expect(s.processed).toBe(0);
  });

  it("sends once when two flush calls overlap", async () => {
    const rows = [row()];
    const a = deps(rows);
    const b = deps(rows);
    const [sa, sb] = await Promise.all([flushQueue(a.deps), flushQueue(b.deps)]);
    expect(a.send.mock.calls.length + b.send.mock.calls.length).toBe(1);
    expect(sa.skipped + sb.skipped).toBe(1);
    expect(rows[0].status).toBe("sent");
  });

  it("cancels, and does not send, when the guardian has since switched notifications off", async () => {
    const rows = [row()];
    const d = deps(rows, {
      gateFor: async () => ({ action: "blocked", reason: "guardian_notifications_off" }),
    });
    const s = await flushQueue(d.deps);
    expect(d.send).not.toHaveBeenCalled();
    expect(rows[0]).toMatchObject({
      status: "cancelled",
      last_error: "guardian_notifications_off",
    });
    expect(s.cancelled).toBe(1);
  });

  it("waits, and gives back the attempt, while the quiet window is still on", async () => {
    const later = new Date(NOW.getTime() + 3 * 3600_000).toISOString();
    const rows = [row({ attempts: 2 })];
    const d = deps(rows, { gateFor: async () => ({ action: "queue", deliverAfter: later }) });
    const s = await flushQueue(d.deps);
    expect(d.send).not.toHaveBeenCalled();
    expect(rows[0]).toMatchObject({ status: "queued", attempts: 2, deliver_after: later });
    expect(s.rescheduled).toBe(1);
  });

  it("holds the row, never sends, when the settings lookup fails", async () => {
    const rows = [row()];
    const d = deps(rows, {
      gateFor: async () => {
        throw new Error("db down");
      },
    });
    const s = await flushQueue(d.deps);
    expect(d.send).not.toHaveBeenCalled();
    expect(rows[0]).toMatchObject({ status: "queued", last_error: "settings_lookup_failed" });
    expect(s.retrying).toBe(1);
  });

  it("retries a failed send later with a longer wait each time, then gives up", async () => {
    const rows = [row()];
    const d = deps(rows, { send: vi.fn(async () => ({ ok: false as const, error: "http_503" })) });
    await flushQueue(d.deps);
    expect(rows[0]).toMatchObject({ status: "queued", attempts: 1, last_error: "http_503" });
    expect(new Date(rows[0].deliver_after).getTime()).toBe(NOW.getTime() + backoffMs(1));
    expect(backoffMs(3)).toBe(backoffMs(1) * 4);

    rows[0].attempts = MAX_ATTEMPTS - 1;
    rows[0].deliver_after = ago(1000);
    const s = await flushQueue(d.deps);
    expect(rows[0].status).toBe("failed");
    expect(s.failed).toBe(1);
  });

  it("treats a thrown send as a failure, not a crash", async () => {
    const rows = [row(), row({ id: "n2", user_id: "kid2" })];
    const send = vi.fn(async (r: QueuedRow) => {
      if (r.id === "n1") throw new Error("network");
      return { ok: true as const, recipients: 1 };
    });
    const d = deps(rows, { send });
    const s = await flushQueue(d.deps);
    expect(s).toMatchObject({ retrying: 1, sent: 1 });
  });

  it("fails rows rather than retrying forever when push is not configured", async () => {
    const rows = [row()];
    const d = deps(rows, { configured: false });
    await flushQueue(d.deps);
    expect(d.send).not.toHaveBeenCalled();
    expect(rows[0]).toMatchObject({ status: "failed", last_error: "not_configured" });
  });

  it("records a push nobody received as skipped, not sent", async () => {
    const rows = [row()];
    const d = deps(rows, { send: vi.fn(async () => ({ ok: true as const, recipients: 0 })) });
    await flushQueue(d.deps);
    expect(rows[0]).toMatchObject({ status: "sent", last_error: "no_subscribers" });
    expect(d.admin.log[0]).toMatchObject({ status: "skipped", error: "no_subscribers" });
  });

  it("tries a failed 'sent' write once more, then counts the row unsettled and never sends it again", async () => {
    const rows = [row(), row({ id: "n2", user_id: "kid2" })];
    const d = deps(rows, {}, (p, m) => p.status === "sent" && m.some((r) => r.id === "n1"));
    const s = await flushQueue(d.deps);

    expect(d.send.mock.calls.map(([r]: any[]) => r.id)).toEqual(["n1", "n2"]);
    expect(d.admin.writes.filter((p) => p.status === "sent")).toHaveLength(3);
    expect(rows[0]).toMatchObject({ status: "queued", attempts: 1 });
    expect(rows[1]).toMatchObject({ status: "sent", attempts: 1 });
    expect(s).toMatchObject({ processed: 2, sent: 2, unsettled: 1, retrying: 0, failed: 0 });
    // The push went, so the log says so.
    expect(d.admin.log.map((l) => l.status)).toEqual(["sent", "sent"]);
  });

  it("a 'sent' write that goes through the second time leaves nothing unsettled", async () => {
    const rows = [row()];
    let refused = 0;
    const d = deps(rows, {}, (p) => p.status === "sent" && refused++ === 0);
    const s = await flushQueue(d.deps);
    expect(d.send).toHaveBeenCalledTimes(1);
    expect(rows[0]).toMatchObject({ status: "sent", sent_at: NOW.toISOString() });
    expect(s).toMatchObject({ sent: 1, unsettled: 0 });
  });

  it("reads every other status write too: a failed cancel, wait, retry or give-up is unsettled", async () => {
    const later = new Date(NOW.getTime() + 3 * 3600_000).toISOString();
    const rows = [
      row({ id: "a", user_id: "blocked" }),
      row({ id: "b", user_id: "quiet" }),
      row({ id: "c", user_id: "lookup" }),
      row({ id: "d", user_id: "last", attempts: MAX_ATTEMPTS - 1 }),
    ];
    const gateFor = vi.fn(async (userId: string): Promise<Gate> => {
      if (userId === "blocked") return { action: "blocked", reason: "guardian_notifications_off" };
      if (userId === "quiet") return { action: "queue", deliverAfter: later };
      if (userId === "lookup") throw new Error("db down");
      return { action: "send" };
    });
    const send = vi.fn(async () => ({ ok: false as const, error: "http_503" }));
    // Only the claims go through.
    const d = deps(rows, { gateFor, send }, (p) => Object.keys(p).join() !== "attempts");
    const s = await flushQueue(d.deps);

    expect(s).toMatchObject({
      processed: 4,
      cancelled: 1,
      rescheduled: 1,
      retrying: 1,
      failed: 1,
      sent: 0,
      unsettled: 4,
    });
    expect(rows.map((r) => r.status)).toEqual(["queued", "queued", "queued", "queued"]);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("a failed 'not configured' write is unsettled, and the row is never sent", async () => {
    const rows = [row()];
    const d = deps(rows, { configured: false }, (p) => p.status === "failed");
    const s = await flushQueue(d.deps);

    expect(d.send).not.toHaveBeenCalled();
    expect(rows[0]).toMatchObject({ status: "queued", attempts: 1 });
    expect(s).toMatchObject({ processed: 1, failed: 1, sent: 0, unsettled: 1 });
    expect(d.admin.log.map((l) => l.error)).toEqual(["not_configured"]);
  });

  it("a status write that throws is unsettled too, and the rows after it are still handled", async () => {
    const rows = [row(), row({ id: "n2", user_id: "kid2" }), row({ id: "n3", user_id: "kid3" })];
    const gateFor = vi.fn(async (userId: string): Promise<Gate> =>
      userId === "kid2"
        ? { action: "blocked", reason: "guardian_notifications_off" }
        : { action: "send" },
    );
    const d = deps(rows, { gateFor }, (p, m) =>
      p.status === "sent" && m.some((r) => r.id === "n1") ? "throw" : false,
    );
    const s = await flushQueue(d.deps);

    expect(d.send.mock.calls.map(([r]: any[]) => r.id)).toEqual(["n1", "n3"]);
    expect(rows.map((r) => r.status)).toEqual(["queued", "cancelled", "sent"]);
    expect(s).toMatchObject({ processed: 3, sent: 2, cancelled: 1, unsettled: 1 });
    expect(d.admin.log.map((l) => l.status)).toEqual(["sent", "skipped", "sent"]);
  });

  it("a run whose writes all go through has nothing unsettled", async () => {
    const s = await flushQueue(deps([row()]).deps);
    expect(s.unsettled).toBe(0);
  });

  it("reports rows more than an hour overdue", async () => {
    const rows = [row({ id: "late", deliver_after: ago(3 * 3600_000), attempts: 0 })];
    const d = deps(rows, {
      gateFor: async () => ({ action: "queue", deliverAfter: ago(2 * 3600_000) }),
    });
    const s = await flushQueue(d.deps);
    expect(s.overdue).toBe(1);
  });

  const isClaimOf = (id: string) => (p: Record<string, unknown>, m: Row[]) =>
    Object.keys(p).join() === "attempts" && m.some((r) => r.id === id);

  it("a claim that answers with an error (here not applied) is claimFailed, not skipped: not sent, nothing else written, taken again next run", async () => {
    const rows = [row(), row({ id: "n2", user_id: "kid2" })];
    const d = deps(rows, {}, isClaimOf("n1"));
    const s = await flushQueue(d.deps);

    expect(d.send.mock.calls.map(([r]: any[]) => r.id)).toEqual(["n2"]);
    expect(s).toMatchObject({ processed: 2, sent: 1, skipped: 0, claimFailed: 1, unsettled: 0 });
    expect(s.overdue).toBe(0);
    // Left exactly as it was (queued, due, attempts 0): the claim was the only write tried for it, and nothing was logged.
    expect(rows[0]).toEqual(row());
    expect(d.admin.writes).toEqual([
      { attempts: 1 },
      { attempts: 1 },
      expect.objectContaining({ status: "sent" }),
    ]);
    expect(d.admin.log.map((l) => l.user_id)).toEqual(["kid2"]);

    const next = deps(rows);
    const s2 = await flushQueue(next.deps);
    expect(next.send.mock.calls.map(([r]: any[]) => r.id)).toEqual(["n1"]);
    expect(rows[0]).toMatchObject({ status: "sent", attempts: 1 });
    expect(s2).toMatchObject({ processed: 1, sent: 1, skipped: 0, claimFailed: 0 });
  });

  it("a claim that throws is claimFailed: not sent, and the rows after it are still handled", async () => {
    const rows = [row(), row({ id: "n2", user_id: "kid2" })];
    const d = deps(rows, {}, (p, m) => (isClaimOf("n1")(p, m) ? "throw" : false));
    const s = await flushQueue(d.deps);

    expect(d.send.mock.calls.map(([r]: any[]) => r.id)).toEqual(["n2"]);
    expect(s).toMatchObject({ processed: 2, sent: 1, skipped: 0, claimFailed: 1, unsettled: 0 });
    expect(rows.map((r) => [r.status, r.attempts])).toEqual([
      ["queued", 0],
      ["sent", 1],
    ]);
    expect(d.admin.log.map((l) => l.user_id)).toEqual(["kid2"]);
  });

  // supabase-js returns a network failure (a reset after the database applied the update) as an error answer, and a
  // 502 or 504 can come after it was applied too; a throw is the other way an answer can be lost.
  it.each([
    ["answers with an error, as supabase-js returns a network failure", true],
    ["throws", "throw"],
  ] as const)(
    "a claim applied whose answer was lost (it %s): not sent, not given back, taken again next run",
    async (_how, answer) => {
      const rows = [row()];
      const d = deps(rows, {}, (p, m) => {
        if (!isClaimOf("n1")(p, m)) return false;
        for (const r of m) Object.assign(r, p); // the database took it; the answer never arrived
        return answer;
      });
      const s = await flushQueue(d.deps);

      expect(d.send).not.toHaveBeenCalled();
      expect(s).toMatchObject({ processed: 1, sent: 0, skipped: 0, claimFailed: 1 });
      expect(rows[0]).toMatchObject({ status: "queued", attempts: 1 });
      expect(d.admin.writes).toEqual([{ attempts: 1 }]);

      const next = deps(rows);
      await flushQueue(next.deps);
      expect(next.send).toHaveBeenCalledTimes(1);
      expect(rows[0]).toMatchObject({ status: "sent", attempts: 2 });
    },
  );

  const lateAndWaiting = (n: number) => {
    const rows = Array.from({ length: n }, (_, i) =>
      row({ id: `late${i}`, user_id: `kid${i}`, deliver_after: ago(3 * 3600_000) }),
    );
    return {
      rows,
      over: {
        gateFor: async (): Promise<Gate> => ({ action: "queue", deliverAfter: ago(2 * 3600_000) }),
      },
    };
  };

  it("an overdue count that answers with an error is null, not 0, and the run's work stands", async () => {
    const { rows, over } = lateAndWaiting(1);
    const d = deps(rows, over, undefined, (columns) => columns === "id");
    const s = await flushQueue(d.deps);
    expect(s.overdue).toBeNull();
    expect(s).toMatchObject({ processed: 1, rescheduled: 1, unsettled: 0 });
  });

  it("an overdue count that throws is null, not 0", async () => {
    const { rows, over } = lateAndWaiting(1);
    const d = deps(rows, over, undefined, (columns) => (columns === "id" ? "throw" : false));
    const s = await flushQueue(d.deps);
    expect(s.overdue).toBeNull();
    expect(s).toMatchObject({ processed: 1, rescheduled: 1, unsettled: 0 });
  });

  it.each([
    ["no count (a 404 with an empty body)", null],
    ["a count that is not a number (NaN, from an unreadable Content-Range)", Number.NaN],
    ["a count below 0", -1],
  ])(
    "an overdue count that answers no error and %s is null, never 0 or the bad count",
    async (_how, count) => {
      const { rows, over } = lateAndWaiting(1);
      const d = deps(rows, over, undefined, (columns) => (columns === "id" ? { count } : false));
      const s = await flushQueue(d.deps);
      expect(s.overdue).toBeNull();
      expect(s).toMatchObject({ processed: 1, rescheduled: 1, unsettled: 0 });
    },
  );

  it("counts only rows still queued: a sent or cancelled row past due is not overdue", async () => {
    const { rows, over } = lateAndWaiting(1);
    rows.push(
      row({ id: "sent1", user_id: "kidS", status: "sent", deliver_after: ago(3 * 3600_000) }),
      row({
        id: "cancelled1",
        user_id: "kidC",
        status: "cancelled",
        deliver_after: ago(3 * 3600_000),
      }),
    );
    const s = await flushQueue(deps(rows, over).deps);
    expect(s).toMatchObject({ processed: 1, rescheduled: 1, overdue: 1 });
  });

  it("counts every overdue row, past 1000", async () => {
    const { rows, over } = lateAndWaiting(1001);
    const s = await flushQueue(deps(rows, over).deps);
    expect(s).toMatchObject({ processed: 50, rescheduled: 50, overdue: 1001 });
  });
});
