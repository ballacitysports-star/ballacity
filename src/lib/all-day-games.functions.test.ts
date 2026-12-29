import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The server functions that tell people about an all-day game: the notice after a superadmin moves one, and a guardian's
 * list of their children's games. They run against a small in-memory database.
 */
type Row = Record<string, unknown>;
const h = vi.hoisted(() => ({
  tables: {} as Record<string, Row[]>,
  /** What the service role's functions answer, by name. Any other answers true. */
  answers: {} as Record<string, unknown>,
  /** Each request that asked for rows by a list of values: its table, the column, and the list. */
  lists: [] as { table: string; column: string; values: unknown[] }[],
}));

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
    // Only the columns that were asked for, so a read that forgets all_day shows here.
    let columns = ["*"];
    const only = (r: Row) =>
      columns[0] === "*" ? r : Object.fromEntries(columns.map((c) => [c, r[c] ?? null]));
    const rows = () => (h.tables[table] ?? []).filter((r) => filters.every((f) => f(r))).map(only);
    const answer = async (data: unknown) => ({ data, count: [data].flat().length, error: null });
    const q = {
      select: (c = "*") => {
        columns = c.split(",").map((x) => x.trim());
        return q;
      },
      order: () => q,
      limit: () => q,
      is: () => q,
      neq: () => q,
      or: () => q,
      range: () => q,
      eq(c: string, v: unknown) {
        filters.push((r) => r[c] === v);
        return q;
      },
      in(c: string, vs: unknown[]) {
        h.lists.push({ table, column: c, values: vs });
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
  return {
    supabaseAdmin: {
      from: query,
      rpc: async (name: string) => ({
        data: name in h.answers ? h.answers[name] : true,
        error: null,
      }),
    },
  };
});

import { listChildrenActivity, type ChildActivity } from "./guardian-activity.functions";
import { getPlayerCard, type PlayerCardData } from "./player-card.functions";
import { superadminListListings, superadminUpdateListing } from "./superadmin-listings.functions";
import { CONTENT_KINDS } from "./superadmin.server";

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
  h.answers = {};
  h.lists = [];
});
afterEach(() => {
  vi.useRealTimers();
});

it("reads whether a game is all day for the superadmin lists", async () => {
  h.tables.hosted_games = [game()];
  const listed = await call<{ rows: Row[] }>(superadminListListings, { section: "games" });
  expect(listed.rows[0]!.all_day).toBe(true);
  expect(CONTENT_KINDS.games.select.split(", ")).toContain("all_day");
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
  const underWay = async (row: Row) => {
    vi.setSystemTime(new Date("2026-12-19T17:00:00Z"));
    h.tables.hosted_games = [row];
    const [kid] = await call<ChildActivity[]>(listChildrenActivity);
    return kid!.upcoming[0]!.underWay;
  };
  const UPCOMING = { upcoming: 1, recent: 0 };
  const RECENT = { upcoming: 0, recent: 1 };

  it("keep an all-day game among the next ones until its last day is over", async () => {
    expect(await at("2026-12-18T17:00:00Z", game())).toEqual(UPCOMING);
    expect(await at("2026-12-20T20:00:00Z", game())).toEqual(UPCOMING);
    expect(await at("2026-12-21T05:01:00Z", game())).toEqual(RECENT);
  });

  it("say when an all-day game can no longer be cancelled: once its host started it", async () => {
    expect(await underWay(game({ status: null }))).toBe(false);
    expect(await underWay(game({ status: "in_progress" }))).toBe(true);
  });

  it("move an all-day game its host completed to the recent ones, on its day too", async () => {
    expect(await at("2026-12-19T17:00:00Z", game({ status: "completed" }))).toEqual(RECENT);
    expect(await at("2026-12-19T17:00:00Z", game({ status: "in_progress" }))).toEqual(UPCOMING);
  });

  it("move a timed game to the recent ones at its start, as before", async () => {
    expect(await at("2026-12-19T05:01:00Z", game({ all_day: false }))).toEqual(RECENT);
  });

  it("are asked for in parts when there are many, and a game of each part is listed", async () => {
    vi.setSystemTime(new Date("2026-12-18T17:00:00Z"));
    const ids = Array.from({ length: 150 }, (_, i) => `game-${String(i).padStart(3, "0")}`);
    h.tables.game_participants = ids.map((id) => ({ game_id: id, user_id: "kid" }));
    h.tables.hosted_games = [
      game({ id: ids[0], title: "First" }),
      game({ id: ids[149], title: "Last", date: "2026-12-20T05:00:00.000Z" }),
    ];
    const [kid] = await call<ChildActivity[]>(listChildrenActivity);
    const asked = h.lists.filter((l) => l.table === "hosted_games" && l.column === "id");
    expect(asked.map((l) => l.values.length)).toEqual([100, 50]);
    expect(asked.flatMap((l) => l.values)).toEqual(ids);
    expect(kid!.upcoming.map((g) => [g.title, g.allDay])).toEqual([
      ["First", true],
      ["Last", true],
    ]);
  });
});

describe("the public card of a member whose schedule is hidden", () => {
  /** A game everybody may see, as the card needs it. */
  const open = (over: Row = {}) =>
    game({ is_private: false, hidden_at: null, org_hidden_at: null, min_age: 18, ...over });
  const TIMED = {
    all_day: false,
    date: "2026-12-19T23:00:00.000Z",
    duration: "60 min",
    ends_at: "2026-12-20T01:00:00.000Z",
  };
  const listed = async (now: string, row: Row, cohort = "teen_13_15") => {
    vi.setSystemTime(new Date(now));
    h.tables.hosted_games = [row];
    h.tables.profiles = [{ id: "kid", display_name: "Maya" }];
    h.answers = {
      profile_visibility_of: "public",
      public_privacy_flags: [],
      visible_avatars: [],
      age_cohort_of: cohort,
      public_xp_enabled: false,
    };
    const card = await call<PlayerCardData>(getPlayerCard, { userId: "kid" });
    return card.games.map(
      (g) => `${g.id === GAME ? "the game" : g.id}, ${g.location ?? "no venue"}`,
    );
  };
  const OVER = ["the game, no venue"];

  it("lists an all-day game once its last day is over, not on its days", async () => {
    expect(await listed("2026-12-18T17:00:00Z", open())).toEqual([]);
    expect(await listed("2026-12-19T17:00:00Z", open())).toEqual([]);
    expect(await listed("2026-12-20T17:00:00Z", open())).toEqual([]);
    expect(await listed("2026-12-20T17:00:00Z", open({ ends_at: null }))).toEqual([]);
    expect(await listed("2026-12-21T05:01:00Z", open())).toEqual(OVER);
  });

  it("lists a timed game once it is over, not while it is on", async () => {
    expect(await listed("2026-12-19T22:00:00Z", open(TIMED))).toEqual([]);
    expect(await listed("2026-12-19T23:30:00Z", open(TIMED))).toEqual([]);
    expect(await listed("2026-12-20T00:30:00Z", open(TIMED))).toEqual([]);
    expect(await listed("2026-12-20T01:01:00Z", open(TIMED))).toEqual(OVER);
  });

  it("goes by the zone of a game that was made all day later", async () => {
    const row = open({ ...TIMED, all_day: true, timezone: "America/Los_Angeles" });
    expect(await listed("2026-12-20T06:00:00Z", row)).toEqual([]);
    expect(await listed("2026-12-20T08:01:00Z", row)).toEqual(OVER);
  });

  it("lists every game of a confirmed adult, with its venue, as before", async () => {
    expect(await listed("2026-12-18T17:00:00Z", open(), "adult")).toEqual(["the game, Main gym"]);
    expect(await listed("2026-12-19T17:00:00Z", open(), "adult")).toEqual(["the game, Main gym"]);
  });
});
