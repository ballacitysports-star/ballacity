/**
 * WP 4.0: the sentences our own image upload code refuses with (the checks in image-validation.ts, uploadDataUrlToBucket
 * in image-upload.ts, finalizeImageUpload in image-uploads.functions.ts). They tell the member what is wrong with the
 * file, so every upload screen shows them as they are; anything else, such as a storage error, goes through
 * userErrorMessage and never shows raw.
 */
import { userErrorMessage, errorText } from "@/lib/user-error";

/** uploadDataUrlToBucket, and the game cover upload, when the safety scan holds the picture. */
export const IMAGE_FLAGGED_MESSAGE =
  "This image was flagged by our automated safety check and is pending review.";
/** finalizeImageUpload: an animated PNG or WEBP. */
export const ANIMATED_IMAGE_REFUSAL =
  "Animated pictures can't be uploaded. Use a still photo instead.";
/** finalizeImageUpload: stored bytes with no readable image header. */
export const UNREADABLE_IMAGE_REFUSAL = "The file is not a readable JPG, PNG or WEBP image";

/** finalizeImageUpload and uploadDataUrlToBucket (G3): the file could not be parsed to remove its location data. */
export const METADATA_IMAGE_REFUSAL =
  "This photo's location details could not be removed, so it was not uploaded. Try another photo.";

/** promoteStagedImage (G3b): the cleaned copy is not the same picture (type, size, readability or stillness changed). */
export const PROCESSING_REFUSAL =
  "This image could not be processed. Please try a different photo.";

/**
 * The image editor (G3): background removal sends the picture to an AI provider, so it is refused for a picture whose
 * location details could not be removed. Nothing is uploaded by that refusal, and the editor can still save the
 * picture, because saving draws it on a canvas, which carries no metadata.
 */
export const BG_REMOVE_METADATA_REFUSAL =
  "Background removal isn't available for this photo because its location details couldn't be removed. You can still save it.";

/** validateImageMeta's sentences (type, empty, size, dimensions, resolution) and the ones above. */
const IMAGE_UPLOAD_OWN_TEXT =
  /^(?:Only JPG, PNG or WEBP images are allowed|The file is empty|Image is too (?:large|small) \([^)]{1,40}\)|Image resolution is too high)$/;

const OWN_SENTENCES: ReadonlySet<string> = new Set([
  IMAGE_FLAGGED_MESSAGE,
  ANIMATED_IMAGE_REFUSAL,
  UNREADABLE_IMAGE_REFUSAL,
  METADATA_IMAGE_REFUSAL,
  PROCESSING_REFUSAL,
]);

/** Whether `text` is one of our own image upload refusals. */
export function isImageUploadRefusal(text: string | null | undefined): boolean {
  return !!text && (OWN_SENTENCES.has(text) || IMAGE_UPLOAD_OWN_TEXT.test(text));
}

/** What an upload screen shows when an image upload fails: our own refusal as it is, else userErrorMessage's. */
export function imageUploadErrorMessage(err: unknown, fallback: string): string {
  const text = errorText(err);
  return text && isImageUploadRefusal(text) ? text : userErrorMessage(err, fallback);
}
