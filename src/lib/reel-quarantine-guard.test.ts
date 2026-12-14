/** Signing guard: quarantined reel media is never handed out, not even to its owner. */

import { describe, expect, it } from "vitest";
import { reelMediaBase } from "./reel-media-paths";
import { quarantinedMediaPaths, signablePath, signableReelMedia } from "./reel-visibility.server";

function admin(rows: { path: string }[] | null, fail = false) {
  const chain: any = {
    select: () => chain,
    eq: () => chain,
    in: () =>
      fail ? Promise.resolve({ error: { message: "down" } }) : Promise.resolve({ data: rows }),
  };
  return { from: () => chain };
}

describe("quarantinedMediaPaths", () => {
  it("returns only the quarantined paths", async () => {
    const set = await quarantinedMediaPaths(admin([{ path: "u1/bad.mp4" }]), [
      "u1/bad.mp4",
      "u1/ok.mp4",
      null,
    ]);
    expect(set.has("u1/bad.mp4")).toBe(true);
    expect(set.has("u1/ok.mp4")).toBe(false);
  });

  it("fails closed when the check itself errors", async () => {
    const set = await quarantinedMediaPaths(admin(null, true), ["u1/a.mp4", "u1/b.mp4"]);
    expect(set.has("u1/a.mp4")).toBe(true);
    expect(set.has("u1/b.mp4")).toBe(true);
  });

  it("fails closed when the client throws before the check runs", async () => {
    const throwing = {
      from: () => {
        throw new Error("client is down");
      },
    };
    const set = await quarantinedMediaPaths(throwing, ["u1/a.mp4", "u1/b.mp4"]);
    expect([...set].sort()).toEqual(["u1/a.mp4", "u1/b.mp4"]);
  });

  it("fails closed when the check's query rejects", async () => {
    const chain: ModerationQuery = {
      select: () => chain,
      eq: () => chain,
      in: () => Promise.reject(new Error("client is down")),
    };
    const set = await quarantinedMediaPaths({ from: () => chain }, ["u1/a.mp4", "u1/b.mp4"]);
    expect([...set].sort()).toEqual(["u1/a.mp4", "u1/b.mp4"]);
  });

  it("skips the query when there is nothing to check", async () => {
    const set = await quarantinedMediaPaths(admin(null, true), [null, undefined]);
    expect(set.size).toBe(0);
  });
});

describe("signablePath", () => {
  it("refuses a quarantined path and keeps a clean one", () => {
    const q = new Set(["u1/bad.mp4"]);
    expect(signablePath("u1/bad.mp4", q)).toBeNull();
    expect(signablePath("u1/ok.mp4", q)).toBe("u1/ok.mp4");
    expect(signablePath(null, q)).toBeNull();
  });
});

/**
 * Every media file of a held reel is covered by its quarantine: the playback copy, frames
 * and audio are named after the original upload, and the original's row covers them all.
 */
type ModerationRow = { bucket?: string; path: string; status?: string };

type ModerationQuery = {
  select: () => ModerationQuery;
  eq: (c: string, v: unknown) => ModerationQuery;
  in: (c: string, paths: string[]) => Promise<{ data: unknown; error: unknown }>;
};

/** image_moderation that applies the filters it is given, and records each `.in()` list. */
function moderationDb(rows: ModerationRow[], fail = false) {
  const queries: string[][] = [];
  const from = () => {
    const eqs: Record<string, unknown> = {};
    const chain: ModerationQuery = {
      select: () => chain,
      eq: (c: string, v: unknown) => {
        eqs[c] = v;
        return chain;
      },
      in: (_c: string, paths: string[]) => {
        queries.push([...paths]);
        if (fail) return Promise.resolve({ data: null, error: { message: "down" } });
        const data = rows
          .map((r) => ({ bucket: "highlight-videos", status: "quarantined", ...r }))
          .filter((r) => r.bucket === eqs.bucket && r.status === eqs.status)
          .filter((r) => paths.includes(r.path));
        return Promise.resolve({ data, error: null });
      },
    };
    return chain;
  };
  return { admin: { from }, queries };
}

const HELD = "u1/1700000000000-held.mp4";
const CLEAN = "u1/1700000000001-clean.mp4";

describe("reelMediaBase", () => {
  it("maps the playback copy, each frame and the audio to the original upload", () => {
    expect(reelMediaBase(`${HELD}.h264.mp4`)).toBe(HELD);
    expect(reelMediaBase(`${HELD}.frame1.jpg`)).toBe(HELD);
    expect(reelMediaBase(`${HELD}.frame32.jpg`)).toBe(HELD);
    expect(reelMediaBase(`${HELD}.audio.wav`)).toBe(HELD);
  });

  it("leaves any other path as its own base", () => {
    expect(reelMediaBase(HELD)).toBe(HELD);
    expect(reelMediaBase("u1/clip.jpg")).toBe("u1/clip.jpg");
    expect(reelMediaBase(`${HELD}.frame.jpg`)).toBe(`${HELD}.frame.jpg`);
    expect(reelMediaBase(`${HELD}.h264.mp4.bak`)).toBe(`${HELD}.h264.mp4.bak`);
  });
});

describe("quarantinedMediaPaths covers derived files", () => {
  it("counts the playback copy, frames and audio of a held video as quarantined", async () => {
    const { admin, queries } = moderationDb([{ path: HELD }]);
    const set = await quarantinedMediaPaths(admin, [
      `${HELD}.h264.mp4`,
      `${HELD}.frame1.jpg`,
      `${HELD}.audio.wav`,
      CLEAN,
      `${CLEAN}.frame1.jpg`,
    ]);
    expect([...set].sort()).toEqual(
      [`${HELD}.h264.mp4`, `${HELD}.frame1.jpg`, `${HELD}.audio.wav`].sort(),
    );
    // Still one query, and it asks about each original as well.
    expect(queries).toHaveLength(1);
    expect(queries[0]).toEqual(expect.arrayContaining([HELD, CLEAN]));
  });

  it("ignores a row that is not an active highlight-videos quarantine", async () => {
    const { admin } = moderationDb([
      { path: HELD, status: "kept" },
      { path: HELD, bucket: "avatars" },
    ]);
    const set = await quarantinedMediaPaths(admin, [HELD, `${HELD}.frame1.jpg`]);
    expect(set.size).toBe(0);
  });

  it("still fails closed for derived files when the check errors", async () => {
    const { admin } = moderationDb([], true);
    const set = await quarantinedMediaPaths(admin, [`${CLEAN}.h264.mp4`, CLEAN]);
    expect(set.has(`${CLEAN}.h264.mp4`)).toBe(true);
    expect(set.has(CLEAN)).toBe(true);
  });
});

describe("signableReelMedia", () => {
  const held = {
    user_id: "u1",
    video_path: HELD,
    playback_path: `${HELD}.h264.mp4`,
    thumbnail_path: `${HELD}.frame1.jpg`,
  };
  const candidates = (r: typeof held) => [r.playback_path, r.video_path, r.thumbnail_path];

  it("signs nothing of a reel whose original upload is quarantined", async () => {
    const { admin } = moderationDb([{ path: HELD }]);
    const q = await quarantinedMediaPaths(admin, candidates(held));
    expect(signableReelMedia(held, q)).toEqual({ primary: null, original: null, thumb: null });
  });

  it("a held reel is held as a whole: none of its files is signed", async () => {
    const heldWithOtherFiles = {
      user_id: "u1",
      video_path: HELD,
      playback_path: "u1/1700000000002-other.mp4",
      thumbnail_path: "u1/1700000000002-other.jpg",
    };
    const { admin } = moderationDb([{ path: HELD }]);
    const q = await quarantinedMediaPaths(admin, candidates(heldWithOtherFiles));
    expect(signableReelMedia(heldWithOtherFiles, q)).toEqual({
      primary: null,
      original: null,
      thumb: null,
    });
  });

  it("signs nothing of a reel that cannot be checked", async () => {
    const clean = { ...held, video_path: CLEAN, playback_path: `${CLEAN}.h264.mp4` };
    const { admin } = moderationDb([], true);
    const q = await quarantinedMediaPaths(admin, candidates(clean));
    expect(signableReelMedia(clean, q)).toEqual({ primary: null, original: null, thumb: null });
  });

  it("never signs any file of a held reel, from any reel", async () => {
    const mixed = {
      user_id: "u1",
      video_path: CLEAN,
      playback_path: `${HELD}.h264.mp4`,
      thumbnail_path: `${HELD}.frame3.jpg`,
    };
    const { admin } = moderationDb([{ path: HELD }]);
    const out = signableReelMedia(mixed, await quarantinedMediaPaths(admin, candidates(mixed)));
    expect(out.primary).toBeNull();
    expect(out.thumb).toBeNull();
    for (const p of Object.values(out)) expect(p ?? "").not.toContain(HELD);
  });

  it("negative control: a clean reel signs its playback copy, original and thumbnail", async () => {
    const clean = {
      user_id: "u1",
      video_path: CLEAN,
      playback_path: `${CLEAN}.h264.mp4`,
      thumbnail_path: `${CLEAN}.frame1.jpg`,
    };
    const { admin } = moderationDb([{ path: HELD }]);
    const q = await quarantinedMediaPaths(admin, candidates(clean));
    expect(signableReelMedia(clean, q)).toEqual({
      primary: `${CLEAN}.h264.mp4`,
      original: CLEAN,
      thumb: `${CLEAN}.frame1.jpg`,
    });
  });

  it("keeps the owner-folder rule: a path outside the owner's folder is never signed", () => {
    const out = signableReelMedia(
      { user_id: "u1", video_path: CLEAN, playback_path: null, thumbnail_path: "u2/x.jpg" },
      new Set(),
    );
    expect(out).toEqual({ primary: CLEAN, original: null, thumb: null });
  });

  const OTHER = "u2/1700000000003-other.mp4";

  it("keeps the owner-folder rule for the video files: none outside the owner's folder is signed", () => {
    const out = signableReelMedia(
      {
        user_id: "u1",
        video_path: OTHER,
        playback_path: `${OTHER}.h264.mp4`,
        thumbnail_path: `${OTHER}.frame1.jpg`,
      },
      new Set(),
    );
    expect(out).toEqual({ primary: null, original: null, thumb: null });
  });

  it("keeps the owner-folder rule for the original even when the playback copy is the owner's", () => {
    const out = signableReelMedia(
      {
        user_id: "u1",
        video_path: OTHER,
        playback_path: `${CLEAN}.h264.mp4`,
        thumbnail_path: `${CLEAN}.frame1.jpg`,
      },
      new Set(),
    );
    expect(out).toEqual({
      primary: `${CLEAN}.h264.mp4`,
      original: null,
      thumb: `${CLEAN}.frame1.jpg`,
    });
  });

  it("signs nothing of a reel with no owner", () => {
    for (const user_id of [null, undefined]) {
      const out = signableReelMedia(
        {
          user_id,
          video_path: CLEAN,
          playback_path: `${CLEAN}.h264.mp4`,
          thumbnail_path: `${CLEAN}.frame1.jpg`,
        },
        new Set(),
      );
      expect(out).toEqual({ primary: null, original: null, thumb: null });
    }
  });
});
