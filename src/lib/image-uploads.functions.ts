import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { isAnimatedImage } from "@/lib/image-animation";
import {
  ANIMATED_IMAGE_REFUSAL,
  IMAGE_FLAGGED_MESSAGE,
  METADATA_IMAGE_REFUSAL,
  UNREADABLE_IMAGE_REFUSAL,
} from "@/lib/image-upload-errors";
import { IMAGE_BUCKET_KEYS, isPublicImageBucket } from "@/lib/image-moderation";
import {
  MAX_IMAGE_BYTES,
  readImageDimensions,
  sniffImageMime,
  validateImageMeta,
} from "@/lib/image-validation";

/**
 * G3b: publish an image the browser staged in the private `image-staging` bucket. The server validates it, removes
 * personal metadata, scans the clean bytes, and only then writes them to `bucket` under a path it chooses; the
 * destination never holds the original. See promoteStagedImage (src/lib/image-promotion.server.ts).
 */
export const promoteImageUpload = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: { bucket: string; stagingPath: string }) =>
    z.object({ bucket: z.string().max(60), stagingPath: z.string().min(1).max(300) }).parse(d),
  )
  .handler(async ({ context, data }) => {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { scanImageForSafety } = await import("@/lib/image-safety.server");
    const { escalateImageForChildSafety } = await import("@/lib/ai/moderation.server");
    const { promoteStagedImage } = await import("@/lib/image-promotion.server");
    return promoteStagedImage(
      {
        admin: supabaseAdmin,
        scan: (target, userId) => scanImageForSafety(target, { userId }),
        escalate: async (bucket, path, categories) => {
          await escalateImageForChildSafety(supabaseAdmin, {
            bucket,
            path,
            categories,
            source: "image_upload",
          });
        },
      },
      { userId: context.userId, bucket: data.bucket, stagingPath: data.stagingPath },
    );
  });

/**
 * Server-side gate for every uploaded image: re-validates type / size /
 * dimensions from the stored bytes (never trusting the client), removes
 * location and other personal metadata from the stored file (G3), then runs an
 * automated safety scan. Unsafe uploads are quarantined so nothing in the app
 * renders them until a superadmin approves.
 *
 * Kept for older clients that still upload straight into the bucket while the direct-upload switch is open (G3b). A
 * picture that already has a quarantined, removed or reviewed row is never re-scanned, and the passing write only
 * replaces a row that is still unreviewed and pending (or inserts a new one), so a fresh "safe" verdict cannot undo a
 * quarantine, even one that lands while this runs.
 */
export const finalizeImageUpload = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: { bucket: string; path: string }) =>
    z.object({ bucket: z.string().max(60), path: z.string().min(1).max(500) }).parse(d),
  )
  .handler(async ({ context, data }) => {
    const { bucket, path } = data;
    if (!(IMAGE_BUCKET_KEYS as string[]).includes(bucket)) {
      throw new Error("Unsupported bucket");
    }
    if (!path.startsWith(`${context.userId}/`)) {
      throw new Error("You can only finalize your own uploads");
    }

    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { scanImageForSafety } = await import("@/lib/image-safety.server");

    // A decided picture stays decided: never re-scan (or re-publish) what was quarantined, removed or reviewed.
    const { data: prior, error: priorErr } = await supabaseAdmin
      .from("image_moderation")
      .select("status, reviewed_at")
      .eq("bucket", bucket)
      .eq("path", path)
      .maybeSingle();
    if (priorErr) throw new Error("Uploaded file could not be read");
    if (prior?.status === "quarantined" || prior?.status === "removed") {
      throw new Error(IMAGE_FLAGGED_MESSAGE);
    }
    if (prior && (prior.status === "kept" || prior.reviewed_at)) {
      throw new Error("This picture has already been reviewed.");
    }

    const { data: blob, error: dlErr } = await supabaseAdmin.storage.from(bucket).download(path);
    if (dlErr || !blob) throw new Error("Uploaded file could not be read");

    let buffer: Uint8Array = new Uint8Array(await blob.arrayBuffer());
    let bytes = buffer.byteLength;
    const sniffed = sniffImageMime(buffer);
    const dimensions = readImageDimensions(buffer);

    const failure =
      validateImageMeta({ mime: sniffed, bytes, dimensions }) ??
      (dimensions ? null : UNREADABLE_IMAGE_REFUSAL) ??
      // F05: the scan sees one frame of an animated PNG or WEBP, and every frame
      // would be shown. Refuse until frames are scanned (chat does the same).
      (isAnimatedImage(buffer) ? ANIMATED_IMAGE_REFUSAL : null);

    if (failure) {
      await supabaseAdmin.storage.from(bucket).remove([path]);
      await supabaseAdmin.from("image_moderation").upsert(
        {
          bucket,
          path,
          owner_id: context.userId,
          status: "removed",
          reason: failure,
          mime: sniffed,
          bytes,
          width: dimensions?.width ?? null,
          height: dimensions?.height ?? null,
          scan: { stage: "validation", failure } as never,
        },
        { onConflict: "bucket,path" },
      );
      throw new Error(failure);
    }

    // G3: GPS, camera, time and other personal tags come off the stored file before the scan reads it and before
    // the caller gets a URL, so every viewer and every resized variant sees only the clean copy. A file that cannot
    // be parsed or written back is removed and refused, never kept as it was sent.
    const { stripStoredImage, metadataSummary } = await import("@/lib/image-metadata.server");
    const stripped = await stripStoredImage(supabaseAdmin, {
      bucket,
      path,
      bytes: buffer,
      // validateImageMeta passed above, so the sniffed type is one of the allowed image types.
      mime: sniffed as string,
      // Public paths are random and never reused, the same lifetime uploadDataUrlToBucket asks for.
      cacheControl: isPublicImageBucket(bucket) ? "31536000" : "3600",
    });
    if (!stripped.ok) {
      await supabaseAdmin.storage.from(bucket).remove([path]);
      await supabaseAdmin.from("image_moderation").upsert(
        {
          bucket,
          path,
          owner_id: context.userId,
          status: "removed",
          reason: METADATA_IMAGE_REFUSAL,
          mime: sniffed,
          bytes,
          width: dimensions?.width ?? null,
          height: dimensions?.height ?? null,
          scan: { stage: "metadata", failure: stripped.stage } as never,
        },
        { onConflict: "bucket,path" },
      );
      throw new Error(METADATA_IMAGE_REFUSAL);
    }
    buffer = stripped.bytes;
    bytes = buffer.byteLength;
    const metadata = metadataSummary(stripped);

    // Small enough to inline: keeps private-bucket scans off signed URLs.
    const inlineable = bytes <= 4 * 1024 * 1024 && bytes <= MAX_IMAGE_BYTES;
    let scanTarget: string | null = null;
    if (inlineable) {
      let binary = "";
      for (let i = 0; i < buffer.length; i += 0x8000) {
        binary += String.fromCharCode(...buffer.subarray(i, i + 0x8000));
      }
      scanTarget = `data:${sniffed};base64,${btoa(binary)}`;
    } else {
      const { imageObjectUrl } = await import("@/lib/image-moderation.server");
      scanTarget = await imageObjectUrl(supabaseAdmin, bucket, path);
    }

    const verdict = scanTarget
      ? await scanImageForSafety(scanTarget, { userId: context.userId })
      : {
          safe: true,
          label: "unscanned",
          reason: null,
          categories: [],
          scanned: false,
          csam: false,
        };

    const quarantined = !verdict.safe;
    const reason = quarantined
      ? (verdict.reason ?? `Flagged by automated scan (${verdict.label})`)
      : null;

    const record = {
      bucket,
      path,
      owner_id: context.userId,
      status: quarantined ? "quarantined" : "pending",
      reason,
      mime: sniffed,
      bytes,
      width: dimensions?.width ?? null,
      height: dimensions?.height ?? null,
      quarantined_at: quarantined ? new Date().toISOString() : null,
      scan: { ...verdict, metadata } as never,
    };
    if (quarantined) {
      const { error: upErr } = await supabaseAdmin
        .from("image_moderation")
        .upsert(record, { onConflict: "bucket,path" });
      if (upErr) throw new Error(upErr.message);
    } else if (prior) {
      // Only over the row read above, while it is still unreviewed and pending: a quarantine or a review that landed
      // while this ran stands.
      const { data: hit, error: upErr } = await supabaseAdmin
        .from("image_moderation")
        .update(record)
        .eq("bucket", bucket)
        .eq("path", path)
        .eq("status", "pending")
        .is("reviewed_at", null)
        .select("path");
      if (upErr) throw new Error(upErr.message);
      if (!hit || hit.length !== 1) throw new Error(IMAGE_FLAGGED_MESSAGE);
    } else {
      const { error: insErr } = await supabaseAdmin.from("image_moderation").insert(record);
      if (insErr) {
        // A row appeared meanwhile (a quarantine, or a review): it stands.
        throw new Error(insErr.code === "23505" ? IMAGE_FLAGGED_MESSAGE : insErr.message);
      }
    }

    if (verdict.csam) {
      const { escalateImageForChildSafety } = await import("@/lib/ai/moderation.server");
      await escalateImageForChildSafety(supabaseAdmin, {
        bucket,
        path,
        categories: verdict.categories,
        source: "image_upload",
      });
    }

    return {
      ok: true,
      quarantined,
      reason,
      width: dimensions?.width ?? null,
      height: dimensions?.height ?? null,
      bytes,
      mime: sniffed,
    };
  });
