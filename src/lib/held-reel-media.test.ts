/**
 * Held reels: no file of a reel held for child safety is ever signed or shown again.
 *
 * Runs the real server functions against a small in-memory database. A reel is "held"
 * when its original upload has a quarantine row; every media file of a held reel is
 * covered by that row. Each case has a negative control: a clean reel still signs.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

type Row = Record<string, unknown>;
const h = vi.hoisted(() => ({
  tables: {} as Record<string, Row[]>,
  failing: new Set<string>(),
  /** Tables whose reads fail while their updates still land. */
  failingReads: new Set<string>(),
  /** Tables whose updates fail while their reads still answer. */
  failingWrites: new Set<string>(),
  /** Runs once, right after the next read of the table is answered. */
  afterRead: {} as Record<string, () => void>,
  /** Runs once, right after the next update of the table is answered. */
  afterWrite: {} as Record<string, () => void>,
  /** Tables whose client call throws before any query is made. */
  throwingFrom: new Set<string>(),
  /** Tables whose queries reject instead of answering. */
  rejecting: new Set<string>(),
  signed: [] as string[],
  rpc: {} as Record<string, unknown>,
}));

vi.mock("@tanstack/react-start", () => ({
  createMiddleware: () => ({ server: (fn: unknown) => fn }),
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
        return (arg?: { data?: unknown; context?: unknown }) =>
          fn({ data: validate(arg?.data), context: arg?.context });
      },
    };
    return b;
  },
}));
vi.mock("@/integrations/supabase/auth-middleware", () => ({ requireSupabaseAuth: {} }));

type Answer = { data: Row[] | null; error: { message: string } | null };
type Query = {
  select: (columns?: string) => Query;
  update: (p: Row) => Query;
  eq: (c: string, v: unknown) => Query;
  neq: (c: string, v: unknown) => Query;
  in: (c: string, vs: unknown[]) => Query;
  is: (c: string, v: unknown) => Query;
  order: () => Query;
  limit: () => Query;
  maybeSingle: () => Promise<{ data: Row | null; error: Answer["error"] }>;
  then: (resolve: (v: Answer) => unknown, reject?: (e: unknown) => unknown) => Promise<unknown>;
};

/**
 * The columns a select() lists, or null for the whole row: "*" and embedded resources are
 * not modelled. A plain list is honoured, so code that reads a column it never selected
 * sees it missing, as it would from PostgREST.
 */
function selectedColumns(columns?: string): string[] | null {
  if (!columns || /[*(:]/.test(columns)) return null;
  return columns
    .split(",")
    .map((c) => c.trim())
    .filter(Boolean);
}

/** Enough of PostgREST for these reads and updates: eq, neq, in and is filters, select lists. */
function client() {
  const from = (table: string) => {
    if (h.throwingFrom.has(table)) throw new Error("client is down");
    const filters: Array<(r: Row) => boolean> = [];
    let patch: Row | null = null;
    let columns: string[] | null = null;
    let selected = false;
    const rows = () => (h.tables[table] ?? []).filter((r) => filters.every((f) => f(r)));
    const project = (r: Row): Row =>
      columns ? Object.fromEntries(columns.filter((c) => c in r).map((c) => [c, r[c]])) : { ...r };
    const answer = (): Answer => {
      if (
        h.failing.has(table) ||
        (!patch && h.failingReads.has(table)) ||
        (patch && h.failingWrites.has(table))
      ) {
        return { data: null, error: { message: "relation is down" } };
      }
      if (patch) {
        const changed = rows();
        for (const r of changed) Object.assign(r, patch);
        // Like PostgREST: an update hands back the changed rows only when it asks for them.
        const updated = selected ? changed.map(project) : null;
        const afterUpdate = h.afterWrite[table];
        delete h.afterWrite[table];
        afterUpdate?.();
        return { data: updated, error: null };
      }
      const data = rows().map(project);
      const after = h.afterRead[table];
      delete h.afterRead[table];
      after?.();
      return { data, error: null };
    };
    const settle = () =>
      h.rejecting.has(table)
        ? Promise.reject(new Error("client is down"))
        : Promise.resolve(answer());
    const q: Query = {
      select: (cols?: string) => {
        selected = true;
        columns = selectedColumns(cols);
        return q;
      },
      update: (p: Row) => {
        patch = p;
        return q;
      },
      eq: (c: string, v: unknown) => (filters.push((r) => r[c] === v), q),
      neq: (c: string, v: unknown) => (filters.push((r) => r[c] !== v), q),
      in: (c: string, vs: unknown[]) => (filters.push((r) => vs.includes(r[c])), q),
      is: (c: string, v: unknown) => (filters.push((r) => (r[c] ?? null) === v), q),
      order: () => q,
      limit: () => q,
      async maybeSingle() {
        const { data, error } = await settle();
        return { data: data?.[0] ?? null, error };
      },
      then: (resolve, reject) => settle().then(resolve, reject),
    };
    return q;
  };
  return {
    from,
    rpc: async (name: string) => ({ data: h.rpc[name] ?? null, error: null }),
    storage: {
      from: (bucket: string) => ({
        createSignedUrl: async (path: string) => {
          h.signed.push(path);
          return { data: { signedUrl: `https://signed.test/${bucket}/${path}` }, error: null };
        },
      }),
    },
  };
}

vi.mock("@/integrations/supabase/client.server", () => ({ supabaseAdmin: client() }));

vi.mock("@/lib/reel-visibility.server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/reel-visibility.server")>()),
  optionalSupabaseUserId: async () => null,
}));

import { getPublicReel } from "./public-reel.functions";
import { listHighlightFeed } from "./highlight-feed.functions";
import { listPublicReels, setReelHidden, setReelsHidden } from "./reels.functions";
import { REEL_HELD_MESSAGE } from "./reel-visibility.server";
import { getFamilyClip } from "./family-clips.functions";
import { getSharedFamilyPost } from "./family-share.functions";
import { getTeenReelPlayback } from "./teen-reels.functions";
import {
  adminMarkReelFailed,
  adminRetryReel,
  REEL_CHANGE_HELD_MESSAGE,
  REEL_RETRY_HELD_MESSAGE,
} from "./admin.functions";
import { failureBehind } from "./error-report";
import { FEATURE_ERROR_MESSAGES, USER_ERROR_MESSAGES, userErrorMessage } from "./user-error";

const OWNER = "0f8c8f43-6a51-4a7e-9a3c-1d2e3f4a5b6c";
const VIEWER = "7b1e2d3c-4f5a-4b6c-8d7e-9f0a1b2c3d4e";
const REEL = "5f0c2b6e-7d1a-4c3b-9e2f-1a2b3c4d5e6f";
const REEL_2 = "6a1d3c7f-8e2b-4d4c-8f3a-2b3c4d5e6f70";
const TOKEN = "A".repeat(43);
const HELD = `${OWNER}/1700000000000-held.mp4`;
const CLEAN = `${OWNER}/1700000000001-clean.mp4`;

function reel(over: Row = {}): Row {
  return {
    id: REEL,
    user_id: OWNER,
    title: "Highlight",
    ai_title: null,
    ai_caption: null,
    ai_hashtags: [],
    ai_sport: null,
    game_id: null,
    subject_child_id: null,
    status: "completed",
    is_draft: false,
    hidden_at: null,
    created_at: "2026-12-01T10:00:00Z",
    video_path: CLEAN,
    playback_path: `${CLEAN}.h264.mp4`,
    thumbnail_path: `${CLEAN}.frame1.jpg`,
    ...over,
  };
}

/** The held reel's original has a quarantine row; nothing else does. */
function holdOriginal() {
  h.tables.image_moderation = [
    { bucket: "highlight-videos", path: HELD, status: "quarantined", owner_id: OWNER },
  ];
}

function setReels(rows: Row[]) {
  h.tables.highlight_reels = rows;
  const r = rows[0];
  h.rpc.public_reel_feed_ids = rows.map((x) => ({ id: x.id }));
  h.rpc.public_user_reel_ids = rows.map((x) => ({ id: x.id }));
  h.rpc.resolve_family_post_link = r
    ? [
        {
          owner_id: r.user_id,
          video_path: r.video_path,
          playback_path: r.playback_path,
          thumbnail_path: r.thumbnail_path,
          title: r.title,
          caption: null,
        },
      ]
    : [];
}

const userContext = () => ({ userId: OWNER, supabase: client() });
const viewerContext = () => ({ userId: VIEWER, supabase: client() });

beforeEach(() => {
  h.tables = { image_moderation: [], profiles: [] };
  h.failing = new Set();
  h.failingReads = new Set();
  h.failingWrites = new Set();
  h.afterRead = {};
  h.afterWrite = {};
  h.throwingFrom = new Set();
  h.rejecting = new Set();
  h.signed = [];
  h.rpc = {
    reel_audience: "public",
    visible_avatars: [],
    family_post_viewer_access: "team",
    teen_reel_viewer_access: "guardian",
    is_guardian_of: true,
    age_cohort_of: "teen_13_15",
    has_role: true,
  };
});

/** Every signed link in a signer's answer. */
const urlsIn = (result: unknown) =>
  JSON.stringify(result ?? null).match(/https:\/\/signed\.test\/[^"]+/g) ?? [];

const signers: [string, () => Promise<unknown>][] = [
  ["shared reel page", () => getPublicReel({ data: { id: REEL } } as never)],
  ["highlight feed", () => listHighlightFeed({ data: {} } as never)],
  ["profile reels", () => listPublicReels({ data: { userId: OWNER } } as never)],
  [
    "family clip",
    () => getFamilyClip({ data: { reelId: REEL }, context: viewerContext() } as never),
  ],
  ["family share link", () => getSharedFamilyPost({ data: { token: TOKEN } } as never)],
  [
    "guardian playback",
    () =>
      getTeenReelPlayback({
        data: { childUserId: OWNER, reelId: REEL },
        context: viewerContext(),
      } as never),
  ],
];

describe.each(signers)("%s: every media file of a held reel is covered", (_name, sign) => {
  it("signs nothing of a held reel, whatever its status and hidden flag say", async () => {
    holdOriginal();
    setReels([
      reel({
        video_path: HELD,
        playback_path: `${HELD}.h264.mp4`,
        thumbnail_path: `${HELD}.frame1.jpg`,
      }),
    ]);
    const result = await sign();
    expect(h.signed).toEqual([]);
    expect(urlsIn(result)).toEqual([]);
  });

  it("signs nothing of a held reel, whichever files it lists", async () => {
    holdOriginal();
    setReels([
      reel({
        video_path: HELD,
        playback_path: `${OWNER}/1700000000002-other.mp4`,
        thumbnail_path: `${OWNER}/1700000000003-other.jpg`,
      }),
    ]);
    const result = await sign();
    expect(h.signed).toEqual([]);
    expect(urlsIn(result)).toEqual([]);
  });

  it("never signs any file of a held reel, from any reel", async () => {
    holdOriginal();
    setReels([reel({ playback_path: `${HELD}.h264.mp4`, thumbnail_path: `${HELD}.frame2.jpg` })]);
    const result = await sign();
    for (const p of h.signed) expect(p).not.toContain(HELD);
    for (const u of urlsIn(result)) expect(u).not.toContain(HELD);
  });

  it("signs nothing when the quarantine check fails", async () => {
    h.failing.add("image_moderation");
    setReels([reel()]);
    await sign();
    expect(h.signed).toEqual([]);
  });

  it.each([
    ["the client throws", () => h.throwingFrom.add("image_moderation")],
    ["the query rejects", () => h.rejecting.add("image_moderation")],
  ])("signs nothing when the quarantine check can't run: %s", async (_how, breakCheck) => {
    breakCheck();
    setReels([reel()]);
    await sign().catch(() => null);
    expect(h.signed).toEqual([]);
  });

  it("negative control: a clean reel signs its playback copy, original and thumbnail", async () => {
    holdOriginal();
    setReels([reel()]);
    const result = await sign();
    expect([...h.signed].sort()).toEqual([CLEAN, `${CLEAN}.frame1.jpg`, `${CLEAN}.h264.mp4`]);
    expect(urlsIn(result)).toHaveLength(3);
  });
});

describe("guardian playback of a 13-15 player's reel", () => {
  const play = () =>
    getTeenReelPlayback({
      data: { childUserId: OWNER, reelId: REEL },
      context: viewerContext(),
    } as never);

  it("a blocked reel is never played, even with its hidden flag cleared", async () => {
    setReels([reel({ status: "blocked", hidden_at: null })]);
    await expect(play()).resolves.toEqual({ found: false });
    expect(h.signed).toEqual([]);
  });

  it("negative control: the same reel once completed is played", async () => {
    setReels([reel({ status: "completed", hidden_at: null })]);
    const result = (await play()) as { found: boolean; videoUrl?: string };
    expect(result.found).toBe(true);
    expect(result.videoUrl).toContain(`${CLEAN}.h264.mp4`);
  });
});

describe("showing a held reel again is refused", () => {
  const hiddenAt = "2026-12-01T11:00:00Z";
  const show = (reelId = REEL) =>
    setReelHidden({ data: { reelId, hidden: false }, context: userContext() } as never);
  const showMany = (reelIds: string[]) =>
    setReelsHidden({ data: { reelIds, hidden: false }, context: userContext() } as never);
  const reelById = (id: string) => h.tables.highlight_reels.find((r) => r.id === id)!;
  /** What a reel card shows for an error (ReelManageRow and the Reels tab's ReelCard). */
  const SINGLE_FAILED = "Couldn't update this reel. Please try again.";

  it("refuses a blocked reel and leaves it hidden", async () => {
    setReels([reel({ status: "blocked", hidden_at: hiddenAt })]);
    await expect(show()).rejects.toThrow(REEL_HELD_MESSAGE);
    expect(reelById(REEL).hidden_at).toBe(hiddenAt);
  });

  it("refuses a reel whose original upload is quarantined, whatever its status", async () => {
    holdOriginal();
    setReels([reel({ video_path: HELD, status: "completed", hidden_at: hiddenAt })]);
    await expect(show()).rejects.toThrow(REEL_HELD_MESSAGE);
    expect(reelById(REEL).hidden_at).toBe(hiddenAt);
  });

  it("fails closed: a reel that can't be checked stays hidden", async () => {
    h.failing.add("image_moderation");
    setReels([reel({ hidden_at: hiddenAt })]);
    const err = await show().catch((e: Error) => e);
    expect((err as Error).message).toBe("Couldn't update this reel. Please try again.");
    expect(reelById(REEL).hidden_at).toBe(hiddenAt);
  });

  it("refuses with fixed words when the reel can't be read", async () => {
    h.failing.add("highlight_reels");
    setReels([reel({ hidden_at: hiddenAt })]);
    const err = await show().catch((e: Error) => e);
    expect((err as Error).message).toBe("Couldn't update this reel. Please try again.");
  });

  it("still lets the owner hide a blocked reel", async () => {
    setReels([reel({ status: "blocked", hidden_at: null })]);
    await setReelHidden({
      data: { reelId: REEL, hidden: true },
      context: userContext(),
    } as never);
    expect(reelById(REEL).hidden_at).not.toBeNull();
  });

  it("bulk: still lets the owner hide a blocked reel", async () => {
    setReels([reel({ hidden_at: null }), reel({ id: REEL_2, status: "blocked", hidden_at: null })]);
    await expect(
      setReelsHidden({
        data: { reelIds: [REEL, REEL_2], hidden: true },
        context: userContext(),
      } as never),
    ).resolves.toEqual({ updated: 2, hidden: true });
    expect(reelById(REEL).hidden_at).not.toBeNull();
    expect(reelById(REEL_2).hidden_at).not.toBeNull();
  });

  it("negative control: a clean hidden reel is shown again", async () => {
    holdOriginal();
    setReels([reel({ hidden_at: hiddenAt })]);
    await expect(show()).resolves.toEqual({ hidden: false });
    expect(reelById(REEL).hidden_at).toBeNull();
  });

  it("a reel blocked while the request is in flight stays hidden, and is not reported shown", async () => {
    setReels([reel({ hidden_at: hiddenAt })]);
    h.afterRead.highlight_reels = () => (reelById(REEL).status = "blocked");
    const err = await show().catch((e: unknown) => e);
    expect((err as Error).message).toBe(REEL_HELD_MESSAGE);
    expect(userErrorMessage(err, SINGLE_FAILED)).toBe(REEL_HELD_MESSAGE);
    expect(reelById(REEL).status).toBe("blocked");
    expect(reelById(REEL).hidden_at).toBe(hiddenAt);
  });

  it("a held reel reads as fixed words that don't ask to retry", async () => {
    setReels([reel({ status: "blocked", hidden_at: hiddenAt })]);
    const words = userErrorMessage(await show().catch((e: unknown) => e), SINGLE_FAILED);
    expect(words).toBe("This video can't be shown right now.");
    expect(words).not.toMatch(/try again/i);
  });

  it.each([
    ["the client throws", () => h.throwingFrom.add("image_moderation")],
    ["the query rejects", () => h.rejecting.add("image_moderation")],
  ])(
    "fails closed when the safety check can't run (%s): the reel stays hidden",
    async (_how, breakCheck) => {
      setReels([reel({ hidden_at: hiddenAt })]);
      breakCheck();
      const err = await show().catch((e: unknown) => e);
      expect((err as Error).message).toBe(SINGLE_FAILED);
      expect(reelById(REEL).hidden_at).toBe(hiddenAt);
    },
  );

  it("bulk: one held reel in the selection refuses the whole request", async () => {
    holdOriginal();
    setReels([
      reel({ hidden_at: hiddenAt }),
      reel({ id: REEL_2, video_path: HELD, hidden_at: hiddenAt }),
    ]);
    const err = await showMany([REEL, REEL_2]).catch((e: Error) => e);
    expect((err as Error).message).toBe(FEATURE_ERROR_MESSAGES.reelsCantBeShown);
    expect(reelById(REEL).hidden_at).toBe(hiddenAt);
    expect(reelById(REEL_2).hidden_at).toBe(hiddenAt);
  });

  it("bulk: a blocked reel in the selection refuses the whole request", async () => {
    setReels([
      reel({ hidden_at: hiddenAt }),
      reel({ id: REEL_2, status: "blocked", hidden_at: hiddenAt }),
    ]);
    const err = await showMany([REEL, REEL_2]).catch((e: Error) => e);
    expect((err as Error).message).toBe(FEATURE_ERROR_MESSAGES.reelsCantBeShown);
    expect(reelById(REEL).hidden_at).toBe(hiddenAt);
    expect(reelById(REEL_2).hidden_at).toBe(hiddenAt);
  });

  /** What the profile's bulk menu shows for an error (runBulk in _tabs.profile.tsx). */
  const BULK_FAILED = "Couldn't update the selected reels. Please try again.";
  const bulkWords = async (reelIds: string[]) =>
    userErrorMessage(await showMany(reelIds).catch((e: unknown) => e), BULK_FAILED);

  it("bulk: a held reel in the selection reads as fixed words that don't ask to retry", async () => {
    holdOriginal();
    setReels([
      reel({ hidden_at: hiddenAt }),
      reel({ id: REEL_2, video_path: HELD, hidden_at: hiddenAt }),
    ]);
    const words = await bulkWords([REEL, REEL_2]);
    expect(words).toBe("Some of the selected reels can't be shown on your profile right now.");
    expect(words).not.toMatch(/try again/i);
  });

  it("bulk: a real failure keeps the words that ask to try again, and nothing is shown", async () => {
    setReels([reel({ hidden_at: hiddenAt }), reel({ id: REEL_2, hidden_at: hiddenAt })]);
    h.failingReads.add("highlight_reels");
    expect(await bulkWords([REEL, REEL_2])).toBe(BULK_FAILED);
    h.failingReads.clear();
    h.failing.add("image_moderation");
    expect(await bulkWords([REEL, REEL_2])).toBe(BULK_FAILED);
    expect(reelById(REEL).hidden_at).toBe(hiddenAt);
    expect(reelById(REEL_2).hidden_at).toBe(hiddenAt);
  });

  it("bulk: a reel blocked while the request is in flight stays hidden, and is not reported shown", async () => {
    setReels([reel({ hidden_at: hiddenAt }), reel({ id: REEL_2, hidden_at: hiddenAt })]);
    h.afterRead.highlight_reels = () => (reelById(REEL_2).status = "blocked");
    const err = await showMany([REEL, REEL_2]).catch((e: unknown) => e);
    expect((err as Error).message).toBe(FEATURE_ERROR_MESSAGES.reelsCantBeShown);
    expect(userErrorMessage(err, BULK_FAILED)).toBe(FEATURE_ERROR_MESSAGES.reelsCantBeShown);
    expect(reelById(REEL).hidden_at).toBeNull();
    expect(reelById(REEL_2).hidden_at).toBe(hiddenAt);
  });

  it.each([
    ["the client throws", () => h.throwingFrom.add("image_moderation")],
    ["the query rejects", () => h.rejecting.add("image_moderation")],
  ])(
    "bulk: fails closed when the safety check can't run (%s): nothing is shown",
    async (_how, breakCheck) => {
      setReels([reel({ hidden_at: hiddenAt }), reel({ id: REEL_2, hidden_at: hiddenAt })]);
      breakCheck();
      const err = await showMany([REEL, REEL_2]).catch((e: unknown) => e);
      expect((err as Error).message).toBe(SINGLE_FAILED);
      expect(userErrorMessage(err, BULK_FAILED)).toBe(BULK_FAILED);
      expect(reelById(REEL).hidden_at).toBe(hiddenAt);
      expect(reelById(REEL_2).hidden_at).toBe(hiddenAt);
    },
  );

  it("bulk negative control: clean reels are shown again", async () => {
    holdOriginal();
    setReels([reel({ hidden_at: hiddenAt }), reel({ id: REEL_2, hidden_at: hiddenAt })]);
    await expect(showMany([REEL, REEL_2])).resolves.toEqual({ updated: 2, hidden: false });
    expect(reelById(REEL).hidden_at).toBeNull();
    expect(reelById(REEL_2).hidden_at).toBeNull();
  });
});

describe("an admin retry of a held reel is refused", () => {
  const retry = () => adminRetryReel({ data: { id: REEL }, context: viewerContext() } as never);

  it("refuses a blocked reel and leaves it blocked", async () => {
    setReels([reel({ status: "blocked", hidden_at: "2026-12-01T11:00:00Z" })]);
    await expect(retry()).rejects.toThrow(REEL_RETRY_HELD_MESSAGE);
    expect(h.tables.highlight_reels[0].status).toBe("blocked");
  });

  it("refuses a reel whose original upload is quarantined", async () => {
    holdOriginal();
    setReels([reel({ status: "failed", video_path: HELD })]);
    await expect(retry()).rejects.toThrow(REEL_RETRY_HELD_MESSAGE);
    expect(h.tables.highlight_reels[0].status).toBe("failed");
  });

  it("fails closed when the quarantine check fails", async () => {
    h.failing.add("image_moderation");
    setReels([reel({ status: "failed" })]);
    await expect(retry()).rejects.toThrow(REEL_RETRY_HELD_MESSAGE);
    expect(h.tables.highlight_reels[0].status).toBe("failed");
  });

  it("fails closed when the reel can't be read", async () => {
    holdOriginal();
    setReels([reel({ status: "failed", video_path: HELD })]);
    h.failingReads.add("highlight_reels");
    const err = await retry().catch((e: Error) => e);
    expect((err as Error).message).toBe("Couldn't load this reel. Please try again.");
    expect(h.tables.highlight_reels[0].status).toBe("failed");
  });

  it("a reel blocked while the retry is in flight stays blocked, and is not reported queued", async () => {
    setReels([reel({ status: "failed" })]);
    h.afterRead.highlight_reels = () => (h.tables.highlight_reels[0].status = "blocked");
    const err = await retry().catch((e: unknown) => e);
    expect((err as Error).message).toBe(REEL_RETRY_HELD_MESSAGE);
    expect(userErrorMessage(err, "Couldn't restart this reel.")).toBe(REEL_RETRY_HELD_MESSAGE);
    expect(h.tables.highlight_reels[0].status).toBe("blocked");
  });

  it("a reel removed while the retry is in flight reads as not found", async () => {
    setReels([reel({ status: "failed" })]);
    h.afterRead.highlight_reels = () => (h.tables.highlight_reels = []);
    await expect(retry()).rejects.toThrow(USER_ERROR_MESSAGES.NOT_FOUND);
  });

  it("a reel that does not exist reads as not found", async () => {
    setReels([]);
    await expect(retry()).rejects.toThrow(USER_ERROR_MESSAGES.NOT_FOUND);
  });

  it("a failed save reads as fixed words, with the failure kept for the error report", async () => {
    setReels([reel({ status: "failed" })]);
    h.failingWrites.add("highlight_reels");
    const err = await retry().catch((e: unknown) => e);
    expect((err as Error).message).toBe("Couldn't restart this reel. Please try again.");
    expect(failureBehind(err)).toEqual({ message: "relation is down" });
    expect(h.tables.highlight_reels[0].status).toBe("failed");
  });

  it("a failed read after nothing was queued reads as fixed words", async () => {
    setReels([reel({ status: "failed" })]);
    h.afterRead.highlight_reels = () => {
      h.tables.highlight_reels[0].status = "blocked";
      h.failingReads.add("highlight_reels");
    };
    const err = await retry().catch((e: unknown) => e);
    expect((err as Error).message).toBe("Couldn't restart this reel. Please try again.");
    expect(failureBehind(err)).toEqual({ message: "relation is down" });
    expect(h.tables.highlight_reels[0].status).toBe("blocked");
  });

  it("a reel blocked during the save and unblocked before the check is not reported queued", async () => {
    setReels([
      reel({
        status: "failed",
        error_message: "Stuck in render",
        failed_at: "2026-12-01T12:00:00Z",
      }),
    ]);
    h.afterRead.highlight_reels = () => (h.tables.highlight_reels[0].status = "blocked");
    h.afterWrite.highlight_reels = () => (h.tables.highlight_reels[0].status = "failed");
    const err = await retry().catch((e: unknown) => e);
    // Not held when read again, so the words ask to try again rather than name a hold.
    expect((err as Error).message).toBe("Couldn't restart this reel. Please try again.");
    expect(h.tables.highlight_reels[0]).toMatchObject({
      status: "failed",
      error_message: "Stuck in render",
      failed_at: "2026-12-01T12:00:00Z",
    });
  });

  it("negative control: a clean failed reel is queued again", async () => {
    holdOriginal();
    setReels([reel({ status: "failed" })]);
    await expect(retry()).resolves.toEqual({ ok: true, resumed: true });
    expect(h.tables.highlight_reels[0].status).toBe("processing");
  });

  it("negative control: a restart is queued again from the start", async () => {
    setReels([reel({ status: "failed", processing_step: "render" })]);
    await expect(
      adminRetryReel({ data: { id: REEL, restart: true }, context: viewerContext() } as never),
    ).resolves.toEqual({ ok: true, resumed: false });
    expect(h.tables.highlight_reels[0].status).toBe("processing");
    expect(h.tables.highlight_reels[0].processing_step).toBe("pending");
  });
});

describe("an admin can't mark a held reel failed", () => {
  const markFailed = () =>
    adminMarkReelFailed({
      data: { id: REEL, message: "Stuck in render" },
      context: viewerContext(),
    } as never);

  it("refuses a blocked reel and leaves it blocked", async () => {
    setReels([reel({ status: "blocked", error_message: null, failed_at: null })]);
    const err = await markFailed().catch((e: unknown) => e);
    expect((err as Error).message).toBe(REEL_CHANGE_HELD_MESSAGE);
    expect(userErrorMessage(err, "Couldn't update this reel.")).toBe(REEL_CHANGE_HELD_MESSAGE);
    expect(h.tables.highlight_reels[0]).toMatchObject({
      status: "blocked",
      error_message: null,
      failed_at: null,
    });
  });

  it("a reel that does not exist reads as not found", async () => {
    setReels([]);
    await expect(markFailed()).rejects.toThrow(USER_ERROR_MESSAGES.NOT_FOUND);
  });

  it("a failed save reads as fixed words, with the failure kept for the error report", async () => {
    setReels([reel({ status: "processing", failed_at: null })]);
    h.failingWrites.add("highlight_reels");
    const err = await markFailed().catch((e: unknown) => e);
    expect((err as Error).message).toBe("Couldn't mark this reel as failed. Please try again.");
    expect(failureBehind(err)).toEqual({ message: "relation is down" });
    expect(h.tables.highlight_reels[0].status).toBe("processing");
  });

  it("a failed read after nothing was marked reads as fixed words", async () => {
    setReels([reel({ status: "blocked" })]);
    h.failingReads.add("highlight_reels");
    const err = await markFailed().catch((e: unknown) => e);
    expect((err as Error).message).toBe("Couldn't mark this reel as failed. Please try again.");
    expect(failureBehind(err)).toEqual({ message: "relation is down" });
    expect(h.tables.highlight_reels[0].status).toBe("blocked");
  });

  it("a reel blocked during the save and unblocked before the check is not reported marked", async () => {
    setReels([reel({ status: "blocked", error_message: null, failed_at: null })]);
    h.afterWrite.highlight_reels = () => (h.tables.highlight_reels[0].status = "processing");
    const err = await markFailed().catch((e: unknown) => e);
    // Not held when read again, so the words ask to try again rather than name a hold.
    expect((err as Error).message).toBe("Couldn't mark this reel as failed. Please try again.");
    expect(h.tables.highlight_reels[0]).toMatchObject({
      status: "processing",
      error_message: null,
      failed_at: null,
    });
  });

  it("negative control: a reel that is not held is marked failed", async () => {
    setReels([reel({ status: "processing", failed_at: null })]);
    await expect(markFailed()).resolves.toEqual({ ok: true });
    expect(h.tables.highlight_reels[0]).toMatchObject({
      status: "failed",
      error_message: "Stuck in render",
    });
    expect(h.tables.highlight_reels[0].failed_at).not.toBeNull();
  });
});
