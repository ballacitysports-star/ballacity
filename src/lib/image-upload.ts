import { supabase } from "@/integrations/supabase/client";
import { buildMediaRef } from "@/lib/media-refs";
import { warmImageVariants } from "@/lib/image-variants";
import { promoteImageUpload } from "@/lib/image-uploads.functions";
import { refreshBlockedImages } from "@/lib/blocked-images";
import { getCurrentUserId } from "@/lib/current-user-id";
import { IMAGE_FLAGGED_MESSAGE, METADATA_IMAGE_REFUSAL } from "@/lib/image-upload-errors";
import { IMAGE_STAGING_BUCKET, extForImageMime, stagingPathFor } from "@/lib/image-staging";
import {
  MAX_IMAGE_BYTES,
  isAllowedImageMime,
  readImageDimensions,
  sniffImageMime,
  validateImageMeta,
} from "@/lib/image-validation";

export type PublicImageBucket =
  | "avatars"
  | "covers"
  | "trainer-avatars"
  | "team-avatars"
  | "team-covers"
  | "org-avatars"
  | "org-covers";

export type PrivateImageBucket = "game-covers";

export type ImageBucket = PublicImageBucket | PrivateImageBucket;

const PRIVATE_BUCKETS: Record<PrivateImageBucket, true> = {
  "game-covers": true,
};

/** What a signed-out upload is refused with (the migration's code; userErrorMessage words it for the member). */
const SIGNED_OUT = "IMAGE_UPLOAD_SIGNED_OUT: sign in to upload a picture.";

/** Checks the bytes and removes their personal metadata before they leave the device. */
async function prepareImageBytes(
  bytes: Uint8Array,
  mime: string | null,
): Promise<{ blob: Blob; mime: string; ext: string }> {
  if (!isAllowedImageMime(mime)) throw new Error("Only JPG, PNG or WEBP images are allowed");
  const ext = extForImageMime(mime) ?? "jpg";
  if (bytes.byteLength > MAX_IMAGE_BYTES) throw new Error("Image is too large (max 8 MB)");

  const failure = validateImageMeta({
    mime,
    bytes: bytes.byteLength,
    dimensions: readImageDimensions(bytes),
  });
  if (failure) throw new Error(failure);

  // G3: the gallery sends the file as picked, GPS and all. The server strips the staged copy again before anything is
  // published, but the tags come off before the bytes leave the device as well. Nothing is sent when that fails.
  // Loaded on first use, so the stripper stays out of the bundle every page loads first.
  const { tryStripImageMetadata } = await import("@/lib/image-metadata");
  const stripped = tryStripImageMetadata(bytes);
  if (!stripped.ok) throw new Error(METADATA_IMAGE_REFUSAL);

  const blob = new Blob([stripped.bytes as BlobPart], { type: mime });
  return { blob, mime, ext };
}

async function decodeDataUrl(dataUrl: string): Promise<{ blob: Blob; mime: string; ext: string }> {
  const match = dataUrl.match(/^data:(image\/[a-zA-Z0-9+.-]+);base64,(.+)$/);
  if (!match) throw new Error("Not a valid image data URL");
  const mime = match[1];
  if (!isAllowedImageMime(mime)) throw new Error("Only JPG, PNG or WEBP images are allowed");
  const bytes = Uint8Array.from(atob(match[2]), (c) => c.charCodeAt(0));
  return prepareImageBytes(bytes, mime);
}

/**
 * G3b: the original goes to the private `image-staging` bucket under `{auth uid}/{uuid}.{ext}` (a fresh name per
 * attempt; staging never overwrites), and the server publishes a clean copy to `bucket` under a path it chooses
 * (promoteImageUpload). No screen writes to a destination bucket itself.
 */
async function stageAndPublishImage(
  bucket: ImageBucket,
  image: { blob: Blob; mime: string; ext: string },
): Promise<string> {
  const userId = await getCurrentUserId();
  if (!userId) throw new Error(SIGNED_OUT);
  const stagingPath = stagingPathFor(userId, crypto.randomUUID(), image.ext);

  const { error } = await supabase.storage
    .from(IMAGE_STAGING_BUCKET)
    .upload(stagingPath, image.blob, { contentType: image.mime, upsert: false });
  if (error) throw new Error(error.message);

  // Server-side validation, metadata removal and automated safety scan. Anything unsafe stays in private staging for
  // review and is never handed back as a usable URL.
  const result = await promoteImageUpload({ data: { bucket, stagingPath } });
  if (result?.quarantined || !result?.path) {
    void refreshBlockedImages();
    throw new Error(IMAGE_FLAGGED_MESSAGE);
  }
  const path = result.path;

  if ((PRIVATE_BUCKETS as Record<string, true>)[bucket]) {
    // Private media is persisted as a bucket+path reference, never as a signed
    // URL: display code mints a fresh one-hour URL per viewer so Storage RLS is
    // re-checked on every view instead of a token outliving permissions.
    return buildMediaRef(bucket, path);
  }

  const { data } = supabase.storage.from(bucket).getPublicUrl(path);
  warmImageVariants(data.publicUrl);
  return data.publicUrl;
}

/**
 * Upload a data URL (jpeg/png/webp) to a Supabase Storage bucket and return a URL suitable for use in `<img src>`.
 *
 * Public buckets get a stable `getPublicUrl`; private buckets get a `storage://bucket/path` reference that display code
 * signs per viewer. G3b: the picture is staged privately and published by the server, under the signed-in member's
 * folder in `bucket` (`{member id}/{uuid}.{ext}`). `ownerId` is kept for the callers' signature; the server chooses the
 * path.
 */
export async function uploadDataUrlToBucket(
  bucket: ImageBucket,
  ownerId: string,
  dataUrl: string,
): Promise<string> {
  return stageAndPublishImage(bucket, await decodeDataUrl(dataUrl));
}

/**
 * The same path for a picked file. Its type is read from the bytes, never from the File's declared type or name.
 */
export async function uploadImageFileToBucket(
  bucket: ImageBucket,
  ownerId: string,
  file: File | Blob,
): Promise<string> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  return stageAndPublishImage(bucket, await prepareImageBytes(bytes, sniffImageMime(bytes)));
}
