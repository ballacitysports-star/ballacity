/**
 * G3b client: every upload screen stages the original in the private `image-staging` bucket under the member's own
 * folder, then asks the server to publish it (promoteImageUpload). The URL handed back is built from the server's path,
 * never from the staging name, and a flagged picture is never handed back at all. Storage and the server function are
 * faked.
 */
import sharp from "sharp";
import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { IMAGE_FLAGGED_MESSAGE } from "./image-upload-errors";
import { userErrorMessage } from "./user-error";

const UID = "11111111-2222-4333-8444-555555555555";
const SERVER_PATH = `${UID}/99999999-0000-4000-8000-000000000000.jpg`;

const h = vi.hoisted(() => ({
  userId: null as string | null,
  uploads: [] as { bucket: string; path: string; body: Blob; options: Record<string, unknown> }[],
  uploadError: null as { message: string } | null,
  promote: null as unknown as Mock<(arg: { data: { bucket: string } }) => Promise<unknown>>,
  refreshed: 0,
  warmed: [] as string[],
}));

vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    storage: {
      from: (bucket: string) => ({
        upload: async (path: string, body: Blob, options: Record<string, unknown>) => {
          h.uploads.push({ bucket, path, body, options });
          return h.uploadError
            ? { data: null, error: h.uploadError }
            : { data: { path }, error: null };
        },
        getPublicUrl: (path: string) => ({
          data: { publicUrl: `https://cdn.test/${bucket}/${path}` },
        }),
      }),
    },
  },
}));
vi.mock("@/lib/current-user-id", () => ({ getCurrentUserId: async () => h.userId }));
vi.mock("@/lib/image-uploads.functions", () => ({
  promoteImageUpload: (arg: { data: { bucket: string } }) => h.promote(arg),
}));
vi.mock("@/lib/blocked-images", () => ({
  refreshBlockedImages: async () => {
    h.refreshed += 1;
  },
}));
vi.mock("@/lib/image-variants", () => ({
  warmImageVariants: (url: string) => {
    h.warmed.push(url);
  },
}));

const { uploadDataUrlToBucket, uploadImageFileToBucket } = await import("./image-upload");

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
const latin1 = (b: Uint8Array) => new TextDecoder("latin1").decode(b);
const b64 = (b: Uint8Array) => Buffer.from(b).toString("base64");
const exifApp1 = () => {
  const payload = cat(
    enc.encode("Exif\0\0MM\0*\0\0\0\x08\0\0\0\0\0\0"),
    enc.encode("GPS 33.7,-84.3"),
  );
  return cat(
    Uint8Array.from([0xff, 0xe1, (payload.length + 2) >> 8, (payload.length + 2) & 255]),
    payload,
  );
};
const picture = () =>
  sharp({ create: { width: 96, height: 96, channels: 3, background: "#336699" } });
/** A 96x96 JPEG (the minimum is 64 px) carrying an EXIF "GPS" string. */
const gpsJpeg = async () => {
  const j = u8(await picture().jpeg().toBuffer());
  return cat(j.subarray(0, 2), exifApp1(), j.subarray(2));
};
const pngBytes = async () => u8(await picture().png().toBuffer());
const dataUrl = async () => `data:image/jpeg;base64,${b64(await gpsJpeg())}`;
const bytesOf = async (b: Blob) => new Uint8Array(await b.arrayBuffer());

const published = (bucket: string, path: string | null = SERVER_PATH) => ({
  ok: true,
  quarantined: path === null,
  reason: path === null ? "flagged" : null,
  bucket,
  path,
  mime: "image/jpeg",
  bytes: 100,
  width: 96,
  height: 96,
});

beforeEach(() => {
  h.userId = UID;
  h.uploads.length = 0;
  h.uploadError = null;
  h.refreshed = 0;
  h.warmed.length = 0;
  h.promote = vi.fn(async ({ data }: { data: { bucket: string } }) => published(data.bucket));
});

describe("uploads go through private staging (G3b)", () => {
  it("stages the original in image-staging under the member's own folder, never in the destination", async () => {
    await uploadDataUrlToBucket("avatars", "ignored-owner", await dataUrl());
    expect(h.uploads).toHaveLength(1);
    const [staged] = h.uploads;
    expect(staged!.bucket).toBe("image-staging");
    expect(staged!.path).toMatch(
      new RegExp(`^${UID}/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\.jpg$`),
    );
    expect(staged!.options).toMatchObject({ contentType: "image/jpeg", upsert: false });
    expect(latin1(await bytesOf(staged!.body))).not.toContain("GPS");
    expect(h.promote).toHaveBeenCalledWith({
      data: { bucket: "avatars", stagingPath: staged!.path },
    });
  });

  it("returns the server's path, not the staging name", async () => {
    const url = await uploadDataUrlToBucket("avatars", UID, await dataUrl());
    expect(url).toBe(`https://cdn.test/avatars/${SERVER_PATH}`);
    expect(url).not.toContain(h.uploads[0]!.path);
    expect(h.warmed).toEqual([url]);
  });

  it("a private bucket gets a storage:// reference to the server's path", async () => {
    const ref = await uploadDataUrlToBucket("game-covers", UID, await dataUrl());
    expect(ref).toBe(`storage://game-covers/${SERVER_PATH}`);
    expect(h.warmed).toEqual([]);
  });

  it("a flagged picture is refused with the safety message, and the blocklist is refreshed", async () => {
    h.promote = vi.fn(async ({ data }: { data: { bucket: string } }) =>
      published(data.bucket, null),
    );
    await expect(uploadDataUrlToBucket("avatars", UID, await dataUrl())).rejects.toThrow(
      IMAGE_FLAGGED_MESSAGE,
    );
    expect(h.refreshed).toBe(1);
    expect(h.warmed).toEqual([]);
  });

  it("a staging upload error is surfaced, and nothing is promoted", async () => {
    h.uploadError = { message: "new row violates row-level security policy" };
    await expect(uploadDataUrlToBucket("avatars", UID, await dataUrl())).rejects.toThrow(
      "row-level security",
    );
    expect(h.promote).not.toHaveBeenCalled();
  });

  it("signed out: refused before anything is sent", async () => {
    h.userId = null;
    const err = await uploadDataUrlToBucket("avatars", UID, await dataUrl()).catch((e) => e);
    expect((err as Error).message).toMatch(/^IMAGE_UPLOAD_SIGNED_OUT:/);
    expect(userErrorMessage(err, "fallback")).toBe("Sign in to upload a picture.");
    expect(h.uploads).toEqual([]);
    expect(h.promote).not.toHaveBeenCalled();
  });

  it("uploadImageFileToBucket reads the type from the bytes, not the file's name or declared type", async () => {
    const jpeg = new File([(await gpsJpeg()) as BlobPart], "cover.bin", {
      type: "application/octet-stream",
    });
    await uploadImageFileToBucket("game-covers", UID, jpeg);
    const png = new File([(await pngBytes()) as BlobPart], "cover.jpg", { type: "image/jpeg" });
    await uploadImageFileToBucket("game-covers", UID, png);
    expect(h.uploads.map((u) => [u.path.split(".").pop(), u.options.contentType])).toEqual([
      ["jpg", "image/jpeg"],
      ["png", "image/png"],
    ]);
    expect(latin1(await bytesOf(h.uploads[0]!.body))).not.toContain("GPS");
    const text = new File([enc.encode("not a picture") as BlobPart], "x.jpg", {
      type: "image/jpeg",
    });
    await expect(uploadImageFileToBucket("game-covers", UID, text)).rejects.toThrow(
      "Only JPG, PNG or WEBP images are allowed",
    );
    expect(h.uploads).toHaveLength(2);
  });

  it("every attempt stages under a fresh name, so a retry never overwrites (staging refuses that)", async () => {
    h.uploadError = { message: "network" };
    await expect(uploadDataUrlToBucket("avatars", UID, await dataUrl())).rejects.toThrow();
    h.uploadError = null;
    await uploadDataUrlToBucket("avatars", UID, await dataUrl());
    expect(h.uploads).toHaveLength(2);
    expect(h.uploads[0]!.path).not.toBe(h.uploads[1]!.path);
  });
});
