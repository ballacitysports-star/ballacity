import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeDb, type Row } from "@/lib/reel-safety-test-db";

/**
 * processReel and a hide already on the reel: completing a run may hide the reel (the safety screen held it back), but
 * never lifts a hide that is already there, so a reel staff have hidden stays hidden after it is processed again (a
 * restyle, a retry or the stuck-row worker). Only an explicit staff undo lifts a staff hide: the last part runs the
 * moderation queue's Remove content and Restore around a run. The text and frame checks are stood in; the database is
 * an in-memory stand-in.
 */
const checks = vi.hoisted(() => ({
  frameCheck: vi.fn(),
  textCheck: vi.fn(),
}));

vi.mock("@/lib/ai/moderation.server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/ai/moderation.server")>();
  return {
    ...actual,
    moderateAiFields: (...args: unknown[]) => checks.textCheck(...args),
    checkReelFrameSafety: (...args: unknown[]) => checks.frameCheck(...args),
  };
});
vi.mock("@/lib/ai/upload-limits.server", () => ({
  loadClipLimits: async () => ({
    tier: "free",
    maxUploadMb: 100,
    maxVideoSeconds: 600,
    maxResolution: 1920,
    maxProcessingSeconds: 120,
  }),
}));
// The moderation queue's server functions, run as their handlers against the moderation test database.
vi.mock(
  "@tanstack/react-start",
  async () => (await import("@/lib/moderation-restore-test-db")).reactStart,
);
vi.mock("@/integrations/supabase/auth-middleware", () => ({ requireSupabaseAuth: {} }));
vi.mock("@/lib/moderation.server", () => ({ assertModerator: async () => undefined }));
vi.mock("@/lib/audit-log.server", async () => ({
  logAdminAction: (await import("@/lib/moderation-restore-test-db")).h.audit,
}));
vi.mock("@/integrations/supabase/client.server", async () => ({
  supabaseAdmin: (await import("@/lib/moderation-restore-test-db")).supabaseAdmin,
}));

const { processReel } = await import("@/lib/reels-pipeline.server");
const { applyModerationAction } = await import("@/lib/moderation.functions");
const queue = await import("@/lib/moderation-restore-test-db");

const REEL_ID = "reel-1";
type FrameCheck = { safe: boolean; csam: boolean; categories: string[]; unavailable: boolean };
const SAFE: FrameCheck = { safe: true, csam: false, categories: [], unavailable: false };
const UNSAFE: FrameCheck = {
  safe: false,
  csam: false,
  categories: ["violence"],
  unavailable: false,
};
const CLEAN_COPY = { values: {}, blocked: [], review: [], unavailable: false };
/** When staff hid the reel. */
const STAFF_HIDE = "2026-12-01T10:00:00.000Z";
const HOLD_NOTE =
  "Your reel is saved and visible to you only while our safety check finishes reviewing it.";

/** A reel whose AI steps are all done: a run re-runs finalize, then the screen. */
function reelAt(attempts: number, owner = "u1") {
  return {
    id: REEL_ID,
    user_id: owner,
    title: "Clip",
    video_path: `${owner}/clip.mp4`,
    attempts,
    processing_step: "finalize",
    step_progress: { ai_title: "Title", ai_caption: "Caption", ai_hashtags: [] },
    game_id: null,
    frame_paths: [],
    frame_times: [],
  };
}

function setup(hiddenAt: string | null) {
  return fakeDb({
    highlight_reels: [
      { id: REEL_ID, user_id: "u1", status: "processing", attempts: 1, hidden_at: hiddenAt },
    ],
  });
}
type Db = ReturnType<typeof setup>;
const reelRow = (db: Db) => db.rows("highlight_reels")[0];
const ready = (db: Db) => db.rows("notifications").filter((n: Row) => n.type === "reel_ready");
const run = (db: Db) => processReel(reelAt(1) as never, db.client, "key");

beforeEach(() => {
  checks.textCheck.mockReset();
  checks.textCheck.mockResolvedValue(CLEAN_COPY);
  checks.frameCheck.mockReset();
  checks.frameCheck.mockResolvedValue(SAFE);
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("processReel and a hide already on the reel", () => {
  it("a reel staff have hidden stays hidden after a clean screen", async () => {
    const db = setup(STAFF_HIDE);
    expect(await run(db)).toMatchObject({ status: "completed" });
    expect(reelRow(db)).toMatchObject({ status: "completed", hidden_at: STAFF_HIDE });
  });

  it("a reel staff hide while it is processing stays hidden after a clean screen", async () => {
    const db = setup(null);
    checks.frameCheck.mockImplementation(async () => {
      Object.assign(reelRow(db), { hidden_at: STAFF_HIDE });
      return SAFE;
    });
    expect(await run(db)).toMatchObject({ status: "completed" });
    expect(reelRow(db)).toMatchObject({ status: "completed", hidden_at: STAFF_HIDE });
  });

  it("unsafe footage hides a reel that was not hidden, and the owner is told why", async () => {
    const db = setup(null);
    checks.frameCheck.mockResolvedValue(UNSAFE);
    expect(await run(db)).toMatchObject({ status: "completed" });
    expect(reelRow(db)).toMatchObject({ status: "completed", hidden_at: expect.any(String) });
    expect(ready(db)).toEqual([expect.objectContaining({ user_id: "u1", body: HOLD_NOTE })]);
  });

  it("copy held for review hides a reel that was not hidden", async () => {
    const db = setup(null);
    checks.textCheck.mockResolvedValue({ ...CLEAN_COPY, review: ["ai_caption"] });
    await run(db);
    expect(reelRow(db)).toMatchObject({ status: "completed", hidden_at: expect.any(String) });
  });

  it("a screen that can't check the footage hides a reel staff have hidden too", async () => {
    const db = setup(STAFF_HIDE);
    checks.frameCheck.mockResolvedValue({ ...SAFE, unavailable: true });
    await run(db);
    const hidden = reelRow(db).hidden_at;
    expect(hidden).toEqual(expect.any(String));
    expect(hidden).not.toBe(STAFF_HIDE);
  });

  it("a clean screen leaves a reel that was not hidden visible", async () => {
    const db = setup(null);
    expect(await run(db)).toMatchObject({ status: "completed" });
    expect(reelRow(db)).toMatchObject({ status: "completed", hidden_at: null });
    expect(ready(db)).toEqual([expect.objectContaining({ body: "Title" })]);
  });
});

describe("a staff hide and its undo around a run", () => {
  const { at, fresh, h, resetDb, row, T_LATER, T_MINE } = queue;
  const reelNow = () => row("highlight_reels", REEL_ID)!;
  const act = (action: "remove_content" | "restore") =>
    applyModerationAction({ data: { reportId: queue.ME, action, reason: "abuse" } });

  /** A finished reel a moderator hides with Remove content, which its owner then processes again. */
  async function hiddenByStaffThenRun(frames: FrameCheck) {
    h.db.user_reports = [fresh({ subject_type: "reel", reel_id: REEL_ID })];
    h.db.highlight_reels = [
      {
        id: REEL_ID,
        user_id: "author",
        title: "Clip",
        video_path: "author/clip.mp4",
        status: "completed",
        attempts: 1,
        hidden_at: null,
      },
    ];
    at(T_MINE);
    expect((await act("remove_content")).summary).toBe("Reel hidden");
    const staffHide = reelNow().hidden_at;
    expect(staffHide).toEqual(expect.any(String));

    // The owner restyles it: back to processing, then the run completes.
    Object.assign(reelNow(), { status: "processing" });
    at(T_LATER);
    checks.frameCheck.mockResolvedValue(frames);
    const out = await processReel(
      reelAt(1, "author") as never,
      queue.supabaseAdmin as never,
      "key",
    );
    expect(out).toMatchObject({ status: "completed" });
    return staffHide;
  }

  beforeEach(resetDb);

  it("the run keeps the staff hide, and Restore still lifts it", async () => {
    const staffHide = await hiddenByStaffThenRun(SAFE);
    expect(reelNow()).toMatchObject({ status: "completed", hidden_at: staffHide });

    expect((await act("restore")).summary).toBe("Reel unhidden.");
    expect(reelNow().hidden_at).toBeNull();
  });

  it("a hide the run's screen made stays when Restore undoes the staff hide", async () => {
    const staffHide = await hiddenByStaffThenRun(UNSAFE);
    const held = reelNow().hidden_at;
    expect(held).toEqual(expect.any(String));
    expect(held).not.toBe(staffHide);

    await act("restore");
    expect(reelNow().hidden_at).toBe(held);
  });
});
