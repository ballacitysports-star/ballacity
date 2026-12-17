/* eslint-disable @typescript-eslint/no-explicit-any -- the storage and database client is faked structurally */
import sharp from "sharp";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TryStripResult } from "./image-metadata";
import { inspectImageMetadata } from "./image-metadata";

// Pass-through by default; a test can replace the stripper's answer (a parse failure, or a cleaned copy that is not the
// same picture) to prove that what is published is checked again.
const strip = vi.hoisted(() => ({ override: null as null | ((b: Uint8Array) => TryStripResult) }));
vi.mock("@/lib/image-metadata", async (importOriginal) => {
  const real = await importOriginal<typeof import("./image-metadata")>();
  return {
    ...real,
    tryStripImageMetadata: (b: Uint8Array) =>
      strip.override ? strip.override(b) : real.tryStripImageMetadata(b),
  };
});
import {
  PROCESSING_REFUSAL,
  PROMOTION_CLAIM_REASON,
  PROMOTION_PUBLISHING_REASON,
  promoteStagedImage,
  type ScanVerdict,
} from "./image-promotion.server";
import { PROMOTION_BUDGET_MS } from "./image-staging";
import {
  ANIMATED_IMAGE_REFUSAL,
  IMAGE_FLAGGED_MESSAGE,
  METADATA_IMAGE_REFUSAL,
} from "./image-upload-errors";

const UID = "11111111-2222-3333-4444-555555555555";
const STAGED = `${UID}/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.jpg`;
const OTHER = "99999999-8888-4777-8666-555555555555";

const enc = new TextEncoder();
const latin1 = (b: Uint8Array) => new TextDecoder("latin1").decode(b);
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
const cleanJpeg = async (w = 64, h = 64) =>
  u8(
    await sharp({ create: { width: w, height: h, channels: 3, background: "#336699" } })
      .jpeg()
      .toBuffer(),
  );
/** A clean JPEG with an EXIF block carrying a GPS string spliced in after SOI. */
const gpsJpeg = async () => {
  const j = await cleanJpeg();
  return cat(j.subarray(0, 2), exifApp1(), j.subarray(2));
};
/** A PNG with an acTL chunk after IHDR: an animated PNG (F05). */
const apng = async () => {
  const p = u8(
    await sharp({ create: { width: 64, height: 64, channels: 3, background: "#993366" } })
      .png()
      .toBuffer(),
  );
  const acTL = cat(
    Uint8Array.from([0, 0, 0, 8]),
    enc.encode("acTL"),
    Uint8Array.from([0, 0, 0, 2, 0, 0, 0, 0, 0, 0, 0, 0]),
  );
  return cat(p.subarray(0, 33), acTL, p.subarray(33));
};
/** Above the 4 MB inline-scan limit (noise does not compress), under the 8 MB upload limit. */
let big: Promise<Uint8Array> | null = null;
const bigJpeg = () =>
  (big ??= sharp({
    create: {
      width: 2000,
      height: 2000,
      channels: 3,
      background: "#000000",
      noise: { type: "gaussian", mean: 128, sigma: 60 },
    },
  })
    .jpeg({ quality: 100 })
    .toBuffer()
    .then(u8));

type Call = { op: string; bucket?: string; path?: string; table?: string; row?: any; opts?: any };

function fakeAdmin(
  files: Map<string, Uint8Array>,
  opts: {
    moderation?: any[];
    failUpload?: string;
    /** An upload into this bucket stores the object and then reports an error (a reply lost after the write). */
    uploadStoresThenFails?: string;
    /** Runs just before a row is read with maybeSingle (to move the clock while the read is in flight). */
    beforeRowRead?: () => void;
    failModeration?: boolean;
    /** The claim insert fails with an error other than a unique violation. */
    failClaim?: boolean;
    /** The status lookup after a lost claim fails. */
    failLookup?: boolean;
    /** createSignedUrl returns no URL. */
    noSignedUrl?: boolean;
    /** Deleting the member's staged file (not the scratch copy) fails. */
    failStagedRemove?: boolean;
    /** Deleting from this destination bucket fails. */
    failRemoveIn?: string;
    /** Runs just before an update lands (to simulate a reviewer's decision arriving meanwhile). */
    beforeUpdate?: (set: any) => void;
    /** Runs just before an upload into this bucket lands. */
    beforeUploadTo?: { bucket: string; run: () => void };
    /** Runs just before a remove from this bucket lands. */
    beforeRemoveIn?: { bucket: string; run: () => void };
    /** Runs just before an upsert lands. */
    beforeUpsert?: (row: any) => void;
  } = {},
) {
  const calls: Call[] = [];
  const moderation = [...(opts.moderation ?? [])];
  const admin = {
    storage: {
      from: (bucket: string) => ({
        download: async (path: string) => {
          calls.push({ op: "download", bucket, path });
          const b = files.get(`${bucket}/${path}`);
          return b
            ? { data: new Blob([b as BlobPart]), error: null }
            : { data: null, error: { message: "Object not found" } };
        },
        upload: async (path: string, body: Uint8Array, o: any) => {
          calls.push({ op: "upload", bucket, path, opts: o });
          if (opts.beforeUploadTo?.bucket === bucket) opts.beforeUploadTo.run();
          if (opts.failUpload === bucket) return { error: { message: "boom" } };
          files.set(`${bucket}/${path}`, body);
          if (opts.uploadStoresThenFails === bucket) {
            return { error: { name: "StorageUnknownError", message: "fetch failed" } };
          }
          return { error: null };
        },
        remove: async (paths: string[]) => {
          if (opts.beforeRemoveIn?.bucket === bucket) opts.beforeRemoveIn.run();
          for (const p of paths) {
            calls.push({ op: "remove", bucket, path: p });
            if (opts.failStagedRemove && bucket === "image-staging" && !p.startsWith("_scan/")) {
              return { data: null, error: { message: "storage busy" } };
            }
            if (opts.failRemoveIn === bucket)
              return { data: null, error: { message: "storage busy" } };
            files.delete(`${bucket}/${p}`);
          }
          return { data: [], error: null };
        },
        createSignedUrl: async (path: string) => {
          calls.push({ op: "sign", bucket, path });
          if (opts.noSignedUrl) return { data: null, error: { message: "no" } };
          return { data: { signedUrl: `https://signed.test/${bucket}/${path}` }, error: null };
        },
      }),
    },
    from: (table: string) => {
      const matches = (m: any) =>
        Object.entries(q._eq).every(([k, v]) => m[k] === v) &&
        Object.entries(q._in).every(([k, vs]) => (vs as unknown[]).includes(m[k]));
      // A filter chain (update/delete ... eq/in ... [select]) is awaited at its end.
      const finish = () => {
        const hit = moderation.filter(matches);
        if (q._op === "delete") {
          calls.push({ op: "delete", table, row: { ...q._eq, ...q._in } });
          for (const m of hit) moderation.splice(moderation.indexOf(m), 1);
          return { data: null, error: null };
        }
        calls.push({ op: "update", table, row: { ...q._eq, ...q._in, set: q._set } });
        if (opts.failModeration && q._set?.status === "quarantined") {
          return { data: null, error: { message: "db down" } };
        }
        opts.beforeUpdate?.(q._set);
        const live = moderation.filter(matches);
        for (const m of live) Object.assign(m, q._set);
        return { data: live.map((m) => ({ path: m.path })), error: null };
        return { data: hit.map((m) => ({ path: m.path })), error: null };
      };
      const q: any = {
        _eq: {} as Record<string, string>,
        _in: {} as Record<string, unknown[]>,
        _op: null as null | "delete" | "update",
        select: () => q,
        eq: (k: string, v: string) => {
          q._eq[k] = v;
          return q;
        },
        in: (k: string, vs: unknown[]) => {
          q._in[k] = vs;
          return q;
        },
        then: (resolve: (v: unknown) => void, reject: (e: unknown) => void) =>
          q._op ? resolve(finish()) : reject(new Error("awaited a query with no operation")),
        maybeSingle: async () => {
          opts.beforeRowRead?.();
          if (opts.failLookup) return { data: null, error: { message: "lookup down" } };
          return { data: moderation.find(matches) ?? null, error: null };
        },
        insert: async (row: any) => {
          calls.push({ op: "insert", table, row });
          if (opts.failClaim) return { error: { code: "08006", message: "connection lost" } };
          if (moderation.some((m) => m.bucket === row.bucket && m.path === row.path)) {
            return { error: { code: "23505", message: "duplicate key" } };
          }
          moderation.push({ ...row });
          return { error: null };
        },
        delete: () => {
          q._op = "delete";
          return q;
        },
        update: (set: any) => {
          q._op = "update";
          q._set = set;
          return q;
        },
        upsert: async (row: any) => {
          calls.push({ op: "upsert", table, row });
          opts.beforeUpsert?.(row);
          if (opts.failModeration) return { error: { message: "db down" } };
          const i = moderation.findIndex((m) => m.bucket === row.bucket && m.path === row.path);
          if (i >= 0) moderation[i] = row;
          else moderation.push(row);
          return { error: null };
        },
      };
      return q;
    },
  };
  return { admin, calls, moderation, files };
}

const SAFE: ScanVerdict = {
  safe: true,
  label: "safe",
  reason: null,
  categories: [],
  scanned: true,
  csam: false,
};
let ids = 0;
const deps = (admin: any, verdict: ScanVerdict | (() => Promise<ScanVerdict>) = SAFE) => {
  const scan = vi.fn(async (_target: string): Promise<ScanVerdict> =>
    typeof verdict === "function" ? verdict() : verdict,
  );
  const escalate = vi.fn(async () => {});
  return { admin, scan, escalate, newId: () => `id-${++ids}` };
};

beforeEach(() => {
  ids = 0;
  strip.override = null;
});

const run = (admin: any, bucket = "avatars", stagingPath = STAGED, verdict?: ScanVerdict) =>
  promoteStagedImage(deps(admin, verdict), { userId: UID, bucket, stagingPath });

describe("promoteStagedImage (G3b)", () => {
  it("publishes the clean bytes under a new path in the member's folder, records them, and deletes the staged original and its claim", async () => {
    const f = fakeAdmin(new Map([[`image-staging/${STAGED}`, await gpsJpeg()]]));
    const r = await run(f.admin);
    expect(r).toMatchObject({
      ok: true,
      quarantined: false,
      reason: null,
      bucket: "avatars",
      mime: "image/jpeg",
      width: 64,
      height: 64,
    });
    expect(r.path).toMatch(new RegExp(`^${UID}/id-\\d+\\.jpg$`));
    expect(r.path).not.toBe(STAGED);
    const published = f.files.get(`avatars/${r.path}`)!;
    expect(published).toEqual(await cleanJpeg());
    expect(latin1(published)).not.toContain("GPS");
    expect(r.bytes).toBe(published.byteLength);
    expect(f.files.has(`image-staging/${STAGED}`)).toBe(false);
    expect(f.moderation).toEqual([
      expect.objectContaining({
        bucket: "avatars",
        path: r.path,
        owner_id: UID,
        status: "pending",
        reason: null,
      }),
    ]);
    expect(f.moderation[0].scan.metadata).toMatchObject({ stripped: true, hadExif: true });
    expect(f.calls.map((c) => `${c.op}:${c.bucket ?? c.table}`)).toEqual([
      "insert:image_moderation",
      "download:image-staging",
      "update:image_moderation",
      "upload:avatars",
      "upsert:image_moderation",
      "remove:image-staging",
      "delete:image_moderation",
    ]);
  });

  it("asks for a long cache lifetime on a public bucket and a short one on the private game covers", async () => {
    for (const [bucket, cacheControl] of [
      ["avatars", "31536000"],
      ["game-covers", "3600"],
    ]) {
      const f = fakeAdmin(new Map([[`image-staging/${STAGED}`, await cleanJpeg()]]));
      await run(f.admin, bucket);
      expect(f.calls.find((c) => c.op === "upload")?.opts).toEqual({
        contentType: "image/jpeg",
        upsert: false,
        cacheControl,
      });
    }
  });

  it("the scanner sees the clean bytes, never the original", async () => {
    const f = fakeAdmin(new Map([[`image-staging/${STAGED}`, await gpsJpeg()]]));
    const d = deps(f.admin);
    await promoteStagedImage(d, { userId: UID, bucket: "avatars", stagingPath: STAGED });
    const target = d.scan.mock.calls[0]![0];
    expect(target.startsWith("data:image/jpeg;base64,")).toBe(true);
    const scanned = Uint8Array.from(atob(target.split(",")[1]!), (c) => c.charCodeAt(0));
    expect(scanned).toEqual(await cleanJpeg());
  });

  it("refuses another bucket, or a path outside the member's own staging folder, before claiming anything", async () => {
    const f = fakeAdmin(new Map([[`image-staging/${STAGED}`, await cleanJpeg()]]));
    for (const bucket of ["image-staging", "message-attachments"]) {
      await expect(run(f.admin, bucket)).rejects.toThrow("Unsupported bucket");
    }
    for (const path of [
      `${OTHER}/x.jpg`,
      `${UID}/../${OTHER}/x.jpg`,
      `${UID}/a/b.jpg`,
      `${UID}/`,
    ]) {
      await expect(run(f.admin, "avatars", path)).rejects.toThrow(
        "You can only finalize your own uploads",
      );
    }
    expect(f.calls).toEqual([]);
  });

  it("two promotions racing on one staged file: exactly one publishes, the other is refused without reading it", async () => {
    const f = fakeAdmin(new Map([[`image-staging/${STAGED}`, await cleanJpeg()]]));
    const results = await Promise.allSettled([run(f.admin), run(f.admin)]);
    expect(results.map((x) => x.status).sort()).toEqual(["fulfilled", "rejected"]);
    const lost = results.find((x) => x.status === "rejected") as PromiseRejectedResult;
    expect(lost.reason.message).toBe("Uploaded file could not be read");
    expect(f.calls.filter((c) => c.op === "download")).toHaveLength(1);
    expect(f.calls.filter((c) => c.op === "upload" && c.bucket === "avatars")).toHaveLength(1);
  });

  it("a claim that cannot be written fails closed: nothing is read", async () => {
    const f = fakeAdmin(new Map([[`image-staging/${STAGED}`, await cleanJpeg()]]), {
      failClaim: true,
    });
    await expect(run(f.admin)).rejects.toThrow("Uploaded file could not be read");
    expect(f.calls.map((c) => c.op)).toEqual(["insert"]);
    expect(f.files.has(`image-staging/${STAGED}`)).toBe(true);
  });

  it("a lost claim whose row cannot be looked up fails closed: nothing is read, the row is left alone", async () => {
    const f = fakeAdmin(new Map([[`image-staging/${STAGED}`, await cleanJpeg()]]), {
      failLookup: true,
      moderation: [
        {
          bucket: "image-staging",
          path: STAGED,
          owner_id: UID,
          status: "quarantined",
          reason: "x",
        },
      ],
    });
    await expect(run(f.admin)).rejects.toThrow("Uploaded file could not be read");
    expect(f.calls.some((c) => c.op === "download")).toBe(false);
    expect(f.calls.some((c) => c.op === "upload")).toBe(false);
    expect(f.moderation).toEqual([expect.objectContaining({ status: "quarantined", reason: "x" })]);
  });

  it("a picture that fails validation is refused with the validation's own words, and nothing is scanned", async () => {
    const f = fakeAdmin(new Map([[`image-staging/${STAGED}`, await cleanJpeg(32, 32)]]));
    const d = deps(f.admin);
    await expect(
      promoteStagedImage(d, { userId: UID, bucket: "avatars", stagingPath: STAGED }),
    ).rejects.toThrow("Image is too small (min 64×64px)");
    expect(d.scan).not.toHaveBeenCalled();
    expect(f.files.has(`image-staging/${STAGED}`)).toBe(false);
    expect(f.moderation).toEqual([]);
  });

  it("an animated picture is refused: the staged original and its claim are deleted, nothing is scanned", async () => {
    const f = fakeAdmin(new Map([[`image-staging/${STAGED}`, await apng()]]));
    const d = deps(f.admin);
    await expect(
      promoteStagedImage(d, { userId: UID, bucket: "avatars", stagingPath: STAGED }),
    ).rejects.toThrow(ANIMATED_IMAGE_REFUSAL);
    expect(d.scan).not.toHaveBeenCalled();
    expect(f.calls.some((c) => c.op === "upload")).toBe(false);
    expect(f.files.has(`image-staging/${STAGED}`)).toBe(false);
    expect(f.moderation).toEqual([]);
  });

  it("a flagged picture stays in private staging, is recorded there, and is never published", async () => {
    const f = fakeAdmin(new Map([[`image-staging/${STAGED}`, await gpsJpeg()]]));
    const d = deps(f.admin, {
      safe: false,
      label: "sexual_minors",
      reason: "flagged",
      categories: ["sexual/minors"],
      scanned: true,
      csam: true,
    });
    const r = await promoteStagedImage(d, { userId: UID, bucket: "avatars", stagingPath: STAGED });
    expect(r).toMatchObject({ ok: true, quarantined: true, path: null });
    expect(f.calls.some((c) => c.op === "upload")).toBe(false);
    expect(f.files.has(`image-staging/${STAGED}`)).toBe(true);
    expect(f.moderation[0]).toMatchObject({
      bucket: "image-staging",
      path: STAGED,
      status: "quarantined",
      reason: "flagged",
    });
    expect(d.escalate).toHaveBeenCalledWith("image-staging", STAGED, ["sexual/minors"]);
  });

  it("a staged file already flagged, held, reviewed, refused, published or being processed is never read again", async () => {
    const cases: [Record<string, unknown>, string][] = [
      [{ status: "quarantined", reason: "flagged" }, IMAGE_FLAGGED_MESSAGE],
      // held for review (a superadmin re-opened it)
      [{ status: "pending", reason: null }, IMAGE_FLAGGED_MESSAGE],
      // approved by a reviewer, or refused or published with a staged copy that could not be deleted
      [{ status: "kept", reason: "looks fine" }, "Uploaded file could not be read"],
      [
        { status: "removed", reason: "Published as avatars/x.jpg" },
        "Uploaded file could not be read",
      ],
      // another call is processing or publishing it
      [{ status: "pending", reason: PROMOTION_CLAIM_REASON }, "Uploaded file could not be read"],
      [
        { status: "pending", reason: PROMOTION_PUBLISHING_REASON },
        "Uploaded file could not be read",
      ],
    ];
    for (const [row, message] of cases) {
      const f = fakeAdmin(new Map([[`image-staging/${STAGED}`, await gpsJpeg()]]), {
        moderation: [{ bucket: "image-staging", path: STAGED, owner_id: UID, ...row }],
      });
      await expect(run(f.admin)).rejects.toThrow(message);
      expect(f.calls.some((c) => c.op === "download")).toBe(false);
      expect(f.calls.some((c) => c.op === "upload")).toBe(false);
      // The row is left exactly as it was: another call's claim is never released by this one.
      expect(f.moderation).toEqual([expect.objectContaining(row)]);
      expect(f.files.has(`image-staging/${STAGED}`)).toBe(true);
    }
  });

  it("a flagged picture is held in staging whatever its destination, recorded with the clean picture's facts", async () => {
    for (const bucket of ["avatars", "game-covers"]) {
      const f = fakeAdmin(new Map([[`image-staging/${STAGED}`, await gpsJpeg()]]));
      await expect(
        promoteStagedImage(
          deps(f.admin, {
            safe: false,
            label: "sexual_minors",
            reason: null,
            categories: ["sexual/minors"],
            scanned: true,
            csam: true,
          }),
          { userId: UID, bucket, stagingPath: STAGED },
        ),
      ).resolves.toMatchObject({
        quarantined: true,
        reason: "Flagged by automated scan (sexual_minors)",
        bucket,
        path: null,
        mime: "image/jpeg",
        width: 64,
      });
      expect(f.calls.some((c) => c.op === "upload")).toBe(false);
      expect(f.moderation).toEqual([
        expect.objectContaining({
          bucket: "image-staging",
          path: STAGED,
          owner_id: UID,
          status: "quarantined",
          reason: "Flagged by automated scan (sexual_minors)",
          mime: "image/jpeg",
          bytes: (await cleanJpeg()).byteLength,
          width: 64,
          height: 64,
          quarantined_at: expect.any(String),
        }),
      ]);
      expect(f.moderation[0].scan).toMatchObject({ csam: true, metadata: { hadExif: true } });
    }
  });

  it("a picture whose metadata cannot be removed is refused before any scan", async () => {
    strip.override = () => ({ ok: false, reason: "truncated" });
    const f = fakeAdmin(new Map([[`image-staging/${STAGED}`, await gpsJpeg()]]));
    const d = deps(f.admin);
    await expect(
      promoteStagedImage(d, { userId: UID, bucket: "avatars", stagingPath: STAGED }),
    ).rejects.toThrow(METADATA_IMAGE_REFUSAL);
    expect(d.scan).not.toHaveBeenCalled();
    expect(f.calls.some((c) => c.op === "upload")).toBe(false);
    expect(f.files.has(`image-staging/${STAGED}`)).toBe(false);
    expect(f.moderation).toEqual([]);
  });

  it("a cleaned copy that is not the same picture is refused, and nothing is published", async () => {
    const other = await cleanJpeg(80, 80);
    strip.override = () => ({
      ok: true,
      bytes: other,
      changed: true,
      report: inspectImageMetadata(other),
    });
    const f = fakeAdmin(new Map([[`image-staging/${STAGED}`, await gpsJpeg()]]));
    const d = deps(f.admin);
    await expect(
      promoteStagedImage(d, { userId: UID, bucket: "avatars", stagingPath: STAGED }),
    ).rejects.toThrow(PROCESSING_REFUSAL);
    expect(d.scan).not.toHaveBeenCalled();
    expect(f.calls.some((c) => c.op === "upload")).toBe(false);
    expect(f.moderation).toEqual([]);
  });

  it("a refused file whose staged copy cannot be deleted keeps its row as removed, so it is never processed again", async () => {
    const f = fakeAdmin(new Map([[`image-staging/${STAGED}`, await apng()]]), {
      failStagedRemove: true,
    });
    await expect(run(f.admin)).rejects.toThrow(ANIMATED_IMAGE_REFUSAL);
    expect(f.files.has(`image-staging/${STAGED}`)).toBe(true);
    expect(f.moderation).toEqual([
      expect.objectContaining({
        bucket: "image-staging",
        path: STAGED,
        status: "removed",
        reason: ANIMATED_IMAGE_REFUSAL,
        mime: "image/png",
      }),
    ]);
    await expect(run(f.admin)).rejects.toThrow("Uploaded file could not be read");
    expect(f.calls.filter((c) => c.op === "download")).toHaveLength(1);
  });

  it("a flagged picture whose quarantine record fails is still held and still escalated", async () => {
    const f = fakeAdmin(new Map([[`image-staging/${STAGED}`, await gpsJpeg()]]), {
      failModeration: true,
    });
    const d = deps(f.admin, {
      safe: false,
      label: "sexual_minors",
      reason: "flagged",
      categories: ["sexual/minors"],
      scanned: true,
      csam: true,
    });
    await expect(
      promoteStagedImage(d, { userId: UID, bucket: "avatars", stagingPath: STAGED }),
    ).rejects.toThrow(IMAGE_FLAGGED_MESSAGE);
    expect(d.escalate).toHaveBeenCalledWith("image-staging", STAGED, ["sexual/minors"]);
    // The claim stays (pending, listed for review) and the original stays private in staging.
    expect(f.moderation).toEqual([
      expect.objectContaining({ bucket: "image-staging", path: STAGED, status: "pending" }),
    ]);
    expect(f.files.has(`image-staging/${STAGED}`)).toBe(true);
    expect(f.calls.some((c) => c.op === "upload")).toBe(false);
  });

  it("a reviewer who decides while the scan runs wins: nothing is published, and their decision stands", async () => {
    const f = fakeAdmin(new Map([[`image-staging/${STAGED}`, await cleanJpeg()]]), {
      beforeUpdate: (set) => {
        if (set?.reason === PROMOTION_PUBLISHING_REASON) {
          Object.assign(f.moderation[0], { status: "kept", reason: "reviewer" });
        }
      },
    });
    await expect(run(f.admin)).rejects.toThrow(IMAGE_FLAGGED_MESSAGE);
    expect(f.calls.some((c) => c.op === "upload")).toBe(false);
    expect(f.files.has(`image-staging/${STAGED}`)).toBe(true);
    expect(f.moderation).toEqual([
      expect.objectContaining({ bucket: "image-staging", status: "kept", reason: "reviewer" }),
    ]);
  });

  it("a failed upload publishes nothing and keeps the claim (the upload may still commit), so the file is never published twice", async () => {
    const f = fakeAdmin(new Map([[`image-staging/${STAGED}`, await cleanJpeg()]]), {
      failUpload: "avatars",
    });
    await expect(run(f.admin)).rejects.toThrow("Uploaded file could not be published");
    // Nothing is public, the copy's path was taken down anyway, and the claim stays for a reviewer once it is stale.
    expect([...f.files.keys()]).toEqual([`image-staging/${STAGED}`]);
    expect(f.calls.some((c) => c.op === "remove" && c.bucket === "avatars")).toBe(true);
    expect(f.moderation).toEqual([
      expect.objectContaining({
        bucket: "image-staging",
        path: STAGED,
        status: "pending",
        reason: "Publishing upload",
      }),
    ]);
    await expect(run(f.admin)).rejects.toThrow();
    expect(f.calls.filter((c) => c.op === "upload" && c.bucket === "avatars")).toHaveLength(1);
  });

  it("an upload that times out and commits after the take-down: the claim is kept, so no second publish", async () => {
    const f = fakeAdmin(new Map([[`image-staging/${STAGED}`, await cleanJpeg()]]), {
      failUpload: "avatars",
    });
    await expect(run(f.admin)).rejects.toThrow("Uploaded file could not be published");
    // The take-down found nothing (the request was still in flight); then the upload commits.
    const sent = f.calls.find((c) => c.op === "upload" && c.bucket === "avatars")!;
    const undo = f.calls.find((c) => c.op === "remove" && c.bucket === "avatars")!;
    expect(undo.path).toBe(sent.path);
    f.files.set(`avatars/${sent.path}`, await cleanJpeg());
    expect(f.moderation).toEqual([
      expect.objectContaining({ bucket: "image-staging", path: STAGED, status: "pending" }),
    ]);
    expect(f.files.has(`image-staging/${STAGED}`)).toBe(true);
    // A retry of the same staged file publishes nothing more: one late copy at most, listed for review as pending.
    await expect(run(f.admin)).rejects.toThrow();
    expect(f.calls.filter((c) => c.op === "upload" && c.bucket === "avatars")).toHaveLength(1);
    expect([...f.files.keys()].filter((k) => k.startsWith("avatars/"))).toHaveLength(1);
  });

  it("a scan that fails releases the claim and publishes nothing", async () => {
    const f = fakeAdmin(new Map([[`image-staging/${STAGED}`, await cleanJpeg()]]));
    const d = deps(f.admin, async () => {
      throw new Error("scanner down");
    });
    await expect(
      promoteStagedImage(d, { userId: UID, bucket: "avatars", stagingPath: STAGED }),
    ).rejects.toThrow("scanner down");
    expect(f.calls.some((c) => c.op === "upload")).toBe(false);
    expect(f.moderation).toEqual([]);
  });

  it("published, but the staged original cannot be deleted: its row stays as removed, naming where it went", async () => {
    const f = fakeAdmin(new Map([[`image-staging/${STAGED}`, await gpsJpeg()]]), {
      failStagedRemove: true,
    });
    const r = await run(f.admin);
    expect(r).toMatchObject({ ok: true, quarantined: false });
    expect(f.moderation).toEqual([
      expect.objectContaining({
        bucket: "image-staging",
        path: STAGED,
        owner_id: UID,
        status: "removed",
        reason: `Published as avatars/${r.path}`,
      }),
      expect.objectContaining({ bucket: "avatars", path: r.path, status: "pending" }),
    ]);
    expect(f.moderation[0].scan).toMatchObject({ stage: "published" });
  });

  it("a failed moderation record takes the published copy back down (nothing public without a record)", async () => {
    const f = fakeAdmin(new Map([[`image-staging/${STAGED}`, await cleanJpeg()]]), {
      failModeration: true,
    });
    await expect(
      promoteStagedImage(deps(f.admin), { userId: UID, bucket: "avatars", stagingPath: STAGED }),
    ).rejects.toThrow("Uploaded file could not be published");
    expect([...f.files.keys()]).toEqual([`image-staging/${STAGED}`]);
    expect(f.moderation).toEqual([]);
  });

  it("if the unrecorded copy cannot be taken down either, the claim is kept so a retry cannot publish it twice", async () => {
    const f = fakeAdmin(new Map([[`image-staging/${STAGED}`, await cleanJpeg()]]), {
      failModeration: true,
      failRemoveIn: "avatars",
    });
    await expect(
      promoteStagedImage(deps(f.admin), { userId: UID, bucket: "avatars", stagingPath: STAGED }),
    ).rejects.toThrow("Uploaded file could not be published");
    // The claim is still open (now publishing), and the staged original is untouched.
    expect(f.moderation).toEqual([
      expect.objectContaining({ bucket: "image-staging", path: STAGED, status: "pending" }),
    ]);
    expect(f.files.has(`image-staging/${STAGED}`)).toBe(true);
    await expect(
      promoteStagedImage(deps(f.admin), { userId: UID, bucket: "avatars", stagingPath: STAGED }),
    ).rejects.toThrow();
    expect(f.calls.filter((c) => c.op === "upload" && c.bucket === "avatars")).toHaveLength(1);
  });

  it("an upload that reports an error after storing the copy: the copy is taken down and the claim kept", async () => {
    const f = fakeAdmin(new Map([[`image-staging/${STAGED}`, await cleanJpeg()]]), {
      uploadStoresThenFails: "avatars",
    });
    await expect(run(f.admin)).rejects.toThrow("Uploaded file could not be published");
    // Nothing is left public and the staged original is untouched. The claim is kept even though the take-down
    // worked (an upload error cannot tell a late commit from none), so this staged file is not published again.
    expect([...f.files.keys()]).toEqual([`image-staging/${STAGED}`]);
    expect(f.moderation).toEqual([
      expect.objectContaining({ bucket: "image-staging", path: STAGED, status: "pending" }),
    ]);
    expect(f.calls.some((c) => c.op === "remove" && c.bucket === "avatars")).toBe(true);
  });

  it("an upload that reports an error after storing the copy, which cannot be taken down: the claim is kept, no second publish", async () => {
    const f = fakeAdmin(new Map([[`image-staging/${STAGED}`, await cleanJpeg()]]), {
      uploadStoresThenFails: "avatars",
      failRemoveIn: "avatars",
    });
    await expect(run(f.admin)).rejects.toThrow("Uploaded file could not be published");
    expect(f.moderation).toEqual([
      expect.objectContaining({ bucket: "image-staging", path: STAGED, status: "pending" }),
    ]);
    expect(f.files.has(`image-staging/${STAGED}`)).toBe(true);
    await expect(run(f.admin)).rejects.toThrow();
    expect(f.calls.filter((c) => c.op === "upload" && c.bucket === "avatars")).toHaveLength(1);
  });

  it("a missing staged file (already promoted, or never uploaded) is refused", async () => {
    const f = fakeAdmin(new Map());
    await expect(run(f.admin)).rejects.toThrow("Uploaded file could not be read");
    expect(f.moderation).toEqual([]);
    expect(f.calls.some((c) => c.op === "upload")).toBe(false);
  });

  it("over 4 MB the clean bytes are scanned from a server-only scratch copy, removed afterwards", async () => {
    const f = fakeAdmin(new Map([[`image-staging/${STAGED}`, await bigJpeg()]]));
    const d = deps(f.admin);
    const r = await promoteStagedImage(d, { userId: UID, bucket: "avatars", stagingPath: STAGED });
    const scratch = f.calls.find((c) => c.op === "upload" && c.bucket === "image-staging");
    expect(scratch?.path).toMatch(/^_scan\/id-\d+\.jpg$/);
    expect(scratch?.opts).toMatchObject({ contentType: "image/jpeg", upsert: false });
    expect(d.scan).toHaveBeenCalledWith(`https://signed.test/image-staging/${scratch!.path}`, UID);
    expect(f.calls).toContainEqual({ op: "remove", bucket: "image-staging", path: scratch!.path });
    expect([...f.files.keys()]).toEqual([`avatars/${r.path}`]);
  }, 30_000);

  it("scan unavailable (the scratch copy cannot be written or signed): published as pending, labelled unscanned", async () => {
    for (const opts of [{ noSignedUrl: true }, { failUpload: "image-staging" }]) {
      const f = fakeAdmin(new Map([[`image-staging/${STAGED}`, await bigJpeg()]]), opts);
      const d = deps(f.admin);
      const r = await promoteStagedImage(d, {
        userId: UID,
        bucket: "avatars",
        stagingPath: STAGED,
      });
      expect(d.scan).not.toHaveBeenCalled();
      expect(r).toMatchObject({ ok: true, quarantined: false });
      expect(f.moderation).toEqual([
        expect.objectContaining({ bucket: "avatars", path: r.path, status: "pending" }),
      ]);
      expect(f.moderation[0].scan).toMatchObject({ label: "unscanned", scanned: false });
      expect([...f.files.keys()].some((k) => k.includes("_scan/"))).toBe(false);
    }
  }, 30_000);

  it("an unreadable header is refused and removed from staging", async () => {
    const f = fakeAdmin(
      new Map([[`image-staging/${STAGED}`, Uint8Array.from([0xff, 0xd8, 0xff, 0xd9, 1, 2, 3])]]),
    );
    await expect(
      promoteStagedImage(deps(f.admin), { userId: UID, bucket: "avatars", stagingPath: STAGED }),
    ).rejects.toThrow();
    expect(f.moderation).toEqual([]);
    expect(f.files.has(`image-staging/${STAGED}`)).toBe(false);
  });
});

describe("the promotion's budget, and a reviewer deciding while it runs (G3b)", () => {
  // A clock the test moves: the promotion starts at 0, and a reviewer may decide its claim only after STALE_CLAIM_MS.
  const clocked = (admin: any, verdict: ScanVerdict | (() => Promise<ScanVerdict>) = SAFE) => {
    const t = { now: 0 };
    return { t, d: { ...deps(admin, verdict), now: () => t.now } };
  };
  const FLAGGED: ScanVerdict = {
    safe: false,
    label: "sexual_minors",
    reason: "flagged",
    categories: ["sexual/minors"],
    scanned: true,
    csam: true,
  };

  it("a scan that never answers is cut off at the budget: nothing published, the claim released for a retry", async () => {
    const f = fakeAdmin(new Map([[`image-staging/${STAGED}`, await cleanJpeg()]]));
    const { t, d } = clocked(f.admin);
    d.scan = vi.fn(() => {
      t.now = PROMOTION_BUDGET_MS - 5; // 5 ms of budget left when the scan starts
      return new Promise<ScanVerdict>(() => {});
    });
    await expect(
      promoteStagedImage(d, { userId: UID, bucket: "avatars", stagingPath: STAGED }),
    ).rejects.toThrow("could not be published");
    expect(f.calls.some((c) => c.op === "upload" && c.bucket === "avatars")).toBe(false);
    expect(f.moderation).toEqual([]);
    expect(f.files.has(`image-staging/${STAGED}`)).toBe(true);
  });

  it("past the budget after the scan, nothing is published", async () => {
    const f = fakeAdmin(new Map([[`image-staging/${STAGED}`, await cleanJpeg()]]));
    const { t, d } = clocked(f.admin, async () => {
      t.now = PROMOTION_BUDGET_MS + 1;
      return SAFE;
    });
    await expect(
      promoteStagedImage(d, { userId: UID, bucket: "avatars", stagingPath: STAGED }),
    ).rejects.toThrow("could not be published");
    expect(f.calls.some((c) => c.op === "upload" && c.bucket === "avatars")).toBe(false);
    expect(f.files.has(`image-staging/${STAGED}`)).toBe(true);
  });

  it("an upload that outlasts the budget is taken back down, and the staged original is not touched", async () => {
    let t = { now: 0 };
    const f = fakeAdmin(new Map([[`image-staging/${STAGED}`, await cleanJpeg()]]), {
      beforeUploadTo: { bucket: "avatars", run: () => (t.now = PROMOTION_BUDGET_MS + 1) },
    });
    const c = clocked(f.admin);
    t = c.t;
    await expect(
      promoteStagedImage(c.d, { userId: UID, bucket: "avatars", stagingPath: STAGED }),
    ).rejects.toThrow("could not be published");
    expect([...f.files.keys()]).toEqual([`image-staging/${STAGED}`]);
    expect(f.calls.some((x) => x.op === "remove" && x.bucket === "image-staging")).toBe(false);
  });

  it("a flag that arrives after a reviewer decided does not write over the decision (and is still escalated)", async () => {
    // kept, and re-opened (pending with no reason: only the claim's reason tells it from our claim)
    for (const decided of [
      { status: "kept", reason: "reviewed: fine" },
      { status: "pending", reason: null },
    ]) {
      const f = fakeAdmin(new Map([[`image-staging/${STAGED}`, await gpsJpeg()]]), {
        beforeUpdate: (set) => {
          if (set?.status === "quarantined") Object.assign(f.moderation[0], decided);
        },
      });
      const d = deps(f.admin, FLAGGED);
      const r = await promoteStagedImage(d, {
        userId: UID,
        bucket: "avatars",
        stagingPath: STAGED,
      });
      expect(r).toMatchObject({ quarantined: true, path: null });
      expect(f.moderation[0]).toMatchObject(decided);
      expect(d.escalate).toHaveBeenCalled();
    }
  });

  it("a reviewer's decision taken while the copy was publishing keeps the staged original", async () => {
    const f = fakeAdmin(new Map([[`image-staging/${STAGED}`, await cleanJpeg()]]), {
      beforeUploadTo: {
        bucket: "avatars",
        run: () => Object.assign(f.moderation[0], { status: "quarantined", reason: "reviewer" }),
      },
    });
    await promoteStagedImage(deps(f.admin), {
      userId: UID,
      bucket: "avatars",
      stagingPath: STAGED,
    });
    expect(f.files.has(`image-staging/${STAGED}`)).toBe(true);
    expect(f.moderation.find((m) => m.bucket === "image-staging")).toMatchObject({
      status: "quarantined",
      reason: "reviewer",
    });
  });

  it("a late copy that is taken back down releases the claim (the member can retry); one that cannot be keeps it", async () => {
    for (const takeDownFails of [false, true]) {
      const t = { now: 0 };
      const f = fakeAdmin(new Map([[`image-staging/${STAGED}`, await cleanJpeg()]]), {
        beforeUploadTo: { bucket: "avatars", run: () => (t.now = PROMOTION_BUDGET_MS + 1) },
        failRemoveIn: takeDownFails ? "avatars" : undefined,
      });
      const d = { ...deps(f.admin), now: () => t.now };
      await expect(
        promoteStagedImage(d, { userId: UID, bucket: "avatars", stagingPath: STAGED }),
      ).rejects.toThrow("could not be published");
      if (takeDownFails) {
        expect(f.moderation).toEqual([
          expect.objectContaining({ bucket: "image-staging", path: STAGED, status: "pending" }),
        ]);
        t.now = 0;
        await expect(
          promoteStagedImage(d, { userId: UID, bucket: "avatars", stagingPath: STAGED }),
        ).rejects.toThrow();
        expect(f.calls.filter((c) => c.op === "upload" && c.bucket === "avatars")).toHaveLength(1);
      } else {
        expect(f.moderation).toEqual([]);
      }
      expect(f.files.has(`image-staging/${STAGED}`)).toBe(true);
    }
  });

  it("out of time after the copy is recorded: published, but the staged original is left for review", async () => {
    const t = { now: 0 };
    const f = fakeAdmin(new Map([[`image-staging/${STAGED}`, await cleanJpeg()]]), {
      beforeUpsert: (row) => {
        if (row.bucket === "avatars") t.now = PROMOTION_BUDGET_MS + 1;
      },
    });
    const r = await promoteStagedImage(
      { ...deps(f.admin), now: () => t.now },
      { userId: UID, bucket: "avatars", stagingPath: STAGED },
    );
    expect(r).toMatchObject({ ok: true, quarantined: false });
    expect(f.files.has(`image-staging/${STAGED}`)).toBe(true);
    expect(f.calls.some((c) => c.op === "remove" && c.bucket === "image-staging")).toBe(false);
  });

  it("out of time while the claim is read before the delete: published, but the staged original is left for review", async () => {
    const t = { now: 0 };
    let published = false;
    const f = fakeAdmin(new Map([[`image-staging/${STAGED}`, await cleanJpeg()]]), {
      beforeUpsert: (row) => {
        if (row.bucket === "avatars") published = true;
      },
      // The guard read in finishStaged is the only row read after the copy is recorded; it outlasts the budget.
      beforeRowRead: () => {
        if (published) t.now = PROMOTION_BUDGET_MS + 1;
      },
    });
    const r = await promoteStagedImage(
      { ...deps(f.admin), now: () => t.now },
      { userId: UID, bucket: "avatars", stagingPath: STAGED },
    );
    expect(r).toMatchObject({ ok: true, quarantined: false });
    expect(f.files.has(`image-staging/${STAGED}`)).toBe(true);
    expect(f.calls.some((c) => c.op === "remove" && c.bucket === "image-staging")).toBe(false);
    expect(f.moderation.find((m) => m.bucket === "image-staging")).toMatchObject({
      status: "pending",
      reason: PROMOTION_PUBLISHING_REASON,
    });
  });

  it("a decision that lands while the staged copy's delete fails is not written over as removed", async () => {
    const f = fakeAdmin(new Map([[`image-staging/${STAGED}`, await cleanJpeg()]]), {
      failStagedRemove: true,
      beforeRemoveIn: {
        bucket: "image-staging",
        run: () => {
          const row = f.moderation.find((m) => m.bucket === "image-staging");
          if (row) Object.assign(row, { status: "quarantined", reason: "reviewer" });
        },
      },
    });
    await promoteStagedImage(deps(f.admin), {
      userId: UID,
      bucket: "avatars",
      stagingPath: STAGED,
    });
    expect(f.moderation.find((m) => m.bucket === "image-staging")).toMatchObject({
      status: "quarantined",
      reason: "reviewer",
    });
  });
});
