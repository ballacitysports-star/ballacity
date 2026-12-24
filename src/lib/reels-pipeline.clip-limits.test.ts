import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeDb, type Query, type Row } from "@/lib/reel-safety-test-db";
import {
  DEFAULT_AI_FEATURES,
  DEFAULT_AI_LIMITS,
  DEFAULT_AI_PRICING,
  DEFAULT_AI_PROVIDER,
  type AiConfig,
} from "@/lib/ai/config";
import { DEFAULT_MONETIZATION_CONFIG } from "@/lib/monetization/config";
import { errorInsteadOf, failureBehind } from "@/lib/error-report";

/**
 * The reel pipeline's clip-length backstop when the member's subscriptions can't be read. A failed read is not the
 * free tier: the reel is neither refused with the plan's sentence nor failed, and is left as it was for a later run.
 * An answer with no rows is still the free tier, and a paid row its own tier. The worker passes over such a reel,
 * untouched, and goes on with the rest of the batch; any other throw still ends its run. The tier lookup, the limits,
 * the backstop and the worker are the real ones; the settings rows are stood in (billing on, a shorter free clip
 * limit), the database is the in-memory stand-in, and a reel already under way (attempts > 0) is run by a stand-in.
 */
const h = vi.hoisted(() => ({
  db: null as unknown as ReturnType<typeof import("@/lib/reel-safety-test-db").fakeDb>,
  config: null as unknown,
  resume: vi.fn(),
}));

vi.mock("@/integrations/supabase/client.server", () => ({
  get supabaseAdmin() {
    return h.db.client;
  },
}));
vi.mock("@/lib/ai/settings.server", () => ({ loadAiConfig: async () => h.config }));
vi.mock("@/lib/monetization/settings.server", () => ({
  MONETIZATION_SETTING_KEY: "monetization",
  invalidateMonetizationConfigCache: () => {},
  loadMonetizationConfig: async () => ({
    ...DEFAULT_MONETIZATION_CONFIG,
    access: { ...DEFAULT_MONETIZATION_CONFIG.access, platformFreeMode: false },
  }),
}));
vi.mock("@/lib/worker-auth.server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/worker-auth.server")>();
  return { ...actual, authorizeWorker: async () => "ok" };
});
// The real wrapper answers 500 and files the failure; here the throw itself is checked.
vi.mock("@/lib/worker-failure-report.server", () => ({
  REELS_WORKER: { job: "process-highlight-reels", route: "/api/public/reels/process" },
  reportingWorkerFailures: (_worker: unknown, handler: unknown) => handler,
}));

// processReel runs for real on a new reel; a reel already under way needs no tier read and is stood in.
vi.mock("@/lib/reels-pipeline.server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/reels-pipeline.server")>();
  return {
    ...actual,
    processReel: (...args: Parameters<typeof actual.processReel>) =>
      args[0].attempts > 0 ? h.resume(args[0]) : actual.processReel(...args),
  };
});

const { MAX_ATTEMPTS, isClipLimitsReadFailure, processReel, rejectIfOverClipLimits } =
  await import("@/lib/reels-pipeline.server");
const { Route } = await import("@/routes/api/public/reels/process");

const TRY_AGAIN = "Couldn't load this account's AI settings. Please try again.";
const OVER_FREE_LIMIT = "This clip is 2:00 long. Your plan allows clips up to 1:00.";

type Handler = (ctx: { request: Request }) => Promise<Response>;
const post = (Route as unknown as { options: { server: { handlers: { POST: Handler } } } }).options
  .server.handlers.POST;
const runWorker = () =>
  post({
    request: new Request("https://app.example/api/public/reels/process", { method: "POST" }),
  });
async function answerOf(response: Promise<Response>) {
  const res = await response;
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}
const READ_FAILED_LOG = "[reels/process] reading a reel's clip limits failed";

/** A fresh two-minute reel: over the free tier's one minute, under the paid tier's five. */
function freshReel(): Row {
  return {
    id: "r1",
    user_id: "u1",
    title: "Clip",
    video_path: "u1/clip.mp4",
    status: "processing",
    attempts: 0,
    processing_step: "pending",
    step_progress: null,
    processing_started_at: null,
    error_message: null,
    failed_at: null,
    game_id: null,
    media_meta: { original: { durationSeconds: 120 } },
    frame_times: [],
    frame_paths: [],
  };
}

/** A reel already under way: it has used an attempt, so the backstop doesn't check it and reads no tier. */
function underWay(id: string, userId: string): Row {
  return {
    ...freshReel(),
    id,
    user_id: userId,
    video_path: `${userId}/clip.mp4`,
    attempts: 1,
    processing_step: "analyze",
  };
}

function setup(subscriptions: Row[] = [], reels: Row[] = [freshReel()]) {
  h.db = fakeDb({ highlight_reels: reels, subscriptions });
  return h.db;
}
const failSubscriptionsRead = (q: Query) => q.table === "subscriptions" && q.action === "select";
const reelRow = (id = "r1") => h.db.rows("highlight_reels").find((r) => r.id === id)!;
const untouched = (id = "r1") =>
  expect(reelRow(id)).toMatchObject({
    status: "processing",
    attempts: 0,
    error_message: null,
    failed_at: null,
    processing_started_at: null,
  });

beforeEach(() => {
  const config: AiConfig = {
    features: structuredClone(DEFAULT_AI_FEATURES),
    limits: structuredClone(DEFAULT_AI_LIMITS),
    provider: { ...DEFAULT_AI_PROVIDER },
    pricing: structuredClone(DEFAULT_AI_PRICING),
  };
  config.limits.free.maxVideoSeconds = 60;
  config.limits.premium.maxVideoSeconds = 300;
  h.config = config;
  h.resume.mockReset();
  h.resume.mockImplementation(async (r: Row) => ({ id: r.id, status: "completed" }));
  vi.stubEnv("LOVABLE_API_KEY", "test-key");
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("clip-length backstop when the subscriptions read fails", () => {
  it("fails to be tried again: the reel is neither refused nor failed", async () => {
    const db = setup();
    db.fail = failSubscriptionsRead;
    await expect(rejectIfOverClipLimits(db.client, freshReel() as never)).rejects.toThrow(
      TRY_AGAIN,
    );
    expect(db.writes("highlight_reels")).toEqual([]);
    untouched();
  });

  it("processReel stops before claiming the reel, so a later run starts it afresh", async () => {
    const db = setup();
    db.fail = failSubscriptionsRead;
    await expect(processReel(freshReel() as never, db.client, "key")).rejects.toThrow(TRY_AGAIN);
    expect(db.writes("highlight_reels")).toEqual([]);
    expect(db.rows("notifications")).toEqual([]);
    untouched();
  });

  it("the throw is recognised as a failed clip-limits read, with the failed read still behind it", async () => {
    const db = setup();
    db.fail = failSubscriptionsRead;
    const err = await rejectIfOverClipLimits(db.client, freshReel() as never).catch(
      (e: unknown) => e,
    );
    expect(isClipLimitsReadFailure(err)).toBe(true);
    expect(failureBehind(err)).toMatchObject({ code: "XX000" });
    // Recognised by where it was thrown, never by its words.
    expect(isClipLimitsReadFailure(new Error(TRY_AGAIN))).toBe(false);
    expect(isClipLimitsReadFailure(errorInsteadOf(new Error("fetch failed"), TRY_AGAIN))).toBe(
      false,
    );
    expect(isClipLimitsReadFailure(TRY_AGAIN)).toBe(false);
  });

  it("the worker leaves the reel for a later run, never failing it with the plan's sentence", async () => {
    const db = setup();
    db.fail = failSubscriptionsRead;
    db.rpc = async (fn) => ({ data: fn === "ai_analysis_allowed", error: null });
    expect(await answerOf(runWorker())).toEqual({
      status: 500,
      body: { error: "clip_limits_read_failed", processed: 0, skipped: 1, results: [] },
    });
    expect(db.writes("highlight_reels")).toEqual([]);
    untouched();
    // Only the database code and the failure's type are logged, never its text.
    expect(console.error).toHaveBeenCalledWith(READ_FAILED_LOG, "XX000", "object");
  });

  it.each([
    [
      "a read that throws is logged by its error name",
      (db: ReturnType<typeof setup>) => {
        const from = db.client.from;
        db.client.from = (table: string) => {
          if (table === "subscriptions") throw new TypeError("fetch failed");
          return from(table);
        };
      },
      "TypeError",
    ],
    [
      "a read that answers no list is logged by its type",
      (db: ReturnType<typeof setup>) => {
        const from = db.client.from;
        db.client.from = (table: string) => {
          if (table !== "subscriptions") return from(table);
          const query = { select: () => query, eq: async () => ({ data: null, error: null }) };
          return query as unknown as ReturnType<typeof from>;
        };
      },
      "string",
    ],
  ])("%s, with no code and none of its text", async (_name, breakRead, name) => {
    const db = setup();
    breakRead(db);
    db.rpc = async (fn) => ({ data: fn === "ai_analysis_allowed", error: null });
    expect(await answerOf(runWorker())).toMatchObject({
      status: 500,
      body: { error: "clip_limits_read_failed", processed: 0, skipped: 1 },
    });
    untouched();
    expect(console.error).toHaveBeenCalledWith(READ_FAILED_LOG, undefined, name);
    const logged = vi.mocked(console.error).mock.calls.flat().map(String).join(" ");
    expect(logged).not.toContain("fetch failed");
    expect(logged).not.toContain("no rows read");
  });

  it("the worker does the same when its AI permission check failed too: no attempt is used", async () => {
    const db = setup();
    db.fail = failSubscriptionsRead;
    db.rpc = async () => ({ data: null, error: { message: "fetch failed", code: "" } });
    expect(await answerOf(runWorker())).toEqual({
      status: 500,
      body: {
        error: "ai_gate_check_failed; clip_limits_read_failed",
        processed: 0,
        skipped: 1,
        results: [],
      },
    });
    expect(db.writes("highlight_reels")).toEqual([]);
    untouched();
  });
});

describe("the worker goes on past a reel whose clip limits can't be read", () => {
  it("the next reel, which needs no tier read, still runs; the new reel is left untouched", async () => {
    const db = setup([], [freshReel(), underWay("r2", "u2")]);
    db.fail = failSubscriptionsRead;
    db.rpc = async (fn) => ({ data: fn === "ai_analysis_allowed", error: null });
    expect(await answerOf(runWorker())).toEqual({
      status: 500,
      body: {
        error: "clip_limits_read_failed",
        processed: 1,
        skipped: 1,
        results: [{ id: "r2", status: "completed" }],
      },
    });
    expect(h.resume).toHaveBeenCalledTimes(1);
    expect(h.resume.mock.calls[0][0]).toMatchObject({ id: "r2", user_id: "u2" });
    expect(db.writes("highlight_reels")).toEqual([]);
    untouched();
  });

  it("with the AI permission check failing too, the new reel uses no attempt and the next reel waits as before", async () => {
    const db = setup([], [freshReel(), underWay("r2", "u2")]);
    db.fail = failSubscriptionsRead;
    db.rpc = async () => ({ data: null, error: { message: "fetch failed", code: "" } });
    const before = Date.now();
    expect(await answerOf(runWorker())).toEqual({
      status: 500,
      body: {
        error: "ai_gate_check_failed; clip_limits_read_failed",
        processed: 0,
        skipped: 2,
        results: [],
      },
    });
    untouched();
    expect(reelRow("r2")).toMatchObject({ status: "processing", attempts: 2, error_message: null });
    expect(Date.parse(reelRow("r2").processing_started_at as string)).toBeGreaterThanOrEqual(
      before,
    );
    expect(h.resume).not.toHaveBeenCalled();
  });

  it("a new reel never uses its attempts while its limits can't be read, and is checked once they can", async () => {
    const db = setup();
    db.rpc = async () => ({ data: null, error: { message: "fetch failed", code: "" } });
    db.fail = failSubscriptionsRead;
    for (let run = 0; run < MAX_ATTEMPTS + 1; run += 1) {
      expect((await runWorker()).status).toBe(500);
      untouched();
    }
    // The read works again: the backstop checks the reel, as it would have on its first run.
    db.fail = () => false;
    await runWorker();
    expect(reelRow()).toMatchObject({
      status: "failed",
      attempts: MAX_ATTEMPTS,
      error_message: OVER_FREE_LIMIT,
    });
  });

  it.each([
    ["an ordinary error", () => new Error("provider down")],
    ["an error with the same words", () => errorInsteadOf(new Error("fetch failed"), TRY_AGAIN)],
  ])("any other throw from processReel still ends the run: %s", async (_name, thrown) => {
    const db = setup([], [underWay("r2", "u2"), underWay("r3", "u3")]);
    db.rpc = async (fn) => ({ data: fn === "ai_analysis_allowed", error: null });
    const error = thrown();
    h.resume.mockImplementationOnce(async () => {
      throw error;
    });
    await expect(runWorker()).rejects.toBe(error);
    expect(h.resume).toHaveBeenCalledTimes(1);
    expect(vi.mocked(console.error).mock.calls.map(([first]) => first)).not.toContain(
      READ_FAILED_LOG,
    );
  });

  it.each([
    ["the AI permission check said yes", { data: true, error: null }],
    [
      "the AI permission check failed",
      { data: null, error: { message: "fetch failed", code: "" } },
    ],
  ])("a throw from the backstop's own write still ends the run: %s", async (_name, answer) => {
    // Limits read fine (no rows: free), so the two-minute clip is refused, and that write throws.
    const db = setup([], [freshReel(), underWay("r2", "u2")]);
    db.rpc = async () => answer;
    const down = new Error("socket hang up");
    const from = db.client.from;
    db.client.from = (table: string) => {
      const query = from(table);
      const update = query.update;
      query.update = (values: Row) => {
        if (values.error_message === OVER_FREE_LIMIT) throw down;
        return update(values);
      };
      return query;
    };
    await expect(runWorker()).rejects.toBe(down);
    expect(h.resume).not.toHaveBeenCalled();
    expect(reelRow("r2")).toMatchObject({ attempts: 1, processing_started_at: null });
  });
});

describe("clip-length backstop when the subscriptions read answers", () => {
  it("no rows is the free tier: an over-long clip is refused with the plan's sentence", async () => {
    const db = setup([]);
    expect(await rejectIfOverClipLimits(db.client, freshReel() as never)).toBe(true);
    expect(reelRow()).toMatchObject({
      status: "failed",
      attempts: MAX_ATTEMPTS,
      error_message: OVER_FREE_LIMIT,
    });
  });

  it("a paid row is its paid tier: the same clip is not refused", async () => {
    const db = setup([
      {
        user_id: "u1",
        status: "active",
        price_id: "ai_highlight_reel_monthly",
        tier: null,
        current_period_end: null,
      },
    ]);
    expect(await rejectIfOverClipLimits(db.client, freshReel() as never)).toBe(false);
    expect(db.writes("highlight_reels")).toEqual([]);
    untouched();
  });
});
