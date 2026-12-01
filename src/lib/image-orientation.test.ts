// @vitest-environment jsdom
/**
 * loadNormalizedDataUrl on both of its paths. The normal path bakes the EXIF orientation into canvas pixels, so the
 * picture it returns has no metadata; the e2e spec (e2e/image-orientation.spec.ts) checks that in a real browser, and
 * the first block here repeats its expectations with the same fixtures and a createImageBitmap that honours the
 * orientation option. The FileReader fallback for browsers without createImageBitmap reads the original file, so it
 * must come back stripped (G3), or be marked as not clean so the image editor never sends it to background removal.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import sharp from "sharp";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { inspectImageMetadata } from "./image-metadata";

const h = vi.hoisted(() => ({ stripCalls: 0 }));

vi.mock("@/lib/inline-image-metadata", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./inline-image-metadata")>();
  return {
    ...actual,
    stripImageDataUrl: (dataUrl: string) => {
      h.stripCalls++;
      return actual.stripImageDataUrl(dataUrl);
    },
  };
});

const mod = await import("./image-orientation");

const enc = new TextEncoder();
const cat = (...p: Uint8Array[]) => {
  const o = new Uint8Array(p.reduce((n, x) => n + x.length, 0));
  let k = 0;
  for (const x of p) {
    o.set(x, k);
    k += x.length;
  }
  return o;
};
const u8 = (b: Buffer) => new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
const SECRET = "GPS 33.7488,-84.3877 PhoneCo";
const exifApp1 = () => {
  const payload = cat(enc.encode("Exif\0\0MM\0*\0\0\0\x08\0\0\0\0\0\0"), enc.encode(SECRET));
  return cat(
    Uint8Array.from([0xff, 0xe1, (payload.length + 2) >> 8, (payload.length + 2) & 255]),
    payload,
  );
};
const cleanJpeg = async () =>
  u8(
    await sharp({ create: { width: 32, height: 16, channels: 3, background: "#336699" } })
      .jpeg()
      .toBuffer(),
  );
const gpsJpeg = async () => {
  const j = await cleanJpeg();
  return cat(j.subarray(0, 2), exifApp1(), j.subarray(2));
};
/** Has a readable header but no end of image, so it cannot be stripped. */
const brokenJpeg = async () => {
  const t = await gpsJpeg();
  return t.subarray(0, t.length - 2);
};
const fileOf = (bytes: Uint8Array, name = "photo.jpg", type = "image/jpeg") =>
  new File([bytes as BlobPart], name, { type });
const fixture = (name: string) =>
  new Uint8Array(readFileSync(join(process.cwd(), "e2e", "fixtures", "exif", name)));
const dataUrlBytes = (url: string) => new Uint8Array(Buffer.from(url.split(",")[1]!, "base64"));
const latin1 = (b: Uint8Array) => new TextDecoder("latin1").decode(b);
/** What the FileReader fallback used to return: the file exactly as it is. */
const originalDataUrl = (bytes: Uint8Array, type = "image/jpeg") =>
  `data:${type};base64,${Buffer.from(bytes).toString("base64")}`;

const CASES = [
  { file: "o1.jpg", orientation: 1 },
  { file: "o3.jpg", orientation: 3 },
  { file: "o6.jpg", orientation: 6 },
  { file: "o8.jpg", orientation: 8 },
];

beforeEach(() => {
  h.stripCalls = 0;
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("normal path (createImageBitmap)", () => {
  type Bitmap = {
    width: number;
    height: number;
    data: Buffer;
    channels: number;
    close: () => void;
  };
  const drawn = new Map<string, { canvas: HTMLCanvasElement; bmp: Bitmap; x: number; y: number }>();
  let bitmapOptions: unknown[] = [];

  beforeEach(() => {
    drawn.clear();
    bitmapOptions = [];
    // A createImageBitmap that applies the EXIF orientation only when asked to, as browsers do.
    vi.stubGlobal("createImageBitmap", async (file: Blob, opts?: ImageBitmapOptions) => {
      bitmapOptions.push(opts);
      const bytes = new Uint8Array(await file.arrayBuffer());
      const img = opts?.imageOrientation === "from-image" ? sharp(bytes).rotate() : sharp(bytes);
      const { data, info } = await img.removeAlpha().raw().toBuffer({ resolveWithObject: true });
      return {
        width: info.width,
        height: info.height,
        data,
        channels: info.channels,
        close: vi.fn(),
      };
    });
    // jsdom has no canvas: record what is drawn, and hand back a token for the exported picture.
    let last: { bmp: Bitmap; x: number; y: number } | null = null;
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(function () {
      return {
        drawImage: (bmp: Bitmap, x: number, y: number) => {
          last = { bmp, x, y };
        },
      } as unknown as CanvasRenderingContext2D;
    } as never);
    vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockImplementation(function (
      this: HTMLCanvasElement,
      type?: string,
      quality?: unknown,
    ) {
      const url = `data:${type};base64,CANVAS${drawn.size}Q${String(quality)}`;
      drawn.set(url, { canvas: this, ...last! });
      return url;
    });
  });

  for (const { file, orientation } of CASES) {
    it(`returns the upright canvas output for EXIF orientation ${orientation} (${file})`, async () => {
      const url = await mod.loadNormalizedDataUrl(fileOf(fixture(file), file));
      expect(bitmapOptions).toEqual([{ imageOrientation: "from-image" }]);

      const out = drawn.get(url);
      expect(out, "the canvas export is returned, not the original file").toBeDefined();
      expect(url.startsWith("data:image/jpeg;base64,CANVAS")).toBe(true);
      expect(url.endsWith("Q0.95")).toBe(true);
      const { canvas, bmp, x, y } = out!;
      expect([x, y]).toEqual([0, 0]);
      // Upright dimensions: the source is 200x100 whatever orientation is stored.
      expect([canvas.width, canvas.height]).toEqual([200, 100]);
      expect([bmp.width, bmp.height]).toEqual([200, 100]);

      const px = (px: number, py: number) => {
        const i = (py * bmp.width + px) * bmp.channels;
        return [bmp.data[i]!, bmp.data[i + 1]!, bmp.data[i + 2]!];
      };
      const close = (a: number[], b: number[]) =>
        [0, 1, 2].every((i) => Math.abs(a[i]! - b[i]!) <= 15);
      expect(close(px(5, 5), [255, 0, 0]), `TL ${px(5, 5)}`).toBe(true);
      expect(close(px(194, 5), [0, 255, 0]), `TR ${px(194, 5)}`).toBe(true);
      expect(close(px(5, 94), [0, 0, 255]), `BL ${px(5, 94)}`).toBe(true);
      expect(close(px(194, 94), [255, 255, 0]), `BR ${px(194, 94)}`).toBe(true);
      // The canvas output carries no metadata, so the stripper is never loaded on this path.
      expect(h.stripCalls).toBe(0);
    });
  }

  it("exports a PNG as PNG and reports the canvas output as metadata free", async () => {
    const png = u8(
      await sharp({ create: { width: 8, height: 8, channels: 4, background: "#ff000080" } })
        .png()
        .toBuffer(),
    );
    const res = await mod.loadNormalizedSource(fileOf(png, "logo.png", "image/png"));
    expect(res.dataUrl.startsWith("data:image/png;base64,CANVAS")).toBe(true);
    expect(res.metadataFree).toBe(true);
    expect(h.stripCalls).toBe(0);
  });
});

describe("fallback path (no createImageBitmap)", () => {
  beforeEach(() => {
    vi.stubGlobal("createImageBitmap", undefined);
  });

  it("returns the photo without its location data", async () => {
    const bytes = await gpsJpeg();
    expect(latin1(bytes)).toContain(SECRET);
    const url = await mod.loadNormalizedDataUrl(fileOf(bytes));
    expect(url.startsWith("data:image/jpeg;base64,")).toBe(true);
    expect(latin1(dataUrlBytes(url))).not.toContain(SECRET);
    expect(url).not.toBe(originalDataUrl(bytes));
  });

  it("marks the stripped photo as metadata free", async () => {
    const res = await mod.loadNormalizedSource(fileOf(await gpsJpeg()));
    expect(res.metadataFree).toBe(true);
    expect(latin1(dataUrlBytes(res.dataUrl))).not.toContain(SECRET);
  });

  for (const { file, orientation } of CASES) {
    it(`keeps the orientation tag so the photo still displays upright (${file})`, async () => {
      const res = await mod.loadNormalizedSource(fileOf(fixture(file), file));
      expect(res.metadataFree).toBe(true);
      // Orientation 1 is the default, so the stripper drops that tag; every other value is kept.
      expect(inspectImageMetadata(dataUrlBytes(res.dataUrl)).orientation ?? 1).toBe(orientation);
    });
  }

  it("keeps a photo it cannot clean for display, marked as not metadata free", async () => {
    const bytes = await brokenJpeg();
    const res = await mod.loadNormalizedSource(fileOf(bytes));
    expect(res).toEqual({ dataUrl: originalDataUrl(bytes), metadataFree: false });
    expect(await mod.loadNormalizedDataUrl(fileOf(bytes))).toBe(originalDataUrl(bytes));
  });

  it("marks a type the stripper does not handle as not metadata free", async () => {
    const gif = Uint8Array.from(Buffer.from("R0lGODlhAQABAAAAACw=", "base64"));
    const res = await mod.loadNormalizedSource(fileOf(gif, "a.gif", "image/gif"));
    expect(res).toEqual({ dataUrl: originalDataUrl(gif, "image/gif"), metadataFree: false });
  });

  it("falls back, and strips, when the canvas cannot be drawn", async () => {
    vi.stubGlobal("createImageBitmap", async () => ({ width: 1, height: 1, close: () => {} }));
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    const res = await mod.loadNormalizedSource(fileOf(await gpsJpeg()));
    expect(res.metadataFree).toBe(true);
    expect(latin1(dataUrlBytes(res.dataUrl))).not.toContain(SECRET);
  });
});

describe("fallback path when the stripper cannot be loaded", () => {
  afterEach(() => {
    vi.doUnmock("@/lib/inline-image-metadata");
    vi.resetModules();
  });

  it("keeps the original for display, marked as not metadata free", async () => {
    vi.stubGlobal("createImageBitmap", undefined);
    vi.resetModules();
    vi.doMock("@/lib/inline-image-metadata", () => {
      throw new Error("Failed to fetch dynamically imported module");
    });
    const fresh = await import("./image-orientation");
    const bytes = await gpsJpeg();
    const res = await fresh.loadNormalizedSource(fileOf(bytes));
    expect(res).toEqual({ dataUrl: originalDataUrl(bytes), metadataFree: false });
  });
});
