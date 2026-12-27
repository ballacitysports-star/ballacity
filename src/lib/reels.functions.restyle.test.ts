import { beforeEach, describe, expect, it, vi } from "vitest";
import { fakeDb, type Row } from "@/lib/reel-safety-test-db";
import {
  DEFAULT_AI_FEATURES,
  DEFAULT_AI_LIMITS,
  DEFAULT_AI_PRICING,
  DEFAULT_AI_PROVIDER,
  type AiConfig,
} from "@/lib/ai/config";
import { AI_ERROR_MESSAGES } from "@/lib/ai/errors";

/**
 * regenerateReelStyle ("Regenerate with this style" on a finished reel) runs inside the AI gate as the restyle
 * preview does: its AI calls count toward the member's restyle allowance, and a refusal comes before the reel is
 * reset, so the finished reel stays as it was. The server functions, the gate, the session, the pipeline and the reel
 * package are the real ones; the AI provider and the safety checks are stood in, and the database is the in-memory
 * stand-in.
 */
const h = vi.hoisted(() => ({
  db: null as unknown as ReturnType<typeof import("@/lib/reel-safety-test-db").fakeDb>,
  config: null as unknown,
  answer: vi.fn(),
  screen: vi.fn(),
  reserve: vi.fn(),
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
          fn({ data: validate(arg.data), context: { userId: "u1", supabase: h.db.client } });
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
vi.mock("@/lib/ai/gateway.server", () => ({
  createLovableGatewayProvider: () => ({
    name: "lovable",
    generateStructured: (...args: unknown[]) => h.answer(...args),
    moderateText: (...args: unknown[]) => h.screen(...args),
  }),
}));
vi.mock("@/lib/ai/moderation.server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ai/moderation.server")>()),
  moderateAiFields: async () => ({ values: {}, blocked: [], review: [], unavailable: false }),
  checkReelFrameSafety: async () => ({
    safe: true,
    csam: false,
    categories: [],
    unavailable: false,
  }),
}));

const { previewReelStyle, regenerateReelStyle } = await import("@/lib/reels.functions");

const STYLE = { vibe: "cinematic", pacing: "slowburn", overlayTheme: "minimal" };
const call = (serverFn: unknown) =>
  (serverFn as (arg: { data: unknown }) => Promise<Row>)({ data: { reelId: "r1", style: STYLE } });
const restyle = () => call(regenerateReelStyle);
const preview = () => call(previewReelStyle);

/** A finished reel, with the analysis of its footage and the copy written for it. */
function finished(): Row {
  return {
    id: "r1",
    user_id: "u1",
    title: "Clip",
    video_path: "u1/clip.mp4",
    status: "completed",
    attempts: 1,
    processing_step: "completed",
    step_progress: {
      sport: "basketball",
      analysis: { summary: "A layup in traffic." },
      moments: [{ t: 1, label: "Layup" }],
      duration: 12,
      ai_title: "Old title",
    },
    style_prefs: { vibe: "hype", pacing: "punchy", overlayTheme: "bold" },
    ai_title: "Old title",
    ai_caption: "Old caption",
    ai_hashtags: ["old"],
    ai_overlays: [{ at: "0:01", text: "Old" }],
    thumbnail_path: "u1/thumb.jpg",
    hidden_at: null,
    game_id: null,
    media_meta: { original: { durationSeconds: 12 } },
    frame_times: [],
    frame_paths: [],
  };
}

function setup(reel: Row = finished()) {
  h.db = fakeDb({ highlight_reels: [reel] });
  h.db.rpc = async (fn, args) => {
    if (fn === "age_cohort_of") return { data: "adult", error: null };
    if (fn === "child_features_locked") return { data: false, error: null };
    if (fn === "ai_analysis_allowed") return { data: true, error: null };
    if (fn === "ai_reserve_quota") return { data: h.reserve(args), error: null };
    return { data: null, error: { message: `rpc ${fn} not stubbed`, code: "X" } };
  };
  return h.db;
}
const screened = (verdict: string) => ({
  verdict,
  categories: [],
  model: "m",
  usage: { inputTokens: 1, outputTokens: 1 },
});
const reelRow = () => h.db.rows("highlight_reels")[0];
/** What was used of the member's allowance; the safety checks are never counted against it. */
const usage = () =>
  h.db.rows("ai_usage_events").filter((r) => !String(r.feature).endsWith("_moderation"));

beforeEach(() => {
  const config: AiConfig = {
    features: structuredClone(DEFAULT_AI_FEATURES),
    limits: structuredClone(DEFAULT_AI_LIMITS),
    provider: { ...DEFAULT_AI_PROVIDER },
    pricing: structuredClone(DEFAULT_AI_PRICING),
  };
  h.config = config;
  h.reserve.mockReset();
  h.reserve.mockReturnValue({ allowed: true, job_id: "job-1" });
  h.answer.mockReset();
  h.answer.mockImplementation(async () => ({
    data: {
      title: "New title",
      caption: "New caption",
      hashtags: ["new"],
      overlays: [{ at: "0:01", text: "New" }],
    },
    model: "m",
    usage: { inputTokens: 10, outputTokens: 5 },
  }));
  h.screen.mockReset();
  h.screen.mockImplementation(async () => screened("allow"));
  vi.stubEnv("LOVABLE_API_KEY", "test-key");
});

describe("previewing a style", () => {
  it("counts every AI call it makes, the on-screen text's included, and changes nothing", async () => {
    const db = setup();
    expect(await preview()).toMatchObject({
      ai_title: "New title",
      overlays: [{ at: "0:01", text: "New" }],
    });
    expect(h.answer.mock.calls.length).toBeGreaterThan(5);
    expect(usage()).toHaveLength(h.answer.mock.calls.length);
    expect(reelRow()).toEqual(finished());
    expect(db.writes("highlight_reels")).toEqual([]);
  });

  it("shows no on-screen text that doesn't pass the safety check", async () => {
    setup();
    h.screen.mockImplementation(async () => screened("block"));
    expect(await preview()).toMatchObject({ overlays: [] });
  });
});

describe("restyling a finished reel", () => {
  it("counts every AI call it makes toward the member's restyle allowance", async () => {
    setup();
    expect(await restyle()).toMatchObject({ id: "r1", status: "completed", style: STYLE });
    expect(reelRow()).toMatchObject({
      status: "completed",
      ai_title: "New title",
      ai_caption: "New caption",
      ai_overlays: [{ at: "0:01", text: "New" }],
      style_prefs: STYLE,
    });
    // One place taken in the allowance for one run on this reel…
    expect(h.reserve.mock.calls.map(([args]) => args)).toEqual([
      expect.objectContaining({ _user_id: "u1", _feature: "reel_style", _related_reel_id: "r1" }),
    ]);
    // …and a usage row for each call to the provider, the overlays' included.
    expect(h.answer.mock.calls.length).toBeGreaterThan(5);
    expect(usage()).toHaveLength(h.answer.mock.calls.length);
    for (const row of usage()) {
      expect(row).toMatchObject({
        user_id: "u1",
        job_id: "job-1",
        feature: "reel_style",
        outcome: "ok",
      });
    }
  });

  it("keeps no on-screen text that doesn't pass the safety check", async () => {
    setup();
    h.screen.mockImplementation(async () => screened("block"));
    expect(await restyle()).toMatchObject({ status: "completed" });
    expect(reelRow().ai_overlays).toBeNull();
  });

  it.each([
    ["the allowance is used up", "QUOTA_EXCEEDED"],
    ["other AI work is still running", "CONCURRENCY_LIMIT"],
  ] as const)("leaves the reel as it is and says so when %s", async (_name, reason) => {
    const db = setup();
    h.reserve.mockReturnValue({ allowed: false, reason });
    await expect(restyle()).rejects.toThrow(AI_ERROR_MESSAGES[reason]);
    expect(reelRow()).toEqual(finished());
    expect(db.writes("highlight_reels")).toEqual([]);
    expect(h.answer).not.toHaveBeenCalled();
  });

  it("does the same when the restyle is switched off", async () => {
    const db = setup();
    (h.config as AiConfig).features.features.reel_style.enabled = false;
    await expect(restyle()).rejects.toThrow(AI_ERROR_MESSAGES.FEATURE_DISABLED);
    expect(db.writes("highlight_reels")).toEqual([]);
    expect(h.reserve).not.toHaveBeenCalled();
  });

  it.each(["blocked", "processing"])(
    "never resets a reel that became %s while the allowance was checked",
    async (status) => {
      setup();
      h.reserve.mockImplementation(() => {
        Object.assign(reelRow(), { status });
        return { allowed: true, job_id: "job-1" };
      });
      await expect(restyle()).rejects.toThrow("Only finished reels can be restyled");
      expect(reelRow()).toEqual({ ...finished(), status });
      expect(h.answer).not.toHaveBeenCalled();
      expect(usage()).toEqual([]);
    },
  );
});
