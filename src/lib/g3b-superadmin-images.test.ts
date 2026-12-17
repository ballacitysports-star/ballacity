/**
 * G3b wiring outside the promotion itself. A picture the server published from staging has no Storage owner (the
 * migration's trust rule requires that), so the superadmin Images tool must find the uploader on the moderation row:
 * otherwise "Also suspend the uploader" suspends nobody and the first review erases the only record of who sent it.
 * Also: the direct-upload switch is never a settings toggle, and staging is in the account-deletion and retention
 * lists. These run the real server functions with the database faked. A server function is its handler here.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const UPLOADER = "44444444-4444-4444-8444-444444444444";
const ADMIN_USER = "55555555-5555-4555-8555-555555555555";
const PROMOTED = `${UPLOADER}/promoted.jpg`;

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
        return (arg: { data: unknown; context: unknown }) =>
          fn({ data: validate(arg.data), context: arg.context });
      },
    };
    return b;
  },
}));
vi.mock("@/integrations/supabase/auth-middleware", () => ({ requireSupabaseAuth: {} }));
vi.mock("@/integrations/supabase/client.server", () => ({ supabaseAdmin: {} }));

const db = vi.hoisted(() => ({
  moderation: [] as {
    bucket: string;
    path: string;
    owner_id: string | null;
    status?: string;
    reason?: string | null;
    updated_at?: string;
  }[],
  upserts: [] as Record<string, unknown>[],
  profileUpdates: [] as { id: string; row: Record<string, unknown> }[],
  removed: [] as string[],
  getAdminCalls: 0,
  /** Profiles that exist (a suspension of anyone else matches no row). */
  profileIds: [] as string[],
  /** Writes to image_moderation and Storage removals, in order. */
  ops: [] as string[],
  /** Runs just before a conditional update lands (to simulate a concurrent change). */
  beforeUpdate: null as null | (() => void),
  /** Reads of an image_moderation row (maybeSingle), in order with the other calls. */
  rowReads: 0,
  audits: [] as Record<string, unknown>[],
  /** Storage removals from this bucket fail. */
  failRemoveIn: null as string | null,
  /** Runs when a Storage removal is asked for (to simulate a change made while it is in flight); awaited. */
  onRemove: null as null | (() => void | Promise<void>),
  /** Updates and deletes on image_moderation fail. */
  failModerationWrites: false,
}));

type Row = Record<string, unknown>;
/** A filter chain: eq/is/in narrow, then select (or await) resolves it. */
function chain(
  table: string,
  run: (match: (r: Row) => boolean) => { data: unknown; error: unknown },
) {
  const eqs: [string, unknown][] = [];
  const c: Record<string, unknown> = {
    eq: (k: string, v: unknown) => (eqs.push([k, v ?? null]), c),
    is: (k: string, v: unknown) => (eqs.push([k, v]), c),
    select: async () => run((r) => eqs.every(([k, v]) => (r[k] ?? null) === v)),
    maybeSingle: async () => {
      if (table === "image_moderation") db.rowReads += 1;
      const res = run((r) => eqs.every(([k, v]) => (r[k] ?? null) === v));
      // A copy, as a real read returns: a later write to the row does not change what was read.
      const found = (res.data as Row[])[0];
      return { data: found ? { ...found } : null, error: res.error };
    },
  };
  void table;
  return c;
}

const fakeAdmin = {
  from: (table: string) => ({
    select: () => {
      const c = chain(table, (match) => ({
        data: table === "image_moderation" ? db.moderation.filter(match) : [],
        error: null,
      }));
      // uploaderIds: select().in("path", [...])
      (c as Record<string, unknown>).in = async (_col: string, paths: string[]) => ({
        data:
          table === "image_moderation" ? db.moderation.filter((m) => paths.includes(m.path)) : [],
        error: null,
      });
      return c;
    },
    upsert: async (row: Row) => {
      db.ops.push("write");
      db.upserts.push(row);
      return { error: null };
    },
    delete: () => {
      const c = chain(table, (match) => {
        if (table === "image_moderation" && db.failModerationWrites) {
          return { data: null, error: { message: "db down" } };
        }
        const hit = db.moderation.filter(match);
        for (const m of hit) db.moderation.splice(db.moderation.indexOf(m), 1);
        if (hit.length) db.ops.push("delete");
        // With select, the deleted rows come back, as supabase-js returns them.
        return { data: hit.map((m) => ({ path: m.path })), error: null };
      });
      // Awaited at the end of the filter chain, as supabase-js does.
      (c as Record<string, unknown>).then = (
        resolve: (v: unknown) => void,
        reject: (e: unknown) => void,
      ) => (c.select as () => Promise<unknown>)().then(resolve, reject);
      return c;
    },
    insert: async (row: Row) => {
      if (db.moderation.some((m) => m.bucket === row.bucket && m.path === row.path)) {
        return { error: { code: "23505", message: "duplicate key" } };
      }
      db.ops.push("write");
      db.upserts.push(row);
      // A copy, as a real insert stores: a later write to the row does not change the caller's object.
      db.moderation.push({ ...row } as (typeof db.moderation)[number]);
      return { error: null };
    },
    update: (row: Row) =>
      chain(table, (match) => {
        if (table === "profiles") {
          const id = (db.profileIds.find((p) => match({ id: p })) ?? null) as string | null;
          if (id) db.profileUpdates.push({ id, row });
          return { data: id ? [{ id }] : [], error: null };
        }
        if (db.failModerationWrites) return { data: null, error: { message: "db down" } };
        db.beforeUpdate?.();
        const hit = db.moderation.filter(match);
        for (const m of hit) Object.assign(m, row);
        if (hit.length) {
          db.ops.push("write");
          db.upserts.push(row);
        }
        return { data: hit.map((m) => ({ path: m.path })), error: null };
      }),
  }),
  storage: {
    from: (bucket: string) => ({
      remove: async (paths: string[]) => {
        db.ops.push("remove");
        await db.onRemove?.();
        if (db.failRemoveIn === bucket) return { data: null, error: { message: "storage busy" } };
        db.removed.push(...paths.map((p) => `${bucket}/${p}`));
        return { error: null };
      },
    }),
  },
};

vi.mock("@/lib/superadmin.server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/superadmin.server")>()),
  assertSuperadmin: async () => {},
  getAdmin: async () => {
    db.getAdminCalls += 1;
    return fakeAdmin;
  },
  writeAudit: async (_a: unknown, _u: unknown, entry: Record<string, unknown>) => {
    db.audits.push(entry);
  },
}));
vi.mock("@/lib/image-moderation.server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/image-moderation.server")>()),
  clearImageReferences: async () => 0,
  imageObjectUrl: async (_a: unknown, bucket: string, path: string) =>
    `https://img.test/${bucket}/${path}`,
}));

import { superadminListImages, superadminReviewImage } from "./superadmin-images.functions";
import { superadminSetSetting } from "./superadmin.functions";
import { uploaderIds } from "./image-moderation.server";
import { MEDIA_BUCKETS } from "./account-purge.server";
import { RETENTION_RULES } from "./retention";
import { IMAGE_DIRECT_UPLOADS_KEY, isMemberStagingPath } from "./image-staging";
import { FEATURE_ERROR_MESSAGES, userErrorMessage } from "./user-error";

type Run = (arg: { data: unknown; context: unknown }) => Promise<unknown>;
/** The storage listing as the superadmin RPC returns it: a promoted picture has owner null. */
const listing = (rows: { bucket_id: string; name: string; owner: string | null }[]) => ({
  userId: ADMIN_USER,
  supabase: {
    rpc: vi.fn(async () => ({
      data: rows.map((r) => ({ ...r, total: rows.length, status: "pending" })),
      error: null,
    })),
  },
});

beforeEach(() => {
  db.moderation = [{ bucket: "avatars", path: PROMOTED, owner_id: UPLOADER, status: "pending" }];
  db.upserts.length = 0;
  db.profileUpdates.length = 0;
  db.removed.length = 0;
  db.getAdminCalls = 0;
  db.profileIds = [UPLOADER];
  db.ops.length = 0;
  db.beforeUpdate = null;
  db.rowReads = 0;
  db.audits.length = 0;
  db.failRemoveIn = null;
  db.onRemove = null;
  db.failModerationWrites = false;
});

describe("uploaderIds", () => {
  it("prefers the Storage owner, falls back to the moderation row, and never borrows another bucket's row", async () => {
    db.moderation.push({ bucket: "covers", path: "x/other.jpg", owner_id: "someone" });
    const ids = await uploaderIds(fakeAdmin, [
      { bucket: "avatars", path: PROMOTED, storageOwner: null },
      { bucket: "avatars", path: "direct.jpg", storageOwner: "direct-owner" },
      { bucket: "avatars", path: "x/other.jpg", storageOwner: null },
    ]);
    expect(ids.get(`avatars/${PROMOTED}`)).toBe(UPLOADER);
    expect(ids.get("avatars/direct.jpg")).toBe("direct-owner");
    expect(ids.get("avatars/x/other.jpg")).toBeNull();
  });

  it("throws when the lookup fails, rather than answering 'no uploader'", async () => {
    const broken = {
      from: () => ({
        select: () => ({ in: async () => ({ data: null, error: { message: "x" } }) }),
      }),
    };
    await expect(
      uploaderIds(broken, [{ bucket: "avatars", path: PROMOTED, storageOwner: null }]),
    ).rejects.toThrow();
  });
});

describe("superadmin Images on a picture the server published (no Storage owner)", () => {
  it("remove + suspend: suspends the uploader and keeps them on the record", async () => {
    const ctx = listing([{ bucket_id: "avatars", name: PROMOTED, owner: null }]);
    await (superadminReviewImage as unknown as Run)({
      data: { bucket: "avatars", path: PROMOTED, action: "remove", suspendOwner: true },
      context: ctx,
    });
    expect(db.removed).toEqual([`avatars/${PROMOTED}`]);
    expect(db.profileUpdates.map((u) => u.id)).toEqual([UPLOADER]);
    expect(db.upserts).toEqual([
      expect.objectContaining({
        bucket: "avatars",
        path: PROMOTED,
        status: "removed",
        owner_id: UPLOADER,
      }),
    ]);
  });

  it("keep, quarantine and reopen keep the uploader on the record", async () => {
    for (const action of ["keep", "quarantine", "reopen"]) {
      db.upserts.length = 0;
      await (superadminReviewImage as unknown as Run)({
        data: { bucket: "avatars", path: PROMOTED, action },
        context: listing([{ bucket_id: "avatars", name: PROMOTED, owner: null }]),
      });
      expect(db.upserts[0]).toMatchObject({ owner_id: UPLOADER });
    }
    expect(db.profileUpdates).toEqual([]);
  });

  it("a held original in staging is reviewable", async () => {
    const held = `${UPLOADER}/held.jpg`;
    db.moderation.push({
      bucket: "image-staging",
      path: held,
      owner_id: UPLOADER,
      status: "quarantined",
    });
    await (superadminReviewImage as unknown as Run)({
      data: { bucket: "image-staging", path: held, action: "keep" },
      context: listing([{ bucket_id: "image-staging", name: held, owner: UPLOADER }]),
    });
    expect(db.upserts[0]).toMatchObject({
      bucket: "image-staging",
      status: "kept",
      owner_id: UPLOADER,
    });
  });

  it("the list names the uploader of a promoted picture", async () => {
    const r = (await (superadminListImages as unknown as Run)({
      data: {},
      context: listing([{ bucket_id: "avatars", name: PROMOTED, owner: null }]),
    })) as { images: { path: string; ownerId: string | null }[] };
    expect(r.images[0]).toMatchObject({ path: PROMOTED, ownerId: UPLOADER });
  });
});

describe("a reviewer and an upload being processed (G3b staging)", () => {
  const held = `${UPLOADER}/inflight.jpg`;
  const ctx = () => listing([{ bucket_id: "image-staging", name: held, owner: UPLOADER }]);
  const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000).toISOString();

  it("waits for an upload still being processed instead of writing over its claim", async () => {
    for (const reason of ["Processing upload", "Publishing upload"]) {
      db.moderation = [
        {
          bucket: "image-staging",
          path: held,
          owner_id: UPLOADER,
          status: "pending",
          reason,
          updated_at: minutesAgo(1),
        },
      ];
      db.removed.length = 0;
      for (const action of ["remove", "quarantine", "keep", "reopen"]) {
        await expect(
          (superadminReviewImage as unknown as Run)({
            data: { bucket: "image-staging", path: held, action },
            context: ctx(),
          }),
        ).rejects.toThrow("still being processed");
      }
      expect(db.removed).toEqual([]);
      expect(db.moderation[0]).toMatchObject({ status: "pending", reason });
    }
  });

  it("a claim left behind (untouched for 15 minutes) can be decided, so a stuck upload is never locked out", async () => {
    for (const reason of ["Processing upload", "Publishing upload"]) {
      db.moderation = [
        {
          bucket: "image-staging",
          path: held,
          owner_id: UPLOADER,
          status: "pending",
          reason,
          updated_at: minutesAgo(16),
        },
      ];
      db.removed.length = 0;
      await (superadminReviewImage as unknown as Run)({
        data: { bucket: "image-staging", path: held, action: "quarantine" },
        context: ctx(),
      });
      expect(db.moderation[0]).toMatchObject({ status: "quarantined", owner_id: UPLOADER });
    }
  });

  it("a stale claim that a promotion touches meanwhile is not written over", async () => {
    db.moderation = [
      {
        bucket: "image-staging",
        path: held,
        owner_id: UPLOADER,
        status: "pending",
        reason: "Processing upload",
        updated_at: minutesAgo(16),
      },
    ];
    db.beforeUpdate = () => {
      db.moderation[0]!.updated_at = minutesAgo(0);
    };
    await expect(
      (superadminReviewImage as unknown as Run)({
        data: { bucket: "image-staging", path: held, action: "remove" },
        context: ctx(),
      }),
    ).rejects.toThrow("changed while you were looking");
    expect(db.removed).toEqual([]);
  });

  it("an upload already published (file and row gone) is reported, not 'decided'", async () => {
    db.moderation = [];
    const gone = listing([]);
    await expect(
      (superadminReviewImage as unknown as Run)({
        data: { bucket: "image-staging", path: held, action: "quarantine" },
        context: gone,
      }),
    ).rejects.toThrow("already been processed");
    expect(db.moderation).toEqual([]);
    expect(db.removed).toEqual([]);
  });

  it("the file is looked for after the row is read, so a promotion that finishes in between is caught", async () => {
    db.moderation = [];
    const ctx2 = {
      userId: ADMIN_USER,
      supabase: {
        rpc: vi.fn(async () => {
          // The promotion finishes (file, then row) once the row has been read: a check of the file made before that
          // read would still find it, and the decision would be recorded for a file that is gone.
          const rows =
            db.rowReads === 0 ? [{ bucket_id: "image-staging", name: held, owner: UPLOADER }] : [];
          return {
            data: rows.map((r) => ({ ...r, total: rows.length, status: "pending" })),
            error: null,
          };
        }),
      },
    };
    await expect(
      (superadminReviewImage as unknown as Run)({
        data: { bucket: "image-staging", path: held, action: "remove" },
        context: ctx2,
      }),
    ).rejects.toThrow("already been processed");
    expect(db.moderation).toEqual([]);
    expect(db.removed).toEqual([]);
  });

  it("a decided upload whose file is already gone is reported, and its row is not written over", async () => {
    // A row exists, so the insert path's own re-check does not apply: only the check before the write catches this.
    db.moderation = [
      {
        bucket: "image-staging",
        path: held,
        owner_id: UPLOADER,
        status: "quarantined",
        reason: "x",
      },
    ];
    await expect(
      (superadminReviewImage as unknown as Run)({
        data: { bucket: "image-staging", path: held, action: "keep" },
        context: listing([]),
      }),
    ).rejects.toThrow(FEATURE_ERROR_MESSAGES.imageReviewGone);
    expect(db.moderation[0]).toMatchObject({ status: "quarantined", reason: "x" });
    expect(db.ops).toEqual([]);
    expect(db.audits).toEqual([]);
  });

  it("with a row present, the file is looked for after the row is read (a promotion that finishes in between is caught)", async () => {
    // A stale claim whose promotion finishes (deletes the file) just after the row is read: a check of the file made
    // before that read would still find it, and the compare-and-swap on the unchanged row would go through.
    db.moderation = [
      {
        bucket: "image-staging",
        path: held,
        owner_id: UPLOADER,
        status: "pending",
        reason: "Processing upload",
        updated_at: minutesAgo(16),
      },
    ];
    const ctx2 = {
      userId: ADMIN_USER,
      supabase: {
        rpc: vi.fn(async () => {
          const rows =
            db.rowReads === 0 ? [{ bucket_id: "image-staging", name: held, owner: UPLOADER }] : [];
          return {
            data: rows.map((r) => ({ ...r, total: rows.length, status: "pending" })),
            error: null,
          };
        }),
      },
    };
    await expect(
      (superadminReviewImage as unknown as Run)({
        data: { bucket: "image-staging", path: held, action: "quarantine" },
        context: ctx2,
      }),
    ).rejects.toThrow(FEATURE_ERROR_MESSAGES.imageReviewGone);
    expect(db.moderation[0]).toMatchObject({ status: "pending", reason: "Processing upload" });
    expect(db.ops).toEqual([]);
  });

  it("records the decision before deleting the file, so a promotion in progress sees it first", async () => {
    db.moderation = [
      {
        bucket: "image-staging",
        path: held,
        owner_id: UPLOADER,
        status: "quarantined",
        reason: "x",
      },
    ];
    await (superadminReviewImage as unknown as Run)({
      data: { bucket: "image-staging", path: held, action: "remove" },
      context: ctx(),
    });
    expect(db.ops).toEqual(["write", "remove"]);
    expect(db.moderation[0]).toMatchObject({ status: "removed" });
  });

  it("refuses when the row changed between reading and writing (a promotion claimed it meanwhile)", async () => {
    db.moderation = [
      { bucket: "image-staging", path: held, owner_id: UPLOADER, status: "pending", reason: null },
    ];
    db.beforeUpdate = () => {
      db.moderation[0]!.reason = "Processing upload";
    };
    await expect(
      (superadminReviewImage as unknown as Run)({
        data: { bucket: "image-staging", path: held, action: "remove" },
        context: ctx(),
      }),
    ).rejects.toThrow("changed while you were looking");
    expect(db.removed).toEqual([]);
  });

  it("a held original with no row yet is recorded by insert; a racing claim makes it refuse", async () => {
    db.moderation = [];
    await (superadminReviewImage as unknown as Run)({
      data: { bucket: "image-staging", path: held, action: "quarantine" },
      context: ctx(),
    });
    expect(db.moderation[0]).toMatchObject({ path: held, status: "quarantined" });
  });

  /** A listing whose answer depends on how many times it was asked (the first ask is the uploader lookup). */
  const listingByCall = (answer: (call: number) => boolean) => {
    let calls = 0;
    return {
      userId: ADMIN_USER,
      supabase: {
        rpc: vi.fn(async () => {
          calls += 1;
          const rows = answer(calls)
            ? [{ bucket_id: "image-staging", name: held, owner: UPLOADER }]
            : [];
          return {
            data: rows.map((r) => ({ ...r, total: rows.length, status: "pending" })),
            error: null,
          };
        }),
      },
    };
  };

  it("a claim inserted between the reviewer's read and insert makes the insert refuse, and the claim stands", async () => {
    db.moderation = [];
    const claim = {
      bucket: "image-staging",
      path: held,
      owner_id: UPLOADER,
      status: "pending",
      reason: "Processing upload",
      updated_at: minutesAgo(0),
    };
    // The second ask is the file check after the row read (no row): a promotion claims the file just then.
    const ctx2 = listingByCall((call) => {
      if (call === 2 && db.rowReads === 1) db.moderation.push({ ...claim });
      return true;
    });
    await expect(
      (superadminReviewImage as unknown as Run)({
        data: { bucket: "image-staging", path: held, action: "remove" },
        context: ctx2,
      }),
    ).rejects.toThrow(FEATURE_ERROR_MESSAGES.imageReviewChanged);
    expect(db.moderation).toEqual([claim]);
    expect(db.removed).toEqual([]);
    expect(db.audits).toEqual([]);
  });

  it("a decision inserted after the upload was published meanwhile is taken back, and the reviewer is told", async () => {
    db.moderation = [];
    // A whole promotion (claim, publish, delete the file and its row) lands between the file check and the insert, so
    // the third ask (after the insert) finds no file.
    const ctx3 = listingByCall((call) => call < 3);
    await expect(
      (superadminReviewImage as unknown as Run)({
        data: { bucket: "image-staging", path: held, action: "remove", suspendOwner: true },
        context: ctx3,
      }),
    ).rejects.toThrow(FEATURE_ERROR_MESSAGES.imageReviewGone);
    expect(db.moderation).toEqual([]);
    expect(db.ops).toEqual(["write", "delete"]);
    expect(db.removed).toEqual([]);
    expect(db.profileUpdates).toEqual([]);
    expect(db.audits).toEqual([]);
  });

  it("a decision inserted whose file then cannot be looked up is taken back, and the lookup failure is reported", async () => {
    db.moderation = [];
    let calls = 0;
    const ctx4 = {
      userId: ADMIN_USER,
      supabase: {
        rpc: vi.fn(async () => {
          calls += 1;
          // The third ask (after the insert) fails.
          if (calls >= 3) return { data: null, error: { message: "timeout" } };
          return {
            data: [
              {
                bucket_id: "image-staging",
                name: held,
                owner: UPLOADER,
                total: 1,
                status: "pending",
              },
            ],
            error: null,
          };
        }),
      },
    };
    await expect(
      (superadminReviewImage as unknown as Run)({
        data: { bucket: "image-staging", path: held, action: "remove" },
        context: ctx4,
      }),
    ).rejects.toThrow("Could not look up the image");
    expect(db.moderation).toEqual([]);
    expect(db.ops).toEqual(["write", "delete"]);
    expect(db.removed).toEqual([]);
    expect(db.audits).toEqual([]);
  });

  const OTHER_REVIEWER = "66666666-6666-4666-8666-666666666666";
  const decided = () => ({
    bucket: "image-staging",
    path: held,
    owner_id: UPLOADER,
    status: "quarantined",
    reason: "x",
    reviewed_by: OTHER_REVIEWER,
    reviewed_at: "2026-12-01T10:00:00.000Z",
    quarantined_at: "2026-12-01T10:00:00.000Z",
  });
  const removeHeld = (context: unknown = ctx()) =>
    (superadminReviewImage as unknown as Run)({
      data: { bucket: "image-staging", path: held, action: "remove", suspendOwner: true },
      context,
    }).catch((e: unknown) => e);

  it("a staging delete that fails takes back a decision written over a row: the row is as it was, and Remove can be retried", async () => {
    db.moderation = [decided()];
    db.failRemoveIn = "image-staging";
    const err = await removeHeld();
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe(FEATURE_ERROR_MESSAGES.imageReviewNotDeleted);
    expect(userErrorMessage(err, "That action failed.")).toBe(
      FEATURE_ERROR_MESSAGES.imageReviewNotDeleted,
    );
    // Written back as read (status, reason, reviewer, times), so the list offers Remove again.
    expect(db.moderation).toEqual([decided()]);
    expect(db.removed).toEqual([]);
    expect(db.profileUpdates).toEqual([]);
    expect(db.audits).toEqual([]);

    db.failRemoveIn = null;
    await expect(removeHeld()).resolves.toMatchObject({ ok: true, status: "removed" });
    expect(db.removed).toEqual([`image-staging/${held}`]);
    expect(db.audits).toHaveLength(1);
  });

  it("a staging delete that fails takes back a decision it inserted: the row is deleted, and Remove can be retried", async () => {
    db.moderation = [];
    db.failRemoveIn = "image-staging";
    const err = await removeHeld();
    expect((err as Error).message).toBe(FEATURE_ERROR_MESSAGES.imageReviewNotDeleted);
    expect(db.moderation).toEqual([]);
    expect(db.ops).toEqual(["write", "remove", "delete"]);
    expect(db.removed).toEqual([]);
    expect(db.audits).toEqual([]);

    db.failRemoveIn = null;
    await expect(removeHeld()).resolves.toMatchObject({ ok: true, status: "removed" });
    expect(db.removed).toEqual([`image-staging/${held}`]);
  });

  it("a staging delete that fails, and whose decision cannot be taken back either, says how to delete it from Removed", async () => {
    for (const start of [[decided()], []]) {
      db.moderation = start.map((r) => ({ ...r }));
      db.failModerationWrites = false;
      db.failRemoveIn = "image-staging";
      db.onRemove = () => {
        db.failModerationWrites = true;
      };
      const err = await removeHeld();
      expect((err as Error).message).toBe(FEATURE_ERROR_MESSAGES.imageReviewRemovedNotDeleted);
      expect(userErrorMessage(err, "That action failed.")).toBe(
        FEATURE_ERROR_MESSAGES.imageReviewRemovedNotDeleted,
      );
      expect(FEATURE_ERROR_MESSAGES.imageReviewRemovedNotDeleted).toContain(
        "find it under Removed, Reopen it, then Remove it",
      );
      // The decision stands: listed under Removed, where the tool offers Reopen.
      expect(db.moderation).toEqual([expect.objectContaining({ path: held, status: "removed" })]);
      expect(db.removed).toEqual([]);
      expect(db.audits).toEqual([]);
    }
  });

  it("a staging delete that fails after another reviewer rewrote the row leaves their row and says the upload changed", async () => {
    const theirs = {
      ...decided(),
      status: "kept",
      reason: "fine",
      reviewed_at: "2026-12-02T10:00:00.000Z",
    };
    for (const start of [[decided()], []]) {
      db.moderation = start.map((r) => ({ ...r }));
      db.failRemoveIn = "image-staging";
      db.onRemove = () => {
        db.moderation = [{ ...theirs }];
      };
      const err = await removeHeld();
      expect((err as Error).message).toBe(FEATURE_ERROR_MESSAGES.imageReviewChanged);
      expect(db.moderation).toEqual([theirs]);
      expect(db.removed).toEqual([]);
    }
  });

  it("taking back an inserted decision on a gone file leaves another writer's row alone", async () => {
    db.moderation = [];
    // Reviewer B reads this call's freshly inserted row, rewrites it as their own removal and deletes the file, all
    // before this call looks again (the third ask). This call's take-back must not delete B's row.
    const theirs = {
      bucket: "image-staging",
      path: held,
      owner_id: UPLOADER,
      status: "removed",
      reason: "abuse",
      reviewed_by: OTHER_REVIEWER,
      reviewed_at: "2026-12-02T10:00:00.000Z",
      quarantined_at: null,
    };
    const ctx5 = listingByCall((call) => {
      if (call === 3) {
        expect(db.moderation).toEqual([
          expect.objectContaining({ status: "kept", reviewed_by: ADMIN_USER }),
        ]);
        db.moderation = [{ ...theirs }];
        return false;
      }
      return true;
    });
    await expect(
      (superadminReviewImage as unknown as Run)({
        data: { bucket: "image-staging", path: held, action: "keep" },
        context: ctx5,
      }),
    ).rejects.toThrow(FEATURE_ERROR_MESSAGES.imageReviewGone);
    expect(db.moderation).toEqual([theirs]);
    expect(db.audits).toEqual([]);
  });

  /** Storage as it is: the held file is listed until it is deleted. Each ask is recorded in db.ops as "look". */
  const liveListing = (lookupFailsAfterRemove = false) => ({
    userId: ADMIN_USER,
    supabase: {
      rpc: vi.fn(async () => {
        db.ops.push("look");
        if (lookupFailsAfterRemove && db.ops.includes("remove")) {
          return { data: null, error: { message: "gateway timeout" } };
        }
        const rows = db.removed.includes(`image-staging/${held}`)
          ? []
          : [{ bucket_id: "image-staging", name: held, owner: UPLOADER }];
        return {
          data: rows.map((r) => ({ ...r, total: rows.length, status: "pending" })),
          error: null,
        };
      }),
    },
  });
  /** A delete that goes through but whose answer is an error (a lost or late response). */
  const deleteThatErrors = () => {
    db.failRemoveIn = "image-staging";
    db.onRemove = () => {
      db.removed.push(`image-staging/${held}`);
    };
  };
  const staleClaim = () => ({
    bucket: "image-staging",
    path: held,
    owner_id: UPLOADER,
    status: "pending",
    reason: "Publishing upload",
    updated_at: minutesAgo(16),
  });
  const afterRemove = () => db.ops.slice(db.ops.indexOf("remove"));

  it("a staging delete that reports an error but did delete the file: the removal stands, the uploader is suspended and it is audited", async () => {
    for (const start of [[decided()], [], [staleClaim()]]) {
      db.moderation = start.map((r) => ({ ...r }));
      db.ops.length = 0;
      db.removed.length = 0;
      db.profileUpdates.length = 0;
      db.audits.length = 0;
      deleteThatErrors();
      await expect(removeHeld(liveListing())).resolves.toMatchObject({
        ok: true,
        status: "removed",
        suspendedOwner: true,
      });
      // Looked up again, found gone: nothing is taken back.
      expect(afterRemove()).toEqual(["remove", "look"]);
      expect(db.moderation).toEqual([
        expect.objectContaining({ path: held, status: "removed", reviewed_by: ADMIN_USER }),
      ]);
      expect(db.removed).toEqual([`image-staging/${held}`]);
      expect(db.profileUpdates).toEqual([
        expect.objectContaining({
          id: UPLOADER,
          row: expect.objectContaining({ suspended_at: expect.any(String) }),
        }),
      ]);
      expect(db.audits).toEqual([
        expect.objectContaining({
          action: "image_remove",
          after: { status: "removed", removedRefs: 0, suspendedOwner: true },
        }),
      ]);
    }
  });

  it("a staging delete that reports an error is looked up again: a file still there means the decision is taken back", async () => {
    for (const start of [[decided()], []]) {
      db.moderation = start.map((r) => ({ ...r }));
      db.ops.length = 0;
      db.failRemoveIn = "image-staging";
      const err = await removeHeld(liveListing());
      expect((err as Error).message).toBe(FEATURE_ERROR_MESSAGES.imageReviewNotDeleted);
      // The lookup comes after the delete, and only then is the decision taken back.
      expect(afterRemove()).toEqual(["remove", "look", start.length ? "write" : "delete"]);
      expect(db.moderation).toEqual(start);
      expect(db.removed).toEqual([]);
      expect(db.profileUpdates).toEqual([]);
      expect(db.audits).toEqual([]);
    }
  });

  it("a staging delete that reports an error, whose file then cannot be looked up, keeps the decision and says the delete is unconfirmed and nobody was suspended", async () => {
    for (const start of [[decided()], []]) {
      db.moderation = start.map((r) => ({ ...r }));
      db.ops.length = 0;
      db.removed.length = 0;
      deleteThatErrors();
      const err = await removeHeld(liveListing(true));
      expect((err as Error).message).toBe(FEATURE_ERROR_MESSAGES.imageReviewDeleteUnconfirmed);
      expect(userErrorMessage(err, "That action failed.")).toBe(
        FEATURE_ERROR_MESSAGES.imageReviewDeleteUnconfirmed,
      );
      // Cannot tell whether the file is gone, so the decision is not taken back (it may be over a deleted file).
      expect(afterRemove()).toEqual(["remove", "look"]);
      expect(db.moderation).toEqual([
        expect.objectContaining({ path: held, status: "removed", reviewed_by: ADMIN_USER }),
      ]);
      expect(db.profileUpdates).toEqual([]);
      expect(db.audits).toEqual([]);
    }
  });

  const T1 = "2026-12-17T10:00:00.000Z";
  const T2 = "2026-12-17T10:00:01.000Z";
  /**
   * Two calls on one held upload. This call (Remove, no reason, by ADMIN_USER at T1) starts first; the second starts
   * while this call's delete is in flight and records its own decision over this call's row. This call's delete then
   * fails with the file still there, so it takes its decision back; a second Remove's delete waits until this call
   * has finished, then goes through. The clock is pinned, so each call's review time is known.
   */
  const twoCalls = async (second: {
    action: string;
    reason?: string;
    userId?: string;
    at: string;
  }) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date(T1));
      let secondCall: Promise<unknown> = Promise.resolve();
      let secondAtDelete!: () => void;
      const secondDeleting = new Promise<void>((r) => (secondAtDelete = r));
      let letSecondDelete!: () => void;
      const secondMayDelete = new Promise<void>((r) => (letSecondDelete = r));
      let removes = 0;
      db.onRemove = async () => {
        removes += 1;
        if (removes === 1) {
          vi.setSystemTime(new Date(second.at));
          secondCall = (superadminReviewImage as unknown as Run)({
            data: {
              bucket: "image-staging",
              path: held,
              action: second.action,
              reason: second.reason,
              suspendOwner: second.action === "remove",
            },
            context: { ...ctx(), userId: second.userId ?? ADMIN_USER },
          }).catch((e: unknown) => e);
          await Promise.race([secondDeleting, secondCall]);
          db.failRemoveIn = "image-staging";
        } else {
          secondAtDelete();
          await secondMayDelete;
          db.failRemoveIn = null;
        }
      };
      const first = await removeHeld();
      letSecondDelete();
      return { first, second: await secondCall };
    } finally {
      vi.useRealTimers();
    }
  };
  /** Both starts: this call updates a decided row (its take-back writes it back) or inserts one (it deletes it). */
  const takeBackLeavesTheSecondRow = async (
    second: Parameters<typeof twoCalls>[0],
    secondRow: Record<string, unknown>,
  ) => {
    for (const start of [[decided()], []]) {
      db.moderation = start.map((r) => ({ ...r }));
      db.removed.length = 0;
      db.audits.length = 0;
      const { first, second: res } = await twoCalls(second);
      expect((first as Error).message).toBe(FEATURE_ERROR_MESSAGES.imageReviewChanged);
      expect(res).toMatchObject({ ok: true, status: secondRow.status });
      expect(db.moderation).toEqual([expect.objectContaining({ path: held, ...secondRow })]);
      expect(db.removed).toEqual(second.action === "remove" ? [`image-staging/${held}`] : []);
      expect(db.audits).toHaveLength(1);
    }
  };

  it("the same reviewer pressing Remove in two tabs: the first call's take-back leaves the second call's row, which differs only in review time", async () => {
    await takeBackLeavesTheSecondRow(
      { action: "remove", at: T2 },
      { status: "removed", reason: null, reviewed_by: ADMIN_USER, reviewed_at: T2 },
    );
  });

  it("a take-back leaves another reviewer's row that differs from this call's only in reviewer", async () => {
    await takeBackLeavesTheSecondRow(
      { action: "remove", userId: OTHER_REVIEWER, at: T1 },
      { status: "removed", reason: null, reviewed_by: OTHER_REVIEWER, reviewed_at: T1 },
    );
  });

  it("a take-back leaves a row that differs from this call's only in reason", async () => {
    await takeBackLeavesTheSecondRow(
      { action: "remove", reason: "spam", at: T1 },
      { status: "removed", reason: "spam", reviewed_by: ADMIN_USER, reviewed_at: T1 },
    );
  });

  it("a take-back leaves a row that differs from this call's only in status", async () => {
    await takeBackLeavesTheSecondRow(
      { action: "keep", at: T1 },
      { status: "kept", reason: null, reviewed_by: ADMIN_USER, reviewed_at: T1 },
    );
  });
});

describe("server-only scratch copies in staging (_scan/) are not uploads", () => {
  const SCRATCH = "_scan/abc.jpg";

  it("the member path shape: a user id folder and one file name, nothing else", () => {
    expect(isMemberStagingPath(`${UPLOADER}/held.jpg`)).toBe(true);
    expect(isMemberStagingPath(`${UPLOADER}/odd name.jpg`)).toBe(true);
    expect(isMemberStagingPath(SCRATCH)).toBe(false);
    expect(isMemberStagingPath(`${UPLOADER}/x/held.jpg`)).toBe(false);
    expect(isMemberStagingPath(`${UPLOADER}/`)).toBe(false);
    expect(isMemberStagingPath("held.jpg")).toBe(false);
  });

  it("a scratch copy cannot be decided, whatever the action", async () => {
    db.moderation = [];
    const ctx = listing([{ bucket_id: "image-staging", name: SCRATCH, owner: null }]);
    for (const action of ["remove", "quarantine", "keep", "reopen"]) {
      await expect(
        (superadminReviewImage as unknown as Run)({
          data: { bucket: "image-staging", path: SCRATCH, action },
          context: ctx,
        }),
      ).rejects.toThrow(FEATURE_ERROR_MESSAGES.imageReviewNotUpload);
    }
    expect(
      userErrorMessage(
        new Error(FEATURE_ERROR_MESSAGES.imageReviewNotUpload),
        "That action failed.",
      ),
    ).toBe(FEATURE_ERROR_MESSAGES.imageReviewNotUpload);
    expect(db.moderation).toEqual([]);
    expect(db.ops).toEqual([]);
    expect(db.audits).toEqual([]);
  });

  it("the list leaves scratch copies out", async () => {
    const held = `${UPLOADER}/held.jpg`;
    const r = (await (superadminListImages as unknown as Run)({
      data: {},
      context: listing([
        { bucket_id: "image-staging", name: held, owner: UPLOADER },
        { bucket_id: "image-staging", name: SCRATCH, owner: null },
        { bucket_id: "avatars", name: PROMOTED, owner: null },
      ]),
    })) as { total: number; images: { bucket: string; path: string }[] };
    expect(r.images.map((i) => `${i.bucket}/${i.path}`)).toEqual([
      `image-staging/${held}`,
      `avatars/${PROMOTED}`,
    ]);
    // The total is the RPC's, scratch copy included (see the next test).
    expect(r.total).toBe(3);
  });

  it("the total stays the RPC's on every page, so a scratch copy on page 1 does not hide the last page", async () => {
    // The Images tool's page size (48) and its page count, ceil(total / 48). 49 objects: page 1 holds a scratch copy
    // and 47 uploads, page 2 the 49th upload.
    const PAGE = 48;
    const pageRows = (offset: number) => {
      const all = [
        { bucket_id: "image-staging", name: SCRATCH, owner: null },
        ...Array.from({ length: 48 }, (_, i) => ({
          bucket_id: "image-staging",
          name: `${UPLOADER}/held-${i}.jpg`,
          owner: UPLOADER,
        })),
      ];
      return all
        .slice(offset, offset + PAGE)
        .map((r) => ({ ...r, total: all.length, status: "pending" }));
    };
    const ctx = {
      userId: ADMIN_USER,
      supabase: {
        rpc: vi.fn(async (_fn: string, args: { _offset: number }) => ({
          data: pageRows(args._offset),
          error: null,
        })),
      },
    };
    const page = async (n: number) =>
      (await (superadminListImages as unknown as Run)({
        data: { limit: PAGE, offset: n * PAGE },
        context: ctx,
      })) as { total: number; images: { path: string }[] };
    const p1 = await page(0);
    const p2 = await page(1);
    expect(p1.images).toHaveLength(47);
    expect(p1.images.some((i) => i.path === SCRATCH)).toBe(false);
    expect(p2.images.map((i) => i.path)).toEqual([`${UPLOADER}/held-47.jpg`]);
    expect([p1.total, p2.total]).toEqual([49, 49]);
    expect(Math.ceil(p1.total / PAGE)).toBe(2);
  });
});

describe("the uploader lookup", () => {
  it("escapes the search wildcards and finds the exact name past a newer near-miss", async () => {
    const odd = `${UPLOADER}/a_b%c.jpg`;
    db.moderation = [];
    const ctx = listing([
      // newest first, as the RPC sorts: a near-miss the old _limit 1 lookup would have taken
      { bucket_id: "avatars", name: `${UPLOADER}/A_B%C.jpg`, owner: "someone-else" },
      { bucket_id: "avatars", name: odd, owner: UPLOADER },
    ]);
    await (superadminReviewImage as unknown as Run)({
      data: { bucket: "avatars", path: odd, action: "remove", suspendOwner: true },
      context: ctx,
    });
    expect(ctx.supabase.rpc).toHaveBeenCalledWith(
      "admin_list_storage_objects",
      expect.objectContaining({ _search: `${UPLOADER}/a\\_b\\%c.jpg`, _limit: 200 }),
    );
    expect(db.profileUpdates.map((u) => u.id)).toEqual([UPLOADER]);
  });

  it("says so when no uploader is recorded, instead of reporting a suspension", async () => {
    db.moderation = [];
    const r = (await (superadminReviewImage as unknown as Run)({
      data: { bucket: "avatars", path: "legacy/x.jpg", action: "remove", suspendOwner: true },
      context: listing([{ bucket_id: "avatars", name: "legacy/x.jpg", owner: null }]),
    })) as { uploaderNotFound?: boolean; suspendFailed?: boolean };
    // main's contract: the flags are present only when they are true.
    expect(r).toMatchObject({ uploaderNotFound: true, suspendedOwner: false });
    expect(r.suspendFailed).toBeFalsy();
    expect(db.profileUpdates).toEqual([]);
  });

  it("a destination delete that fails leaves the row as it was, so the reviewer can retry", async () => {
    db.failRemoveIn = "avatars";
    await expect(
      (superadminReviewImage as unknown as Run)({
        data: { bucket: "avatars", path: PROMOTED, action: "remove", suspendOwner: true },
        context: listing([{ bucket_id: "avatars", name: PROMOTED, owner: null }]),
      }),
    ).rejects.toThrow("storage busy");
    // As on main: nothing is recorded, nobody is suspended, nothing is audited.
    expect(db.ops).toEqual(["remove"]);
    expect(db.upserts).toEqual([]);
    expect(db.profileUpdates).toEqual([]);
    expect(db.audits).toEqual([]);

    db.failRemoveIn = null;
    await (superadminReviewImage as unknown as Run)({
      data: { bucket: "avatars", path: PROMOTED, action: "remove", suspendOwner: true },
      context: listing([{ bucket_id: "avatars", name: PROMOTED, owner: null }]),
    });
    expect(db.ops).toEqual(["remove", "remove", "write"]);
    expect(db.upserts).toEqual([
      expect.objectContaining({ bucket: "avatars", path: PROMOTED, status: "removed" }),
    ]);
  });

  it("a suspension that matches no profile is reported, not audited as done", async () => {
    db.profileIds = [];
    const r = (await (superadminReviewImage as unknown as Run)({
      data: { bucket: "avatars", path: PROMOTED, action: "remove", suspendOwner: true },
      context: listing([{ bucket_id: "avatars", name: PROMOTED, owner: null }]),
    })) as { suspendedOwner: boolean; suspendFailed?: boolean };
    expect(r).toMatchObject({ suspendedOwner: false, suspendFailed: true });
    expect(db.audits).toHaveLength(1);
    expect(db.audits[0]).toMatchObject({
      action: "image_remove",
      after: { status: "removed", suspendedOwner: false },
    });
  });

  it("a suspension that fails for a known uploader is reported as a failure, not as 'no uploader'", async () => {
    db.profileIds = [];
    const r = (await (superadminReviewImage as unknown as Run)({
      data: { bucket: "avatars", path: PROMOTED, action: "remove", suspendOwner: true },
      context: listing([{ bucket_id: "avatars", name: PROMOTED, owner: null }]),
    })) as { uploaderNotFound?: boolean; suspendFailed?: boolean };
    expect(r).toMatchObject({ suspendFailed: true, suspendedOwner: false });
    expect(r.uploaderNotFound).toBeFalsy();
  });

  it("a failed lookup stops the action", async () => {
    const broken = {
      userId: ADMIN_USER,
      supabase: { rpc: vi.fn(async () => ({ data: null, error: { message: "timeout" } })) },
    };
    // A held upload in staging is decided only once it is known to be there.
    await expect(
      (superadminReviewImage as unknown as Run)({
        data: { bucket: "image-staging", path: `${UPLOADER}/held.jpg`, action: "remove" },
        context: broken,
      }),
    ).rejects.toThrow("Could not look up the image");
    // A removal that also suspends the uploader stops before anything is removed (main's wording).
    await expect(
      (superadminReviewImage as unknown as Run)({
        data: { bucket: "avatars", path: PROMOTED, action: "remove", suspendOwner: true },
        context: broken,
      }),
    ).rejects.toThrow("Couldn't look up the uploader. Nothing was removed.");
    expect(db.removed).toEqual([]);
    expect(db.upserts).toEqual([]);
  });
});

describe("the direct-upload switch is a release step, not a setting", () => {
  it("superadminSetSetting refuses it before touching the database", async () => {
    for (const value of [{ closed: true }, { closed: false }]) {
      await expect(
        (superadminSetSetting as unknown as Run)({
          data: { key: IMAGE_DIRECT_UPLOADS_KEY, value },
          context: { userId: ADMIN_USER, supabase: { rpc: vi.fn() } },
        }),
      ).rejects.toThrow("IMAGE_DIRECT_UPLOADS_LOCKED");
    }
    expect(db.getAdminCalls).toBe(0);
  });
});

describe("staging is covered by account deletion and the retention notice", () => {
  it("account deletion removes the member's staging folder", () => {
    expect(MEDIA_BUCKETS).toContain("image-staging");
  });

  it("the retention notice names staging among the media removed at account deletion", () => {
    const media = RETENTION_RULES.find((r) => r.category === "media");
    expect(media?.sources).toContain("image-staging");
    expect(media?.survivesDeletion).toBe(false);
  });
});

describe("what the reviewer sees and what the audit says", () => {
  it("the staging refusals are vetted sentences, so the Images tool shows them as they are", async () => {
    const { userErrorMessage, FEATURE_ERROR_MESSAGES } = await import("./user-error");
    for (const msg of [
      FEATURE_ERROR_MESSAGES.imageReviewBusy,
      FEATURE_ERROR_MESSAGES.imageReviewChanged,
      FEATURE_ERROR_MESSAGES.imageReviewGone,
    ]) {
      expect(userErrorMessage(new Error(msg), "That action failed.")).toBe(msg);
    }
    db.moderation = [];
    await expect(
      (superadminReviewImage as unknown as Run)({
        data: { bucket: "image-staging", path: `${UPLOADER}/gone.jpg`, action: "remove" },
        context: listing([]),
      }),
    ).rejects.toThrow(FEATURE_ERROR_MESSAGES.imageReviewGone);
  });

  it("the audit says the uploader was suspended only when they were", async () => {
    const remove = (path: string, owner: string | null) =>
      (superadminReviewImage as unknown as Run)({
        data: { bucket: "avatars", path, action: "remove", suspendOwner: true },
        context: listing([{ bucket_id: "avatars", name: path, owner }]),
      });
    await remove(PROMOTED, null);
    db.profileIds = [];
    db.moderation.push({ bucket: "avatars", path: `${UPLOADER}/b.jpg`, owner_id: UPLOADER });
    await remove(`${UPLOADER}/b.jpg`, null);
    db.moderation = [];
    await remove("legacy/c.jpg", null);
    expect(db.audits.map((a) => (a.after as { suspendedOwner: boolean }).suspendedOwner)).toEqual([
      true,
      false,
      false,
    ]);
  });
});
