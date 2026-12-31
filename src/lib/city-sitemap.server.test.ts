import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The sitemap asked for 5,000 games, teams and gyms, and the server answers at most 1,000 rows per request. Beside the
 * pages of upcoming games it reads, once, the all-day games that have begun (running-games.ts).
 */
type Row = Record<string, unknown> & { id: string };

const h = vi.hoisted(() => ({
  tables: {} as Record<string, Row[]>,
  requests: {} as Record<string, number>,
  runningReads: 0,
  failAt: 0,
}));

vi.mock("@/integrations/supabase/client.server", () => ({
  supabaseAdmin: {
    from: (table: string) => {
      let after = "";
      let limit = 1000;
      let up = true;
      let from = "";
      // Set by the read of all-day games that have begun: it asks for the ones that started before now.
      let before = "";
      const q = {
        select: () => q,
        eq: () => q,
        is: () => q,
        gte: (column: string, value: unknown) => {
          if (column === "date") from = String(value);
          return q;
        },
        or: () => q,
        lt: (_column: string, date: string) => ((before = date), q),
        gt: (_column: string, id: string) => ((after = id), q),
        order: (_column: string, { ascending = true } = {}) => ((up = ascending), q),
        limit: (n: number) => ((limit = n), q),
        then: (done: (a: unknown) => unknown) => {
          const inDates = (r: Row) =>
            typeof r.date !== "string" || (r.date >= from && (!before || r.date < before));
          if (before) {
            h.runningReads += 1;
            const begun = h.tables[table]!.filter(inDates).slice(0, Math.min(limit, 1000));
            return Promise.resolve({ data: begun, error: null }).then(done);
          }
          h.requests[table] = (h.requests[table] ?? 0) + 1;
          const failed = h.requests[table] === h.failAt;
          const rows = h.tables[table]!.filter((r) => r.id > after && inDates(r))
            .sort((a, b) => (a.id < b.id === up ? -1 : 1))
            .slice(0, Math.min(limit, 1000));
          return Promise.resolve(
            failed ? { data: null, error: { message: "timeout" } } : { data: rows, error: null },
          ).then(done);
        },
      };
      return q;
    },
  },
}));
vi.mock("./city-pages.functions", () => ({
  CITY_GAME_COLUMNS: "id",
  CITY_ORG_COLUMNS: "id",
  CITY_GYM_COLUMNS: "id",
}));

const { loadCitySitemapEntries } = await import("./city-sitemap.server");

const games = (count: number): Row[] =>
  Array.from({ length: count }, (_, n) => ({
    id: `game-${String(n).padStart(5, "0")}`,
    title: "Run",
    sport: "Basketball",
    date: new Date(Date.now() + 86_400_000).toISOString(),
    min_age: 18,
    max_age: null,
    is_private: false,
    hidden_at: null,
    org_hidden_at: null,
    cancelled_at: null,
    updated_at: null,
  }));
const listed = async () =>
  (await loadCitySitemapEntries()).filter((e) => e.path.startsWith("/games/")).map((e) => e.path);

beforeEach(() => {
  h.tables = { hosted_games: [], teams: [], trainer_orgs: [] };
  h.requests = {};
  h.runningReads = 0;
  h.failAt = 0;
});

describe("city sitemap: every public game", () => {
  it("lists all 2,300 of them, page by page", async () => {
    h.tables.hosted_games = games(2300);
    expect(await listed()).toEqual(games(2300).map((g) => `/games/${g.id}`));
    expect(h.requests).toEqual({ hosted_games: 3, teams: 1, trainer_orgs: 1 });
    expect(h.runningReads).toBe(1);
  });

  it("lists an all-day game that has begun beside all the pages of upcoming ones", async () => {
    const begun = {
      ...games(1)[0]!,
      id: "all-day",
      all_day: true,
      date: new Date(Date.now() - 3_600_000).toISOString(),
      duration: "360 min",
      ends_at: new Date(Date.now() + 5 * 3_600_000).toISOString(),
    };
    h.tables.hosted_games = [...games(2300), begun];
    expect(await listed()).toEqual(["/games/all-day", ...games(2300).map((g) => `/games/${g.id}`)]);
    expect(h.requests.hosted_games).toBe(3);
    expect(h.runningReads).toBe(1);
  });

  it("keeps the pages it has when a later one fails", async () => {
    h.tables.hosted_games = games(2300);
    h.failAt = 2;
    expect(await listed()).toHaveLength(1000);
  });
});
