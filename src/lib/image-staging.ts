/**
 * Private staging for image uploads. The browser writes the original here; only the server can read it, clean it and promote the clean
 * bytes to the destination bucket. See docs/privacy/g3b-image-staging.md.
 */
export const IMAGE_STAGING_BUCKET = "image-staging";

export function extForImageMime(mime: string): "jpg" | "png" | "webp" | null {
  if (mime === "image/jpeg") return "jpg";
  if (mime === "image/png") return "png";
  if (mime === "image/webp") return "webp";
  return null;
}

/** `{userId}/{uuid}.{ext}`: the only shape the staging policy lets a user write. */
export function stagingPathFor(userId: string, id: string, ext: string): string {
  return `${userId}/${id}.${ext}`;
}

/**
 * The app_settings key of the F06 switch (migration 20261211100000). While it reads `{"closed": false}`, members may
 * still upload straight into the image buckets (older clients do). Closing it is a release step with its own approval,
 * never a settings toggle: superadminSetSetting refuses this key, and re-opening needs a reviewed migration.
 */
export const IMAGE_DIRECT_UPLOADS_KEY = "image_direct_uploads";

/** A path that is exactly `{userId}/{file}` with a plain file name (no traversal, no nesting of other folders). */
export function isOwnStagingPath(userId: string, path: string): boolean {
  if (!path.startsWith(`${userId}/`)) return false;
  const rest = path.slice(userId.length + 1);
  return /^[A-Za-z0-9._-]{1,120}$/.test(rest) && !rest.includes("..");
}

/**
 * A path a member can have written to staging: `{their id}/{file}`, exactly one folder named with a user id (the staging
 * insert policy, migration 20261211100000). Server-only scratch copies (`_scan/...`) are not, and are never decided.
 */
export function isMemberStagingPath(path: string): boolean {
  const parts = path.split("/");
  return (
    parts.length === 2 &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(parts[0]!) &&
    parts[1]!.length > 0
  );
}

/**
 * The reasons on an `image_moderation` row that mark a staged file as being processed by promoteStagedImage (see
 * there). Such a row belongs to that call: a reviewer waits until it ends rather than writing over it.
 */
export const PROMOTION_CLAIM_REASON = "Processing upload";
export const PROMOTION_PUBLISHING_REASON = "Publishing upload";
export const OPEN_CLAIM_REASONS: readonly string[] = [
  PROMOTION_CLAIM_REASON,
  PROMOTION_PUBLISHING_REASON,
];

export function isOpenClaim(
  row: { status?: string | null; reason?: string | null } | null,
): boolean {
  return !!row && row.status === "pending" && OPEN_CLAIM_REASONS.includes(row.reason ?? "");
}

/**
 * How long an open claim keeps a reviewer out. A promotion runs for well under a minute; a claim untouched for longer
 * than this was left by a call that crashed or could not record its outcome, and a reviewer may then decide the file.
 */
export const STALE_CLAIM_MS = 15 * 60 * 1000;

/**
 * How long a promotion may work on its claim. Past this it publishes nothing and deletes nothing: the scan is cut off
 * at the budget, and every step that publishes or deletes checks the budget first. It is a third of STALE_CLAIM_MS, so
 * a claim a reviewer may decide (by the database clock) belongs to a call that has already stopped (by the server's),
 * with ten minutes to spare for the two clocks to differ.
 */
export const PROMOTION_BUDGET_MS = 5 * 60 * 1000;

/** An open claim that a promotion may still be working on (touched within STALE_CLAIM_MS, or of unknown age). */
export function isLiveClaim(
  row: { status?: string | null; reason?: string | null; updated_at?: string | null } | null,
  nowMs: number,
): boolean {
  if (!isOpenClaim(row)) return false;
  const touched = row?.updated_at ? Date.parse(row.updated_at) : NaN;
  return !Number.isFinite(touched) || nowMs - touched < STALE_CLAIM_MS;
}
