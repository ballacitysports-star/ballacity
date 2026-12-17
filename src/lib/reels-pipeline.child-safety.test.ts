import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeDb, type Row } from "@/lib/reel-safety-test-db";

/**
 * processReel with the child-safety screen: a reel the screen flagged is never completed or made visible later, even
 * when the quarantine writes failed and a later run (the stuck-row worker or "Resume processing") screens it safe.
 * The database is the in-memory stand-in; the text and frame checks are stood in; the quarantine, the hold check and
 * the audit writer are the real ones.
 */
const h = vi.hoisted(() => ({
  frameCheck: vi.fn(),
  textCheck: vi.fn(),
}));

vi.mock("@/lib/ai/moderation.server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/ai/moderation.server")>();
  return {
    ...actual,
    moderateAiFields: (...args: unknown[]) => h.textCheck(...args),
    checkReelFrameSafety: (...args: unknown[]) => h.frameCheck(...args),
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

const { processReel } = await import("@/lib/reels-pipeline.server");

const REEL_ID = "reel-1";
const CSAM = { safe: false, csam: true, categories: ["csam"], unavailable: false };
const SAFE = { safe: true, csam: false, categories: [], unavailable: false };

/** A reel whose AI steps are all done: a run re-runs finalize, then the screen. */
function reelAt(attempts: number) {
  return {
    id: REEL_ID,
    user_id: "u1",
    title: "Clip",
    video_path: "u1/clip.mp4",
    attempts,
    processing_step: "finalize",
    step_progress: { ai_title: "Title", ai_caption: "Caption", ai_hashtags: [] },
    game_id: null,
    frame_paths: [],
    frame_times: [],
  };
}

function setup() {
  return fakeDb({
    highlight_reels: [
      { id: REEL_ID, user_id: "u1", status: "processing", attempts: 1, hidden_at: null },
    ],
    user_roles: [{ user_id: "a1", role: "superadmin" }],
  });
}
type Db = ReturnType<typeof setup>;
const reelRow = (db: Db) => db.rows("highlight_reels")[0];
const ownerNotices = (db: Db) =>
  db
    .rows("notifications")
    .filter((n: Row) => n.user_id === "u1")
    .map((n: Row) => n.type);
const isBlockWrite = (q: { table: string; action: string; values?: unknown }) =>
  q.table === "highlight_reels" &&
  q.action === "update" &&
  (q.values as Row | undefined)?.status === "blocked";

/** A later run of the same reel, as the stuck-row worker or "Resume processing" starts it. */
async function rerun(db: Db) {
  return processReel(reelAt(reelRow(db).attempts as number) as never, db.client, "key");
}

beforeEach(() => {
  h.textCheck.mockReset();
  h.textCheck.mockResolvedValue({ values: {}, blocked: [], review: [], unavailable: false });
  h.frameCheck.mockReset();
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe("processReel and a reel flagged by the child-safety screen", () => {
  it("a safe reel still completes and becomes visible", async () => {
    const db = setup();
    h.frameCheck.mockResolvedValue(SAFE);
    expect(await processReel(reelAt(1) as never, db.client, "key")).toMatchObject({
      status: "completed",
    });
    expect(reelRow(db)).toMatchObject({ status: "completed", hidden_at: null });
    expect(ownerNotices(db)).toEqual(["reel_ready"]);
  });

  it("flagged with every write saved: blocked, and a later run neither screens nor completes it", async () => {
    const db = setup();
    h.frameCheck.mockResolvedValue(CSAM);
    expect(await processReel(reelAt(1) as never, db.client, "key")).toEqual({
      id: REEL_ID,
      status: "blocked",
    });
    expect(reelRow(db).status).toBe("blocked");
    expect(ownerNotices(db)).toEqual(["reel_blocked"]);

    // Even put back to processing (as an admin Retry of any reel does), the hold stays.
    Object.assign(reelRow(db), { status: "processing" });
    h.frameCheck.mockClear();
    h.frameCheck.mockResolvedValue(SAFE);
    expect(await rerun(db)).toEqual({ id: REEL_ID, status: "blocked" });
    expect(h.frameCheck).not.toHaveBeenCalled();
    expect(reelRow(db).status).toBe("blocked");
    expect(ownerNotices(db)).toEqual(["reel_blocked"]);
  });

  it("flagged, the hide failing twice and the third try saving: blocked, not queued again", async () => {
    const db = setup();
    h.frameCheck.mockResolvedValue(CSAM);
    let failures = 0;
    db.fail = (q) => isBlockWrite(q) && failures++ < 2;
    expect(await processReel(reelAt(1) as never, db.client, "key")).toEqual({
      id: REEL_ID,
      status: "blocked",
    });
    expect(db.queries.filter(isBlockWrite)).toHaveLength(3);
    expect(reelRow(db)).toMatchObject({ status: "blocked", hidden_at: expect.any(String) });
  });

  it("flagged and the block never saving: the run throws, and a later run screened safe is held, never completed", async () => {
    const db = setup();
    h.frameCheck.mockResolvedValue(CSAM);
    db.fail = isBlockWrite;
    const error = await processReel(reelAt(1) as never, db.client, "key").catch((e: unknown) => e);
    expect((error as Error).message).toBe("Couldn't save the reel's safety hold.");
    expect(db.queries.filter(isBlockWrite)).toHaveLength(3);
    // Not completed, and not queued for an immediate retry: the claim's start time stands.
    expect(reelRow(db)).toMatchObject({
      status: "processing",
      error_message: null,
      processing_started_at: expect.any(String),
    });
    // The audit entry says the reel isn't blocked.
    expect(db.rows("admin_audit_log")).toEqual([
      expect.objectContaining({
        action: "ai.content_quarantine",
        target_id: REEL_ID,
        metadata: expect.objectContaining({ reel_blocked: false, media_quarantined: true }),
      }),
    ]);

    // The database recovers; the stuck-row worker picks the reel up again and the screen passes this time.
    db.fail = () => false;
    h.frameCheck.mockClear();
    h.frameCheck.mockResolvedValue(SAFE);
    expect(await rerun(db)).toEqual({ id: REEL_ID, status: "blocked" });
    expect(h.frameCheck).not.toHaveBeenCalled();
    expect(reelRow(db).status).toBe("blocked");
    expect(ownerNotices(db)).not.toContain("reel_ready");
  });

  it("held by the audit entry alone when the block and the video quarantine both failed", async () => {
    const db = setup();
    h.frameCheck.mockResolvedValue(CSAM);
    db.fail = (q) => isBlockWrite(q) || (q.table === "image_moderation" && q.action === "upsert");
    await processReel(reelAt(1) as never, db.client, "key").catch(() => {});
    expect(db.rows("image_moderation")).toEqual([]);

    db.fail = () => false;
    h.frameCheck.mockResolvedValue(SAFE);
    expect(await rerun(db)).toEqual({ id: REEL_ID, status: "blocked" });
    expect(reelRow(db).status).toBe("blocked");
    // The later run also saves the quarantine rows the first one couldn't.
    expect(db.rows("image_moderation")).toEqual(
      [
        ["u1/clip.mp4", "video"],
        ["u1/clip.mp4.h264.mp4", "playback"],
      ].map(([path, role]) =>
        expect.objectContaining({
          bucket: "highlight-videos",
          path,
          status: "quarantined",
          scan: {
            categories: ["csam"],
            source: "reel_pipeline_frame_scan",
            reel_id: REEL_ID,
            role,
          },
        }),
      ),
    );
  });

  it("held by the video quarantine alone when the block and the audit entry both failed", async () => {
    const db = setup();
    h.frameCheck.mockResolvedValue(CSAM);
    db.fail = (q) => isBlockWrite(q) || (q.table === "admin_audit_log" && q.action === "insert");
    await processReel(reelAt(1) as never, db.client, "key").catch(() => {});
    expect(db.rows("admin_audit_log")).toEqual([]);
    expect(db.rows("image_moderation")).toHaveLength(2);

    db.fail = () => false;
    h.frameCheck.mockResolvedValue(SAFE);
    expect(await rerun(db)).toEqual({ id: REEL_ID, status: "blocked" });
    expect(reelRow(db).status).toBe("blocked");
  });

  it("a hold check that fails is not a no: no AI, not completed, and the reel waits for a retry", async () => {
    const db = setup();
    h.frameCheck.mockResolvedValue(SAFE);
    db.fail = (q) => q.table === "admin_audit_log" && q.action === "select";
    expect(await processReel(reelAt(1) as never, db.client, "key")).toMatchObject({
      status: "retry-pending",
      error: "Couldn't load the reel's safety status.",
    });
    expect(h.frameCheck).not.toHaveBeenCalled();
    expect(reelRow(db)).toMatchObject({
      status: "processing",
      error_message: "Couldn't load the reel's safety status.",
    });
  });

  it("a reel flagged by an overlapping run while this one screened it safe is not completed", async () => {
    const db = setup();
    h.frameCheck.mockImplementation(async () => {
      db.rows("admin_audit_log").push({
        action: "ai.content_quarantine",
        target_type: "highlight_reel",
        target_id: REEL_ID,
      });
      return SAFE;
    });
    expect(await processReel(reelAt(1) as never, db.client, "key")).toEqual({
      id: REEL_ID,
      status: "blocked",
    });
    expect(reelRow(db).status).toBe("blocked");
    expect(ownerNotices(db)).toEqual([]);
  });

  it("the completion write never turns a blocked reel into a completed one, nor says it is ready", async () => {
    const db = setup();
    // An overlapping run saved the block, but not yet its quarantine row or audit entry.
    h.frameCheck.mockImplementation(async () => {
      Object.assign(reelRow(db), { status: "blocked" });
      return SAFE;
    });
    expect(await processReel(reelAt(1) as never, db.client, "key")).toEqual({
      id: REEL_ID,
      status: "blocked",
    });
    expect(reelRow(db)).toMatchObject({ status: "blocked", hidden_at: expect.any(String) });
    expect(ownerNotices(db)).toEqual([]);
  });

  it("a completion write that fails is not reported as completed, and the reel waits for a retry", async () => {
    const db = setup();
    h.frameCheck.mockResolvedValue(SAFE);
    db.fail = (q) =>
      q.table === "highlight_reels" &&
      q.action === "update" &&
      (q.values as Row | undefined)?.status === "completed";
    expect(await processReel(reelAt(1) as never, db.client, "key")).toMatchObject({
      status: "retry-pending",
      error: "Couldn't save the finished reel.",
    });
    expect(reelRow(db)).toMatchObject({
      status: "processing",
      error_message: "Couldn't save the finished reel.",
    });
    expect(ownerNotices(db)).toEqual([]);
  });

  it("a reel blocked mid-run whose re-read fails is left blocked, never completed or put back to processing", async () => {
    const db = setup();
    let blockedNow = false;
    h.frameCheck.mockImplementation(async () => {
      Object.assign(reelRow(db), { status: "blocked" });
      blockedNow = true;
      return SAFE;
    });
    db.fail = (q) => blockedNow && q.table === "highlight_reels" && q.action === "select";
    expect(await processReel(reelAt(1) as never, db.client, "key")).toMatchObject({
      status: "retry-pending",
      error: "Couldn't save the finished reel.",
    });
    expect(reelRow(db).status).toBe("blocked");
    expect(ownerNotices(db)).toEqual([]);
  });

  it("a reel deleted mid-run is not reported as completed and its owner isn't told it is ready", async () => {
    const db = setup();
    h.frameCheck.mockImplementation(async () => {
      db.rows("highlight_reels").length = 0;
      return SAFE;
    });
    expect(await processReel(reelAt(1) as never, db.client, "key")).toEqual({
      id: REEL_ID,
      status: "skipped",
    });
    expect(ownerNotices(db)).toEqual([]);
  });

  it("a run that fails after an overlapping run blocked the reel leaves it blocked", async () => {
    const db = setup();
    h.frameCheck.mockImplementation(async () => {
      Object.assign(reelRow(db), { status: "blocked" });
      throw new Error("frame check failed");
    });
    expect(await processReel(reelAt(1) as never, db.client, "key")).toMatchObject({
      status: "retry-pending",
    });
    expect(reelRow(db).status).toBe("blocked");
  });
});

describe("processReel and a reel held by its quarantine audit entry alone", () => {
  const PATH = "u1/clip.mp4";
  const quarantineFailed = () =>
    vi
      .mocked(console.error)
      .mock.calls.filter(([message]) => message === "[child-safety] quarantine writes failed");
  const quarantineWrites = (db: Db) => db.writes("image_moderation");

  /** A reel flagged by an earlier run whose video quarantine row never saved. */
  function heldByEntry(moderation: Row[] = []) {
    const db = setup();
    db.rows("admin_audit_log").push({
      action: "ai.content_quarantine",
      target_type: "highlight_reel",
      target_id: REEL_ID,
      metadata: {
        categories: ["csam"],
        source: "reel_pipeline_frame_scan",
        reel_blocked: false,
        media_quarantined: false,
      },
    });
    db.rows("image_moderation").push(...moderation);
    h.frameCheck.mockResolvedValue(SAFE);
    return db;
  }

  it("saves the quarantine rows the first quarantine writes, as an upsert that keeps rows already there", async () => {
    const db = heldByEntry();
    expect(await processReel(reelAt(1) as never, db.client, "key")).toEqual({
      id: REEL_ID,
      status: "blocked",
    });
    expect(h.frameCheck).not.toHaveBeenCalled();
    expect(reelRow(db).status).toBe("blocked");
    expect(db.rows("image_moderation")).toEqual(
      [
        [PATH, "video"],
        [`${PATH}.h264.mp4`, "playback"],
      ].map(([path, role]) => ({
        id: expect.any(String),
        bucket: "highlight-videos",
        path,
        owner_id: "u1",
        status: "quarantined",
        reason: "Suspected child sexual abuse material — quarantined for review",
        quarantined_at: expect.any(String),
        scan: { categories: ["csam"], source: "reel_pipeline_frame_scan", reel_id: REEL_ID, role },
      })),
    );
    expect(quarantineWrites(db)).toEqual([
      expect.objectContaining({
        action: "upsert",
        onConflict: "bucket,path",
        ignoreDuplicates: true,
      }),
    ]);
    expect(quarantineFailed()).toEqual([]);
  });

  it("a quarantine write that failed once is retried and saved", async () => {
    const db = heldByEntry();
    let failures = 0;
    db.fail = (q) => q.table === "image_moderation" && q.action === "upsert" && failures++ < 1;
    expect(await processReel(reelAt(1) as never, db.client, "key")).toEqual({
      id: REEL_ID,
      status: "blocked",
    });
    expect(quarantineWrites(db)).toHaveLength(2);
    expect(db.rows("image_moderation")).toHaveLength(2);
    expect(quarantineFailed()).toEqual([]);
  });

  it("a quarantine write that fails twice is logged as not saved, and nothing says it was", async () => {
    const db = heldByEntry();
    db.fail = (q) => q.table === "image_moderation" && q.action === "upsert";
    expect(await processReel(reelAt(1) as never, db.client, "key")).toEqual({
      id: REEL_ID,
      status: "blocked",
    });
    expect(quarantineWrites(db)).toHaveLength(2);
    expect(db.rows("image_moderation")).toEqual([]);
    expect(reelRow(db).status).toBe("blocked");
    expect(quarantineFailed()).toEqual([
      [
        "[child-safety] quarantine writes failed",
        { reelId: REEL_ID, blocked: true, quarantined: false },
      ],
    ]);
  });

  it("a quarantined video row already there is not rewritten; the other files get theirs", async () => {
    const existing = {
      id: "m1",
      bucket: "highlight-videos",
      path: PATH,
      status: "quarantined",
      reason: "r",
    };
    const db = heldByEntry([existing]);
    expect(await processReel(reelAt(1) as never, db.client, "key")).toEqual({
      id: REEL_ID,
      status: "blocked",
    });
    expect(db.rows("image_moderation")).toEqual([
      existing,
      expect.objectContaining({ path: `${PATH}.h264.mp4`, status: "quarantined" }),
    ]);
    expect(quarantineFailed()).toEqual([]);
  });

  it("a video a superadmin reviewed gets no row for any of its files", async () => {
    const existing = {
      id: "m1",
      bucket: "highlight-videos",
      path: PATH,
      status: "kept",
      reason: "r",
    };
    const db = heldByEntry([existing]);
    expect(await processReel(reelAt(1) as never, db.client, "key")).toEqual({
      id: REEL_ID,
      status: "blocked",
    });
    expect(quarantineWrites(db)).toEqual([]);
    expect(db.rows("image_moderation")).toEqual([existing]);
    expect(quarantineFailed()).toEqual([]);
  });

  it("a quarantine row read that fails is logged as not saved, and no row is written", async () => {
    const db = heldByEntry();
    db.fail = (q) => q.table === "image_moderation" && q.action === "select";
    expect(await processReel(reelAt(1) as never, db.client, "key")).toEqual({
      id: REEL_ID,
      status: "blocked",
    });
    expect(quarantineWrites(db)).toEqual([]);
    expect(quarantineFailed()).toEqual([
      [
        "[child-safety] quarantine writes failed",
        { reelId: REEL_ID, blocked: true, quarantined: false },
      ],
    ]);
  });

  it("a reel blocked by another run, with no quarantine audit entry, gets no quarantine row from this one", async () => {
    const db = setup();
    h.frameCheck.mockImplementation(async () => {
      Object.assign(reelRow(db), { status: "blocked" });
      return SAFE;
    });
    expect(await processReel(reelAt(1) as never, db.client, "key")).toEqual({
      id: REEL_ID,
      status: "blocked",
    });
    expect(quarantineWrites(db)).toEqual([]);
    expect(quarantineFailed()).toEqual([]);
  });
});

describe("processReel and every media file of a held reel", () => {
  const PATH = "u1/clip.mp4";
  const FRAMES = [`${PATH}.frame1.jpg`, `${PATH}.frame2.jpg`, `${PATH}.frame3.jpg`];
  const FLAG = { categories: ["csam"], source: "reel_pipeline_frame_scan" };
  /** The reel as a run reads it, with its audio and frames. */
  const reelWithMedia = () => ({
    ...reelAt(1),
    audio_path: `${PATH}.audio.wav`,
    frame_paths: FRAMES,
  });
  /** Every file the reel row names, which a run's own read leaves out. */
  function setupWithMedia() {
    const db = setup();
    Object.assign(reelRow(db), {
      video_path: PATH,
      playback_path: `${PATH}.h264.mp4`,
      thumbnail_path: `${PATH}.frame2.jpg`,
      audio_path: `${PATH}.audio.wav`,
      frame_paths: FRAMES,
    });
    return db;
  }
  const covered = (db: Db) =>
    db
      .rows("image_moderation")
      .map((r) => [r.path, (r.scan as { role?: string } | undefined)?.role, r.status]);
  const EVERY_FILE = [
    [PATH, "video", "quarantined"],
    [`${PATH}.h264.mp4`, "playback", "quarantined"],
    [`${PATH}.frame2.jpg`, "thumbnail", "quarantined"],
    [`${PATH}.audio.wav`, "audio", "quarantined"],
    [`${PATH}.frame1.jpg`, "frame", "quarantined"],
    [`${PATH}.frame3.jpg`, "frame", "quarantined"],
  ];
  const quarantineWrites = (db: Db) => db.writes("image_moderation");
  const quarantineFailed = () =>
    vi
      .mocked(console.error)
      .mock.calls.filter(([message]) => message === "[child-safety] quarantine writes failed");
  const heldEntry = {
    action: "ai.content_quarantine",
    target_type: "highlight_reel",
    target_id: REEL_ID,
    metadata: FLAG,
  };

  it("a flagged run covers every media file of the reel in one write", async () => {
    const db = setupWithMedia();
    h.frameCheck.mockResolvedValue(CSAM);
    expect(await processReel(reelWithMedia() as never, db.client, "key")).toEqual({
      id: REEL_ID,
      status: "blocked",
    });
    expect(covered(db)).toEqual(EVERY_FILE);
    for (const row of db.rows("image_moderation")) {
      expect(row).toMatchObject({
        bucket: "highlight-videos",
        owner_id: "u1",
        scan: { ...FLAG, reel_id: REEL_ID },
      });
    }
    expect(quarantineWrites(db)).toEqual([
      expect.objectContaining({
        action: "upsert",
        onConflict: "bucket,path",
        ignoreDuplicates: false,
      }),
    ]);
    expect(db.rows("admin_audit_log")[0].metadata).toMatchObject({
      reel_blocked: true,
      media_quarantined: true,
      media_paths: 6,
    });
  });

  it("flagged while the block can't be saved: the flag's own write already covers the audio and every frame", async () => {
    const db = setupWithMedia();
    h.frameCheck.mockResolvedValue(CSAM);
    let failures = 0;
    db.fail = (q) => isBlockWrite(q) && failures++ < 2;
    expect(await processReel(reelWithMedia() as never, db.client, "key")).toEqual({
      id: REEL_ID,
      status: "blocked",
    });
    expect(db.queries.filter(isBlockWrite)).toHaveLength(3);
    // The flag's write gets no row read back, so it covers the files the run's own read names.
    const [first] = quarantineWrites(db);
    expect(first).toMatchObject({ action: "upsert", ignoreDuplicates: false });
    expect(
      (first.values as Row[]).map((r) => [r.path, (r.scan as { role: string }).role, r.status]),
    ).toEqual([
      [PATH, "video", "quarantined"],
      [`${PATH}.h264.mp4`, "playback", "quarantined"],
      [`${PATH}.audio.wav`, "audio", "quarantined"],
      ...FRAMES.map((frame) => [frame, "frame", "quarantined"]),
    ]);
  });

  it("a reel held before every file was covered gets the rest when it runs again; its video's row is kept as it is", async () => {
    const db = setupWithMedia();
    // The playback copy and frame4 are named by the reel row alone, not by the run's own read.
    const COPY = "u1/copy.mp4";
    const FRAME4 = `${PATH}.frame4.jpg`;
    Object.assign(reelRow(db), { playback_path: COPY, frame_paths: [...FRAMES, FRAME4] });
    const videoRow = {
      id: "m1",
      bucket: "highlight-videos",
      path: PATH,
      owner_id: "u1",
      status: "quarantined",
      reason: "r",
      scan: FLAG,
    };
    db.rows("image_moderation").push(videoRow);
    h.frameCheck.mockResolvedValue(SAFE);
    expect(await processReel(reelWithMedia() as never, db.client, "key")).toEqual({
      id: REEL_ID,
      status: "blocked",
    });
    expect(h.frameCheck).not.toHaveBeenCalled();
    expect(db.rows("image_moderation")[0]).toEqual(videoRow);
    expect(covered(db).slice(1)).toEqual([
      [COPY, "playback", "quarantined"],
      ...EVERY_FILE.slice(1),
      [FRAME4, "frame", "quarantined"],
    ]);
    // The video's row said what was found; each new row records it.
    expect(db.rows("image_moderation")[1].scan).toEqual({
      ...FLAG,
      reel_id: REEL_ID,
      role: "playback",
    });
    expect(quarantineFailed()).toEqual([]);
  });

  it("a file's row a superadmin reviewed keeps that review; the other files are covered", async () => {
    const db = setupWithMedia();
    const kept = { id: "m2", bucket: "highlight-videos", path: FRAMES[0], status: "kept" };
    db.rows("admin_audit_log").push(heldEntry);
    db.rows("image_moderation").push(kept);
    h.frameCheck.mockResolvedValue(SAFE);
    expect(await processReel(reelWithMedia() as never, db.client, "key")).toEqual({
      id: REEL_ID,
      status: "blocked",
    });
    expect(db.rows("image_moderation")[0]).toEqual(kept);
    expect(covered(db).slice(1)).toEqual(EVERY_FILE.filter(([path]) => path !== FRAMES[0]));
  });

  it("a later run whose block write fails still covers every file, then throws", async () => {
    const db = setupWithMedia();
    db.rows("admin_audit_log").push(heldEntry);
    h.frameCheck.mockResolvedValue(SAFE);
    db.fail = isBlockWrite;
    const error = await processReel(reelWithMedia() as never, db.client, "key").catch(
      (e: unknown) => e,
    );
    expect((error as Error).message).toBe("Couldn't save the reel's safety hold.");
    expect(db.queries.filter(isBlockWrite)).toHaveLength(1);
    expect(reelRow(db).status).toBe("processing");
    // No row read back: the files the run's own read names, the playback copy's name included.
    expect(db.rows("image_moderation").map((r) => r.path)).toEqual([
      PATH,
      `${PATH}.h264.mp4`,
      `${PATH}.audio.wav`,
      ...FRAMES,
    ]);
    expect(quarantineFailed()).toEqual([]);
  });

  it("flagged, with the block, the audit entry and the flag's quarantine write all failing: this run's flag still covers every file", async () => {
    const db = setupWithMedia();
    h.frameCheck.mockResolvedValue(CSAM);
    let upserts = 0;
    db.fail = (q) =>
      isBlockWrite(q) ||
      (q.table === "admin_audit_log" && q.action === "insert") ||
      (q.table === "image_moderation" && q.action === "upsert" && upserts++ < 2);
    const error = await processReel(reelWithMedia() as never, db.client, "key").catch(
      (e: unknown) => e,
    );
    expect((error as Error).message).toBe("Couldn't save the reel's safety hold.");
    expect(db.rows("admin_audit_log")).toEqual([]);
    expect(quarantineWrites(db)).toHaveLength(3);
    expect(quarantineWrites(db)[2]).toMatchObject({ ignoreDuplicates: true });
    expect(db.rows("image_moderation").map((r) => r.path)).toEqual([
      PATH,
      `${PATH}.h264.mp4`,
      `${PATH}.audio.wav`,
      ...FRAMES,
    ]);
    for (const row of db.rows("image_moderation")) {
      expect(row).toMatchObject({ status: "quarantined", scan: { ...FLAG, reel_id: REEL_ID } });
    }
  });
});
