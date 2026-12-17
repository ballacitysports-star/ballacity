import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeDb, type Row } from "@/lib/reel-safety-test-db";

/**
 * The reels worker's AI permission check (/api/public/reels/process): a check that failed is not a "no". It never
 * runs AI, never fails the reel with the AI-off sentence, and leaves the reel for a later run, one attempt at a time,
 * so a check that keeps failing ends the reel with a plain failure. An explicit not-true answer still fails the reel
 * with the AI-off sentence. The database is the in-memory stand-in; processReel is stood in.
 */
const h = vi.hoisted(() => ({
  db: null as unknown as ReturnType<typeof import("@/lib/reel-safety-test-db").fakeDb>,
  processReel: vi.fn(),
}));

vi.mock("@/integrations/supabase/client.server", () => ({
  get supabaseAdmin() {
    return h.db.client;
  },
}));
vi.mock("@/lib/worker-auth.server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/worker-auth.server")>();
  return { ...actual, authorizeWorker: async () => "ok" };
});
vi.mock("@/lib/worker-failure-report.server", () => ({
  REELS_WORKER: { job: "process-highlight-reels", route: "/api/public/reels/process" },
  reportingWorkerFailures: (_worker: unknown, handler: unknown) => handler,
}));
vi.mock("@/lib/reels-pipeline.server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/reels-pipeline.server")>();
  return { ...actual, processReel: (...args: unknown[]) => h.processReel(...args) };
});
vi.mock("@/lib/ai/upload-limits.server", () => ({
  loadClipLimits: async () => ({
    tier: "free",
    maxUploadMb: 100,
    maxVideoSeconds: 60,
    maxResolution: 1920,
    maxProcessingSeconds: 120,
  }),
}));

import { Route } from "@/routes/api/public/reels/process";

const AI_OFF =
  "AI analysis is turned off for this account (check Settings → AI & Video Privacy, or ask your parent/guardian).";
const GATE_FAILED = {
  data: null,
  error: { message: "canceling statement due to statement timeout", code: "57014" },
};

type Handler = (ctx: { request: Request }) => Promise<Response>;
const post = (Route as unknown as { options: { server: { handlers: { POST: Handler } } } }).options
  .server.handlers.POST;

async function runWorker() {
  const res = await post({
    request: new Request("https://app.example/api/public/reels/process", { method: "POST" }),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

function reel(id: string, extra: Row = {}): Row {
  return {
    id,
    user_id: `user-${id}`,
    title: "Clip",
    video_path: `user-${id}/clip.mp4`,
    status: "processing",
    attempts: 1,
    processing_step: "analyze",
    step_progress: null,
    processing_started_at: null,
    error_message: null,
    game_id: null,
    ...extra,
  };
}
const row = (id: string) => h.db.rows("highlight_reels").find((r) => r.id === id)!;

beforeEach(() => {
  h.processReel.mockReset();
  h.processReel.mockImplementation(async (r: Row) => ({ id: r.id, status: "completed" }));
  vi.stubEnv("LOVABLE_API_KEY", "test-key");
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("reels worker: the AI permission check", () => {
  it("a failed check runs no AI, keeps the AI-off sentence off the reel, and leaves it for a later run", async () => {
    h.db = fakeDb({ highlight_reels: [reel("r1")] });
    h.db.rpc = async () => GATE_FAILED;
    const before = Date.now();

    expect(await runWorker()).toEqual({
      status: 500,
      body: { error: "ai_gate_check_failed", processed: 0, skipped: 1, results: [] },
    });
    expect(h.processReel).not.toHaveBeenCalled();
    expect(row("r1")).toMatchObject({ status: "processing", attempts: 2, error_message: null });
    // Not picked up again until STUCK_AFTER_MS has passed.
    expect(Date.parse(row("r1").processing_started_at as string)).toBeGreaterThanOrEqual(before);
  });

  it("a check that keeps failing ends the reel with a plain failure after MAX_ATTEMPTS, never the AI-off sentence", async () => {
    h.db = fakeDb({ highlight_reels: [reel("r1", { attempts: 0, processing_step: "pending" })] });
    const rpc = vi.fn(async () => GATE_FAILED);
    h.db.rpc = rpc;

    for (let run = 0; run < 6; run += 1) await runWorker();

    expect(rpc).toHaveBeenCalledTimes(3);
    expect(h.processReel).not.toHaveBeenCalled();
    expect(row("r1")).toMatchObject({
      status: "failed",
      attempts: 3,
      error_message: "Couldn't load this account's AI settings. Please try again.",
      failed_at: expect.any(String),
      processing_started_at: null,
    });
    expect(row("r1").error_message).not.toMatch(/^AI analysis is turned off/);
  });

  it("a failed check on the last attempt fails the reel with the plain failure", async () => {
    h.db = fakeDb({ highlight_reels: [reel("r1", { attempts: 2 })] });
    h.db.rpc = async () => GATE_FAILED;
    await runWorker();
    expect(row("r1")).toMatchObject({
      status: "failed",
      attempts: 3,
      error_message: "Couldn't load this account's AI settings. Please try again.",
    });
  });

  it("a wait never overwrites a reel another run claimed while the check was failing", async () => {
    h.db = fakeDb({ highlight_reels: [reel("r1", { attempts: 2 })] });
    h.db.rpc = async () => {
      // "Resume processing" claims the reel (attempts 2 -> 3) and starts it before this check answers.
      Object.assign(row("r1"), { attempts: 3, processing_started_at: "2026-12-12T00:00:00.000Z" });
      return GATE_FAILED;
    };
    await runWorker();
    expect(row("r1")).toMatchObject({
      status: "processing",
      attempts: 3,
      processing_started_at: "2026-12-12T00:00:00.000Z",
      error_message: null,
    });
    expect(row("r1").failed_at ?? null).toBeNull();
  });

  it("a new reel over the plan's clip length still gets the clip-length check before it waits", async () => {
    h.db = fakeDb({
      highlight_reels: [
        reel("r1", {
          attempts: 0,
          processing_step: "pending",
          media_meta: { original: { durationSeconds: 300 } },
        }),
      ],
    });
    h.db.rpc = async () => GATE_FAILED;
    await runWorker();
    expect(row("r1")).toMatchObject({
      status: "failed",
      error_message: "This clip is 5:00 long. Your plan allows clips up to 1:00.",
    });
    expect(h.processReel).not.toHaveBeenCalled();
  });

  it("a wait that can't be saved is reported in the answer", async () => {
    h.db = fakeDb({ highlight_reels: [reel("r1")] });
    h.db.rpc = async () => GATE_FAILED;
    h.db.fail = (q) => q.table === "highlight_reels" && q.action === "update";
    expect(await runWorker()).toMatchObject({
      status: 500,
      body: { error: "ai_gate_check_failed; reel_update_failed" },
    });
    expect(row("r1")).toMatchObject({ status: "processing", attempts: 1 });
  });

  it("a failed check for one reel doesn't stop the others", async () => {
    h.db = fakeDb({ highlight_reels: [reel("r1"), reel("r2")] });
    h.db.rpc = async (_fn, args) =>
      (args as { _user: string })._user === "user-r1" ? GATE_FAILED : { data: true, error: null };
    expect(await runWorker()).toEqual({
      status: 500,
      body: {
        error: "ai_gate_check_failed",
        processed: 1,
        skipped: 1,
        results: [{ id: "r2", status: "completed" }],
      },
    });
    expect(h.processReel).toHaveBeenCalledTimes(1);
    expect((h.processReel.mock.calls[0][0] as Row).id).toBe("r2");
  });

  it("an explicit no still fails the reel with the AI-off sentence, unchanged", async () => {
    h.db = fakeDb({ highlight_reels: [reel("r1"), reel("r2")] });
    h.db.rpc = async (_fn, args) => ({
      data: (args as { _user: string })._user === "user-r1" ? false : null,
      error: null,
    });
    expect(await runWorker()).toEqual({
      status: 200,
      body: { processed: 0, skipped: 2, results: [] },
    });
    expect(h.processReel).not.toHaveBeenCalled();
    for (const id of ["r1", "r2"]) {
      expect(row(id)).toMatchObject({ status: "failed", error_message: AI_OFF, attempts: 1 });
    }
    expect(h.db.writes("highlight_reels", "update").map((q) => q.values)).toEqual([
      { status: "failed", error_message: AI_OFF },
      { status: "failed", error_message: AI_OFF },
    ]);
  });

  it("an explicit no whose failing write doesn't save is reported in the answer", async () => {
    h.db = fakeDb({ highlight_reels: [reel("r1")] });
    h.db.rpc = async () => ({ data: false, error: null });
    h.db.fail = (q) => q.table === "highlight_reels" && q.action === "update";
    expect(await runWorker()).toEqual({
      status: 500,
      body: { error: "reel_update_failed", processed: 0, skipped: 1, results: [] },
    });
    expect(h.processReel).not.toHaveBeenCalled();
  });

  it("a yes runs the reel", async () => {
    h.db = fakeDb({ highlight_reels: [reel("r1")] });
    h.db.rpc = async () => ({ data: true, error: null });
    expect(await runWorker()).toEqual({
      status: 200,
      body: { processed: 1, skipped: 0, results: [{ id: "r1", status: "completed" }] },
    });
  });
});
