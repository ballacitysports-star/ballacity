/* eslint-disable @typescript-eslint/no-explicit-any -- hand-rolled Supabase stub */
import { describe, expect, it } from "vitest";
import { failureBehind } from "@/lib/error-report";
import { gatherSignals, normalizeSkillReport, recomputeSkill } from "@/lib/skill-rating.server";

/** What the member reads: the age checks' own sentence, and the rating card's own. */
const COULD_NOT_CHECK = "Could not check your account status. Please try again.";
const COULD_NOT_REFRESH = "Couldn't refresh your rating. Please try again.";

describe("normalizeSkillReport", () => {
  it("rejects output without a headline", () => {
    expect(normalizeSkillReport({})).toBeNull();
    expect(normalizeSkillReport("x")).toBeNull();
  });

  it("caps lengths and list sizes", () => {
    const r = normalizeSkillReport({
      headline: "h".repeat(500),
      whyItMoved: ["a", "b", "c", "d"],
      positions: ["PG", "SG", "SF", "PF"],
      strengths: [1, "", "ok"],
    })!;
    expect(r.headline).toHaveLength(140);
    expect(r.whyItMoved).toHaveLength(3);
    expect(r.positions).toHaveLength(3);
    expect(r.strengths).toEqual(["1", "ok"]);
    expect(r.levelNote).toBe("");
  });
});

/*
 * The service-role client, as far as recomputeSkill uses it. Every read has a name; a name in `failing` answers the
 * way postgrest-js answers a failed call (it does not throw: `{ data: null, error }`).
 */
const SPORT = "Tennis";
const ME = "player-1";
const RECENT = new Date(Date.now() - 5 * 86_400_000).toISOString();

type Read =
  | "age_cohort_of"
  | "own profile"
  | "votes"
  | "game players"
  | "players' profiles"
  | "voters' ratings"
  | "ai_analysis_allowed"
  | "clips";

const READS: Read[] = [
  "own profile",
  "votes",
  "game players",
  "players' profiles",
  "voters' ratings",
  "ai_analysis_allowed",
  "clips",
];

function fakeAdmin(opts: { cohort?: unknown; failing?: Read[] } = {}) {
  const failure = {
    code: "57014",
    message: "canceling statement due to statement timeout",
    details: null,
    hint: null,
  };
  const writes: { table: string; op: string; row?: any; filters: [string, unknown][] }[] = [];
  const asked: Read[] = [];
  const answers: Record<Read, unknown> = {
    age_cohort_of: "cohort" in opts ? opts.cohort : "adult",
    "own profile": { sport_levels: { [SPORT]: { system: "NTRP", tier: "3.5" } } },
    votes: [
      { game_id: "g1", voter_id: "voter-1", vote: 1, created_at: RECENT },
      { game_id: "g1", voter_id: "voter-2", vote: 0, created_at: RECENT },
    ],
    "game players": [
      { game_id: "g1", user_id: ME },
      { game_id: "g1", user_id: "voter-1" },
      { game_id: "g1", user_id: "voter-2" },
    ],
    "players' profiles": [
      { id: "voter-1", sport_levels: { [SPORT]: { system: "NTRP", tier: "4.0" } } },
      { id: "voter-2", sport_levels: { [SPORT]: { system: "NTRP", tier: "4.5" } } },
    ],
    "voters' ratings": [{ user_id: "voter-1", sigma: 6 }],
    ai_analysis_allowed: true,
    clips: [
      {
        ai_sport: SPORT,
        ai_advanced_analytics: { sport: SPORT, ratings: { overall: 72 } },
        completed_at: RECENT,
        created_at: RECENT,
      },
    ],
  };
  const answer = (read: Read) => {
    asked.push(read);
    return opts.failing?.includes(read)
      ? { data: null, error: failure }
      : { data: answers[read], error: null };
  };
  const readOf = (table: string, cols: string): Read => {
    if (table === "profiles") return cols === "sport_levels" ? "own profile" : "players' profiles";
    if (table === "skill_votes") return "votes";
    if (table === "game_participants") return "game players";
    if (table === "skill_ratings") return "voters' ratings";
    if (table === "highlight_reels") return "clips";
    throw new Error(`unexpected read of ${table}`);
  };

  const admin = {
    rpc: async (fn: Read) => answer(fn),
    from(table: string) {
      let cols = "";
      let write: (typeof writes)[number] | null = null;
      const settle = () => (write ? { data: null, error: null } : answer(readOf(table, cols)));
      const chain: any = {
        select(c: string) {
          cols = c;
          return chain;
        },
        delete() {
          write = { table, op: "delete", filters: [] };
          writes.push(write);
          return chain;
        },
        upsert(row: unknown) {
          write = { table, op: "upsert", row, filters: [] };
          writes.push(write);
          return chain;
        },
        eq(col: string, val: unknown) {
          write?.filters.push([col, val]);
          return chain;
        },
        in: () => chain,
        gte: () => chain,
        not: () => chain,
        order: () => chain,
        limit: () => chain,
        maybeSingle: async () => settle(),
        then: (ok: any, ko: any) => Promise.resolve(settle()).then(ok, ko),
      };
      return chain;
    },
  };
  return { admin, writes, asked, failure };
}

describe("recomputeSkill: the age lookup", () => {
  it("keeps every saved rating when the lookup fails, and says it could not check", async () => {
    const db = fakeAdmin({ failing: ["age_cohort_of"] });
    const err = await recomputeSkill(db.admin, ME, SPORT).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe(COULD_NOT_CHECK);
    // The database failure stays behind the words, for error-report-middleware.ts.
    expect(failureBehind(err)).toBe(db.failure);
    expect(db.writes).toEqual([]);
    expect(db.asked).toEqual(["age_cohort_of"]);
  });

  it("keeps every saved rating when the lookup throws", async () => {
    const db = fakeAdmin();
    db.admin.rpc = async () => {
      throw new TypeError("fetch failed");
    };
    await expect(recomputeSkill(db.admin, ME, SPORT)).rejects.toThrow("fetch failed");
    expect(db.writes).toEqual([]);
  });

  // Every answer age_cohort_of gives that is not "adult" (AGE_COHORTS in child-policy.ts), and no answer at all.
  it.each([["child_under_13"], ["teen_13_15"], ["teen_16_17"], ["unknown"], [null]])(
    "deletes the player's ratings when the lookup answers %s",
    async (cohort) => {
      const db = fakeAdmin({ cohort });
      await expect(recomputeSkill(db.admin, ME, SPORT)).resolves.toBeNull();
      expect(db.writes).toEqual([
        { table: "skill_ratings", op: "delete", filters: [["user_id", ME]] },
      ]);
      expect(db.asked).toEqual(["age_cohort_of"]);
    },
  );

  it("stores an adult's rating built from every kind of evidence", async () => {
    const db = fakeAdmin();
    const est = await recomputeSkill(db.admin, ME, SPORT);
    expect(est?.counts).toEqual({ peer: 2, video: 1 });
    expect(est?.contributions.self).toBeGreaterThan(0);
    expect(db.writes).toHaveLength(1);
    expect(db.writes[0]).toMatchObject({
      table: "skill_ratings",
      op: "upsert",
      row: { user_id: ME, sport: SPORT, self_tier: "3.5", mu: est!.mu },
    });
    expect(db.asked).toEqual(["age_cohort_of", ...READS]);
  });
});

describe("recomputeSkill: the evidence", () => {
  it.each(READS.map((r) => [r]))(
    "stores nothing and keeps the saved rating when the %s read fails",
    async (read) => {
      const db = fakeAdmin({ failing: [read] });
      const err = await recomputeSkill(db.admin, ME, SPORT).then(
        () => null,
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toBe(COULD_NOT_REFRESH);
      expect(failureBehind(err)).toBe(db.failure);
      expect(db.writes).toEqual([]);
      // Nothing is read after the failure: the rating is never built from what was read before it.
      expect(db.asked.at(-1)).toBe(read);
    },
  );

  it("gatherSignals throws on a failed read instead of answering with less evidence", async () => {
    const whole = await gatherSignals(fakeAdmin().admin, ME, SPORT);
    expect(whole.signals.map((s) => s.kind).sort()).toEqual(["peer", "peer", "self", "video"]);
    expect(whole.selfTier).toBe("3.5");
    for (const read of READS) {
      await expect(
        gatherSignals(fakeAdmin({ failing: [read] }).admin, ME, SPORT),
        read,
      ).rejects.toThrow(COULD_NOT_REFRESH);
    }
  });
});
