/**
 * Load an image File as a fully upright, EXIF-normalized data URL.
 *
 * iPhone and Android cameras frequently store JPEGs with an EXIF Orientation
 * tag (values 2–8) instead of physically rotating the pixels. Browsers apply
 * that tag inconsistently — especially when the image is drawn to a canvas —
 * so we bake the correct orientation into the pixels ourselves via
 * createImageBitmap({ imageOrientation: 'from-image' }).
 *
 * Falls back to FileReader for browsers without createImageBitmap options.
 */
export async function loadNormalizedDataUrl(file: File): Promise<string> {
  return (await loadNormalizedSource(file)).dataUrl;
}

/**
 * loadNormalizedDataUrl's picture, and whether it is free of the file's metadata (G3). The canvas output always is.
 * The FileReader fallback reads the original file, so its picture is stripped first (the Orientation tag is kept,
 * so it still displays upright); a file the stripper cannot clean comes back as it is, for display only, with
 * metadataFree false, and must not be sent anywhere (the image editor refuses background removal for it).
 */
export async function loadNormalizedSource(
  file: File,
): Promise<{ dataUrl: string; metadataFree: boolean }> {
  try {
    if (typeof createImageBitmap === "function") {
      const bmp = await createImageBitmap(file, {
        imageOrientation: "from-image",
      } as ImageBitmapOptions);
      try {
        const canvas = document.createElement("canvas");
        canvas.width = bmp.width;
        canvas.height = bmp.height;
        const ctx = canvas.getContext("2d");
        if (ctx) {
          ctx.drawImage(bmp, 0, 0);
          const mime = file.type === "image/png" ? "image/png" : "image/jpeg";
          return { dataUrl: canvas.toDataURL(mime, 0.95), metadataFree: true };
        }
      } finally {
        bmp.close?.();
      }
    }
  } catch {
    // fall through
  }
  const original = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(reader.error ?? new Error("read failed"));
    reader.readAsDataURL(file);
  });
  try {
    // Loaded on first use, so the stripper stays out of the bundle every page loads first.
    const { stripImageDataUrl } = await import("@/lib/inline-image-metadata");
    const clean = stripImageDataUrl(original);
    if (clean) return { dataUrl: clean, metadataFree: true };
  } catch {
    // The stripper could not be loaded: treat the picture as not cleaned.
  }
  return { dataUrl: original, metadataFree: false };
}

/** Load an EXIF-normalized image ready to draw on a canvas. */
export async function loadNormalizedImage(file: File): Promise<HTMLImageElement> {
  const src = await loadNormalizedDataUrl(file);
  return await new Promise<HTMLImageElement>((resolve, reject) => {
    const el = new Image();
    // Belt-and-braces for the FileReader fallback path.
    el.style.imageOrientation = "from-image";
    el.onload = () => resolve(el);
    el.onerror = () => reject(new Error("image decode failed"));
    el.src = src;
  });
}
