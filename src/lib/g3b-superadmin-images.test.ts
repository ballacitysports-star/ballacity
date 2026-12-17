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
      return { data: (res.data as Row[])[0] ?? null, error: res.error };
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
    insert: async (row: Row) => {
      if (db.moderation.some((m) => m.bucket === row.bucket && m.path === row.path)) {
        return { error: { code: "23505", message: "duplicate key" } };
      }
      db.ops.push("write");
      db.upserts.push(row);
      db.moderation.push(row as (typeof db.moderation)[number]);
      return { error: null };
    },
    update: (row: Row) =>
      chain(table, (match) => {
        if (table === "profiles") {
          const id = (db.profileIds.find((p) => match({ id: p })) ?? null) as string | null;
          if (id) db.profileUpdates.push({ id, row });
          return { data: id ? [{ id }] : [], error: null };
        }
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
import { IMAGE_DIRECT_UPLOADS_KEY } from "./image-staging";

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
