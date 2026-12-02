/**
 * removeBackground forwards the picture to the AI provider, so the server strips its metadata first (G3) as a
 * second line behind the image editor, and refuses a picture it cannot clean before any AI session is opened.
 */
import sharp from "sharp";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { METADATA_IMAGE_REFUSAL } from "./image-upload-errors";

const h = vi.hoisted(() => ({
  sessions: [] as unknown[],
  sent: [] as string[],
}));

vi.mock("@tanstack/react-start", () => ({
  createServerFn: () => {
    let validate = (d: unknown) => d;
    const b = {
      middleware() {
        return b;
      },
      inputValidator(fn: (d: unknown) => unknown) {
        validate = fn;
        return b;
      },
      handler(fn: (ctx: { data: unknown; context: unknown }) => unknown) {
        return async (arg: { data: unknown; context: unknown }) =>
          fn({ data: validate(arg.data), context: arg.context });
      },
    };
    return b;
  },
}));
vi.mock("@/integrations/supabase/auth-middleware", () => ({ requireSupabaseAuth: {} }));
vi.mock("@/lib/ai/session.server", () => ({
  withAiSession: async (opts: unknown, fn: () => Promise<unknown>) => {
    h.sessions.push(opts);
    return fn();
  },
}));
vi.mock("@/lib/ai/gateway.server", () => ({
  rawChat: async (req: {
    messages: { content: { type: string; image_url?: { url: string } }[] }[];
  }) => {
    const part = req.messages[0]!.content.find((c) => c.type === "image_url");
    h.sent.push(part!.image_url!.url);
    return { message: { images: [{ image_url: { url: "data:image/png;base64,AAAA" } }] } };
  },
}));

const { removeBackground } = await import("./bg-remove.functions");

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
const gpsJpeg = async () => {
  const j = u8(
    await sharp({ create: { width: 32, height: 16, channels: 3, background: "#336699" } })
      .jpeg()
      .toBuffer(),
  );
  return cat(j.subarray(0, 2), exifApp1(), j.subarray(2));
};
const toDataUrl = (bytes: Uint8Array, type = "image/jpeg") =>
  `data:${type};base64,${Buffer.from(bytes).toString("base64")}`;
const latin1 = (url: string) =>
  new TextDecoder("latin1").decode(Buffer.from(url.split(",")[1]!, "base64"));
const call = (dataUrl: string) =>
  (removeBackground as unknown as (a: { data: unknown; context: unknown }) => Promise<unknown>)({
    data: { dataUrl },
    context: { userId: "user-1" },
  });

beforeEach(() => {
  h.sessions.length = 0;
  h.sent.length = 0;
});

describe("removeBackground strips before the AI call", () => {
  it("sends the photo to the AI provider without its location data", async () => {
    const bytes = await gpsJpeg();
    expect(new TextDecoder("latin1").decode(bytes)).toContain(SECRET);
    const res = await call(toDataUrl(bytes));
    expect(res).toEqual({ dataUrl: "data:image/png;base64,AAAA" });
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]!.startsWith("data:image/jpeg;base64,")).toBe(true);
    expect(latin1(h.sent[0]!)).not.toContain(SECRET);
    expect(h.sessions).toEqual([{ userId: "user-1", feature: "background_remove" }]);
  });

  it("refuses a photo it cannot clean, before any AI session or provider call", async () => {
    const bytes = await gpsJpeg();
    await expect(call(toDataUrl(bytes.subarray(0, bytes.length - 2)))).rejects.toThrow(
      METADATA_IMAGE_REFUSAL,
    );
    expect(h.sessions).toHaveLength(0);
    expect(h.sent).toHaveLength(0);
  });

  it("refuses a type the stripper does not handle", async () => {
    const gif = Uint8Array.from(Buffer.from("R0lGODlhAQABAAAAACw=", "base64"));
    await expect(call(toDataUrl(gif, "image/gif"))).rejects.toThrow(METADATA_IMAGE_REFUSAL);
    expect(h.sent).toHaveLength(0);
  });

  it("still rejects input that is not an image data URL", async () => {
    await expect(call("https://example.test/a.jpg")).rejects.toThrow(
      "dataUrl must be an image data URL",
    );
    expect(h.sessions).toHaveLength(0);
  });
});
