/**
 * Server-only helpers for audience-gated public reel reads.
 * Never import this from client code — it is loaded inside server-fn handlers.
 */

import { getRequest } from "@tanstack/react-start/server";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/integrations/supabase/types";
import { ownedMediaPathOrNull } from "@/lib/media-path-guard";
import { reelMediaBase } from "@/lib/reel-media-paths";
import { FEATURE_ERROR_MESSAGES } from "@/lib/user-error";

/**
 * Best-effort caller identity for otherwise-public server functions.
 *
 * The client bearer attacher sends an Authorization header on every server-fn
 * call, so a signed-in visitor can be recognised here — but a missing or
 * invalid token is not an error, it simply means "anonymous". Reels from
 * 16-17 year olds ('members' audience) are only shown when this returns an id.
 */
export async function optionalSupabaseUserId(): Promise<string | null> {
  try {
    const url = process.env.SUPABASE_URL;
    const key = process.env.SUPABASE_PUBLISHABLE_KEY;
    if (!url || !key) return null;

    const request = getRequest();
    const authHeader = request?.headers?.get("authorization");
    if (!authHeader?.startsWith("Bearer ")) return null;
    const token = authHeader.slice("Bearer ".length).trim();
    if (!token) return null;

    const client = createClient(url, key, {
      auth: { storage: undefined, persistSession: false, autoRefreshToken: false },
    });
    const { data, error } = await client.auth.getClaims(token);
    if (error || !data?.claims?.sub) return null;
    return String(data.claims.sub);
  } catch {
    return null;
  }
}

/**
 * Ids of reels the caller may see, in feed order, gated in SQL by
 * `public.reel_audience()` — never filtered in JS after the fact.
 */
export async function eligibleFeedReelIds(
  admin: any,
  args: { cursor: string | null; sport: string | null; limit: number; includeMembers: boolean },
): Promise<string[]> {
  const { data, error } = await admin.rpc("public_reel_feed_ids", {
    _cursor: args.cursor,
    _sport: args.sport,
    _limit: args.limit,
    _include_members: args.includeMembers,
  });
  if (error) throw new Error(error.message);
  return ((data ?? []) as any[]).map((r) => String(r.id));
}

/** Ids of one user's reels the caller may see, newest first. */
export async function eligibleUserReelIds(
  admin: any,
  args: { userId: string; limit: number; includeMembers: boolean },
): Promise<string[]> {
  const { data, error } = await admin.rpc("public_user_reel_ids", {
    _user_id: args.userId,
    _limit: args.limit,
    _include_members: args.includeMembers,
  });
  if (error) throw new Error(error.message);
  return ((data ?? []) as any[]).map((r) => String(r.id));
}

/**
 * Paths in the highlight-videos bucket that are quarantined for child safety.
 *
 * RLS blocks quarantined objects for every signed-in reader, but service-role
 * code bypasses RLS, so every admin-side signing path must consult this first.
 * A path counts as quarantined when it, or the original upload it is derived
 * from (reelMediaBase), has a quarantine row: every media file of a held reel
 * is covered by its quarantine. One query. Fails closed: if the check itself
 * errors, all candidate paths are treated as quarantined and no URL is signed.
 */
export async function quarantinedMediaPaths(
  admin: any,
  paths: (string | null | undefined)[],
): Promise<Set<string>> {
  const candidates = Array.from(new Set(paths.filter((p): p is string => !!p)));
  if (candidates.length === 0) return new Set();
  return (await lookUpQuarantined(admin, candidates)) ?? new Set(candidates);
}

/** The quarantine check of quarantinedMediaPaths, or null when the check itself fails. */
async function lookUpQuarantined(
  admin: SupabaseClient<Database>,
  candidates: string[],
): Promise<Set<string> | null> {
  const lookup = Array.from(new Set(candidates.flatMap((p) => [p, reelMediaBase(p)])));
  try {
    const { data, error } = await admin
      .from("image_moderation")
      .select("path")
      .eq("bucket", "highlight-videos")
      .eq("status", "quarantined")
      .in("path", lookup);
    if (error) return null;
    const held = new Set(((data ?? []) as any[]).map((r) => String(r.path)));
    return new Set(candidates.filter((p) => held.has(p) || held.has(reelMediaBase(p))));
  } catch {
    return null;
  }
}

/** Owner-scoped path that is safe to sign, or null when missing or quarantined. */
export function signablePath(path: string | null, quarantined: Set<string>): string | null {
  if (!path) return null;
  return quarantined.has(path) ? null : path;
}

export type SignableReelMedia = {
  /** The copy to play: the playback copy when there is one, else the original. */
  primary: string | null;
  /** The original upload, offered as a fallback only when a playback copy exists. */
  original: string | null;
  thumb: string | null;
};

/**
 * The files of one reel that may be signed. `quarantined` must come from
 * quarantinedMediaPaths over the reel's playback, video and thumbnail paths.
 * A reel whose original upload is quarantined is held as a whole, so nothing
 * of it is signed. Otherwise each file must be in the owner's folder and not
 * quarantined itself.
 */
export function signableReelMedia(
  row: {
    user_id?: string | null;
    video_path?: string | null;
    playback_path?: string | null;
    thumbnail_path?: string | null;
  },
  quarantined: Set<string>,
): SignableReelMedia {
  if (row.video_path && quarantined.has(row.video_path)) {
    return { primary: null, original: null, thumb: null };
  }
  const owner = row.user_id ?? "";
  return {
    primary: signablePath(
      ownedMediaPathOrNull(owner, row.playback_path ?? row.video_path),
      quarantined,
    ),
    original: row.playback_path
      ? signablePath(ownedMediaPathOrNull(owner, row.video_path), quarantined)
      : null,
    thumb: signablePath(ownedMediaPathOrNull(owner, row.thumbnail_path), quarantined),
  };
}

/**
 * Shown when a reel held by the safety check is asked to be shown again. A fixed sentence
 * userErrorMessage passes on as it is, so it never reads as a retry that can't help.
 */
export const REEL_HELD_MESSAGE = FEATURE_ERROR_MESSAGES.reelCantBeShown;

/** Shown when showing a reel again fails for a reason retrying can fix. */
const REEL_SHOW_FAILED_MESSAGE = "Couldn't update this reel. Please try again.";

/**
 * A reel held for child safety (status 'blocked', or its original upload quarantined)
 * stays hidden: showing it again is refused with `heldMessage`. Fails closed: a reel
 * that can't be checked is refused too, with words that ask to try again. Hiding is
 * always allowed, so callers check only when showing.
 */
export async function assertReelsCanBeShown(
  context: { supabase: SupabaseClient<Database>; userId: string },
  reelIds: string[],
  heldMessage: string = REEL_HELD_MESSAGE,
): Promise<void> {
  const { data: rows, error } = await context.supabase
    .from("highlight_reels")
    .select("id,status,video_path")
    .in("id", reelIds)
    .eq("user_id", context.userId);
  if (error) throw new Error(REEL_SHOW_FAILED_MESSAGE);
  const reels = rows ?? [];
  if (reels.some((r) => r.status === "blocked")) throw new Error(heldMessage);
  const videos = Array.from(
    new Set(reels.map((r) => r.video_path).filter((p): p is string => !!p)),
  );
  if (videos.length === 0) return;
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  const held = await lookUpQuarantined(supabaseAdmin, videos);
  if (held === null) throw new Error(REEL_SHOW_FAILED_MESSAGE);
  if (held.size > 0) throw new Error(heldMessage);
}
