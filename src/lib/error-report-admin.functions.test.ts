import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// A server function is its handler for these tests: validate the input, then run it. A call is
// async, as a real one is, so a refused input is a rejected promise.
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
        return async (arg?: { data?: unknown }) =>
          fn({ data: validate(arg?.data), context: { userId: "admin-1", supabase: {} } });
      },
    };
    return b;
  },
}));
vi.mock("@/integrations/supabase/auth-middleware", () => ({ requireSupabaseAuth: {} }));

type Call = [method: string, ...args: unknown[]];
const h = vi.hoisted(() => ({
  calls: [] as [string, ...unknown[]][],
  /** The rows the read matches, newest first. */
  rows: [] as Record<string, unknown>[],
  /** A page read's answer in place of the database's, by its index (0 is the first page). */
  pageAnswer: {} as Record<number, (real: Record<string, unknown>) => Record<string, unknown>>,
  pagesRead: 0,
  assertSuperadmin: vi.fn(async (..._args: unknown[]) => undefined),
}));
/** PostgREST's max-rows: the most rows one GET answers. */
const MAX_ROWS = 1000;
vi.mock("@/lib/superadmin.server", () => ({
  assertSuperadmin: h.assertSuperadmin,
  getAdmin: async () => ({
    from: (table: string) => {
      h.calls.push(["from", table]);
      let range: [number, number] = [0, Infinity];
      const query: Record<string, unknown> = {};
      for (const m of ["select", "gte", "in", "order", "range"]) {
        query[m] = (...args: unknown[]) => {
          h.calls.push([m, ...args]);
          if (m === "range") range = [args[0] as number, args[1] as number];
          return query;
        };
      }
      query.then = (resolve: (r: unknown) => unknown) => {
        const page = h.pagesRead++;
        const end = Math.min(range[1] + 1, range[0] + MAX_ROWS);
        const real = {
          data: h.rows.slice(range[0], end),
          count: h.rows.length,
          error: null,
          status: 200,
        };
        return resolve(h.pageAnswer[page]?.(real) ?? real);
      };
      return query;
    },
  }),
}));

import { failureBehind } from "./error-report";
import { superadminListErrors } from "./error-report-admin.functions";

const NOW = new Date("2026-11-11T12:00:00.000Z");
const list = (data?: unknown) =>
  superadminListErrors({ data } as Parameters<typeof superadminListErrors>[0]);
const sinceOf = (calls: Call[]) => calls.find((c) => c[0] === "gte")?.[2];
const hoursBefore = (n: number) => new Date(NOW.getTime() - n * 3_600_000).toISOString();

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  h.calls.length = 0;
  h.rows = [];
  h.pageAnswer = {};
  h.pagesRead = 0;
  h.assertSuperadmin.mockClear();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("superadminListErrors window (P0-8)", () => {
  it("reads the last hour when asked: the first hour after a publish", async () => {
    await list({ hours: 1 });
    expect(h.assertSuperadmin).toHaveBeenCalledTimes(1);
    expect(h.calls).toEqual([
      ["from", "app_error_events"],
      [
        "select",
        "id, fingerprint, message, route, source, kind, created_at, signed_in",
        { count: "exact" },
      ],
      ["gte", "created_at", hoursBefore(1)],
      ["order", "created_at", { ascending: false }],
      ["order", "id", { ascending: false }],
      ["range", 0, 999],
    ]);
  });

  it("keeps the day views: 7 days by default, and days from tabs opened before the change", async () => {
    await list(undefined);
    expect(sinceOf(h.calls)).toBe(hoursBefore(7 * 24));
    h.calls.length = 0;
    await list({ days: 1 });
    expect(sinceOf(h.calls)).toBe(hoursBefore(24));
    h.calls.length = 0;
    await list({ days: 30 });
    expect(sinceOf(h.calls)).toBe(hoursBefore(30 * 24));
    h.calls.length = 0;
    await list({ hours: 1, days: 30 });
    expect(sinceOf(h.calls)).toBe(hoursBefore(1));
  });

  it("server only keeps page renders and server functions", async () => {
    await list({ hours: 1, serverOnly: true });
    expect(h.calls).toContainEqual(["in", "kind", ["ssr", "server_fn"]]);
    h.calls.length = 0;
    await list({ hours: 1, serverOnly: false });
    expect(h.calls.some((c) => c[0] === "in")).toBe(false);
  });

  it("refuses anyone who is not a superadmin before reading a row", async () => {
    const refusal = new Error("Forbidden"); // what assertSuperadmin throws
    h.assertSuperadmin.mockRejectedValueOnce(refusal);
    await expect(list({ hours: 1 })).rejects.toBe(refusal);
    expect(h.assertSuperadmin).toHaveBeenCalledTimes(1);
    expect(h.calls).toEqual([]);
  });

  it.each([
    [{ hours: 0 }],
    [{ hours: 721 }],
    [{ hours: 1.5 }],
    [{ hours: -1 }],
    [{ hours: "1" }],
    [{ days: 31 }],
    [{ serverOnly: "yes" }],
  ])("refuses a window outside 1 hour to 30 days, or a bad flag: %j", async (input) => {
    await expect(list(input)).rejects.toMatchObject({ name: "ZodError" });
    expect(h.calls).toEqual([]);
  });

  it("returns the rows grouped, and says when the cap was hit", async () => {
    const row = (fingerprint: string, kind: string) => ({
      id: ++lastId,
      fingerprint,
      message: `m-${fingerprint}`,
      route: "/_serverFn/doThing",
      source: "server",
      kind,
      created_at: "2026-11-11T11:30:00Z",
      signed_in: false,
    });
    h.rows = [row("a", "server_fn"), row("a", "server_fn"), row("b", "ssr")];
    const out = await list({ hours: 1, serverOnly: true });
    expect(out.total).toBe(3);
    expect(out.capped).toBe(false);
    expect(out.groups.map((g) => [g.fingerprint, g.count, g.kinds])).toEqual([
      ["a", 2, ["server_fn"]],
      ["b", 1, ["ssr"]],
    ]);
  });
});

/** A report row, newest first by id. */
let lastId = 0;
const report = (fingerprint: string, id = ++lastId) => ({
  id,
  fingerprint,
  message: `m-${fingerprint}`,
  route: "/_serverFn/doThing",
  source: "server",
  kind: "server_fn",
  created_at: "2026-11-11T11:30:00Z",
  signed_in: false,
});
/** `n` reports, newest (highest id) first. */
const reports = (n: number, fingerprint = "a") =>
  Array.from({ length: n }, (_, i) => report(fingerprint, n - i));

describe("superadminListErrors past PostgREST's 1000-row cap (F14)", () => {
  it("groups every report under 2,000, page by page, and says it is all of them", async () => {
    h.rows = [...reports(1200, "a"), ...reports(300, "b").map((r) => ({ ...r, id: r.id + 5000 }))];
    const out = await list({ hours: 24 });
    expect(out.total).toBe(1500);
    expect(out.capped).toBe(false);
    expect(out.groups.map((g) => [g.fingerprint, g.count])).toEqual([
      ["a", 1200],
      ["b", 300],
    ]);
    expect(h.calls.filter((c) => c[0] === "range")).toEqual([
      ["range", 0, 999],
      ["range", 1000, 1999],
    ]);
  });

  it("shows the real total, and says it is capped, past 2,000 reports", async () => {
    h.rows = reports(5000);
    const out = await list({ hours: 24 });
    expect(out.total).toBe(5000);
    expect(out.capped).toBe(true);
    expect(out.shown).toBe(2000);
    expect(out.groups).toHaveLength(1);
    expect(out.groups[0].count).toBe(2000);
    expect(h.calls.filter((c) => c[0] === "range")).toHaveLength(2);
  });

  it("is not capped at exactly 2,000 reports", async () => {
    h.rows = reports(2000);
    const out = await list({ hours: 24 });
    expect(out).toMatchObject({ total: 2000, shown: 2000, capped: false });
    expect(out.groups[0].count).toBe(2000);
  });

  it("keeps reading when the server answers fewer rows than asked", async () => {
    h.rows = reports(1500);
    h.pageAnswer[0] = (real) => ({ ...real, data: (real.data as unknown[]).slice(0, 400) });
    const out = await list({ hours: 24 });
    expect(out).toMatchObject({ total: 1500, capped: false });
    expect(out.groups[0].count).toBe(1500);
    expect(h.calls.filter((c) => c[0] === "range")).toEqual([
      ["range", 0, 999],
      ["range", 400, 1399],
      ["range", 1400, 2399],
    ]);
  });

  it("groups at most 2,000 when the server's pages are shorter than 1,000", async () => {
    h.rows = reports(5000);
    // A max-rows of 600: four pages read 2,400 rows, and only the latest 2,000 are grouped.
    for (let page = 0; page < 10; page++) {
      h.pageAnswer[page] = (real) => ({ ...real, data: (real.data as unknown[]).slice(0, 600) });
    }
    const out = await list({ hours: 24 });
    expect(out).toMatchObject({ total: 5000, shown: 2000, capped: true });
    expect(out.groups[0].count).toBe(2000);
    expect(h.calls.filter((c) => c[0] === "range")).toEqual([
      ["range", 0, 999],
      ["range", 600, 1599],
      ["range", 1200, 2199],
      ["range", 1800, 2799],
    ]);
  });

  it("stops at a page that comes back empty before the count is reached", async () => {
    h.rows = reports(1500);
    // Rows deleted between the pages (the daily purge) leave the second page empty.
    h.pageAnswer[1] = (real) => ({ ...real, data: [] });
    const out = await list({ hours: 24 });
    // Says how many it grouped, so the tab never claims the latest 2,000.
    expect(out).toMatchObject({ total: 1500, shown: 1000, capped: true });
    expect(out.groups[0].count).toBe(1000);
    expect(h.calls.filter((c) => c[0] === "range")).toEqual([
      ["range", 0, 999],
      ["range", 1000, 1999],
    ]);
  });

  it("counts a report a later page reads again once", async () => {
    h.rows = reports(1500);
    // A report filed between the pages moves the second page back by one row.
    h.pageAnswer[1] = (real) => ({
      ...real,
      data: [h.rows[999], ...(real.data as unknown[])].slice(0, 501),
    });
    const out = await list({ hours: 24 });
    expect(out.groups[0].count).toBe(1500);
  });

  it("answers no groups and a total of 0 when there are none", async () => {
    const out = await list({ hours: 1 });
    expect(out).toEqual({ total: 0, shown: 0, capped: false, groups: [] });
  });

  it("throws fixed words, not the database's, when a page read fails", async () => {
    h.rows = reports(1500);
    const failure = { message: "canceling statement due to statement timeout", code: "57014" };
    h.pageAnswer[1] = () => ({ data: null, count: null, error: failure, status: 500 });
    const err = await list({ hours: 24 }).then(
      () => null,
      (e: unknown) => e as Error,
    );
    expect(err?.message).toBe("Couldn't load the error reports.");
    expect(failureBehind(err)).toBe(failure);
  });

  it("throws when a page comes back with no count, never a total of 0", async () => {
    h.pageAnswer[0] = (real) => ({ ...real, count: null, status: 204 });
    const err = await list({ hours: 24 }).then(
      () => null,
      (e: unknown) => e as Error,
    );
    expect(err?.message).toBe("Couldn't load the error reports.");
    expect(failureBehind(err)).toEqual({ table: "app_error_events", status: 204 });
  });
});
