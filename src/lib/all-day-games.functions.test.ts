import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The server functions that tell people about an all-day game: the notice after a superadmin moves one, and a guardian's
 * list of their children's games. They run against a small in-memory database.
 */
type Row = Record<string, unknown>;
const h = vi.hoisted(() => ({ tables: {} as Record<string, Row[]> }));

vi.mock("@tanstack/react-start", () => ({
  createServerFn: () => {
    let validate = (d: unknown) => d;
    const b = {
      middleware: () => b,
      inputValidator(fn: (d: unknown) => unknown) {
        validate = fn;
        return b;
      },
      handler: (fn: (ctx: { data: unknown; context: unknown }) => unknown) => (data: unknown) =>
        fn({
          data: validate(data),
          context: {
            userId: "admin",
            supabase: {
              rpc: async (name: string) => ({
                data:
                  name === "guardian_children_overview"
                    ? [{ child_user_id: "kid", display_name: "Maya", avatar_url: null }]
                    : true,
                error: null,
              }),
            },
          },
        }),
    };
    return b;
  },
}));
vi.mock("@/integrations/supabase/auth-middleware", () => ({ requireSupabaseAuth: {} }));
vi.mock("@/integrations/supabase/client.server", () => {
  const query = (table: string) => {
    const filters: ((r: Row) => boolean)[] = [];
    const rows = () => (h.tables[table] ?? []).filter((r) => filters.every((f) => f(r)));
    const answer = async (data: unknown) => ({ data, error: null });
    const q = {
      select: () => q,
      order: () => q,
      limit: () => q,
      is: () => q,
      neq: () => q,
      eq(c: string, v: unknown) {
        filters.push((r) => r[c] === v);
        return q;
      },
      in(c: string, vs: unknown[]) {
        filters.push((r) => vs.includes(r[c]));
        return q;
      },
      insert(v: Row | Row[]) {
        (h.tables[table] ??= []).push(...[v].flat());
        return answer(null);
      },
      update: () => q,
      maybeSingle: () => answer(rows()[0] ?? null),
      then: (done: (v: unknown) => unknown) => answer(rows()).then(done),
    };
    return q;
  };
  return { supabaseAdmin: { from: query, rpc: async () => ({ data: true, error: null }) } };
});

import { listChildrenActivity, type ChildActivity } from "./guardian-activity.functions";
import { superadminUpdateListing } from "./superadmin-listings.functions";

const GAME = "44444444-4444-4444-8444-444444444444";
const game = (over: Row = {}): Row => ({
  id: GAME,
  title: "Open run",
  sport: "Basketball",
  date: "2026-12-19T05:00:00.000Z",
  duration: "2880 min",
  ends_at: "2026-12-21T05:00:00.000Z",
  all_day: true,
  timezone: "America/New_York",
  host_id: "host",
  joined: 1,
  location: "Main gym",
  ...over,
});
const call = <T>(fn: unknown, data?: unknown) => (fn as (d: unknown) => Promise<T>)(data);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  h.tables = { game_participants: [{ game_id: GAME, user_id: "kid" }] };
});
afterEach(() => {
  vi.useRealTimers();
});

describe("the notice after a superadmin moves a game", () => {
  const notice = async (row: Row, date: string) => {
    vi.setSystemTime(new Date("2026-12-16T17:00:00Z"));
    h.tables.hosted_games = [row];
    await call(superadminUpdateListing, { section: "games", id: GAME, patch: { date } });
    return (h.tables.notifications ?? []).map((n) => n.body);
  };

  it("names the new day of an all-day game, without a clock time", async () => {
    expect(await notice(game(), "2026-12-20T05:00:00.000Z")).toEqual([
      "New day: Sun, Dec 20 (all day).",
    ]);
  });

  it("names the new time of a timed game, as before", async () => {
    const [body] = await notice(game({ all_day: false }), "2026-12-20T23:00:00.000Z");
    expect(body).toMatch(/^New time: Dec 20, 2026, 6:00\sPM\.$/);
  });
});

describe("a child's games", () => {
  const at = async (now: string, row: Row) => {
    vi.setSystemTime(new Date(now));
    h.tables.hosted_games = [row];
    const [kid] = await call<ChildActivity[]>(listChildrenActivity);
    return { upcoming: kid!.upcoming.length, recent: kid!.recent.length };
  };
  const UPCOMING = { upcoming: 1, recent: 0 };
  const RECENT = { upcoming: 0, recent: 1 };

  it("keep an all-day game among the next ones until its last day is over", async () => {
    expect(await at("2026-12-18T17:00:00Z", game())).toEqual(UPCOMING);
    expect(await at("2026-12-20T20:00:00Z", game())).toEqual(UPCOMING);
    expect(await at("2026-12-21T05:01:00Z", game())).toEqual(RECENT);
  });

  it("move a timed game to the recent ones at its start, as before", async () => {
    expect(await at("2026-12-19T05:01:00Z", game({ all_day: false }))).toEqual(RECENT);
  });
});
