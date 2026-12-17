import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { failureBehind } from "@/lib/error-report";
import { fakeDb } from "@/lib/reel-safety-test-db";

const logAdminAction = vi.fn(async () => ({ logged: true }));
vi.mock("@/lib/audit-log.server", () => ({ logAdminAction }));
vi.mock("@/integrations/supabase/client.server", () => ({ supabaseAdmin: {} }));

const {
  escalateImageForChildSafety,
  hasChildSafetyHold,
  quarantineForChildSafety,
  quarantineHeldReelMedia,
} = await import("./moderation.server");

/** The fixed line logged when no superadmin alert goes out. */
const alertLogs = () =>
  vi
    .mocked(console.error)
    .mock.calls.filter(([message]) => message === "[child-safety] superadmin alert not sent");

describe("escalateImageForChildSafety", () => {
  it("alerts every superadmin and writes an audit entry", async () => {
    const inserted: unknown[] = [];
    const admin = {
      from(table: string) {
        if (table === "user_roles") {
          return {
            select: () => ({
              eq: async () => ({ data: [{ user_id: "a1" }, { user_id: "a2" }] }),
            }),
          };
        }
        return {
          insert: async (rows: unknown) => {
            inserted.push({ table, rows });
          },
        };
      },
    };

    await escalateImageForChildSafety(admin, {
      bucket: "avatars",
      path: "u1/p.png",
      categories: ["csam"],
      source: "image_upload",
    });

    expect(inserted).toEqual([
      {
        table: "notifications",
        rows: [
          expect.objectContaining({ user_id: "a1", type: "safety_alert" }),
          expect.objectContaining({ user_id: "a2", type: "safety_alert" }),
        ],
      },
    ]);
    expect(logAdminAction).toHaveBeenCalledWith(
      admin,
      null,
      expect.objectContaining({
        action: "ai.content_quarantine",
        targetType: "image_upload",
        targetId: "avatars/u1/p.png",
      }),
    );
  });
});

describe("quarantineForChildSafety", () => {
  const REEL = "reel-1";
  const PATH = "u1/clip.mp4";
  const BODY = "Automated screening quarantined a reel for suspected child sexual abuse material.";
  const input = {
    userId: "u1",
    reelId: REEL,
    path: PATH,
    categories: ["csam"],
    source: "reel_pipeline_frame_scan",
  };
  const scan = (role: string) => ({
    categories: ["csam"],
    source: "reel_pipeline_frame_scan",
    reel_id: REEL,
    role,
  });
  /** Each quarantine row's path and role, in the order written. */
  const covered = (db: ReturnType<typeof fakeDb>) =>
    db.rows("image_moderation").map((r) => [r.path, (r.scan as { role: string }).role, r.status]);

  function setup() {
    const db = fakeDb({
      highlight_reels: [{ id: REEL, user_id: "u1", status: "processing", hidden_at: null }],
      user_roles: [
        { user_id: "a1", role: "superadmin" },
        { user_id: "a2", role: "superadmin" },
      ],
    });
    return db;
  }
  const hideWrites = (db: ReturnType<typeof fakeDb>) => db.writes("highlight_reels", "update");
  const quarantineWrites = (db: ReturnType<typeof fakeDb>) => db.writes("image_moderation");
  const auditMetadata = () =>
    (logAdminAction.mock.calls.at(-1) as unknown as [unknown, unknown, { metadata: unknown }])[2]
      .metadata;
  const alertBodies = (db: ReturnType<typeof fakeDb>) =>
    db.rows("notifications").map((n) => [n.user_id, n.type, n.body]);
  const alertNotSent = (reason: string) => [
    [
      "[child-safety] superadmin alert not sent",
      { targetType: "highlight_reel", targetId: REEL, reason },
    ],
  ];

  beforeEach(() => {
    logAdminAction.mockClear();
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => vi.restoreAllMocks());

  it("hides the reel, quarantines the video, alerts every superadmin and says so", async () => {
    const db = setup();
    expect(await quarantineForChildSafety(db.client, input)).toEqual({
      blocked: true,
      quarantined: true,
      alerted: true,
    });
    expect(db.rows("highlight_reels")[0]).toMatchObject({ status: "blocked" });
    expect(db.rows("highlight_reels")[0].hidden_at).toEqual(expect.any(String));
    // The video, and its playback copy's name even though the reel names none.
    expect(db.rows("image_moderation")).toEqual([
      expect.objectContaining({
        bucket: "highlight-videos",
        path: PATH,
        owner_id: "u1",
        status: "quarantined",
        scan: scan("video"),
      }),
      expect.objectContaining({
        bucket: "highlight-videos",
        path: `${PATH}.h264.mp4`,
        owner_id: "u1",
        status: "quarantined",
        scan: scan("playback"),
      }),
    ]);
    expect(alertBodies(db)).toEqual([
      ["a1", "safety_alert", BODY],
      ["a2", "safety_alert", BODY],
    ]);
    expect(hideWrites(db)).toHaveLength(1);
    expect(quarantineWrites(db)).toHaveLength(1);
    expect(alertLogs()).toEqual([]);
    expect(logAdminAction).toHaveBeenCalledWith(db.client, null, {
      action: "ai.content_quarantine",
      targetType: "highlight_reel",
      targetId: REEL,
      reason: "Suspected child sexual abuse material detected by automated screening",
      metadata: {
        categories: ["csam"],
        source: "reel_pipeline_frame_scan",
        preserved: true,
        reprocessing_blocked: true,
        reel_blocked: true,
        media_quarantined: true,
        media_paths: 2,
        alert_sent: true,
      },
    });
  });

  it("covers every media file of the reel in one upsert: deduped, and only files in the owner's folder", async () => {
    const db = setup();
    // The playback copy and frame4 are named by the reel row alone, not by the caller.
    Object.assign(db.rows("highlight_reels")[0], {
      video_path: PATH,
      playback_path: "u1/copy.mp4",
      thumbnail_path: `${PATH}.frame2.jpg`,
      audio_path: `${PATH}.audio.wav`,
      frame_paths: [`${PATH}.frame1.jpg`, `${PATH}.frame2.jpg`, `${PATH}.frame4.jpg`],
    });
    expect(
      await quarantineForChildSafety(db.client, {
        ...input,
        media: {
          audio_path: `${PATH}.audio.wav`,
          frame_paths: [`${PATH}.frame1.jpg`, `${PATH}.frame3.jpg`, "u2/other.frame1.jpg", ""],
        },
      }),
    ).toMatchObject({ blocked: true, quarantined: true });
    expect(covered(db)).toEqual([
      [PATH, "video", "quarantined"],
      ["u1/copy.mp4", "playback", "quarantined"],
      [`${PATH}.h264.mp4`, "playback", "quarantined"],
      [`${PATH}.frame2.jpg`, "thumbnail", "quarantined"],
      [`${PATH}.audio.wav`, "audio", "quarantined"],
      [`${PATH}.frame1.jpg`, "frame", "quarantined"],
      [`${PATH}.frame4.jpg`, "frame", "quarantined"],
      [`${PATH}.frame3.jpg`, "frame", "quarantined"],
    ]);
    expect(quarantineWrites(db)).toEqual([
      expect.objectContaining({
        action: "upsert",
        onConflict: "bucket,path",
        ignoreDuplicates: false,
      }),
    ]);
    expect(auditMetadata()).toMatchObject({ media_quarantined: true, media_paths: 8 });
  });

  it("a block that matches no reel row still covers the caller's media files", async () => {
    const db = setup();
    db.rows("highlight_reels").length = 0;
    expect(
      await quarantineForChildSafety(db.client, {
        ...input,
        media: { audio_path: `${PATH}.audio.wav`, frame_paths: [`${PATH}.frame1.jpg`] },
      }),
    ).toMatchObject({ blocked: false, quarantined: true });
    expect(covered(db)).toEqual([
      [PATH, "video", "quarantined"],
      [`${PATH}.h264.mp4`, "playback", "quarantined"],
      [`${PATH}.audio.wav`, "audio", "quarantined"],
      [`${PATH}.frame1.jpg`, "frame", "quarantined"],
    ]);
  });

  it("a flag re-quarantines every file, even one a superadmin had reviewed", async () => {
    const db = setup();
    db.rows("image_moderation").push({
      id: "m1",
      bucket: "highlight-videos",
      path: `${PATH}.h264.mp4`,
      status: "kept",
    });
    expect(await quarantineForChildSafety(db.client, input)).toMatchObject({ quarantined: true });
    expect(covered(db)).toEqual([
      [`${PATH}.h264.mp4`, "playback", "quarantined"],
      [PATH, "video", "quarantined"],
    ]);
  });

  it("a reel with no media file in the owner's folder has nothing quarantined, and says so", async () => {
    const db = setup();
    expect(
      await quarantineForChildSafety(db.client, { ...input, path: "u2/clip.mp4" }),
    ).toMatchObject({ blocked: true, quarantined: false });
    expect(quarantineWrites(db)).toEqual([]);
    expect(auditMetadata()).toMatchObject({ media_quarantined: false, media_paths: 0 });
  });

  it("retries a hide write that failed once, and then it is blocked", async () => {
    const db = setup();
    let failures = 0;
    db.fail = (q) => q.table === "highlight_reels" && q.action === "update" && failures++ < 1;
    expect(await quarantineForChildSafety(db.client, input)).toMatchObject({ blocked: true });
    expect(hideWrites(db)).toHaveLength(2);
    expect(db.rows("highlight_reels")[0].status).toBe("blocked");
    expect(alertBodies(db).map(([, , body]) => body)).toEqual([BODY, BODY]);
  });

  it("a hide write that fails twice: no third try, and the result, the alert and the audit entry say it isn't blocked", async () => {
    const db = setup();
    db.fail = (q) => q.table === "highlight_reels" && q.action === "update";
    expect(await quarantineForChildSafety(db.client, input)).toEqual({
      blocked: false,
      quarantined: true,
      alerted: true,
    });
    expect(hideWrites(db)).toHaveLength(2);
    expect(db.rows("highlight_reels")[0]).toMatchObject({ status: "processing", hidden_at: null });
    expect(alertBodies(db).map(([, , body]) => body)).toEqual([
      `${BODY} Couldn't save the reel as blocked.`,
      `${BODY} Couldn't save the reel as blocked.`,
    ]);
    expect(auditMetadata()).toMatchObject({ reel_blocked: false, media_quarantined: true });
  });

  it("a hide write that matches no row counts as not blocked", async () => {
    const db = setup();
    db.rows("highlight_reels").length = 0;
    expect(await quarantineForChildSafety(db.client, input)).toMatchObject({ blocked: false });
    expect(hideWrites(db)).toHaveLength(2);
    expect(auditMetadata()).toMatchObject({ reel_blocked: false });
  });

  it("a quarantine write that fails twice: the video is reported as not quarantined", async () => {
    const db = setup();
    db.fail = (q) => q.table === "image_moderation";
    expect(await quarantineForChildSafety(db.client, input)).toEqual({
      blocked: true,
      quarantined: false,
      alerted: true,
    });
    expect(quarantineWrites(db)).toHaveLength(2);
    expect(db.rows("image_moderation")).toEqual([]);
    expect(alertBodies(db)[0][2]).toBe(`${BODY} Couldn't save the media quarantine.`);
    expect(auditMetadata()).toMatchObject({
      reel_blocked: true,
      media_quarantined: false,
      media_paths: 2,
    });
  });

  it("a quarantine write that failed once is retried and saved", async () => {
    const db = setup();
    let failures = 0;
    db.fail = (q) => q.table === "image_moderation" && failures++ < 1;
    expect(await quarantineForChildSafety(db.client, input)).toMatchObject({ quarantined: true });
    expect(quarantineWrites(db)).toHaveLength(2);
    expect(db.rows("image_moderation")).toHaveLength(2);
  });

  it("both writes failing: nothing is claimed as saved", async () => {
    const db = setup();
    db.fail = (q) =>
      (q.table === "highlight_reels" && q.action === "update") || q.table === "image_moderation";
    expect(await quarantineForChildSafety(db.client, input)).toEqual({
      blocked: false,
      quarantined: false,
      alerted: true,
    });
    expect(hideWrites(db)).toHaveLength(2);
    expect(quarantineWrites(db)).toHaveLength(2);
    expect(alertBodies(db)[0][2]).toBe(
      `${BODY} Couldn't save the reel as blocked. Couldn't save the media quarantine.`,
    );
    expect(auditMetadata()).toMatchObject({
      reel_blocked: false,
      media_quarantined: false,
      alert_sent: true,
    });
  });

  it("a second flag of the same reel saves onto the rows the first one wrote", async () => {
    const db = setup();
    await quarantineForChildSafety(db.client, input);
    expect(await quarantineForChildSafety(db.client, input)).toMatchObject({ quarantined: true });
    expect(db.rows("image_moderation")).toHaveLength(2);
    expect(quarantineWrites(db)).toHaveLength(2);
  });

  it("a superadmin read that fails once is retried, and the alert still goes out", async () => {
    const db = setup();
    let failures = 0;
    db.fail = (q) => q.table === "user_roles" && failures++ < 1;
    expect(await quarantineForChildSafety(db.client, input)).toMatchObject({ alerted: true });
    expect(db.queries.filter((q) => q.table === "user_roles")).toHaveLength(2);
    expect(alertBodies(db)).toHaveLength(2);
    expect(auditMetadata()).toMatchObject({ alert_sent: true });
    expect(alertLogs()).toEqual([]);
  });

  it("a superadmin read that fails twice: no alert, and the audit entry records that", async () => {
    const db = setup();
    db.fail = (q) => q.table === "user_roles";
    expect(await quarantineForChildSafety(db.client, input)).toEqual({
      blocked: true,
      quarantined: true,
      alerted: false,
    });
    expect(db.queries.filter((q) => q.table === "user_roles")).toHaveLength(2);
    expect(db.writes("notifications")).toEqual([]);
    expect(auditMetadata()).toMatchObject({ alert_sent: false, reel_blocked: true });
    expect(alertLogs()).toEqual(alertNotSent("superadmin_read_failed"));
  });

  it("an alert insert that fails twice is recorded as not sent", async () => {
    const db = setup();
    db.fail = (q) => q.table === "notifications";
    expect(await quarantineForChildSafety(db.client, input)).toMatchObject({ alerted: false });
    expect(db.writes("notifications")).toHaveLength(2);
    expect(auditMetadata()).toMatchObject({ alert_sent: false });
    expect(alertLogs()).toEqual(alertNotSent("alert_insert_failed"));
  });

  it("no superadmin to alert is recorded as no alert sent", async () => {
    const db = setup();
    db.rows("user_roles").length = 0;
    expect(await quarantineForChildSafety(db.client, input)).toMatchObject({ alerted: false });
    expect(auditMetadata()).toMatchObject({ alert_sent: false });
    expect(alertLogs()).toEqual(alertNotSent("no_superadmins"));
  });
});

describe("hasChildSafetyHold", () => {
  const reel = { id: "reel-1", video_path: "u1/clip.mp4" };

  it("holds a reel with a quarantine audit entry, even when its video row was never written", async () => {
    const db = fakeDb({
      admin_audit_log: [
        { action: "ai.content_quarantine", target_type: "highlight_reel", target_id: "reel-1" },
      ],
    });
    expect(await hasChildSafetyHold(db.client, reel)).toBe(true);
  });

  it("holds a reel whose video is quarantined, even when the audit entry was never written", async () => {
    const db = fakeDb({
      image_moderation: [
        { bucket: "highlight-videos", path: "u1/clip.mp4", status: "quarantined" },
      ],
    });
    expect(await hasChildSafetyHold(db.client, reel)).toBe(true);
  });

  it("does not hold a reel with neither, nor for another reel's entry or a row that isn't quarantined", async () => {
    const db = fakeDb({
      admin_audit_log: [
        { action: "ai.content_quarantine", target_type: "highlight_reel", target_id: "reel-2" },
        { action: "ai.content_quarantine", target_type: "image_upload", target_id: "reel-1" },
      ],
      image_moderation: [{ bucket: "highlight-videos", path: "u1/clip.mp4", status: "kept" }],
    });
    expect(await hasChildSafetyHold(db.client, reel)).toBe(false);
  });

  it("a failed read throws fixed words and keeps the failure, never a no", async () => {
    for (const table of ["admin_audit_log", "image_moderation"]) {
      const db = fakeDb();
      db.fail = (q) => q.table === table;
      const error = await hasChildSafetyHold(db.client, reel).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toBe("Couldn't load the reel's safety status.");
      expect(failureBehind(error)).toMatchObject({ message: `select ${table} failed` });
    }
  });
});

describe("quarantineHeldReelMedia", () => {
  const PATH = "u1/clip.mp4";
  const reel = {
    id: "reel-1",
    user_id: "u1",
    video_path: PATH,
    audio_path: `${PATH}.audio.wav`,
    frame_paths: [`${PATH}.frame1.jpg`],
  };
  const entry = (metadata?: Record<string, unknown>) => ({
    action: "ai.content_quarantine",
    target_type: "highlight_reel",
    target_id: "reel-1",
    ...(metadata ? { metadata } : {}),
  });
  const FLAG = { categories: ["csam"], source: "reel_pipeline_frame_scan" };
  const videoRow = (status: string, scan?: unknown) => ({
    id: "m1",
    bucket: "highlight-videos",
    path: PATH,
    status,
    reason: "r",
    ...(scan ? { scan } : {}),
  });
  const ALL = [PATH, `${PATH}.h264.mp4`, `${PATH}.audio.wav`, `${PATH}.frame1.jpg`];
  const paths = (db: ReturnType<typeof fakeDb>) => db.rows("image_moderation").map((r) => r.path);
  const moderationReads = (db: ReturnType<typeof fakeDb>) =>
    db.queries.filter((q) => q.table === "image_moderation" && q.action === "select");

  it("a reel with no quarantine audit entry gets no row", async () => {
    const db = fakeDb();
    expect(await quarantineHeldReelMedia(db.client, reel)).toBe(true);
    expect(db.writes("image_moderation")).toEqual([]);
  });

  it("a reel held by its audit entry gets a row for every media file, the entry's categories on each", async () => {
    const db = fakeDb({ admin_audit_log: [entry(FLAG)] });
    expect(await quarantineHeldReelMedia(db.client, reel)).toBe(true);
    expect(db.rows("image_moderation")).toEqual(
      [
        [PATH, "video"],
        [`${PATH}.h264.mp4`, "playback"],
        [`${PATH}.audio.wav`, "audio"],
        [`${PATH}.frame1.jpg`, "frame"],
      ].map(([path, role]) =>
        expect.objectContaining({
          bucket: "highlight-videos",
          path,
          owner_id: "u1",
          status: "quarantined",
          scan: { ...FLAG, reel_id: "reel-1", role },
        }),
      ),
    );
    expect(db.writes("image_moderation")).toEqual([
      expect.objectContaining({
        action: "upsert",
        onConflict: "bucket,path",
        ignoreDuplicates: true,
      }),
    ]);
  });

  it("an entry that recorded no categories still gets every file quarantined", async () => {
    const db = fakeDb({ admin_audit_log: [entry()] });
    expect(await quarantineHeldReelMedia(db.client, reel)).toBe(true);
    expect(paths(db)).toEqual(ALL);
    expect(db.rows("image_moderation")[0]).toMatchObject({
      status: "quarantined",
      scan: { categories: [], source: null, reel_id: "reel-1", role: "video" },
    });
  });

  it("a reel held by its video's row alone: the other files get rows with that row's categories, and it is left as it is", async () => {
    const existing = videoRow("quarantined", FLAG);
    const db = fakeDb({ image_moderation: [existing] });
    expect(await quarantineHeldReelMedia(db.client, reel)).toBe(true);
    expect(paths(db)).toEqual(ALL);
    expect(db.rows("image_moderation")[0]).toEqual(existing);
    expect(db.rows("image_moderation")[1]).toMatchObject({
      status: "quarantined",
      scan: { ...FLAG, reel_id: "reel-1", role: "playback" },
    });
    // The video's row said what was found: the audit entry isn't read.
    expect(db.queries.filter((q) => q.table === "admin_audit_log")).toEqual([]);
  });

  it("a video row that recorded nothing takes the audit entry's categories", async () => {
    const db = fakeDb({
      image_moderation: [videoRow("quarantined")],
      admin_audit_log: [entry(FLAG)],
    });
    expect(await quarantineHeldReelMedia(db.client, reel)).toBe(true);
    expect(db.rows("image_moderation")[1]).toMatchObject({
      scan: { ...FLAG, reel_id: "reel-1", role: "playback" },
    });
  });

  it("a quarantined video row still covers the other files when the audit read fails", async () => {
    const db = fakeDb({ image_moderation: [videoRow("quarantined")] });
    db.fail = (q) => q.table === "admin_audit_log";
    expect(await quarantineHeldReelMedia(db.client, reel)).toBe(true);
    expect(paths(db)).toEqual(ALL);
  });

  it("a video a superadmin reviewed: no row is written for any file", async () => {
    for (const status of ["kept", "removed", "pending"]) {
      const db = fakeDb({ image_moderation: [videoRow(status)], admin_audit_log: [entry(FLAG)] });
      expect(await quarantineHeldReelMedia(db.client, reel)).toBe(true);
      expect(db.writes("image_moderation")).toEqual([]);
      expect(db.rows("image_moderation")).toEqual([videoRow(status)]);
    }
  });

  it("a file's row a superadmin reviewed is not rewritten, and the missing ones are added", async () => {
    const kept = {
      id: "m2",
      bucket: "highlight-videos",
      path: `${PATH}.frame1.jpg`,
      status: "kept",
    };
    const db = fakeDb({ image_moderation: [kept], admin_audit_log: [entry(FLAG)] });
    expect(await quarantineHeldReelMedia(db.client, reel)).toBe(true);
    expect(db.rows("image_moderation")[0]).toEqual(kept);
    expect(paths(db)).toEqual([
      `${PATH}.frame1.jpg`,
      PATH,
      `${PATH}.h264.mp4`,
      `${PATH}.audio.wav`,
    ]);
  });

  it("the video's row read is retried once, then the rows are saved", async () => {
    const db = fakeDb({ admin_audit_log: [entry(FLAG)] });
    let failures = 0;
    db.fail = (q) => q.table === "image_moderation" && q.action === "select" && failures++ < 1;
    expect(await quarantineHeldReelMedia(db.client, reel)).toBe(true);
    expect(moderationReads(db)).toHaveLength(2);
    expect(paths(db)).toEqual(ALL);
  });

  it("a video row read that fails twice is not a no: false, and no row is written", async () => {
    const db = fakeDb({ admin_audit_log: [entry(FLAG)] });
    db.fail = (q) => q.table === "image_moderation" && q.action === "select";
    expect(await quarantineHeldReelMedia(db.client, reel)).toBe(false);
    expect(moderationReads(db)).toHaveLength(2);
    expect(db.writes("image_moderation")).toEqual([]);
  });

  it("an audit read that fails twice is not a no: false, and no row is written", async () => {
    const db = fakeDb({ admin_audit_log: [entry({ categories: ["csam"] })] });
    db.fail = (q) => q.table === "admin_audit_log";
    expect(await quarantineHeldReelMedia(db.client, reel)).toBe(false);
    expect(db.queries.filter((q) => q.table === "admin_audit_log")).toHaveLength(2);
    expect(db.writes("image_moderation")).toEqual([]);
  });

  it("a write that fails twice is false; once, it is retried and saved", async () => {
    const db = fakeDb({ admin_audit_log: [entry(FLAG)] });
    db.fail = (q) => q.table === "image_moderation" && q.action === "upsert";
    expect(await quarantineHeldReelMedia(db.client, reel)).toBe(false);
    expect(db.writes("image_moderation")).toHaveLength(2);

    const again = fakeDb({ admin_audit_log: [entry(FLAG)] });
    let failures = 0;
    again.fail = (q) => q.table === "image_moderation" && q.action === "upsert" && failures++ < 1;
    expect(await quarantineHeldReelMedia(again.client, reel)).toBe(true);
    expect(paths(again)).toEqual(ALL);
  });

  it("this run's own flag covers every file with its categories, without reading a row or an entry", async () => {
    const db = fakeDb();
    expect(await quarantineHeldReelMedia(db.client, reel, { flagged: FLAG })).toBe(true);
    expect(db.queries.filter((q) => q.action === "select")).toEqual([]);
    expect(paths(db)).toEqual(ALL);
    expect(db.rows("image_moderation")[3]).toMatchObject({
      scan: { ...FLAG, reel_id: "reel-1", role: "frame" },
    });
  });

  it("files named only by the reel row read again are covered too, owner folder only", async () => {
    const db = fakeDb({ admin_audit_log: [entry(FLAG)] });
    expect(
      await quarantineHeldReelMedia(db.client, reel, {
        media: {
          user_id: "u1",
          playback_path: `${PATH}.h264.mp4`,
          thumbnail_path: `${PATH}.frame2.jpg`,
          frame_paths: ["u2/other.frame1.jpg"],
        },
      }),
    ).toBe(true);
    expect(
      db.rows("image_moderation").map((r) => [r.path, (r.scan as { role: string }).role]),
    ).toEqual([
      [`${PATH}.h264.mp4`, "playback"],
      [`${PATH}.frame2.jpg`, "thumbnail"],
      [PATH, "video"],
      [`${PATH}.audio.wav`, "audio"],
      [`${PATH}.frame1.jpg`, "frame"],
    ]);
  });

  it("a reel with no media file has nothing to quarantine", async () => {
    const db = fakeDb({ admin_audit_log: [entry({ categories: ["csam"] })] });
    expect(
      await quarantineHeldReelMedia(db.client, {
        id: "reel-1",
        user_id: "u1",
        video_path: null,
      }),
    ).toBe(true);
    expect(db.queries).toEqual([]);
  });
});

describe("escalateImageForChildSafety when the alert can't go out", () => {
  beforeEach(() => {
    logAdminAction.mockClear();
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => vi.restoreAllMocks());

  it("retries the superadmin read once, then records that no alert was sent", async () => {
    const db = fakeDb({ user_roles: [{ user_id: "a1", role: "superadmin" }] });
    db.fail = (q) => q.table === "user_roles";
    await escalateImageForChildSafety(db.client, {
      bucket: "avatars",
      path: "u1/p.png",
      categories: ["csam"],
      source: "image_upload",
    });
    expect(db.queries.filter((q) => q.table === "user_roles")).toHaveLength(2);
    expect(db.writes("notifications")).toEqual([]);
    expect(logAdminAction).toHaveBeenCalledWith(db.client, null, {
      action: "ai.content_quarantine",
      targetType: "image_upload",
      targetId: "avatars/u1/p.png",
      reason: "Suspected child sexual abuse material detected by automated screening",
      metadata: {
        categories: ["csam"],
        source: "image_upload",
        preserved: true,
        reprocessing_blocked: true,
        alert_sent: false,
      },
    });
    // Logged without the image's storage path, its target id.
    expect(alertLogs()).toEqual([
      [
        "[child-safety] superadmin alert not sent",
        { targetType: "image_upload", targetId: null, reason: "superadmin_read_failed" },
      ],
    ]);
    expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain("p.png");
  });
});
