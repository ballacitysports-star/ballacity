import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The public reads of upcoming games: city pages, sport pages, the sitemap and a player's passport. They run against a
 * small in-memory database that filters, sorts and limits, and answers with the selected columns only. An all-day game
 * stays until it is over, and takes no upcoming game's place in a limited list.
 */
type Row = Record<string, unknown>;
const h = vi.hoisted(() => ({ tables: {} as Record<string, Row[]> }));

vi.mock("@tanstack/react-start", () => ({
  createServerFn: () => {
    const b = {
      middleware: () => b,
      inputValidator: () => b,
      handler: (fn: (ctx: unknown) => unknown) => (arg: { data: unknown }) =>
        fn({ data: arg.data, context: { userId: "viewer" } }),
    };
    return b;
  },
}));
vi.mock("@/integrations/supabase/auth-middleware", () => ({ requireSupabaseAuth: {} }));
const fake = vi.hoisted(() => {
  const time = (v: unknown) => (typeof v === "string" ? Date.parse(v) : (v as number));
  /** Which of two values of a column comes first: an id as text, as the database orders it, anything else as a time. */
  const compare = (x: unknown, v: unknown, column: string) => {
    if (column !== "id") return time(x) - time(v);
    return String(x) < String(v) ? -1 : String(x) > String(v) ? 1 : 0;
  };
  const tests: Record<string, (x: unknown, v: unknown, column: string) => boolean> = {
    eq: (x, v) => x === v,
    is: (x, v) => (x ?? null) === (v === "null" ? null : v),
    lt: (x, v, column) => x != null && compare(x, v, column) < 0,
    lte: (x, v, column) => x != null && compare(x, v, column) <= 0,
    gt: (x, v, column) => x != null && compare(x, v, column) > 0,
    gte: (x, v, column) => x != null && compare(x, v, column) >= 0,
    in: (x, v) => (v as unknown[]).includes(x),
  };
  const from = (table: string) => {
    const filters: ((r: Row) => boolean)[] = [];
    let columns = "";
    let limit = Infinity;
    let order: { by: string; up: boolean } | null = null;
    const rows = () => {
      const found = (h.tables[table] ?? []).filter((r) => filters.every((f) => f(r)));
      if (order) {
        const { by, up } = order;
        found.sort((a, b) => compare(a[by], b[by], by) * (up ? 1 : -1));
      }
      const names = columns.split(",").map((c) => c.trim());
      return found
        .slice(0, limit)
        .map((r) => Object.fromEntries(names.map((c) => [c, r[c] ?? null])));
    };
    const q: Record<string, unknown> = {
      select: (c: string) => ((columns = c), q),
      order: (by: string, o: { ascending: boolean }) => ((order = { by, up: o.ascending }), q),
      limit: (n: number) => ((limit = n), q),
      ilike: () => q,
      contains: () => q,
      or: (list: string) => {
        const parts = list.split(",").map((p) => {
          const [col, op, ...v] = p.split(".");
          return (r: Row) => tests[op!]!(r[col!], v.join("."), col!);
        });
        filters.push((r) => parts.some((p) => p(r)));
        return q;
      },
      maybeSingle: async () => ({ data: rows()[0] ?? null, error: null }),
      then: (done: (a: unknown) => unknown) =>
        Promise.resolve({ data: rows(), error: null }).then(done),
    };
    for (const [op, test] of Object.entries(tests)) {
      q[op] = (col: string, v: unknown) => {
        filters.push((r) => test(r[col], v, col));
        return q;
      };
    }
    return q;
  };
  const rpc = async (name: string) => ({
    data: { profile_visibility_of: "public", blocks_exist_between: false, age_cohort_of: "adult" }[
      name
    ],
    error: null,
  });
  return { from, rpc };
});
vi.mock("@supabase/supabase-js", () => ({ createClient: () => fake }));
vi.mock("@/integrations/supabase/client.server", () => ({ supabaseAdmin: fake }));

import { getCityListings, getSportHubListings } from "./city-pages.functions";
import { loadCitySitemapEntries } from "./city-sitemap.server";
import { getPlayerPassport } from "./player-passport.functions";

const DAY = 86_400_000;
/** Saturday, December 19, 10 AM in New York. */
const NOW = Date.parse("2026-12-19T15:00:00Z");
const MIDNIGHT = Date.parse("2026-12-19T05:00:00Z");
const iso = (at: number) => new Date(at).toISOString();

const game = (id: string, over: Row): Row => ({
  id,
  title: id,
  sport: "Basketball",
  duration: "60 min",
  ends_at: null,
  all_day: false,
  timezone: "America/New_York",
  location: "Main gym",
  neighborhood: "",
  price: 0,
  skill: "Any",
  lat: 40.71,
  lng: -74,
  min_age: 18,
  is_private: false,
  ...over,
});
/** All day for `days` days from `firstDay` days after today. */
const allDay = (id: string, firstDay: number, days = 1, over: Row = {}) =>
  game(id, {
    all_day: true,
    date: iso(MIDNIGHT + firstDay * DAY),
    duration: `${days * 1440} min`,
    ends_at: iso(MIDNIGHT + (firstDay + days) * DAY),
    ...over,
  });
const timed = (id: string, hours: number) => game(id, { date: iso(NOW + hours * 3_600_000) });

const PLACES: Record<string, () => Promise<string[]>> = {
  "a city page": async () =>
    (await getCityListings({ data: { city: "new-york-ny" } }))!.listings.games.map((g) => g.id),
  "a sport page": async () =>
    (await getSportHubListings({ data: { sport: "basketball" } }))!.games.map((g) => g.id),
  "the sitemap": async () =>
    (await loadCitySitemapEntries())
      .filter((e) => e.path.startsWith("/games/"))
      .map((e) => e.path.slice("/games/".length)),
  "a passport": async () => {
    h.tables.game_participants = h.tables.hosted_games!.map((g) => ({
      user_id: "p1",
      game_id: g.id,
      attended: null,
    }));
    const passport = await getPlayerPassport({ data: { userId: "p1" } });
    return passport.upcomingRuns.map((g) => g.id);
  },
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  h.tables = { profiles: [{ id: "p1" }] };
});
afterEach(() => {
  vi.useRealTimers();
});

describe.each(Object.keys(PLACES))("%s", (place) => {
  const listed = (...games: Row[]) => {
    h.tables.hosted_games = games;
    return PLACES[place]!();
  };

  it("keeps an all-day game until it is over, before the ones still to come", async () => {
    const ids = await listed(
      timed("tonight", 5),
      timed("started", -1),
      allDay("today", 0),
      allDay("third day of three", -2, 3),
      allDay("over", -1),
      allDay("tomorrow", 1),
      allDay("closed out", 0, 1, { completed_at: iso(NOW) }),
      // 6 to 7 PM yesterday and 8 to 9 AM today, made all-day with those times left.
      allDay("evening over", 0, 1, { date: iso(NOW - 16 * 3_600_000), ends_at: null }),
      game("morning", { all_day: true, date: iso(NOW - 2 * 3_600_000) }),
    );
    expect(ids.slice(0, 3)).toEqual(["third day of three", "today", "morning"]);
    // The sitemap reads the games still to come page by page, by id, and promises no order among them.
    const toCome = ids.slice(3);
    expect(place === "the sitemap" ? toCome.sort() : toCome).toEqual(
      place === "the sitemap" ? ["tomorrow", "tonight"] : ["tonight", "tomorrow"],
    );
  });

  it("lists as many upcoming games as without the running ones", async () => {
    const upcoming = Array.from({ length: 5 }, (_, i) => timed(`u${i}`, i + 1));
    const running = Array.from({ length: 5 }, (_, i) => allDay(`r${i}`, 0));
    const ids = await listed(...running, ...upcoming);
    expect(ids.filter((id) => id.startsWith("u"))).toEqual(["u0", "u1", "u2", "u3", "u4"]);
    expect(ids).toHaveLength(10);
  });

  it("is not filled up by all-day games that are over", async () => {
    // More than any of these lists holds, over since midnight or for longer.
    const over = Array.from({ length: 40 }, (_, i) => allDay(`o${i}`, -1 - (i % 4)));
    expect(await listed(...over, allDay("still on", -6, 7), timed("tonight", 5))).toEqual([
      "still on",
      "tonight",
    ]);
  });
});

it("tells every page that lists a game that it is all day", async () => {
  h.tables.hosted_games = [allDay("today", 0)];
  const city = await getCityListings({ data: { city: "new-york-ny" } });
  const sport = await getSportHubListings({ data: { sport: "basketball" } });
  expect([city!.listings.games[0]!.all_day, sport!.games[0]!.all_day]).toEqual([true, true]);
  h.tables.game_participants = [{ user_id: "p1", game_id: "today", attended: null }];
  const passport = await getPlayerPassport({ data: { userId: "p1" } });
  expect(passport.upcomingRuns[0]!.allDay).toBe(true);
});
