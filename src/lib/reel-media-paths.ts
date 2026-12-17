/**
 * The media files of one highlight reel. A child-safety hold covers every one of
 * them: the video, its playback copy, its thumbnail, its audio and its frames.
 * Pure, so server and shared code use the same list.
 */
import { isOwnedMediaPath } from "@/lib/media-path-guard";

/** What a media file is to its reel, as a quarantine row records it. */
export type ReelMediaRole = "video" | "playback" | "thumbnail" | "audio" | "frame";

/** The reel columns that name its media files. */
export type ReelMedia = {
  user_id: string;
  video_path?: string | null;
  playback_path?: string | null;
  thumbnail_path?: string | null;
  audio_path?: string | null;
  frame_paths?: readonly unknown[] | null;
};

/** The columns a reel read selects to list every media file (reelMediaFiles). */
export const REEL_MEDIA_COLUMNS =
  "id,user_id,video_path,playback_path,thumbnail_path,audio_path,frame_paths";

/** Files made from a video are named after it: the playback copy, each frame and the audio. */
const DERIVED_SUFFIX = /\.(?:h264\.mp4|frame\d+\.jpg|audio\.wav)$/;

/** The video a derived media file was made from; any other path is its own base. */
export function reelMediaBase(path: string): string {
  return path.replace(DERIVED_SUFFIX, "");
}

/**
 * Every media file of the given reel rows, each with its role: the video, the playback
 * copy, `<video>.h264.mp4` (always, so a copy uploaded later is covered too), the
 * thumbnail, the audio and each frame. Deduped across the rows, first role kept;
 * only non-empty paths in the row owner's own folder.
 */
export function reelMediaFiles(...reels: ReelMedia[]): { path: string; role: ReelMediaRole }[] {
  const files = new Map<string, ReelMediaRole>();
  for (const reel of reels) {
    const add = (path: unknown, role: ReelMediaRole) => {
      if (typeof path !== "string" || path === "" || files.has(path)) return;
      if (isOwnedMediaPath(reel.user_id, path)) files.set(path, role);
    };
    add(reel.video_path, "video");
    add(reel.playback_path, "playback");
    if (typeof reel.video_path === "string" && reel.video_path !== "") {
      add(`${reel.video_path}.h264.mp4`, "playback");
    }
    add(reel.thumbnail_path, "thumbnail");
    add(reel.audio_path, "audio");
    for (const frame of Array.isArray(reel.frame_paths) ? reel.frame_paths : []) {
      add(frame, "frame");
    }
  }
  return [...files].map(([path, role]) => ({ path, role }));
}

/** The paths of reelMediaFiles. */
export function reelMediaPaths(...reels: ReelMedia[]): string[] {
  return reelMediaFiles(...reels).map((file) => file.path);
}
