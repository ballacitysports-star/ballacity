/* eslint-disable @typescript-eslint/no-explicit-any -- hand-rolled Supabase stub */
/**
 * The three server functions that recompute a rating (skill.functions.ts), with the real recomputeSkill behind them.
 * A server function is its handler here: the middleware is replaced by a context, the input is validated, then the
 * handler runs. What is checked is what each one does when the age lookup or a read of the evidence fails: no
 * rating is deleted or rebuilt, and no adult is told that ratings are only for adults.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const SPORT = "Tennis";
const REPORT_NOT_AVAILABLE =
  "Skill ratings are available for adults with a level or game history in this sport.";
const COULD_NOT_CHECK = "Could not check your account status. Please try again.";
const COULD_NOT_REFRESH = "Couldn't refresh your rating. Please try again.";
const RECENT = new Date(Date.now() - 5 * 86_400_000).toISOString();

const h = vi.hoisted(() => ({
  /** What age_cohort_of answers; "fail" answers the way postgrest-js answers a failed call. */
  cohort: "adult" as unknown,
  /** Tables whose reads fail. */
  failing: [] as string[],
  rows: {} as Record<string, unknown>,
  writes: [] as { table: string; op: string; filters: [string, unknown][] }[],
  inserted: [] as unknown[],
}));

const FAILURE = { code: "57014", message: "canceling statement due to statement timeout" };

function from(table: string) {
  let write: (typeof h.writes)[number] | null = null;
  const settle = () =>
    write
      ? { data: null, error: null }
      : h.failing.includes(table)
        ? { data: null, error: FAILURE }
        : { data: h.rows[table] ?? null, error: null };
  const chain: any = {
    select: () => chain,
    delete() {
      write = { table, op: "delete", filters: [] };
      h.writes.push(write);
      return chain;
    },
    upsert() {
      write = { table, op: "upsert", filters: [] };
      h.writes.push(write);
      return chain;
    },
    insert: async (row: unknown) => {
      h.inserted.push(row);
      return { error: null };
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
    maybeSingle: async () => {
      const r = settle();
      return Array.isArray(r.data) ? { ...r, data: r.data[0] ?? null } : r;
    },
    then: (ok: any, ko: any) => Promise.resolve(settle()).then(ok, ko),
  };
  return chain;
}

async function rpc(fn: string) {
  if (fn === "age_cohort_of") {
    return h.cohort === "fail" ? { data: null, error: FAILURE } : { data: h.cohort, error: null };
  }
  return { data: false, error: null };
}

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
      handler(fn: (ctx: { context: unknown; data: unknown }) => unknown) {
        return (arg?: { data: unknown }) =>
          fn({
            context: { userId: "player-1", supabase: { from } },
            data: validate(arg?.data),
          });
      },
    };
    return b;
  },
}));
vi.mock("@/integrations/supabase/auth-middleware", () => ({ requireSupabaseAuth: {} }));
vi.mock("@/integrations/supabase/client.server", () => ({ supabaseAdmin: { from, rpc } }));
// The report itself is not under test, and no test here may reach an AI service.
vi.mock("@/lib/ai/session.server", () => ({
  withAiSession: async () => {
    throw new Error("No AI call in this test.");
  },
}));

const { generateMySkillReport, refreshMySkill, submitSkillVote } =
  await import("@/lib/skill.functions");

const deletes = () => h.writes.filter((w) => w.op === "delete");

beforeEach(() => {
  h.cohort = "adult";
  h.failing = [];
  h.writes = [];
  h.inserted = [];
  h.rows = {
    hosted_games: { sport: SPORT },
    profiles: { sport_levels: { [SPORT]: { system: "NTRP", tier: "3.5" } } },
    skill_votes: [
      { sport: SPORT, game_id: "g1", voter_id: "player-1", vote: 1, created_at: RECENT },
    ],
    skill_ratings: [],
    highlight_reels: [],
  };
});

describe("when the age lookup fails", () => {
  beforeEach(() => {
    h.cohort = "fail";
  });

  it("generateMySkillReport says it could not check, not that ratings are for adults only", async () => {
    await expect(generateMySkillReport({ data: { sport: SPORT } })).rejects.toThrow(
      COULD_NOT_CHECK,
    );
    expect(h.writes).toEqual([]);
  });

  it("refreshMySkill fails and keeps every saved rating", async () => {
    await expect(refreshMySkill()).rejects.toThrow(COULD_NOT_CHECK);
    expect(h.writes).toEqual([]);
  });

  it("submitSkillVote keeps the vote and every saved rating", async () => {
    await expect(
      submitSkillVote({ data: { gameId: "g1", subjectId: "player-2", vote: 1 } }),
    ).resolves.toEqual({ ok: true, duplicate: false });
    expect(h.inserted).toHaveLength(1);
    expect(h.writes).toEqual([]);
  });
});

describe("when a read of an adult's evidence fails", () => {
  beforeEach(() => {
    h.failing = ["profiles"];
  });

  it("generateMySkillReport says it could not refresh, not that ratings are for adults only", async () => {
    await expect(generateMySkillReport({ data: { sport: SPORT } })).rejects.toThrow(
      COULD_NOT_REFRESH,
    );
    expect(h.writes).toEqual([]);
  });

  it("submitSkillVote keeps the vote and stores no rating", async () => {
    await expect(
      submitSkillVote({ data: { gameId: "g1", subjectId: "player-2", vote: 1 } }),
    ).resolves.toEqual({ ok: true, duplicate: false });
    expect(h.writes).toEqual([]);
  });
});

describe("when the lookup answers that the player is not an adult", () => {
  beforeEach(() => {
    h.cohort = "teen_16_17";
  });

  it("generateMySkillReport refuses and deletes the player's ratings", async () => {
    await expect(generateMySkillReport({ data: { sport: SPORT } })).rejects.toThrow(
      REPORT_NOT_AVAILABLE,
    );
    expect(deletes()).toEqual([
      { table: "skill_ratings", op: "delete", filters: [["user_id", "player-1"]] },
    ]);
  });

  it("refreshMySkill rates nothing and deletes the player's ratings", async () => {
    await expect(refreshMySkill()).resolves.toEqual({ updated: 0 });
    expect(deletes().length).toBeGreaterThan(0);
    expect(h.writes.every((w) => w.op === "delete")).toBe(true);
  });

  it("submitSkillVote deletes the subject's ratings", async () => {
    await expect(
      submitSkillVote({ data: { gameId: "g1", subjectId: "player-2", vote: 1 } }),
    ).resolves.toEqual({ ok: true, duplicate: false });
    expect(deletes()).toEqual([
      { table: "skill_ratings", op: "delete", filters: [["user_id", "player-2"]] },
    ]);
  });
});
