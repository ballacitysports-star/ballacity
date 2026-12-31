import { beforeEach, expect, it, vi } from "vitest";

/**
 * The passport of someone who joined hundreds of games: their ids went into one request's address, which a server
 * refuses when it is too long, and the refused read showed as no upcoming runs. The ids go in parts now, in the read of
 * upcoming games and in the one of all-day games that have begun (running-games.ts).
 */
const USER = "11111111-1111-4111-8111-111111111111";
const DAY = 86_400_000;

const h = vi.hoisted(() => ({
  joined: [] as { game_id: string; attended: boolean | null }[],
  dates: new Map<string, string>(),
  /** The games that are all day, each going on for two weeks. */
  allDay: new Set<string>(),
  idsAsked: [] as number[],
  runningIdsAsked: [] as number[],
}));

vi.mock("@tanstack/react-start", () => ({
  createServerFn: () => {
    const b = {
      middleware: () => b,
      inputValidator: () => b,
      handler: (fn: unknown) => fn,
    };
    return b;
  },
}));
vi.mock("@/integrations/supabase/auth-middleware", () => ({ requireSupabaseAuth: {} }));
const RPC: Record<string, unknown> = {
  age_cohort_of: "adult",
  profile_visibility_of: "public",
  blocks_exist_between: false,
};
vi.mock("@/integrations/supabase/client.server", () => ({
  supabaseAdmin: {
    rpc: async (name: string) => ({
      data: RPC[name] ?? [],
      error: null,
    }),
    from: (table: string) => {
      let ids: string[] | null = null;
      let from = "";
      let limit = 1000;
      // Set by a read of games that started before then: by ids, the all-day ones that have begun, newest first.
      let before = "";
      const game = (id: string) => ({
        id,
        title: id,
        sport: null,
        location: null,
        org_id: null,
        date: h.dates.get(id)!,
      });
      const rows = () => {
        if (table === "game_participants") return h.joined;
        if (table !== "hosted_games" || !ids) return [];
        if (before) {
          h.runningIdsAsked.push(ids.length);
          return ids
            .filter((id) => h.allDay.has(id))
            .map((id) => ({ ...game(id), all_day: true, duration: `${14 * 1440} min` }))
            .filter((g) => g.date < before)
            .sort((a, b) => (a.date < b.date ? 1 : -1))
            .slice(0, limit);
        }
        h.idsAsked.push(ids.length);
        return ids
          .map(game)
          .filter((g) => g.date >= from)
          .sort((a, b) => (a.date < b.date ? -1 : 1))
          .slice(0, limit);
      };
      const q = {
        select: () => q,
        eq: () => q,
        is: () => q,
        or: () => q,
        lt: (_column: string, value: string) => ((before = value), q),
        order: () => q,
        in: (_column: string, list: string[]) => ((ids = list), q),
        gte: (_column: string, value: string) => ((from = value), q),
        limit: (n: number) => ((limit = n), q),
        maybeSingle: async () => ({ data: { suspended_at: null }, error: null }),
        then: (done: (a: unknown) => unknown) =>
          Promise.resolve({ data: rows(), error: null, count: 0 }).then(done),
      };
      return q;
    },
  },
}));

const { getPlayerPassport } = await import("./player-passport.functions");
const passport = () =>
  (getPlayerPassport as unknown as (arg: unknown) => Promise<{ upcomingRuns: { id: string }[] }>)({
    data: { userId: USER },
    context: { userId: "22222222-2222-4222-8222-222222222222" },
  });

beforeEach(() => {
  h.idsAsked = [];
  h.runningIdsAsked = [];
  h.allDay = new Set();
  h.dates = new Map(
    Array.from({ length: 350 }, (_, i) => [
      `game-${i}`,
      // The soonest upcoming ones are spread over the list: 340, 230, 120, 10, then 0.
      new Date(
        Date.now() + (i % 110 === 10 ? DAY * (4 - Math.floor(i / 110)) : DAY * (10 + i)),
      ).toISOString(),
    ]),
  );
  h.joined = [...h.dates.keys()].map((game_id) => ({ game_id, attended: null }));
});

const SOONEST = ["game-340", "game-230", "game-120", "game-10", "game-0"];
/** Makes these games all-day ones that began so many days ago. */
function began(daysAgo: Record<string, number>) {
  for (const [id, days] of Object.entries(daysAgo)) {
    h.dates.set(id, new Date(Date.now() - DAY * days).toISOString());
    h.allDay.add(id);
  }
}

it("shows the soonest five of all the games, from requests of at most 100 ids", async () => {
  const { upcomingRuns } = await passport();
  expect(upcomingRuns.map((r) => r.id)).toEqual(SOONEST);
  expect(h.idsAsked).toEqual([100, 100, 100, 50]);
  expect(h.runningIdsAsked).toEqual([100, 100, 100, 50]);
});

it("shows the all-day games that have begun first, the oldest first, whichever part each came with", async () => {
  began({ "game-5": 3, "game-250": 1 });
  const { upcomingRuns } = await passport();
  expect(upcomingRuns.map((r) => r.id)).toEqual(["game-5", "game-250", ...SOONEST]);
});

it("keeps the five newest of the all-day games that have begun, from all the parts", async () => {
  began({
    "game-1": 6,
    "game-2": 2,
    "game-3": 5,
    "game-101": 4,
    "game-102": 1,
    "game-201": 3,
    "game-301": 7,
  });
  const { upcomingRuns } = await passport();
  expect(upcomingRuns.map((r) => r.id)).toEqual([
    "game-3",
    "game-101",
    "game-201",
    "game-2",
    "game-102",
    ...SOONEST,
  ]);
});
