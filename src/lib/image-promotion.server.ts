/* eslint-disable @typescript-eslint/no-explicit-any -- the storage/database client is faked structurally in tests */
import { isAnimatedImage } from "@/lib/image-animation";
import { tryStripImageMetadata } from "@/lib/image-metadata";
import {
  IMAGE_BUCKET_KEYS,
  IMAGE_STAGING_BUCKET,
  isPublicImageBucket,
} from "@/lib/image-moderation";
import {
  ANIMATED_IMAGE_REFUSAL,
  IMAGE_FLAGGED_MESSAGE,
  METADATA_IMAGE_REFUSAL,
  PROCESSING_REFUSAL,
  UNREADABLE_IMAGE_REFUSAL,
} from "@/lib/image-upload-errors";
import {
  OPEN_CLAIM_REASONS,
  PROMOTION_BUDGET_MS,
  PROMOTION_CLAIM_REASON,
  PROMOTION_PUBLISHING_REASON,
  extForImageMime,
  isOpenClaim,
  isOwnStagingPath,
} from "@/lib/image-staging";
import { readImageDimensions, sniffImageMime, validateImageMeta } from "@/lib/image-validation";

/**
 * G3b: publish a staged image. The browser wrote the original to the private `image-staging` bucket; this validates it,
 * removes personal metadata (G3), scans the CLEAN bytes, and only then writes them to the destination bucket under a
 * path the server chooses, and removes the staged copy. The destination never holds the original. A file that fails
 * validation or cannot be cleaned is removed from staging and refused; a file the scan flags stays in staging (private;
 * a quarantined original is possible child-safety evidence) and is never copied out. See docs/privacy/g3b-image-staging.md.
 *
 * Scan unavailable: as finalizeImageUpload on `main`, a picture the scanner could not look at is published as `pending`
 * for review (an open owner decision; #268 held it in staging instead).
 */

export type ScanVerdict = {
  safe: boolean;
  label: string;
  reason: string | null;
  categories: string[];
  scanned: boolean;
  csam: boolean;
};

export type PromotionDeps = {
  /** The service-role client (storage and tables). */
  admin: any;
  /** Scan the image behind this target (a data URL, or a short-lived signed URL). */
  scan: (target: string, userId: string) => Promise<ScanVerdict>;
  /** Escalate a child-safety hit on a staged object. */
  escalate: (bucket: string, path: string, categories: string[]) => Promise<void>;
  /** A fresh id for the destination path (crypto.randomUUID in production). */
  newId?: () => string;
  /** The clock for the promotion's budget (Date.now in production). */
  now?: () => number;
};

const PUBLISH_FAILED = "Uploaded file could not be published";

/** The scan, cut off when the promotion's budget runs out (the scanner's own requests have no deadline). */
async function scanWithin<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cutoff = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(PUBLISH_FAILED)), Math.max(0, ms));
  });
  try {
    return await Promise.race([work, cutoff]);
  } finally {
    clearTimeout(timer);
  }
}

export type PromotionResult = {
  ok: true;
  quarantined: boolean;
  reason: string | null;
  bucket: string;
  path: string | null;
  mime: string;
  bytes: number;
  width: number | null;
  height: number | null;
};

/** Up to this size the clean bytes reach the scanner inline (a data URL); above it, through a short signed URL. */
const INLINE_SCAN_LIMIT = 4 * 1024 * 1024;

/** The cleaned copy is not the same picture (type, size, readability or stillness changed): nothing is published. */
export { PROCESSING_REFUSAL };

/**
 * Claims. Before it reads a staged file, promoteStagedImage inserts an `image_moderation` row for it (pending,
 * PROMOTION_CLAIM_REASON)
 * (never upserted) on the table's (bucket, path) key, so exactly one call wins it; every other call made while the
 * claim or a decision row exists is refused without reading the file (once a published file's row is deleted, a later
 * call finds no staged copy to read). Just before publishing, the winner moves its claim to
 * PROMOTION_PUBLISHING_REASON with a conditional update, so a reviewer's decision taken meanwhile stops the publish.
 *
 * How the row ends: a held file keeps it as `quarantined`. A refused or published file has its staged copy deleted and
 * then its row deleted too: the file no longer exists, so no later call can read it, and a permanent row per upload
 * would only grow the blocklist every member's app loads (blocked_image_paths returns every removed row). Only when the
 * staged copy could not be deleted does the row stay, as `removed`, so the copy is never processed again. A call that
 * fails before any of that deletes its own claim, so the member can retry, except after a failed destination upload
 * (which may still commit), which keeps it. A claim kept that way or left by a crash stays `pending` and is listed for
 * review with the staged original, and a reviewer can decide it once it is STALE_CLAIM_MS old.
 */
export { PROMOTION_CLAIM_REASON, PROMOTION_PUBLISHING_REASON };

/** Delete this call's still-open claim row; a row a reviewer or another step changed is left alone. */
async function dropOpenClaim(admin: any, stagingPath: string) {
  const { error } = await admin
    .from("image_moderation")
    .delete()
    .eq("bucket", IMAGE_STAGING_BUCKET)
    .eq("path", stagingPath)
    .eq("status", "pending")
    .in("reason", OPEN_CLAIM_REASONS);
  if (error) console.error("[promoteStagedImage] could not drop the claim", error.message);
}

/**
 * The staged copy is finished with (refused or published): delete it, then the claim row. If the copy could not be
 * deleted, the row stays as `removed` instead, so nobody processes the copy again. Only while the call is within its
 * budget and the row is still its open claim: a reviewer who decided the original meanwhile keeps it.
 */
async function finishStaged(
  admin: any,
  userId: string,
  stagingPath: string,
  ended: { reason: string; scan: Record<string, unknown>; facts?: Record<string, unknown> },
  inBudget: () => boolean,
) {
  const outOfTime = () => {
    if (inBudget()) return false;
    console.error("[promoteStagedImage] out of time; the staged original is left for review");
    return true;
  };
  if (outOfTime()) return;
  const { data: cur, error: curErr } = await admin
    .from("image_moderation")
    .select("status, reason")
    .eq("bucket", IMAGE_STAGING_BUCKET)
    .eq("path", stagingPath)
    .maybeSingle();
  if (curErr || !isOpenClaim(cur)) {
    console.error(
      "[promoteStagedImage] the staged original was decided meanwhile, or its row could not be read; left as it is",
    );
    return;
  }
  // The read above has no deadline of its own, so the budget is checked again right before the delete.
  if (outOfTime()) return;
  const { error: rmErr } = await admin.storage.from(IMAGE_STAGING_BUCKET).remove([stagingPath]);
  if (!rmErr) {
    await dropOpenClaim(admin, stagingPath);
    return;
  }
  console.error("[promoteStagedImage] staged copy not deleted", rmErr.message);
  await admin
    .from("image_moderation")
    .update({
      owner_id: userId,
      status: "removed",
      reason: ended.reason,
      ...(ended.facts ?? {}),
      scan: ended.scan,
    })
    .eq("bucket", IMAGE_STAGING_BUCKET)
    .eq("path", stagingPath)
    .eq("status", "pending")
    .in("reason", OPEN_CLAIM_REASONS);
}

async function refuseStaged(
  admin: any,
  userId: string,
  stagingPath: string,
  reason: string,
  scan: Record<string, unknown>,
  inBudget: () => boolean,
  facts: {
    mime?: string | null;
    bytes?: number;
    width?: number | null;
    height?: number | null;
  } = {},
): Promise<never> {
  await finishStaged(
    admin,
    userId,
    stagingPath,
    {
      reason,
      scan,
      facts: {
        mime: facts.mime ?? null,
        bytes: facts.bytes ?? null,
        width: facts.width ?? null,
        height: facts.height ?? null,
      },
    },
    inBudget,
  );
  throw new Error(reason);
}

function toDataUrl(bytes: Uint8Array, mime: string): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return `data:${mime};base64,${btoa(binary)}`;
}

export async function promoteStagedImage(
  deps: PromotionDeps,
  input: { userId: string; bucket: string; stagingPath: string },
): Promise<PromotionResult> {
  const { admin } = deps;
  const newId = deps.newId ?? (() => crypto.randomUUID());
  const clock = deps.now ?? Date.now;
  const { userId, bucket, stagingPath } = input;
  if (!(IMAGE_BUCKET_KEYS as string[]).includes(bucket)) throw new Error("Unsupported bucket");
  if (!isOwnStagingPath(userId, stagingPath))
    throw new Error("You can only finalize your own uploads");

  // The budget starts before the claim exists, so it never ends later than the claim's own age says.
  const startedAt = clock();
  const budget = {
    left: () => PROMOTION_BUDGET_MS - (clock() - startedAt),
    ok: () => clock() - startedAt < PROMOTION_BUDGET_MS,
  };

  // Claim the staged file before anything reads it. A file already claimed, flagged, refused or published is never
  // looked at again, and two calls racing on one file cannot both publish it, or publish what the other flagged.
  const { error: claimErr } = await admin.from("image_moderation").insert({
    bucket: IMAGE_STAGING_BUCKET,
    path: stagingPath,
    owner_id: userId,
    status: "pending",
    reason: PROMOTION_CLAIM_REASON,
    scan: { stage: "claimed" },
  });
  if (claimErr) {
    // 23505: someone holds the row. Anything else fails closed: the file is not read without a claim.
    if (claimErr.code !== "23505") throw new Error("Uploaded file could not be read");
    const { data: prior, error: priorErr } = await admin
      .from("image_moderation")
      .select("status, reason")
      .eq("bucket", IMAGE_STAGING_BUCKET)
      .eq("path", stagingPath)
      .maybeSingle();
    if (priorErr) throw new Error("Uploaded file could not be read");
    if (prior?.status === "quarantined") throw new Error(IMAGE_FLAGGED_MESSAGE);
    if (prior?.status === "pending" && !OPEN_CLAIM_REASONS.includes(prior.reason)) {
      throw new Error(IMAGE_FLAGGED_MESSAGE);
    }
    throw new Error("Uploaded file could not be read");
  }

  // Set once the staged file's fate is recorded (held for review), or once a copy may have been published without a
  // record (a failed upload or take-down), so a later failure keeps the claim.
  let held = false;
  try {
    return await processClaimedImage(deps, input, newId, budget, () => {
      held = true;
    });
  } catch (e) {
    // Release only our own, still-open claim; a row already ended as removed or quarantined is left alone.
    if (!held) await dropOpenClaim(admin, stagingPath);
    throw e;
  }
}

async function processClaimedImage(
  deps: PromotionDeps,
  input: { userId: string; bucket: string; stagingPath: string },
  newId: () => string,
  budget: { left: () => number; ok: () => boolean },
  markHeld: () => void,
): Promise<PromotionResult> {
  const { admin, scan, escalate } = deps;
  const { userId, bucket, stagingPath } = input;
  const inBudget = budget.ok;

  const { data: blob, error: dlErr } = await admin.storage
    .from(IMAGE_STAGING_BUCKET)
    .download(stagingPath);
  if (dlErr || !blob) throw new Error("Uploaded file could not be read");
  const original = new Uint8Array(await blob.arrayBuffer());

  const mime = sniffImageMime(original);
  const dimensions = readImageDimensions(original);
  const facts = {
    mime,
    bytes: original.byteLength,
    width: dimensions?.width ?? null,
    height: dimensions?.height ?? null,
  };
  const failure =
    validateImageMeta({ mime, bytes: original.byteLength, dimensions }) ??
    (dimensions ? null : UNREADABLE_IMAGE_REFUSAL) ??
    // F05: the scan sees one frame; every frame would be shown.
    (isAnimatedImage(original) ? ANIMATED_IMAGE_REFUSAL : null);
  if (failure) {
    await refuseStaged(
      admin,
      userId,
      stagingPath,
      failure,
      { stage: "validation", failure },
      inBudget,
      facts,
    );
  }
  const ext = extForImageMime(mime as string);
  if (!ext)
    await refuseStaged(
      admin,
      userId,
      stagingPath,
      UNREADABLE_IMAGE_REFUSAL,
      { stage: "validation" },
      inBudget,
      facts,
    );

  // G3: personal metadata comes off before anything else sees the bytes. A file that cannot be parsed is refused.
  const stripped = tryStripImageMetadata(original);
  if (!stripped.ok) {
    await refuseStaged(
      admin,
      userId,
      stagingPath,
      METADATA_IMAGE_REFUSAL,
      { stage: "metadata", failure: "parse" },
      inBudget,
      facts,
    );
    throw new Error(METADATA_IMAGE_REFUSAL); // unreachable: refuseStaged throws
  }
  const clean = stripped.changed ? stripped.bytes : original;

  // What will be published is checked too: the same type, readable, within limits, the same picture size, still.
  const cleanDims = readImageDimensions(clean);
  const cleanOk =
    sniffImageMime(clean) === mime &&
    !validateImageMeta({ mime, bytes: clean.byteLength, dimensions: cleanDims }) &&
    !!cleanDims &&
    !!dimensions &&
    cleanDims.width === dimensions.width &&
    cleanDims.height === dimensions.height &&
    !isAnimatedImage(clean);
  if (!cleanOk) {
    await refuseStaged(
      admin,
      userId,
      stagingPath,
      PROCESSING_REFUSAL,
      { stage: "validation", failure: "cleaned" },
      inBudget,
      facts,
    );
  }

  const metadata = {
    stripped: stripped.changed,
    hadGps: stripped.report.hasGps,
    hadExif: stripped.report.hasExif,
    hadXmp: stripped.report.hasXmp,
    hadOther: stripped.report.hasOther,
  };
  const base = {
    owner_id: userId,
    mime,
    bytes: clean.byteLength,
    width: cleanDims?.width ?? null,
    height: cleanDims?.height ?? null,
  };

  // The scanner sees exactly the bytes that will be published. Up to 4 MB inline; above that, the clean bytes go to a
  // server-only scratch name in staging (users can only write `{their id}/...`), are scanned through a short signed
  // URL, and the scratch copy is removed. The staged original is never re-read by the scanner.
  let target: string | null = null;
  let scratchPath: string | null = null;
  if (clean.byteLength <= INLINE_SCAN_LIMIT) {
    target = toDataUrl(clean, mime as string);
  } else {
    scratchPath = `_scan/${newId()}.${ext}`;
    const { error: scratchErr } = await admin.storage
      .from(IMAGE_STAGING_BUCKET)
      .upload(scratchPath, clean, { contentType: mime as string, upsert: false });
    if (scratchErr) {
      scratchPath = null;
    } else {
      const { data } = await admin.storage
        .from(IMAGE_STAGING_BUCKET)
        .createSignedUrl(scratchPath, 300);
      target = (data?.signedUrl as string | undefined) ?? null;
    }
  }
  let verdict: ScanVerdict;
  try {
    verdict = target
      ? await scanWithin(scan(target, userId), budget.left())
      : {
          safe: true,
          label: "unscanned",
          reason: null,
          categories: [],
          scanned: false,
          csam: false,
        };
  } finally {
    if (scratchPath) await admin.storage.from(IMAGE_STAGING_BUCKET).remove([scratchPath]);
  }

  if (!verdict.safe) {
    // Held privately for review: the staged original stays where only the server can read it.
    const reason = verdict.reason ?? `Flagged by automated scan (${verdict.label})`;
    // Only over our own open claim: a reviewer's decision taken meanwhile stands and is not written over.
    const { data: recorded, error: modErr } = await admin
      .from("image_moderation")
      .update({
        ...base,
        status: "quarantined",
        reason,
        quarantined_at: new Date().toISOString(),
        scan: { ...verdict, metadata },
      })
      .eq("bucket", IMAGE_STAGING_BUCKET)
      .eq("path", stagingPath)
      .eq("status", "pending")
      .eq("reason", PROMOTION_CLAIM_REASON)
      .select("path");
    // Flagged: the claim stays, so the file is held (and listed for review) even if the record or alert fails.
    markHeld();
    // A child-safety hit is escalated even when the record could not be written.
    if (verdict.csam) await escalate(IMAGE_STAGING_BUCKET, stagingPath, verdict.categories);
    if (modErr) {
      console.error("[promoteStagedImage] quarantine record failed", modErr.message);
      throw new Error(IMAGE_FLAGGED_MESSAGE);
    }
    if (!recorded || recorded.length !== 1) {
      console.error("[promoteStagedImage] flagged after a reviewer decided; their decision stands");
    }
    return { ok: true, quarantined: true, reason, bucket, path: null, ...pick(base) };
  }

  // Out of time: publish nothing (the claim is released, so the member can try again).
  if (!inBudget()) throw new Error(PUBLISH_FAILED);
  // Still ours? A reviewer who acted on the held original meanwhile (it is listed while being processed) wins: the
  // conditional update moves only our open claim, and nothing is published when it no longer is one.
  const { data: still, error: stillErr } = await admin
    .from("image_moderation")
    .update({ reason: PROMOTION_PUBLISHING_REASON })
    .eq("bucket", IMAGE_STAGING_BUCKET)
    .eq("path", stagingPath)
    .eq("status", "pending")
    .eq("reason", PROMOTION_CLAIM_REASON)
    .select("path");
  if (stillErr) throw new Error(PUBLISH_FAILED);
  if (!still || still.length !== 1) {
    markHeld();
    throw new Error(IMAGE_FLAGGED_MESSAGE);
  }

  const path = `${userId}/${newId()}.${ext}`;
  const { error: upErr } = await admin.storage.from(bucket).upload(path, clean, {
    contentType: mime as string,
    upsert: false,
    // Public paths are random and never reused.
    cacheControl: isPublicImageBucket(bucket) ? "31536000" : "3600",
  });
  if (upErr) {
    // A failed upload may still have stored the copy: the error can come after the write committed, or (a gateway
    // timeout) while the request is still in flight, so it may commit after anything done here. The copy is taken
    // down, and the claim is always kept, whether or not that worked, so this staged file is never published a second
    // time. The claim goes stale after STALE_CLAIM_MS and a reviewer decides it; a copy that commits after the take-down
    // is public with no moderation row, and the Images tool lists it as pending.
    const { error: upUndoErr } = await admin.storage.from(bucket).remove([path]);
    console.error(
      "[promoteStagedImage] a failed upload may have left a copy",
      `${bucket}/${path}`,
      upErr.message,
      upUndoErr ? `take-down failed: ${upUndoErr.message}` : "taken down",
    );
    markHeld();
    throw new Error(PUBLISH_FAILED);
  }
  // The upload has no deadline of its own: if it outlasted the budget, a reviewer may now decide the claim, so the copy
  // is taken back down instead of published.
  if (!inBudget()) {
    const { error: lateErr } = await admin.storage.from(bucket).remove([path]);
    if (lateErr) {
      console.error(
        "[promoteStagedImage] late copy left public",
        `${bucket}/${path}`,
        lateErr.message,
      );
      markHeld();
    }
    throw new Error(PUBLISH_FAILED);
  }
  const { error: modErr } = await admin
    .from("image_moderation")
    .upsert(
      { bucket, path, ...base, status: "pending", reason: null, scan: { ...verdict, metadata } },
      { onConflict: "bucket,path" },
    );
  if (modErr) {
    console.error("[promoteStagedImage] moderation record failed", modErr.message);
    const { error: undoErr } = await admin.storage.from(bucket).remove([path]);
    if (undoErr) {
      // The copy is public with no record. Keep the claim and the staged original, so a retry cannot publish it a
      // second time; the copy is listed for review as pending, and the claim can be decided once it goes stale.
      console.error(
        "[promoteStagedImage] unrecorded copy left public",
        `${bucket}/${path}`,
        undoErr.message,
      );
      markHeld();
    }
    throw new Error(PUBLISH_FAILED);
  }
  // Published: delete the staged original, then the claim (kept as `removed` if the original could not be deleted).
  markHeld();
  await finishStaged(
    admin,
    userId,
    stagingPath,
    { reason: `Published as ${bucket}/${path}`, scan: { stage: "published", metadata } },
    inBudget,
  );
  return { ok: true, quarantined: false, reason: null, bucket, path, ...pick(base) };
}

function pick(base: {
  mime: string | null;
  bytes: number;
  width: number | null;
  height: number | null;
}) {
  return { mime: base.mime as string, bytes: base.bytes, width: base.width, height: base.height };
}
