import { describe, expect, it } from "vitest";
import {
  REEL_MEDIA_COLUMNS,
  reelMediaBase,
  reelMediaFiles,
  reelMediaPaths,
} from "@/lib/reel-media-paths";

const V = "u1/1700000000-clip.mov";

describe("reelMediaFiles", () => {
  it("lists every media file of a reel once, first role kept", () => {
    expect(
      reelMediaFiles({
        user_id: "u1",
        video_path: V,
        playback_path: `${V}.h264.mp4`,
        thumbnail_path: `${V}.frame2.jpg`,
        audio_path: `${V}.audio.wav`,
        frame_paths: [`${V}.frame1.jpg`, `${V}.frame2.jpg`],
      }),
    ).toEqual([
      { path: V, role: "video" },
      { path: `${V}.h264.mp4`, role: "playback" },
      { path: `${V}.frame2.jpg`, role: "thumbnail" },
      { path: `${V}.audio.wav`, role: "audio" },
      { path: `${V}.frame1.jpg`, role: "frame" },
    ]);
  });

  it("always covers the video's playback copy name, and a differently named copy too", () => {
    expect(reelMediaPaths({ user_id: "u1", video_path: V })).toEqual([V, `${V}.h264.mp4`]);
    expect(reelMediaPaths({ user_id: "u1", video_path: V, playback_path: "u1/copy.mp4" })).toEqual([
      V,
      "u1/copy.mp4",
      `${V}.h264.mp4`,
    ]);
  });

  it("keeps only non-empty paths in the owner's own folder", () => {
    expect(
      reelMediaPaths({
        user_id: "u1",
        video_path: "u2/clip.mp4",
        playback_path: "",
        thumbnail_path: "u1/../u2/x.jpg",
        audio_path: null,
        frame_paths: ["u1/a.frame1.jpg", "u2/b.frame1.jpg", "", null, 7],
      }),
    ).toEqual(["u1/a.frame1.jpg"]);
    expect(reelMediaPaths({ user_id: "", video_path: V })).toEqual([]);
  });

  it("merges several reads of one reel without repeats", () => {
    expect(
      reelMediaPaths(
        { user_id: "u1", video_path: V, frame_paths: [`${V}.frame1.jpg`] },
        {
          user_id: "u1",
          video_path: V,
          thumbnail_path: `${V}.frame1.jpg`,
          audio_path: `${V}.audio.wav`,
        },
      ),
    ).toEqual([V, `${V}.h264.mp4`, `${V}.frame1.jpg`, `${V}.audio.wav`]);
  });

  it("reads a malformed frame list as none", () => {
    expect(
      reelMediaPaths({ user_id: "u1", frame_paths: "u1/a.jpg" as unknown as string[] }),
    ).toEqual([]);
  });
});

describe("reelMediaBase", () => {
  it("names the video each derived file was made from", () => {
    expect(reelMediaBase(`${V}.h264.mp4`)).toBe(V);
    expect(reelMediaBase(`${V}.frame1.jpg`)).toBe(V);
    expect(reelMediaBase(`${V}.frame32.jpg`)).toBe(V);
    expect(reelMediaBase(`${V}.audio.wav`)).toBe(V);
  });

  it("leaves any other path as it is", () => {
    expect(reelMediaBase(V)).toBe(V);
    expect(reelMediaBase("u1/clip.mp4")).toBe("u1/clip.mp4");
    expect(reelMediaBase("u1/clip.frame.jpg")).toBe("u1/clip.frame.jpg");
    expect(reelMediaBase("u1/clip.h264.mp4.jpg")).toBe("u1/clip.h264.mp4.jpg");
  });
});

describe("REEL_MEDIA_COLUMNS", () => {
  it("reads the reel's id, its owner and every media column a hold covers", () => {
    expect(REEL_MEDIA_COLUMNS.split(",").map((column) => column.trim())).toEqual(
      expect.arrayContaining([
        "id",
        "user_id",
        "video_path",
        "playback_path",
        "thumbnail_path",
        "audio_path",
        "frame_paths",
      ]),
    );
  });
});
