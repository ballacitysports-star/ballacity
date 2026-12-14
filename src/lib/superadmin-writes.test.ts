/**
 * The superadmin console writes: a failed write or a failed read of the state before is reported, never audited as
 * done. Before, superadminSetRole ignored its write error and audited role.grant anyway; superadminSuspendUser could
 * not see a failed sign-out (rpc answers { error }, it does not throw); superadminReviewImage audited
 * suspendedOwner: true for what was asked, not what happened; and six writes went ahead with before: null when their
 * snapshot read failed.
 *
 * These run the real server functions and the real audit writer against a small in-memory database that can fail a
 * chosen read or write.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

type Row = Record<string, unknown>;
type Op = "select" | "insert" | "update" | "upsert" | "delete";
type Failure = { message: string; code?: string };
type Answer = { data: unknown; error: Failure | null };
const h = vi.hoisted(() => ({
  tables: {} as Record<string, Row[]>,
  failing: [] as Array<{ table: string; op: string; error: Failure }>,
  writes: [] as Array<{ table: string; op: string; values: unknown }>,
  reads: [] as string[],
  rpcCalls: [] as string[],
  revoke: null as null | (() => Promise<unknown>),
  storageAnswer: null as unknown,
  removed: [] as string[],
  purged: [] as string[],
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
        return (arg: { data: unknown; context: unknown }) =>
          fn({ data: validate(arg.data), context: arg.context });
      },
    };
    return b;
  },
}));
vi.mock("@/integrations/supabase/auth-middleware", () => ({ requireSupabaseAuth: {} }));
vi.mock("@/lib/account-purge.server", () => ({
  purgeUserAccount: async (id: string) => {
    h.purged.push(id);
  },
}));

vi.mock("@/integrations/supabase/client.server", () => {
  // Enough of PostgREST for the writes, their snapshot reads, clearImageReferences and the audit writer. A table and
  // operation in h.failing answers with that error and changes nothing.
  const query = (table: string) => {
    let op: Op = "select";
    let values: unknown;
    let returning = false;
    const filters: Array<(r: Row) => boolean> = [];
    const matching = () => (h.tables[table] ?? []).filter((r) => filters.every((f) => f(r)));
    const run = (): Answer => {
      const failed = h.failing.find((f) => f.table === table && f.op === op);
      if (op === "select") h.reads.push(table);
      if (failed) return { data: null, error: failed.error };
      if (op === "select") return { data: matching().map((r) => ({ ...r })), error: null };
      h.writes.push({ table, op, values });
      const rows = (h.tables[table] ??= []);
      if (op === "insert") {
        rows.push({ ...(values as Row) });
        return { data: null, error: null };
      }
      if (op === "upsert") {
        rows.push({ ...(values as Row) });
        return { data: returning ? [values] : null, error: null };
      }
      const hit = matching();
      if (op === "update") hit.forEach((r) => Object.assign(r, values as Row));
      if (op === "delete") h.tables[table] = rows.filter((r) => !hit.includes(r));
      return { data: returning ? hit.map((r) => ({ ...r })) : null, error: null };
    };
    const q = {
      select() {
        if (op !== "select") returning = true;
        return q;
      },
      insert(v: unknown) {
        op = "insert";
        values = v;
        return q;
      },
      update(v: unknown) {
        op = "update";
        values = v;
        return q;
      },
      upsert(v: unknown) {
        op = "upsert";
        values = v;
        return q;
      },
      delete() {
        op = "delete";
        return q;
      },
      eq(c: string, v: unknown) {
        filters.push((r) => r[c] === v);
        return q;
      },
      in(c: string, vs: readonly unknown[]) {
        filters.push((r) => vs.includes(r[c]));
        return q;
      },
      like(c: string, pattern: string) {
        const needle = pattern.replaceAll("%", "");
        filters.push((r) => typeof r[c] === "string" && (r[c] as string).includes(needle));
        return q;
      },
      async maybeSingle() {
        const { data, error } = run();
        return { data: (data as Row[] | null)?.[0] ?? null, error };
      },
      then(resolve: (v: unknown) => unknown) {
        return resolve(run());
      },
    };
    return q;
  };
  return {
    supabaseAdmin: {
      from: query,
      async rpc(name: string) {
        h.rpcCalls.push(name);
        if (name === "admin_revoke_user_sessions" && h.revoke) return h.revoke();
        return { data: null, error: null };
      },
      storage: {
        from: (bucket: string) => ({
          async remove(paths: string[]) {
            h.removed.push(...paths.map((p) => `${bucket}/${p}`));
            return { data: [], error: null };
          },
        }),
      },
    },
  };
});

import { failureBehind } from "./error-report";
import { clearImageReferences } from "./image-moderation.server";
import { superadminReviewImage } from "./superadmin-images.functions";
import {
  superadminDeleteUser,
  superadminModerate,
  superadminSetRole,
  superadminSetSetting,
  superadminSetSubmissionStatus,
  superadminSuspendUser,
  superadminUpdateProfile,
} from "./superadmin.functions";

const ADMIN = "22222222-2222-4222-8222-222222222222";
const USER = "11111111-1111-4111-8111-111111111111";
const UPLOADER = "33333333-3333-4333-8333-333333333333";
const GAME = "44444444-4444-4444-8444-444444444444";
const SUBMISSION = "55555555-5555-4555-8555-555555555555";
const context = {
  userId: ADMIN,
  supabase: {
    rpc: async (name: string) =>
      name === "is_superadmin" ? { data: true, error: null } : h.storageAnswer,
  },
};

// A server function is its handler here.
type Run<T> = (arg: { data: unknown; context: unknown }) => Promise<T>;
function call<T = unknown>(fn: unknown, data: unknown): Promise<T> {
  return (fn as Run<T>)({ data, context });
}

function fail(table: string, op: Op): Failure {
  const error = { message: `relation "public.${table}" does not exist`, code: "42P01" };
  h.failing.push({ table, op, error });
  return error;
}

async function rejectionOf(run: Promise<unknown>): Promise<unknown> {
  return run.then(
    () => null,
    (e: unknown) => e,
  );
}

/** The call rejects with exactly `words`, no database text, and keeps `failure` for the error report. */
async function expectWordsFor(run: Promise<unknown>, words: string, failure: Failure) {
  const err = await rejectionOf(run);
  expect(err).toBeInstanceOf(Error);
  expect((err as Error).message).toBe(words);
  expect((err as Error).message).not.toMatch(/relation|does not exist|42P01/);
  expect((err as Error).message).not.toContain(failure.message);
  expect(failureBehind(err)).toBe(failure);
}

const audit = () => h.tables.admin_audit_log ?? [];
const writesTo = (table: string) => h.writes.filter((w) => w.table === table);

beforeEach(() => {
  h.tables = {
    profiles: [
      {
        id: USER,
        display_name: "Sam Example",
        username: "sam",
        account_type: "player",
        city: "Atlanta",
        suspended_at: null,
        suspended_reason: null,
      },
    ],
    user_roles: [],
    hosted_games: [{ id: GAME, title: "Pickup", hidden_at: null }],
    payment_submissions: [{ id: SUBMISSION, status: "pending", reviewer_notes: null }],
    app_settings: [{ key: "maintenance", value: { on: false }, is_public: true }],
  };
  h.failing = [];
  h.writes = [];
  h.reads = [];
  h.rpcCalls = [];
  h.revoke = null;
  h.storageAnswer = { data: [{ owner: UPLOADER }], error: null };
  h.removed = [];
  h.purged = [];
});

describe("superadminSetRole", () => {
  it("rejects a grant whose write fails, and audits nothing", async () => {
    const failure = fail("user_roles", "upsert");
    await expectWordsFor(
      call(superadminSetRole, { userId: USER, role: "admin", grant: true, reason: "ops" }),
      "Couldn't change the role.",
      failure,
    );
    expect(h.tables.user_roles).toEqual([]);
    expect(audit()).toEqual([]);
  });

  it("rejects a revoke whose write fails, and audits nothing", async () => {
    h.tables.user_roles = [{ user_id: USER, role: "moderator" }];
    const failure = fail("user_roles", "delete");
    await expectWordsFor(
      call(superadminSetRole, { userId: USER, role: "moderator", grant: false }),
      "Couldn't change the role.",
      failure,
    );
    expect(h.tables.user_roles).toEqual([{ user_id: USER, role: "moderator" }]);
    expect(audit()).toEqual([]);
  });

  it("rejects a revoke of a role the user does not have, and audits nothing", async () => {
    h.tables.user_roles = [{ user_id: USER, role: "moderator" }];
    await expect(
      call(superadminSetRole, { userId: USER, role: "admin", grant: false }),
    ).rejects.toThrow("This user does not have the admin role.");
    expect(audit()).toEqual([]);
  });

  it("grants and audits role.grant", async () => {
    await expect(
      call(superadminSetRole, { userId: USER, role: "admin", grant: true, reason: "ops" }),
    ).resolves.toEqual({ ok: true });
    expect(h.tables.user_roles).toEqual([{ user_id: USER, role: "admin" }]);
    expect(audit()).toHaveLength(1);
    expect(audit()[0]).toMatchObject({
      actor_id: ADMIN,
      action: "role.grant",
      target_id: USER,
      reason: "ops",
      after: { role: "admin" },
    });
  });

  it("revokes and audits role.revoke", async () => {
    h.tables.user_roles = [{ user_id: USER, role: "moderator" }];
    await expect(
      call(superadminSetRole, { userId: USER, role: "moderator", grant: false }),
    ).resolves.toEqual({ ok: true });
    expect(h.tables.user_roles).toEqual([]);
    expect(audit()).toHaveLength(1);
    expect(audit()[0]).toMatchObject({ action: "role.revoke", after: { role: "moderator" } });
  });

  it("still refuses to remove the caller's own superadmin role, before any write", async () => {
    await expect(
      call(superadminSetRole, { userId: ADMIN, role: "superadmin", grant: false }),
    ).rejects.toThrow("You cannot remove your own superadmin role.");
    expect(h.writes).toEqual([]);
  });
});

describe("a failed read of the state before changes nothing", () => {
  const cases: Array<{ name: string; fn: unknown; data: unknown; table: string; words: string }> = [
    {
      name: "superadminSetSetting",
      fn: superadminSetSetting,
      data: { key: "maintenance", value: { on: true }, reason: "deploy" },
      table: "app_settings",
      words: "Couldn't save that change.",
    },
    {
      name: "superadminSuspendUser",
      fn: superadminSuspendUser,
      data: { userId: USER, suspend: true, reason: "spam" },
      table: "profiles",
      words: "Couldn't update this user.",
    },
    {
      name: "superadminDeleteUser",
      fn: superadminDeleteUser,
      data: { userId: USER, reason: "asked" },
      table: "profiles",
      words: "Couldn't delete this account.",
    },
    {
      name: "superadminUpdateProfile",
      fn: superadminUpdateProfile,
      data: { userId: USER, patch: { city: "Decatur" } },
      table: "profiles",
      words: "Couldn't save the profile changes.",
    },
    {
      name: "superadminModerate",
      fn: superadminModerate,
      data: { kind: "games", id: GAME, action: "hide" },
      table: "hosted_games",
      words: "Couldn't apply that action.",
    },
    {
      name: "superadminSetSubmissionStatus",
      fn: superadminSetSubmissionStatus,
      data: { id: SUBMISSION, status: "verified" },
      table: "payment_submissions",
      words: "Couldn't update this payment.",
    },
  ];

  it.each(cases)("$name rejects before writing, and audits nothing", async (c) => {
    const failure = fail(c.table, "select");
    await expectWordsFor(call(c.fn, c.data), c.words, failure);
    expect(h.writes).toEqual([]);
    expect(h.purged).toEqual([]);
    expect(h.rpcCalls).toEqual([]);
    expect(audit()).toEqual([]);
  });

  it.each(cases)("$name writes once and audits the state before", async (c) => {
    await expect(call(c.fn, c.data)).resolves.toMatchObject({ ok: true });
    expect(audit()).toHaveLength(1);
    expect(audit()[0]!.before).not.toBeNull();
    if (c.name === "superadminDeleteUser") expect(h.purged).toEqual([USER]);
    else expect(writesTo(c.table)).toHaveLength(1);
  });

  it.each(cases.filter((c) => c.name !== "superadminSetSetting"))(
    "$name with no row to read goes ahead with before null, as before",
    async (c) => {
      // The target is the table's only row.
      h.tables[c.table] = [];
      await expect(call(c.fn, c.data)).resolves.toMatchObject({ ok: true });
      expect(audit()).toHaveLength(1);
      expect(audit()[0]!.before).toBeNull();
      if (c.name === "superadminDeleteUser") expect(h.purged).toEqual([USER]);
      else expect(writesTo(c.table)).toHaveLength(1);
    },
  );

  it("saves a setting that has no row yet, with before null, as before", async () => {
    await expect(
      call(superadminSetSetting, { key: "new_flag", value: true, reason: "launch" }),
    ).resolves.toEqual({ ok: true });
    expect(writesTo("app_settings")).toHaveLength(1);
    expect(audit()).toHaveLength(1);
    expect(audit()[0]).toMatchObject({ before: null, after: { value: true } });
  });

  it("does not hide a write error: a failed setting upsert rejects and audits nothing", async () => {
    fail("app_settings", "upsert");
    await expect(
      call(superadminSetSetting, { key: "maintenance", value: { on: true } }),
    ).rejects.toThrow();
    expect(audit()).toEqual([]);
  });
});

describe("superadminSuspendUser signs the account out", () => {
  it("reports a failed sign-out: the suspension stays, and the audit row says so", async () => {
    h.revoke = async () => ({ data: null, error: { message: "function does not exist" } });
    await expect(
      call(superadminSuspendUser, { userId: USER, suspend: true, reason: "spam" }),
    ).resolves.toEqual({ ok: true, sessionsRevoked: false });
    expect(h.tables.profiles![0]!.suspended_at).toEqual(expect.any(String));
    expect(audit()).toHaveLength(1);
    expect(audit()[0]).toMatchObject({
      action: "user.suspend",
      before: { suspended_at: null },
      after: { suspended_reason: "spam", signedOut: false },
    });
  });

  it("reports a sign-out that throws the same way", async () => {
    h.revoke = async () => {
      throw new TypeError("fetch failed");
    };
    await expect(
      call(superadminSuspendUser, { userId: USER, suspend: true, reason: "spam" }),
    ).resolves.toEqual({ ok: true, sessionsRevoked: false });
    expect(audit()[0]).toMatchObject({ after: { signedOut: false } });
  });

  it("says the sessions were signed out when they were", async () => {
    await expect(
      call(superadminSuspendUser, { userId: USER, suspend: true, reason: "spam" }),
    ).resolves.toEqual({ ok: true, sessionsRevoked: true });
    expect(h.rpcCalls).toEqual(["admin_revoke_user_sessions"]);
    expect(audit()[0]).toMatchObject({ after: { signedOut: true } });
  });

  it("signs nobody out when restoring an account", async () => {
    h.tables.profiles![0]!.suspended_at = "2026-12-01T00:00:00Z";
    await expect(
      call(superadminSuspendUser, { userId: USER, suspend: false, reason: "appeal" }),
    ).resolves.toEqual({ ok: true, sessionsRevoked: null });
    expect(h.rpcCalls).toEqual([]);
    expect(audit()[0]!.after).toEqual({ suspended_at: null, suspended_reason: null });
  });

  it("rejects a failed suspension, without signing out or auditing", async () => {
    fail("profiles", "update");
    await expect(
      call(superadminSuspendUser, { userId: USER, suspend: true, reason: "spam" }),
    ).rejects.toThrow();
    expect(h.rpcCalls).toEqual([]);
    expect(audit()).toEqual([]);
  });
});

describe("superadminReviewImage remove", () => {
  const remove = (suspendOwner?: boolean) =>
    call<{ ok: boolean; status: string; removedRefs: number; suspendedOwner: boolean }>(
      superadminReviewImage,
      { bucket: "avatars", path: `${UPLOADER}/face.png`, action: "remove", suspendOwner },
    );

  beforeEach(() => {
    h.tables.profiles!.push({
      id: UPLOADER,
      avatar_url: `https://cdn.test/storage/v1/object/public/avatars/${UPLOADER}/face.png`,
      suspended_at: null,
    });
  });

  it("rejects before clearing or removing anything when the uploader can't be looked up", async () => {
    const failure = { message: "canceling statement due to statement timeout", code: "57014" };
    h.storageAnswer = { data: null, error: failure };
    await expectWordsFor(
      remove(true),
      "Couldn't look up the uploader. Nothing was removed.",
      failure,
    );
    expect(h.reads).toEqual([]);
    expect(h.writes).toEqual([]);
    expect(h.removed).toEqual([]);
    expect(audit()).toEqual([]);
  });

  it("removes the image when the lookup fails and no suspension was asked for, as before", async () => {
    h.storageAnswer = { data: null, error: { message: "timeout" } };
    await expect(remove(false)).resolves.toMatchObject({ ok: true, suspendedOwner: false });
    expect(h.removed).toEqual([`avatars/${UPLOADER}/face.png`]);
    expect(audit()[0]).toMatchObject({ after: { status: "removed", suspendedOwner: false } });
  });

  it("suspends the uploader and says so", async () => {
    await expect(remove(true)).resolves.toEqual({
      ok: true,
      status: "removed",
      removedRefs: 1,
      suspendedOwner: true,
    });
    expect(h.tables.profiles!.find((p) => p.id === UPLOADER)!.suspended_at).toEqual(
      expect.any(String),
    );
    expect(audit()).toHaveLength(1);
    expect(audit()[0]).toMatchObject({
      action: "image_remove",
      after: { status: "removed", removedRefs: 1, suspendedOwner: true },
    });
  });

  it("reports a failed suspension: the image is removed, the return and the audit say not suspended", async () => {
    // The reference update goes first, so fail only the suspension's update.
    h.tables.profiles!.find((p) => p.id === UPLOADER)!.avatar_url = null;
    fail("profiles", "update");
    await expect(remove(true)).resolves.toMatchObject({ ok: true, suspendedOwner: false });
    expect(h.removed).toEqual([`avatars/${UPLOADER}/face.png`]);
    expect(audit()).toHaveLength(1);
    expect(audit()[0]).toMatchObject({ after: { status: "removed", suspendedOwner: false } });
  });

  it("says not suspended when the uploader has no profile to suspend", async () => {
    h.tables.profiles = h.tables.profiles!.filter((p) => p.id !== UPLOADER);
    await expect(remove(true)).resolves.toMatchObject({ suspendedOwner: false });
    expect(audit()[0]).toMatchObject({ after: { suspendedOwner: false } });
  });

  it("suspends nobody and says so when no suspension was asked for", async () => {
    await expect(remove(false)).resolves.toMatchObject({ suspendedOwner: false });
    expect(h.tables.profiles!.find((p) => p.id === UPLOADER)!.suspended_at).toBeNull();
    expect(audit()[0]).toMatchObject({ after: { suspendedOwner: false } });
  });

  it("never records a suspension for an action that doesn't remove", async () => {
    await expect(
      call(superadminReviewImage, {
        bucket: "avatars",
        path: `${UPLOADER}/face.png`,
        action: "keep",
        suspendOwner: true,
      }),
    ).resolves.toMatchObject({ suspendedOwner: false });
    expect(audit()[0]).toMatchObject({ after: { status: "kept", suspendedOwner: false } });
  });
});

describe("clearImageReferences", () => {
  it("counts only the references it cleared", async () => {
    const marker = `avatars/${UPLOADER}/face.png`;
    h.tables.profiles = [{ id: UPLOADER, avatar_url: `https://cdn.test/${marker}` }];
    h.tables.teams = [{ id: "t1", avatar_url: `https://cdn.test/${marker}` }];
    fail("teams", "update");
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    await expect(
      clearImageReferences(supabaseAdmin, "avatars", `${UPLOADER}/face.png`),
    ).resolves.toBe(1);
    expect(h.tables.profiles[0]!.avatar_url).toBeNull();
    expect(h.tables.teams[0]!.avatar_url).toEqual(`https://cdn.test/${marker}`);
  });

  it("clears the image from a photo list and counts the row once", async () => {
    const marker = `avatars/${UPLOADER}/face.png`;
    h.tables.trainer_orgs = [
      {
        id: "o1",
        photos: [`https://cdn.test/${marker}`, { url: `https://cdn.test/${marker}` }, "keep.png"],
      },
      { id: "o2", photos: ["other.png"] },
    ];
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    await expect(
      clearImageReferences(supabaseAdmin, "avatars", `${UPLOADER}/face.png`),
    ).resolves.toBe(1);
    expect(h.tables.trainer_orgs.map((o) => o.photos)).toEqual([["keep.png"], ["other.png"]]);
  });

  it("does not count a photo list whose update failed", async () => {
    const marker = `avatars/${UPLOADER}/face.png`;
    h.tables.profiles = [{ id: UPLOADER, avatar_url: `https://cdn.test/${marker}` }];
    h.tables.trainer_orgs = [{ id: "o1", photos: [`https://cdn.test/${marker}`, "keep.png"] }];
    fail("trainer_orgs", "update");
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    await expect(
      clearImageReferences(supabaseAdmin, "avatars", `${UPLOADER}/face.png`),
    ).resolves.toBe(1);
    expect(h.tables.trainer_orgs[0]!.photos).toEqual([`https://cdn.test/${marker}`, "keep.png"]);
  });
});
