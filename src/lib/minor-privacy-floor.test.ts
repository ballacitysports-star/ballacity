/**
 * A player's public pages (the passport on /players/$userId and the public player card) must not
 * publish where a minor has been or will be. age_cohort_of answers "unknown" for an account with no
 * birthday, and a lookup can fail: both used to read as adult. These run the real server functions
 * with the database faked. A server function is its handler here: validate the input, then run it.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { failureBehind } from "./error-report";
import { isConfirmedMinorCohort, keepsMinorPrivacyFloor } from "./minor-privacy-floor";

const USER = "11111111-1111-4111-8111-111111111111";
const VIEWER = "22222222-2222-4222-8222-222222222222";
const FUTURE = new Date(Date.now() + 3 * 86_400_000).toISOString();
const PAST = new Date(Date.now() - 3 * 86_400_000).toISOString();

type Answer = { data: unknown; error: null | { message: string } };
const h = vi.hoisted(() => ({
  cohort: { data: "adult" as unknown, error: null as null | { message: string } },
  visibility: { data: "public", error: null } as Answer,
  flags: { data: [], error: null } as Answer,
  block: { data: false, error: null } as Answer,
  profileError: null as null | { message: string },
  queried: [] as string[],
}));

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

vi.mock("@/integrations/supabase/client.server", () => {
  const game = (id: string, date: string) => ({
    id,
    title: `Game ${id}`,
    sport: "Basketball",
    date,
    location: "Main St Gym, 12 Main St",
    is_private: false,
    hidden_at: null,
    org_hidden_at: null,
    cancelled_at: null,
    // An adult-only game: only those are public (isPublicGame).
    min_age: 18,
    max_age: null,
    host_id: USER,
    org_id: null,
  });
  const rows: Record<string, unknown[]> = {
    profiles: [
      {
        id: USER,
        display_name: "Sam",
        username: "sam",
        avatar_initials: "SA",
        suspended_at: null,
        moderation_state: null,
      },
    ],
    hosted_games: [game("past", PAST), game("next", FUTURE)],
    game_participants: [],
    team_members: [],
    tryout_rsvps: [],
    highlight_reels: [],
  };
  const query = (table: string) => {
    h.queried.push(table);
    const data = rows[table] ?? [];
    const q: Record<string, unknown> = {
      select: () => q,
      eq: () => q,
      is: () => q,
      in: () => q,
      gte: () => q,
      lt: () => q,
      order: () => q,
      limit: () => q,
      maybeSingle: async () =>
        table === "profiles" && h.profileError
          ? { data: null, error: h.profileError }
          : { data: data[0] ?? null, error: null },
      then: (ok: (r: unknown) => unknown, ko?: (e: unknown) => unknown) =>
        Promise.resolve({ data, error: null, count: data.length }).then(ok, ko),
    };
    return q;
  };
  return {
    supabaseAdmin: {
      from: query,
      rpc: async (name: string) => {
        if (name === "age_cohort_of") return h.cohort;
        if (name === "profile_visibility_of") return h.visibility;
        if (name === "blocks_exist_between") return h.block;
        if (name === "public_privacy_flags") return h.flags;
        if (name === "public_xp_enabled") return { data: false, error: null };
        return { data: [], error: null };
      },
    },
  };
});

const { getPlayerCard } = await import("./player-card.functions");
const { getPlayerPassport } = await import("./player-passport.functions");
type Call = (arg: { data: { userId: string }; context: unknown }) => Promise<unknown>;
const runCard = () =>
  (getPlayerCard as unknown as Call)({ data: { userId: USER }, context: {} }) as Promise<{
    profile: { isMinor: boolean; sport: string | null } | null;
    games: { id: string; location: string | null }[];
    stats: { gamesPlayed: number; gamesHosted: number; upcoming: number; sports: string[] };
  }>;
const runPassport = () =>
  (getPlayerPassport as unknown as Call)({
    data: { userId: USER },
    context: { userId: VIEWER },
  }) as Promise<{
    teams: unknown[];
    upcomingRuns: unknown[];
    accolades: unknown[];
    progress: unknown;
  }>;

/** The database's text, which must never reach the browser. */
const RAW = { message: "permission denied for function public_privacy_flags: secret-value" };
const CARD_WORDS = "Couldn't load this player card. Please try again.";
const PASSPORT_WORDS = "Couldn't load this player's passport. Please try again.";

/** Runs `p`, expecting it to throw `words` with `behind` behind it and none of the database's text. */
async function expectWords(p: Promise<unknown>, words: string, behind: unknown = RAW) {
  const error = await p.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(Error);
  expect((error as Error).message).toBe(words);
  expect((error as Error).message).not.toContain("secret-value");
  expect(failureBehind(error)).toEqual(behind);
}

beforeEach(() => {
  h.cohort = { data: "adult", error: null };
  h.visibility = { data: "public", error: null };
  h.flags = { data: [], error: null };
  h.block = { data: false, error: null };
  h.profileError = null;
  h.queried = [];
});

describe("keepsMinorPrivacyFloor", () => {
  it("only a confirmed adult lifts it", () => {
    expect(keepsMinorPrivacyFloor("adult")).toBe(false);
    for (const c of [
      "child_under_13",
      "teen_13_15",
      "teen_16_17",
      "unknown",
      null,
      undefined,
      "new",
    ]) {
      expect(keepsMinorPrivacyFloor(c)).toBe(true);
    }
  });

  it("a failed lookup keeps it, even with an adult answer", () => {
    expect(keepsMinorPrivacyFloor("adult", true)).toBe(true);
  });

  it("isConfirmedMinorCohort names only the three minor cohorts", () => {
    expect(["child_under_13", "teen_13_15", "teen_16_17"].every(isConfirmedMinorCohort)).toBe(true);
    for (const c of ["adult", "unknown", null, "new"])
      expect(isConfirmedMinorCohort(c)).toBe(false);
  });
});

describe("the public player card", () => {
  it("lists a confirmed adult's upcoming game with its venue", async () => {
    const res = await runCard();
    expect(res.games.map((g) => g.id).sort()).toEqual(["next", "past"]);
    expect(res.games.find((g) => g.id === "next")?.location).toContain("Main St");
    expect(res.profile?.isMinor).toBe(false);
  });

  it("hides upcoming games and venues for no birthday (unknown), without calling them a guardian's athlete", async () => {
    h.cohort = { data: "unknown", error: null };
    const res = await runCard();
    expect(res.games.map((g) => g.id)).toEqual(["past"]);
    expect(res.games[0]?.location).toBeNull();
    expect(res.profile?.isMinor).toBe(false);
  });

  it("fails on a failed age lookup: a minor's card is never shown without the guardian contact", async () => {
    h.cohort = { data: null, error: RAW };
    await expectWords(runCard(), CARD_WORDS);
  });

  it("a confirmed minor keeps the guardian badge and the floor", async () => {
    h.cohort = { data: "teen_16_17", error: null };
    const res = await runCard();
    expect(res.games.map((g) => g.id)).toEqual(["past"]);
    expect(res.profile?.isMinor).toBe(true);
  });
});

describe("the passport on /players/$userId", () => {
  it("reads attendance and runs for a confirmed adult", async () => {
    await runPassport();
    expect(h.queried).toContain("tryout_rsvps");
  });

  it.each([
    ["no birthday (unknown)", { data: "unknown", error: null }],
    ["a failed age lookup", { data: "adult", error: { message: "timeout" } }],
    ["a confirmed minor", { data: "teen_13_15", error: null }],
  ])("shows team badges only for %s", async (_l, cohort) => {
    h.cohort = cohort as typeof h.cohort;
    const res = await runPassport();
    expect(res).toMatchObject({ accolades: [], upcomingRuns: [], progress: null });
    expect(h.queried).not.toContain("tryout_rsvps");
    expect(h.queried).not.toContain("game_participants");
  });
});

describe("what a member hid, on the public player card", () => {
  it("shows games and sports when the member shows them", async () => {
    h.flags = {
      data: [{ user_id: USER, show_sports: true, show_games_played: true }],
      error: null,
    };
    const res = await runCard();
    expect(res.games.map((g) => g.id).sort()).toEqual(["next", "past"]);
    expect(res.stats).toMatchObject({ gamesPlayed: 1, gamesHosted: 2, upcoming: 1 });
    expect(res.stats.sports).toEqual(["Basketball"]);
  });

  it("hides games and sports the member hid", async () => {
    h.flags = {
      data: [{ user_id: USER, show_sports: false, show_games_played: false }],
      error: null,
    };
    const res = await runCard();
    expect(res.games).toEqual([]);
    expect(res.stats).toMatchObject({ gamesPlayed: 0, gamesHosted: 0, upcoming: 0, sports: [] });
    expect(res.profile?.sport).toBeNull();
  });

  it("fails with fixed words when the flags read fails, never showing what may be hidden", async () => {
    h.flags = { data: null, error: RAW };
    await expectWords(runCard(), CARD_WORDS);
  });

  it.each([
    ["visibility", () => (h.visibility = { data: null, error: RAW })],
    ["profile", () => (h.profileError = RAW)],
  ])("fails with fixed words when the %s read fails", async (_l, fail) => {
    fail();
    await expectWords(runCard(), CARD_WORDS);
  });

  it("a profile that is not public is still no card, not an error", async () => {
    h.visibility = { data: "members", error: null };
    const res = await runCard();
    expect(res.profile).toBeNull();
    expect(res.games).toEqual([]);
  });
});

describe("what a member hid, and blocks, on the passport", () => {
  it("reads games played when the member shows them", async () => {
    h.flags = {
      data: [{ user_id: USER, show_sports: true, show_games_played: true }],
      error: null,
    };
    await runPassport();
    expect(h.queried).toContain("game_participants");
  });

  it("does not read games played when the member hid them", async () => {
    h.flags = {
      data: [{ user_id: USER, show_sports: true, show_games_played: false }],
      error: null,
    };
    const res = await runPassport();
    expect(res.upcomingRuns).toEqual([]);
    expect(res.progress).toBeNull();
    expect(h.queried).not.toContain("game_participants");
  });

  it("fails with fixed words when the flags read fails, never reading games played", async () => {
    h.flags = { data: null, error: RAW };
    await expectWords(runPassport(), PASSPORT_WORDS);
    expect(h.queried).not.toContain("game_participants");
    expect(h.queried).not.toContain("team_members");
  });

  it("shows nothing across a block", async () => {
    h.block = { data: true, error: null };
    const res = await runPassport();
    expect(res).toEqual({ teams: [], accolades: [], upcomingRuns: [], progress: null });
    expect(h.queried).not.toContain("team_members");
  });

  it.each([
    ["the block check fails", () => (h.block = { data: null, error: RAW }), RAW],
    [
      "the block check answers nothing",
      () => (h.block = { data: null, error: null }),
      { status: undefined },
    ],
    ["the visibility read fails", () => (h.visibility = { data: null, error: RAW }), RAW],
    ["the profile read fails", () => (h.profileError = RAW), RAW],
  ])("fails with fixed words when %s", async (_l, fail, behind) => {
    fail();
    await expectWords(runPassport(), PASSPORT_WORDS, behind);
    expect(h.queried).not.toContain("team_members");
  });
});
