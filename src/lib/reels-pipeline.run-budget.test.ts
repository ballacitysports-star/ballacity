import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { fakeDb, type Query, type Row } from "@/lib/reel-safety-test-db";
import {
  DEFAULT_AI_FEATURES,
  DEFAULT_AI_LIMITS,
  DEFAULT_AI_PRICING,
  DEFAULT_AI_PROVIDER,
  type AiConfig,
} from "@/lib/ai/config";
import { DEFAULT_MONETIZATION_CONFIG } from "@/lib/monetization/config";

const h = vi.hoisted(() => ({
  db: null as unknown as ReturnType<typeof import("@/lib/reel-safety-test-db").fakeDb>,
  config: null as unknown,
  holdChecks: 0,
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
vi.mock("@/lib/worker-failure-report.server", () => ({
  REELS_WORKER: { job: "process-highlight-reels", route: "/api/public/reels/process" },
  reportingWorkerFailures: (_worker: unknown, handler: unknown) => handler,
}));
vi.mock("@/lib/ai/moderation.server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/ai/moderation.server")>();
  return {
    ...actual,
    hasChildSafetyHold: async () => {
      h.holdChecks += 1;
      throw new Error("probe stop");
    },
  };
});

const { Route } = await import("@/routes/api/public/reels/process");
type Handler = (ctx: { request: Request }) => Promise<Response>;
const post = (Route as unknown as { options: { server: { handlers: { POST: Handler } } } }).options
  .server.handlers.POST;

beforeEach(() => {
  const config: AiConfig = {
    features: structuredClone(DEFAULT_AI_FEATURES),
    limits: structuredClone(DEFAULT_AI_LIMITS),
    provider: { ...DEFAULT_AI_PROVIDER },
    pricing: structuredClone(DEFAULT_AI_PRICING),
  };
  h.config = config;
  h.holdChecks = 0;
  vi.stubEnv("LOVABLE_API_KEY", "test-key");
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

/**
 * The reels worker and a reel already under way (attempts > 0) while the member's subscriptions can't be read: the
 * clip-length backstop reads nothing for it, so the worker claims it, and the run must still reach the pipeline (with
 * the run cap as its budget) rather than throw after the claim used an attempt. The pipeline is stopped at its first
 * safety check by a stand-in.
 */
it("runs a claimed reel under way when its tier can't be read, instead of ending the run after the claim", async () => {
  const reel: Row = {
    id: "r2",
    user_id: "u2",
    title: "Clip",
    video_path: "u2/clip.mp4",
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
  h.db = fakeDb({ highlight_reels: [reel], subscriptions: [] });
  h.db.fail = (q: Query) => q.table === "subscriptions" && q.action === "select";
  h.db.rpc = async (fn) => ({ data: fn === "ai_analysis_allowed", error: null });
  const res = await post({
    request: new Request("https://app.example/api/public/reels/process", { method: "POST" }),
  });
  expect(res.status).toBe(200);
  // The pipeline was reached: its first safety check ran.
  expect(h.holdChecks).toBeGreaterThan(0);
  const row = h.db.rows("highlight_reels")[0]!;
  expect(row.attempts).toBe(2);
});
