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
      // Set by a read of games that started before now: by ids, the all-day ones that have begun. None here is all day.
      let begun = false;
      const rows = () => {
        if (table === "game_participants") return h.joined;
        if (table !== "hosted_games" || !ids) return [];
        if (begun) {
          h.runningIdsAsked.push(ids.length);
          return [];
        }
        h.idsAsked.push(ids.length);
        return ids
          .map((id) => ({
            id,
            title: id,
            sport: null,
            location: null,
            org_id: null,
            date: h.dates.get(id)!,
          }))
          .filter((g) => g.date >= from)
          .sort((a, b) => (a.date < b.date ? -1 : 1))
          .slice(0, limit);
      };
      const q = {
        select: () => q,
        eq: () => q,
        is: () => q,
        or: () => q,
        lt: () => ((begun = true), q),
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

it("shows the soonest five of all the games, from requests of at most 100 ids", async () => {
  const { upcomingRuns } = await passport();
  expect(upcomingRuns.map((r) => r.id)).toEqual([
    "game-340",
    "game-230",
    "game-120",
    "game-10",
    "game-0",
  ]);
  expect(h.idsAsked).toEqual([100, 100, 100, 50]);
  expect(h.runningIdsAsked).toEqual([100, 100, 100, 50]);
});
