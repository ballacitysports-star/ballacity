import { beforeEach, describe, expect, it, vi } from "vitest";
import { fakeDb, type Query, type Row } from "@/lib/reel-safety-test-db";
import {
  DEFAULT_AI_FEATURES,
  DEFAULT_AI_LIMITS,
  DEFAULT_AI_PRICING,
  DEFAULT_AI_PROVIDER,
  type AiConfig,
} from "@/lib/ai/config";
import { DEFAULT_MONETIZATION_CONFIG } from "@/lib/monetization/config";
import { failureBehind } from "@/lib/error-report";

/**
 * processMyReels (the reels tab's resume, and its sweep once per visit) when the member's subscriptions can't be
 * read. The tier is read just before each reel is claimed: a failed read throws the try-again error, with the failed
 * read behind it for the server-function reporter, and the reel is not claimed, so it uses no attempt and keeps its
 * error message. With the read working, each reel is claimed and run inside the AI gate as before. The server function,
 * the gate, the tier lookup, the claim and the clip-length backstop are the real ones; the settings rows are stood
 * in (billing on), the database is the in-memory stand-in, and the pipeline run itself is stood in.
 */
const h = vi.hoisted(() => ({
  db: null as unknown as ReturnType<typeof import("@/lib/reel-safety-test-db").fakeDb>,
  config: null as unknown,
  run: vi.fn(),
  rpcs: [] as string[],
}));

// A server function is its handler here: the input is validated, then the handler runs as member u1.
vi.mock("@tanstack/react-start", () => ({
  createServerFn: () => {
    let validate = (d: unknown) => d;
    const b = {
      middleware: () => b,
      inputValidator(fn: (d: unknown) => unknown) {
        validate = fn;
        return b;
      },
      handler(fn: (ctx: { data: unknown; context: unknown }) => unknown) {
        return (arg: { data: unknown }) =>
          fn({ data: validate(arg.data), context: { userId: "u1" } });
      },
    };
    return b;
  },
}));
vi.mock("@/integrations/supabase/auth-middleware", () => ({ requireSupabaseAuth: {} }));
vi.mock("@/integrations/supabase/client.server", () => ({
  get supabaseAdmin() {
    return h.db.client;
  },
}));
vi.mock("@/lib/audit-log.server", () => ({ logAdminAction: vi.fn(async () => {}) }));
vi.mock("@/lib/ai/settings.server", () => ({ loadAiConfig: async () => h.config }));
vi.mock("@/lib/monetization/settings.server", () => ({
  MONETIZATION_SETTING_KEY: "monetization",
  invalidateMonetizationConfigCache: () => {},
  loadMonetizationConfig: async () => ({
    ...DEFAULT_MONETIZATION_CONFIG,
    access: { ...DEFAULT_MONETIZATION_CONFIG.access, platformFreeMode: false },
  }),
}));
// Everything up to the pipeline run is real; the run itself is stood in.
vi.mock("@/lib/reels-pipeline.server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/reels-pipeline.server")>();
  return { ...actual, processReel: (...args: unknown[]) => h.run(...args) };
});

const { processMyReels } = await import("@/lib/reels.functions");
const { MAX_ATTEMPTS } = await import("@/lib/reels-pipeline.server");

const TRY_AGAIN = "Couldn't load this account's AI settings. Please try again.";
const EARLIER_FAILURE = "AI couldn't finish that. Please try again.";

type Answer = { processed: number; results: unknown[] };
const call = (data: { reelId?: string } = {}) =>
  (processMyReels as unknown as (arg: { data: unknown }) => Promise<Answer>)({ data });

/** A reel already under way: it has used an attempt, so the clip-length backstop reads no tier for it. */
function underWay(): Row {
  return {
    id: "r1",
    user_id: "u1",
    title: "Clip",
    video_path: "u1/clip.mp4",
    status: "processing",
    attempts: 1,
    processing_step: "analyze",
    step_progress: null,
    processing_started_at: null,
    error_message: null,
    failed_at: null,
    game_id: null,
    media_meta: { original: { durationSeconds: 30 } },
    frame_times: [],
    frame_paths: [],
  };
}
/** A reel whose last run failed and can be resumed: the reels tab's Try again. */
function failedOnce(): Row {
  return {
    ...underWay(),
    id: "r2",
    video_path: "u1/second.mp4",
    status: "failed",
    processing_step: "timeline",
    error_message: EARLIER_FAILURE,
    failed_at: "2026-12-17T10:00:00.000Z",
  };
}
/** A new reel: the backstop reads the tier for it before claiming it. */
function fresh(): Row {
  return {
    ...underWay(),
    id: "r3",
    video_path: "u1/third.mp4",
    attempts: 0,
    processing_step: "pending",
  };
}

function setup(reels: Row[], subscriptions: Row[] = []) {
  h.db = fakeDb({ highlight_reels: reels, subscriptions });
  h.rpcs = [];
  h.db.rpc = async (fn) => {
    h.rpcs.push(fn);
    if (fn === "age_cohort_of") return { data: "adult", error: null };
    if (fn === "child_features_locked") return { data: false, error: null };
    if (fn === "ai_analysis_allowed") return { data: true, error: null };
    if (fn === "ai_reserve_quota") return { data: { allowed: true, job_id: "job-1" }, error: null };
    return { data: null, error: { message: `rpc ${fn} not stubbed`, code: "X" } };
  };
  return h.db;
}
const failSubscriptionsRead = (q: Query) => q.table === "subscriptions" && q.action === "select";
const reelRow = (id: string) => h.db.rows("highlight_reels").find((r) => r.id === id)!;
const subscriptionReads = () =>
  h.db.queries.filter((q) => q.table === "subscriptions" && q.action === "select");

/** Every reel as it was seeded: not claimed, no attempt used, its error message kept. */
function allUntouched() {
  expect(h.db.writes("highlight_reels")).toEqual([]);
  expect(reelRow("r1")).toMatchObject({
    status: "processing",
    attempts: 1,
    processing_started_at: null,
    error_message: null,
  });
  expect(reelRow("r2")).toMatchObject({
    status: "failed",
    attempts: 1,
    processing_started_at: null,
    error_message: EARLIER_FAILURE,
  });
  expect(reelRow("r3")).toMatchObject({
    status: "processing",
    attempts: 0,
    processing_started_at: null,
    error_message: null,
  });
}

beforeEach(() => {
  const config: AiConfig = {
    features: structuredClone(DEFAULT_AI_FEATURES),
    limits: structuredClone(DEFAULT_AI_LIMITS),
    provider: { ...DEFAULT_AI_PROVIDER },
    pricing: structuredClone(DEFAULT_AI_PRICING),
  };
  h.config = config;
  h.run.mockReset();
  h.run.mockImplementation(async (reel: Row) => ({ id: reel.id, status: "completed" }));
  vi.stubEnv("LOVABLE_API_KEY", "test-key");
});

describe("processMyReels when the subscriptions read fails", () => {
  it("the sweep throws the try-again error before claiming any reel: no attempt is used, no message is lost", async () => {
    const db = setup([underWay(), failedOnce(), fresh()]);
    db.fail = failSubscriptionsRead;
    const err = await call().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe(TRY_AGAIN);
    // The server-function reporter files the failed read behind the words.
    expect(failureBehind(err)).toEqual({ message: "select subscriptions failed", code: "XX000" });
    allUntouched();
    expect(h.run).not.toHaveBeenCalled();
    // No AI job was opened, so no quota was reserved.
    expect(h.rpcs).not.toContain("ai_reserve_quota");
  });

  it("resuming one failed reel does the same: it keeps its message and its attempts", async () => {
    const db = setup([underWay(), failedOnce(), fresh()]);
    db.fail = failSubscriptionsRead;
    await expect(call({ reelId: "r2" })).rejects.toThrow(TRY_AGAIN);
    allUntouched();
    expect(h.run).not.toHaveBeenCalled();
  });

  it("a read that throws (a network failure) does the same, with that failure behind the words", async () => {
    const db = setup([underWay(), failedOnce(), fresh()]);
    const down = new TypeError("fetch failed");
    const from = db.client.from;
    db.client.from = (table: string) => {
      if (table === "subscriptions") throw down;
      return from(table);
    };
    const err = await call().catch((e: unknown) => e);
    expect((err as Error).message).toBe(TRY_AGAIN);
    expect(failureBehind(err)).toBe(down);
    allUntouched();
  });

  it("a read that fails partway through a sweep stops it before the next reel is claimed", async () => {
    const db = setup([underWay(), failedOnce()]);
    // The first reel runs while the read works; the read fails from then on.
    h.run.mockImplementation(async (reel: Row) => {
      db.fail = failSubscriptionsRead;
      return { id: reel.id, status: "completed" };
    });
    await expect(call()).rejects.toThrow(TRY_AGAIN);
    expect(h.run).toHaveBeenCalledTimes(1);
    expect(reelRow("r1")).toMatchObject({ status: "processing", attempts: 2 });
    // The second reel keeps its attempts and its message.
    expect(reelRow("r2")).toMatchObject({
      status: "failed",
      attempts: 1,
      processing_started_at: null,
      error_message: EARLIER_FAILURE,
    });
  });

  it("calls during the outage never use up a reel's attempts; once the read works it is claimed and run", async () => {
    const db = setup([underWay()]);
    db.fail = failSubscriptionsRead;
    for (let i = 0; i < MAX_ATTEMPTS + 1; i += 1) {
      await expect(call({ reelId: "r1" })).rejects.toThrow(TRY_AGAIN);
      expect(reelRow("r1")).toMatchObject({ attempts: 1, processing_started_at: null });
    }
    expect(db.writes("highlight_reels")).toEqual([]);
    db.fail = () => false;
    expect(await call({ reelId: "r1" })).toEqual({
      processed: 1,
      results: [{ id: "r1", status: "completed" }],
    });
    expect(reelRow("r1")).toMatchObject({ status: "processing", attempts: 2 });
    expect(h.run).toHaveBeenCalledTimes(1);
  });
});

describe("processMyReels when the subscriptions read answers, as before", () => {
  it.each([
    ["no rows: the free tier", [] as Row[], "free"],
    [
      "a paid row: its tier",
      [
        {
          user_id: "u1",
          status: "active",
          price_id: "ai_highlight_reel_monthly",
          tier: null,
          current_period_end: null,
        },
      ],
      "premium",
    ],
  ])(
    "each reel is claimed, then run inside the AI gate (%s)",
    async (_name, subscriptions, tier) => {
      const db = setup([underWay(), failedOnce(), fresh()], subscriptions);
      const before = Date.now();
      expect(await call()).toEqual({
        processed: 3,
        results: [
          { id: "r1", status: "completed" },
          { id: "r2", status: "completed" },
          { id: "r3", status: "completed" },
        ],
      });
      for (const [id, attempts] of [
        ["r1", 2],
        ["r2", 2],
        ["r3", 1],
      ] as const) {
        const row = reelRow(id);
        expect(row).toMatchObject({ attempts, error_message: null });
        expect(Date.parse(row.processing_started_at as string)).toBeGreaterThanOrEqual(before);
      }
      expect(h.run).toHaveBeenCalledTimes(3);
      for (const [index, id] of ["r1", "r2", "r3"].entries()) {
        expect(h.run.mock.calls[index]).toEqual([
          expect.objectContaining({ id }),
          db.client,
          "test-key",
          expect.objectContaining({ userId: "u1", feature: "reel_pipeline", jobId: "job-1", tier }),
          true,
        ]);
      }
      expect(h.rpcs.filter((fn) => fn === "ai_reserve_quota")).toHaveLength(3);
    },
  );

  it("a new reel over the plan's clip length is still refused by the backstop, not claimed", async () => {
    const db = setup([{ ...fresh(), media_meta: { original: { durationSeconds: 600 } } }]);
    expect(await call()).toEqual({ processed: 1, results: [{ id: "r3", status: "rejected" }] });
    expect(reelRow("r3")).toMatchObject({ status: "failed", attempts: MAX_ATTEMPTS });
    expect(h.run).not.toHaveBeenCalled();
    expect(h.rpcs).not.toContain("ai_reserve_quota");
    expect(db.writes("highlight_reels")).toHaveLength(1);
  });

  it("with nothing to run, no tier is read, so a failing read changes nothing", async () => {
    const db = setup([{ ...underWay(), status: "completed" }]);
    db.fail = failSubscriptionsRead;
    expect(await call()).toEqual({ processed: 0, results: [] });
    expect(subscriptionReads()).toEqual([]);
    expect(db.writes("highlight_reels")).toEqual([]);
  });
});
