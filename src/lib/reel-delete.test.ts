/**
 * Deleting a reel (deleteReel, deleteReels) or its AI results (deleteMyAiAnalysis) removes every stored file the row
 * points at, the H.264 playback copy included, before the row goes or its pointers are cleared. A failed removal
 * throws words, never the storage API's text, with the failure behind them for the error reporter, and keeps the row
 * and its pointers, so a retry still finds the files (a file that is already gone is not an error). A failed read
 * removes nothing and deletes nothing. These run the real server functions with the database and storage faked.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const USER = "44444444-4444-4444-8444-444444444444";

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
type Answer = { data?: unknown; error?: unknown; status?: number };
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
}));

/** A query builder: every method chains and records itself; awaiting it gives resolve's answer. */
function client() {
  return {
    from(table: string) {
      const calls: Call[] = [];
      fake.log.push({ kind: "query", table, calls });
      const q: Record<string, unknown> = {};
      for (const m of ["select", "in", "eq", "is", "maybeSingle", "delete", "update"]) {
        q[m] = (...args: unknown[]) => {
          calls.push([m, args]);
          return q;
        };
      }
      q.then = (ok: (v: unknown) => unknown, ko: (e: unknown) => unknown) =>
        Promise.resolve()
          .then(() => ({ data: null, error: null, status: 200, ...fake.resolve(table, calls) }))
          .then(ok, ko);
      return q;
    },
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
  };
}

vi.mock("@/integrations/supabase/client.server", () => ({ supabaseAdmin: client() }));

import { deleteReel, deleteReels } from "./reels.functions";
import { deleteMyAiAnalysis } from "./ai-video-privacy.functions";
import { failureBehind } from "./error-report";

type Run = (arg: { data: unknown; context: unknown }) => Promise<unknown>;
/** The caller's own client (deleteMyAiAnalysis reads through it); the same fake as the service role. */
const userClient = client();
const call = (fn: unknown, data: unknown) =>
  (fn as Run)({ data, context: { userId: USER, supabase: userClient } });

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

const REEL_WORDS = "Couldn't delete the video. Please try again.";
const REELS_WORDS = "Couldn't delete the videos. Please try again.";
const AI_WORDS = "Couldn't delete these AI results. Please try again.";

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

const reelRow = (id = "r1") => {
  const base = `${USER}/${id}-clip.mp4`;
  return {
    id,
    user_id: USER,
    status: "completed",
    video_path: base,
    playback_path: `${base}.h264.mp4`,
    // The pipeline picks one of the frames as the thumbnail.
    thumbnail_path: `${base}.frame2.jpg`,
    audio_path: `${base}.audio.wav`,
    frame_paths: [`${base}.frame1.jpg`, `${base}.frame2.jpg`],
  };
};
/** Every file the row points at, as a set: each must be removed; a name sent twice is harmless either way. */
const filesOf = (r: ReturnType<typeof reelRow>) =>
  new Set([r.video_path, r.playback_path, r.thumbnail_path, r.audio_path, ...r.frame_paths]);
/** The names one removal sent, as a set. */
const namesOf = (r: { paths: string[] }) => new Set(r.paths);

const has = (calls: Call[], method: string) => calls.some(([m]) => m === method);
const queries = () => fake.log.filter((e) => e.kind === "query");
const removals = () => fake.log.filter((e) => e.kind === "remove");
const deletes = () => queries().filter((q) => has(q.calls, "delete"));
const updates = () => queries().filter((q) => has(q.calls, "update"));
const selected = () =>
  String(
    queries()
      .find((q) => has(q.calls, "select"))
      ?.calls.find(([m]) => m === "select")?.[1][0],
  );

beforeEach(() => {
  fake.log = [];
  fake.resolve = () => ({ data: [], error: null });
  fake.remove = () => ({ data: [], error: null });
});

/** A database with `rows`, where the read or the write (delete or update) can fail. */
function reelsDb(
  rows: Record<string, unknown>[],
  fail: { read?: unknown; write?: unknown } = {},
): Resolve {
  return (_table, calls) => {
    if (has(calls, "delete") || has(calls, "update"))
      return { data: null, error: fail.write ?? null };
    if (fail.read) return { data: null, error: fail.read };
    return { data: has(calls, "maybeSingle") ? (rows[0] ?? null) : rows, error: null };
  };
}

describe("deleteReel", () => {
  it("removes every stored file, the playback copy included, then deletes the row", async () => {
    const reel = reelRow();
    fake.resolve = reelsDb([reel]);
    await expect(call(deleteReel, { reelId: "r1" })).resolves.toEqual({ deleted: true });
    expect(selected()).toContain("playback_path");
    expect(removals()).toHaveLength(1);
    expect(removals()[0].bucket).toBe("highlight-videos");
    expect(namesOf(removals()[0])).toEqual(filesOf(reel));
    // The files go first, then the row.
    expect(
      fake.log.map((e) =>
        e.kind === "remove" ? "remove" : has(e.calls, "delete") ? "delete" : "read",
      ),
    ).toEqual(["read", "remove", "delete"]);
  });

  it("throws words and keeps the row when the files can't be removed", async () => {
    fake.resolve = reelsDb([reelRow()]);
    fake.remove = () => ({ data: null, error: RAW_STORAGE });
    await expectWords(call(deleteReel, { reelId: "r1" }), REEL_WORDS, RAW_STORAGE);
    expect(removals()).toHaveLength(1);
    expect(deletes()).toHaveLength(0);
  });

  it("deletes on a retry after a failed removal: files already gone are not an error", async () => {
    const reel = reelRow();
    fake.resolve = reelsDb([reel]);
    fake.remove = () => ({ data: null, error: RAW_STORAGE });
    await expectWords(call(deleteReel, { reelId: "r1" }), REEL_WORDS, RAW_STORAGE);
    // The storage API answers a removal of files that are already gone with fewer (here no) entries, not an error.
    fake.remove = () => ({ data: [], error: null });
    await expect(call(deleteReel, { reelId: "r1" })).resolves.toEqual({ deleted: true });
    expect(removals().map(namesOf)).toEqual([filesOf(reel), filesOf(reel)]);
    expect(deletes()).toHaveLength(1);
  });

  it("throws words when the row delete fails", async () => {
    fake.resolve = reelsDb([reelRow()], { write: RAW_DB });
    await expectWords(call(deleteReel, { reelId: "r1" }), REEL_WORDS, RAW_DB);
    expect(deletes()).toHaveLength(1);
  });

  it("removes nothing and deletes nothing when the read fails", async () => {
    fake.resolve = reelsDb([reelRow()], { read: RAW_DB });
    await expectWords(call(deleteReel, { reelId: "r1" }), REEL_WORDS, RAW_DB);
    expect(removals()).toHaveLength(0);
    expect(deletes()).toHaveLength(0);
  });

  it("answers already gone, removing nothing, when the caller has no such reel", async () => {
    fake.resolve = reelsDb([]);
    await expect(call(deleteReel, { reelId: "r1" })).resolves.toEqual({
      deleted: true,
      alreadyGone: true,
    });
    expect(removals()).toHaveLength(0);
    expect(deletes()).toHaveLength(0);
  });

  // postgrest-js gives no data and no error for a 2xx with an empty body; maybeSingle gives the same for no row.
  it.each([200, 204])(
    "treats a %i read with no body as failed, not as already gone",
    async (status) => {
      fake.resolve = () => ({ data: null, error: null, status });
      await expectWords(call(deleteReel, { reelId: "r1" }), REEL_WORDS, { status });
      expect(removals()).toHaveLength(0);
      expect(deletes()).toHaveLength(0);
    },
  );
});

describe("deleteReels", () => {
  it("removes every file of every selected reel, then deletes the rows", async () => {
    const a = reelRow("r1");
    const b = {
      ...reelRow("r2"),
      playback_path: null,
      audio_path: null,
      frame_paths: null,
      thumbnail_path: null,
    };
    fake.resolve = reelsDb([a, b]);
    await expect(call(deleteReels, { reelIds: ["r1", "r2"] })).resolves.toEqual({ deleted: 2 });
    expect(selected()).toContain("playback_path");
    expect(removals().map(namesOf)).toEqual([new Set([...filesOf(a), b.video_path])]);
    expect(deletes()).toHaveLength(1);
    expect(fake.log.at(-1)).toBe(deletes()[0]);
  });

  it("throws words and deletes no row when the files can't be removed", async () => {
    fake.resolve = reelsDb([reelRow("r1"), reelRow("r2")]);
    fake.remove = () => ({ data: null, error: RAW_STORAGE });
    await expectWords(call(deleteReels, { reelIds: ["r1", "r2"] }), REELS_WORDS, RAW_STORAGE);
    expect(deletes()).toHaveLength(0);
  });

  it("removes a large selection in calls of at most 1000 names, and deletes no row when a later call fails", async () => {
    const rows = Array.from({ length: 100 }, (_, i) => {
      const r = reelRow(`r${i}`);
      return {
        ...r,
        frame_paths: Array.from({ length: 32 }, (_, f) => `${r.video_path}.frame${f + 1}.jpg`),
      };
    });
    fake.resolve = reelsDb(rows);
    let n = 0;
    fake.remove = () =>
      ++n === 3 ? { data: null, error: RAW_STORAGE } : { data: [], error: null };
    await expectWords(
      call(deleteReels, { reelIds: rows.map((r) => r.id) }),
      REELS_WORDS,
      RAW_STORAGE,
    );
    expect(removals()).toHaveLength(3);
    expect(removals().every((r) => r.paths.length <= 1000)).toBe(true);
    expect(deletes()).toHaveLength(0);

    fake.log = [];
    fake.remove = () => ({ data: [], error: null });
    await expect(call(deleteReels, { reelIds: rows.map((r) => r.id) })).resolves.toEqual({
      deleted: 100,
    });
    // 100 reels, each with its original, playback copy, audio and 32 frames (the thumbnail is one of them).
    const sent = new Set(removals().flatMap((r) => r.paths));
    expect(sent).toEqual(new Set(rows.flatMap((r) => [...filesOf(r)])));
    expect(sent.size).toBe(100 * 35);
    // Full calls of 1000 names, then the rest.
    const sizes = removals().map((r) => r.paths.length);
    expect(sizes.length).toBeGreaterThan(1);
    expect(sizes.slice(0, -1).every((n) => n === 1000)).toBe(true);
    expect(sizes.at(-1)).toBeLessThanOrEqual(1000);
    expect(deletes()).toHaveLength(1);
  });

  it("throws words when the row delete fails", async () => {
    fake.resolve = reelsDb([reelRow()], { write: RAW_DB });
    await expectWords(call(deleteReels, { reelIds: ["r1"] }), REELS_WORDS, RAW_DB);
  });

  it("removes nothing and deletes nothing when the read fails", async () => {
    fake.resolve = reelsDb([reelRow()], { read: RAW_DB });
    await expectWords(call(deleteReels, { reelIds: ["r1"] }), REELS_WORDS, RAW_DB);
    expect(removals()).toHaveLength(0);
    expect(deletes()).toHaveLength(0);
  });

  it("treats a read with no rows and no error as failed, not as nothing to delete", async () => {
    fake.resolve = () => ({ data: null, error: null, status: 204 });
    await expectWords(call(deleteReels, { reelIds: ["r1"] }), REELS_WORDS, { status: 204 });
    expect(removals()).toHaveLength(0);
    expect(deletes()).toHaveLength(0);
  });

  it("answers 0, removing nothing, when none of the reels is the caller's", async () => {
    fake.resolve = reelsDb([]);
    await expect(call(deleteReels, { reelIds: ["r1"] })).resolves.toEqual({ deleted: 0 });
    expect(removals()).toHaveLength(0);
    expect(deletes()).toHaveLength(0);
  });
});

describe("deleteMyAiAnalysis", () => {
  it("removes the audio and frames, then clears the analysis and the pointers", async () => {
    const reel = reelRow();
    fake.resolve = reelsDb([reel]);
    await expect(call(deleteMyAiAnalysis, { reelId: "r1" })).resolves.toEqual({ deleted: true });
    expect(removals().map((r) => r.paths)).toEqual([[reel.audio_path, ...reel.frame_paths]]);
    expect(updates()).toHaveLength(1);
    const patch = updates()[0].calls.find(([m]) => m === "update")?.[1][0] as Record<
      string,
      unknown
    >;
    expect(patch).toMatchObject({
      audio_path: null,
      frame_paths: null,
      status: "analysis_deleted",
    });
    expect(fake.log.at(-1)).toBe(updates()[0]);
  });

  it("throws words and keeps the pointers when the files can't be removed", async () => {
    fake.resolve = reelsDb([reelRow()]);
    fake.remove = () => ({ data: null, error: RAW_STORAGE });
    await expectWords(call(deleteMyAiAnalysis, { reelId: "r1" }), AI_WORDS, RAW_STORAGE);
    expect(updates()).toHaveLength(0);
  });

  it("throws words when clearing the analysis fails", async () => {
    fake.resolve = reelsDb([reelRow()], { write: RAW_DB });
    await expectWords(call(deleteMyAiAnalysis, { reelId: "r1" }), AI_WORDS, RAW_DB);
  });

  it("removes nothing and clears nothing when the read fails", async () => {
    fake.resolve = reelsDb([reelRow()], { read: RAW_DB });
    await expectWords(call(deleteMyAiAnalysis, { reelId: "r1" }), AI_WORDS, RAW_DB);
    expect(removals()).toHaveLength(0);
    expect(updates()).toHaveLength(0);
  });

  it("still refuses while the clip is being analyzed, removing nothing", async () => {
    fake.resolve = reelsDb([{ ...reelRow(), status: "processing" }]);
    await expect(call(deleteMyAiAnalysis, { reelId: "r1" })).rejects.toThrow(
      "This clip is still being analyzed — try again once it finishes.",
    );
    expect(removals()).toHaveLength(0);
    expect(updates()).toHaveLength(0);
  });
});
