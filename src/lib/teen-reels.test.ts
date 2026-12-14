/**
 * A guardian's teen-reel review (listTeenReels) and delete (deleteTeenReel). A failed read of the reels or of the
 * child's teams throws words, never the database's text, instead of answering "no reels" or "not on a team". A
 * guardian's delete removes every stored file, the H.264 playback copy included, before the row goes; a failed read
 * of the paths or a failed removal throws words and keeps the row, so a retry still finds the files. The guardian and
 * age checks are unchanged. These run the real server functions with the database and storage faked.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const GUARDIAN = "11111111-1111-4111-8111-111111111111";
const CHILD = "22222222-2222-4222-8222-222222222222";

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

type Call = [string, unknown[]];
type Answer = { data?: unknown; error?: unknown };
/** What one awaited query answers, from its table and the calls that built it. */
type Resolve = (table: string, calls: Call[]) => Answer;
type Entry =
  | { kind: "query"; table: string; calls: Call[] }
  | { kind: "remove"; bucket: string; paths: string[] };

const fake = vi.hoisted(() => ({
  /** Every query built and every storage removal, in order. */
  log: [] as Entry[],
  resolve: (() => ({ data: [], error: null })) as Resolve,
  remove: (() => ({ data: [], error: null })) as (paths: string[]) => Answer,
  rpc: {} as Record<string, unknown>,
}));

vi.mock("@/integrations/supabase/client.server", () => ({
  supabaseAdmin: {
    from(table: string) {
      const calls: Call[] = [];
      fake.log.push({ kind: "query", table, calls });
      const q: Record<string, unknown> = {};
      for (const m of [
        "select",
        "eq",
        "is",
        "order",
        "limit",
        "maybeSingle",
        "delete",
        "update",
        "insert",
      ]) {
        q[m] = (...args: unknown[]) => {
          calls.push([m, args]);
          return q;
        };
      }
      q.then = (ok: (v: unknown) => unknown, ko: (e: unknown) => unknown) =>
        Promise.resolve()
          .then(() => ({ data: null, error: null, ...fake.resolve(table, calls) }))
          .then(ok, ko);
      return q;
    },
    rpc: async (name: string) => ({ data: fake.rpc[name] ?? null, error: null }),
    storage: {
      from(bucket: string) {
        return {
          remove: async (paths: string[]) => {
            fake.log.push({ kind: "remove", bucket, paths });
            return fake.remove(paths);
          },
        };
      },
    },
  },
}));

import { deleteTeenReel, listTeenReels } from "./teen-reels.functions";
import { failureBehind } from "./error-report";

type Run = (arg: { data: unknown; context: unknown }) => Promise<unknown>;
const call = (fn: unknown, data: unknown) =>
  (fn as Run)({ data, context: { userId: GUARDIAN, supabase: {} } });

/** The database's and the storage API's own text, which must never reach the browser. */
const RAW_DB = {
  message: "permission denied for table highlight_reels: (secret-value)",
  code: "42501",
};
const RAW_STORAGE = {
  name: "StorageApiError",
  message: "Gateway timeout at storage-node-7 (secret-value)",
  status: 504,
};

const LIST_WORDS = "Couldn't load the reels. Please try again.";
const DELETE_WORDS = "Couldn't delete the video. Please try again.";
const NOT_GUARDIAN = "Only a verified parent or guardian can do this.";
const NOT_TEEN = "Reel approvals are for players aged 13 to 15.";

/** Runs `p`, expecting it to throw `words` with `behind` behind it and none of the raw text. */
async function expectWords(p: Promise<unknown>, words: string, behind: unknown) {
  const error = await p.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(Error);
  expect((error as Error).message).toBe(words);
  expect((error as Error).message).not.toContain("secret-value");
  expect(failureBehind(error)).toEqual(behind);
}

const has = (calls: Call[], method: string) => calls.some(([m]) => m === method);
const queries = () =>
  fake.log.filter((e): e is Extract<Entry, { kind: "query" }> => e.kind === "query");
const removals = () =>
  fake.log.filter((e): e is Extract<Entry, { kind: "remove" }> => e.kind === "remove");
const deletes = () => queries().filter((q) => has(q.calls, "delete"));
const audits = () => queries().filter((q) => q.table === "family_audit_log");
const selectOf = (calls: Call[]) => String(calls.find(([m]) => m === "select")?.[1][0] ?? "");

const BASE = `${CHILD}/1700000000000-clip.mp4`;
const reel = {
  id: "r1",
  title: "Clip",
  ai_title: "Fast break",
  status: "completed",
  is_draft: false,
  hidden_at: null,
  created_at: "2026-12-01T10:00:00Z",
  team_share_team_id: "t1",
  guardian_team_approved_by: GUARDIAN,
  guardian_team_approved_at: "2026-12-02T10:00:00Z",
};
const files = {
  video_path: BASE,
  playback_path: `${BASE}.h264.mp4`,
  thumbnail_path: `${BASE}.frame1.jpg`,
  audio_path: `${BASE}.audio.wav`,
  frame_paths: [`${BASE}.frame1.jpg`, `${BASE}.frame2.jpg`],
};

/** A healthy database for a verified guardian of a 13-15 player; `fail` makes one read or write fail. */
function teenDb(
  fail: { reels?: unknown; teams?: unknown; paths?: unknown; delete?: unknown } = {},
): Resolve {
  return (table, calls) => {
    if (table === "family_audit_log") return { data: null, error: null };
    if (table === "team_members") {
      if (fail.teams) return { data: null, error: fail.teams };
      return { data: [{ team_id: "t1", teams: { id: "t1", name: "Hawks", hidden_at: null } }] };
    }
    if (table !== "highlight_reels") throw new Error(`unexpected table ${table}`);
    if (has(calls, "delete")) return { data: null, error: fail.delete ?? null };
    const select = selectOf(calls);
    // ownedReel: the reel is the child's own.
    if (select === "id,user_id,subject_child_id") {
      return { data: { id: "r1", user_id: CHILD, subject_child_id: null } };
    }
    if (select.includes("video_path")) {
      return fail.paths ? { data: null, error: fail.paths } : { data: [files] };
    }
    return fail.reels ? { data: null, error: fail.reels } : { data: [reel] };
  };
}

beforeEach(() => {
  fake.log = [];
  fake.resolve = teenDb();
  fake.remove = () => ({ data: [], error: null });
  fake.rpc = { is_guardian_of: true, age_cohort_of: "teen_13_15" };
});

describe("listTeenReels", () => {
  it("lists the reels and the child's teams when both reads answer", async () => {
    await expect(call(listTeenReels, { childUserId: CHILD })).resolves.toEqual({
      teams: [{ teamId: "t1", name: "Hawks" }],
      reels: [
        {
          id: "r1",
          title: "Fast break",
          status: "completed",
          isDraft: false,
          onHold: false,
          createdAt: "2026-12-01T10:00:00Z",
          state: "team",
          teamId: "t1",
          teamName: "Hawks",
          approvedAt: "2026-12-02T10:00:00Z",
        },
      ],
    });
  });

  it("answers no reels only when the read answers with none", async () => {
    fake.resolve = (table, calls) =>
      table === "highlight_reels" ? { data: [] } : teenDb()(table, calls);
    const out = (await call(listTeenReels, { childUserId: CHILD })) as { reels: unknown[] };
    expect(out.reels).toEqual([]);
  });

  it('throws words, not "No reels yet", when the reels read fails', async () => {
    fake.resolve = teenDb({ reels: RAW_DB });
    await expectWords(call(listTeenReels, { childUserId: CHILD }), LIST_WORDS, RAW_DB);
  });

  it('throws words, not "not on a team yet", when the teams read fails', async () => {
    fake.resolve = teenDb({ teams: RAW_DB });
    await expectWords(call(listTeenReels, { childUserId: CHILD }), LIST_WORDS, RAW_DB);
  });

  it.each([
    [
      "not a verified guardian",
      { is_guardian_of: false, age_cohort_of: "teen_13_15" },
      NOT_GUARDIAN,
    ],
    ["a player who is not 13-15", { is_guardian_of: true, age_cohort_of: "teen_16_17" }, NOT_TEEN],
  ])("still refuses %s, reading no reels", async (_who, rpc, refusal) => {
    fake.rpc = rpc;
    await expect(call(listTeenReels, { childUserId: CHILD })).rejects.toThrow(refusal);
    expect(queries()).toHaveLength(0);
  });
});

describe("deleteTeenReel", () => {
  const args = { childUserId: CHILD, reelId: "r1" };

  it("removes every stored file, the playback copy included, then deletes the row and audits it", async () => {
    await expect(call(deleteTeenReel, args)).resolves.toEqual({ deleted: true });
    expect(removals()).toHaveLength(1);
    expect(removals()[0].bucket).toBe("highlight-videos");
    // Compared as a set: every file must go; the thumbnail is also a frame, and a name sent twice is harmless.
    expect(new Set(removals()[0].paths)).toEqual(
      new Set([
        files.video_path,
        files.playback_path,
        files.thumbnail_path,
        files.audio_path,
        ...files.frame_paths,
      ]),
    );
    expect(deletes()).toHaveLength(1);
    expect(fake.log.indexOf(removals()[0])).toBeLessThan(fake.log.indexOf(deletes()[0]));
    expect(audits()).toHaveLength(1);
  });

  it("removes nothing and deletes nothing when the paths read fails", async () => {
    fake.resolve = teenDb({ paths: RAW_DB });
    await expectWords(call(deleteTeenReel, args), DELETE_WORDS, RAW_DB);
    expect(removals()).toHaveLength(0);
    expect(deletes()).toHaveLength(0);
    expect(audits()).toHaveLength(0);
  });

  it.each([200, 204])(
    "treats a %i paths read with no body as failed: nothing removed, deleted or audited",
    async (status) => {
      const healthy = teenDb();
      fake.resolve = (table, calls) =>
        table === "highlight_reels" &&
        !has(calls, "delete") &&
        selectOf(calls).includes("video_path")
          ? ({ data: null, error: null, status } as Answer)
          : healthy(table, calls);
      await expectWords(call(deleteTeenReel, args), DELETE_WORDS, { status });
      expect(removals()).toHaveLength(0);
      expect(deletes()).toHaveLength(0);
      expect(audits()).toHaveLength(0);
    },
  );

  it("answers already gone, touching nothing, when the paths read answers no row", async () => {
    const healthy = teenDb();
    fake.resolve = (table, calls) =>
      table === "highlight_reels" && !has(calls, "delete") && selectOf(calls).includes("video_path")
        ? { data: [], error: null }
        : healthy(table, calls);
    await expect(call(deleteTeenReel, args)).resolves.toEqual({ deleted: true, alreadyGone: true });
    expect(removals()).toHaveLength(0);
    expect(deletes()).toHaveLength(0);
    expect(audits()).toHaveLength(0);
  });

  it("throws words and keeps the row when the files can't be removed", async () => {
    fake.remove = () => ({ data: null, error: RAW_STORAGE });
    await expectWords(call(deleteTeenReel, args), DELETE_WORDS, RAW_STORAGE);
    expect(removals()).toHaveLength(1);
    expect(deletes()).toHaveLength(0);
    expect(audits()).toHaveLength(0);
  });

  it("deletes on a retry after a failed removal: files already gone are not an error", async () => {
    fake.remove = () => ({ data: null, error: RAW_STORAGE });
    await expectWords(call(deleteTeenReel, args), DELETE_WORDS, RAW_STORAGE);
    fake.remove = () => ({ data: [], error: null });
    await expect(call(deleteTeenReel, args)).resolves.toEqual({ deleted: true });
    expect(removals()).toHaveLength(2);
    expect(deletes()).toHaveLength(1);
  });

  it("throws words, and audits nothing, when the row delete fails", async () => {
    fake.resolve = teenDb({ delete: RAW_DB });
    await expectWords(call(deleteTeenReel, args), DELETE_WORDS, RAW_DB);
    expect(audits()).toHaveLength(0);
  });

  it("still refuses a caller who is not a verified guardian, touching nothing", async () => {
    fake.rpc = { is_guardian_of: false, age_cohort_of: "teen_13_15" };
    await expect(call(deleteTeenReel, args)).rejects.toThrow(NOT_GUARDIAN);
    expect(queries()).toHaveLength(0);
    expect(removals()).toHaveLength(0);
  });
});
