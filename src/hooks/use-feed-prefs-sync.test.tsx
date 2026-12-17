// @vitest-environment jsdom
import { useEffect } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, renderHook } from "@testing-library/react";

type SavedRow = {
  prefs: Record<string, unknown>;
  saved_views: unknown[];
  updated_at: string;
} | null;
type ReadAnswer = { data: SavedRow; error: { message: string } | null };
type OutRead = {
  userId: string;
  signal: AbortSignal | undefined;
  answer: (row: SavedRow) => void;
  fail: (message: string) => void;
};

/** Each read of the feed_preferences row, in the order sent, answered by the test. */
const reads: OutRead[] = [];
/** Each row written with upsert, in order. */
const upserts: Record<string, unknown>[] = [];
/** Makes the next upsert throw, as a dropped connection does, instead of writing the row. */
let throwOnNextUpsert = false;

/** What useAuth publishes (the page's view of the account). */
let authState: {
  user: { id: string } | null;
  session: { access_token: string; user: { id: string } } | null;
  loading: boolean;
};
/** The account the browser client itself holds, which can move before the page re-renders. */
let clientUserId: string | null;

const sessionFor = (id: string, token = `token-${id}`) => ({ access_token: token, user: { id } });

vi.mock("@/hooks/use-auth", () => ({ useAuth: () => authState }));
vi.mock("@/lib/feed-prefs.functions", () => ({}));
vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    auth: {
      getSession: async () => ({
        data: { session: clientUserId ? sessionFor(clientUserId) : null },
        error: null,
      }),
    },
    from: (table: string) => {
      if (table !== "feed_preferences") throw new Error(`unexpected table ${table}`);
      return {
        select: () => ({
          eq: (_column: string, userId: string) => {
            const query = {
              signal: undefined as AbortSignal | undefined,
              abortSignal(signal: AbortSignal) {
                query.signal = signal;
                return query;
              },
              maybeSingle: () =>
                new Promise<ReadAnswer>((resolve) => {
                  reads.push({
                    userId,
                    signal: query.signal,
                    answer: (row) => resolve({ data: row, error: null }),
                    fail: (message) => resolve({ data: null, error: { message } }),
                  });
                }),
            };
            return query;
          },
        }),
        upsert: async (row: Record<string, unknown>) => {
          if (throwOnNextUpsert) {
            throwOnNextUpsert = false;
            throw new Error("network down");
          }
          upserts.push(row);
          return { error: null };
        },
      };
    },
  },
}));

const { useFeedPrefsSync, FEED_PREFS_SAVE_DEBOUNCE_MS } =
  await import("@/hooks/use-feed-prefs-sync");
const {
  DEFAULT_FILTERS,
  DEFAULT_PREFS,
  getFeedPrefsOwner,
  getFeedPrefsSnapshot,
  normalizeFeedPrefs,
  setFeedPrefs,
  setFeedPrefsFor,
  setFeedPrefsWhileClientHolds,
  useFeedPrefs,
} = await import("@/lib/user-prefs-store");
const { supabase } = await import("@/integrations/supabase/client");
const { READ_RETRY_FIRST_MS, READ_TRY_FIRST_DEADLINE_MS } = await import("@/lib/read-retry");

type Prefs = typeof DEFAULT_PREFS;

const WEEKEND_VIEW = {
  id: "v1",
  name: "Weekend",
  filters: { ...DEFAULT_PREFS, preferredSports: ["Soccer"], sortBy: "soonest" },
  createdAt: "2026-11-01T10:00:00.000Z",
};
/** Account A's saved row: Soccer, soonest first, within 10 mi, one saved view. */
const A_ROW: SavedRow = {
  prefs: { ...DEFAULT_PREFS, preferredSports: ["Soccer"], sortBy: "soonest", maxDistanceMi: 10 },
  saved_views: [WEEKEND_VIEW],
  updated_at: "2026-12-01T10:00:00.000Z",
};
/** Account B's saved row: Tennis, free games only. */
const B_ROW: SavedRow = {
  prefs: { ...DEFAULT_PREFS, preferredSports: ["Tennis"], moneyFilter: "free" },
  saved_views: [],
  updated_at: "2026-12-02T10:00:00.000Z",
};

const local = (): Prefs => normalizeFeedPrefs(getFeedPrefsSnapshot());
/** The preferences an upsert wrote, in the shape the feed reads them back. */
const written = (row: Record<string, unknown>): Prefs =>
  normalizeFeedPrefs({ ...(row.prefs as object), savedViews: row.saved_views });
/** A local change, the way the feed makes one (useProfileSportDefault, a chip, the filter sheet). */
const change = (patch: Partial<Prefs>) =>
  act(() => setFeedPrefs({ ...getFeedPrefsSnapshot(), ...patch } as Prefs));

async function advance(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

async function answer(read: OutRead | undefined, row: SavedRow) {
  await act(async () => {
    read!.answer(row);
    await vi.advanceTimersByTimeAsync(0);
  });
}

/** Makes this browser's storage refuse its next write, as a full or unavailable storage does, while `run` runs. */
async function withStorageRefusingOnce(run: () => unknown) {
  const refuse = vi.spyOn(Storage.prototype, "setItem").mockImplementationOnce(() => {
    throw new DOMException("Storage is full", "QuotaExceededError");
  });
  try {
    await run();
    expect(refuse).toHaveBeenCalled();
  } finally {
    refuse.mockRestore();
  }
}

const PREFS_KEY = "openrun.feedPrefs.v1";
/** Where an earlier build stored the owner, beside the copy. */
const LEGACY_OWNER_KEY = "openrun.feedPrefs.owner.v1";
/** The copy this browser stores, with the account it was last synced for. */
const storedCopy = () =>
  JSON.parse(window.localStorage.getItem(PREFS_KEY) ?? "null") as Record<string, unknown>;

async function fail(read: OutRead | undefined) {
  await act(async () => {
    read!.fail("upstream request timeout");
    await vi.advanceTimersByTimeAsync(0);
  });
}

function signIn(id: string) {
  authState = { user: { id }, session: sessionFor(id), loading: false };
  clientUserId = id;
}

async function mount() {
  const hook = renderHook(() => useFeedPrefsSync());
  await advance(0);
  return hook;
}

beforeEach(() => {
  vi.useFakeTimers();
  reads.length = 0;
  upserts.length = 0;
  throwOnNextUpsert = false;
  window.localStorage.clear();
  // A copy never synced for any account.
  setFeedPrefsFor(null, DEFAULT_PREFS);
  signIn("A");
});
afterEach(() => {
  // Unmount every hook: a mounted one from an earlier test would still answer to the shared store.
  cleanup();
  vi.useRealTimers();
});

describe("useFeedPrefsSync: the first read with nothing changing meanwhile (unchanged behaviour)", () => {
  it("replaces the local copy with the saved row, saves nothing back, then saves each later change once", async () => {
    await mount();
    expect(reads.map((r) => r.userId)).toEqual(["A"]);
    await answer(reads[0], A_ROW);
    expect(local()).toEqual(normalizeFeedPrefs({ ...A_ROW!.prefs, savedViews: [WEEKEND_VIEW] }));
    await advance(5_000);
    expect(upserts).toEqual([]);

    change({ sortBy: "nearest" });
    change({ sortBy: "soonest" });
    change({ sortBy: "nearest" });
    await advance(FEED_PREFS_SAVE_DEBOUNCE_MS - 1);
    expect(upserts).toEqual([]);
    await advance(1);
    expect(upserts).toHaveLength(1);
    expect(upserts[0]!.user_id).toBe("A");
    expect(written(upserts[0]!)).toEqual(local());
    expect(written(upserts[0]!).sortBy).toBe("nearest");
    expect(written(upserts[0]!).savedViews).toEqual([WEEKEND_VIEW]);
    // One read answered is the account's first read: nothing asks again.
    await advance(120_000);
    expect(reads).toHaveLength(1);
  });

  it("adopts and saves the local copy when the account has no saved row yet, then saves later changes", async () => {
    setFeedPrefs({ ...DEFAULT_PREFS, preferredSports: ["Basketball"] } as Prefs);
    await mount();
    await answer(reads[0], null);
    expect(upserts).toHaveLength(1);
    expect(upserts[0]!.user_id).toBe("A");
    expect(written(upserts[0]!).preferredSports).toEqual(["Basketball"]);
    await advance(5_000);
    expect(upserts).toHaveLength(1);

    // The first device for the account has had its answer too: later changes are saved, not dropped.
    change({ sortBy: "soonest" });
    await advance(FEED_PREFS_SAVE_DEBOUNCE_MS);
    expect(upserts).toHaveLength(2);
    expect(upserts[1]!.user_id).toBe("A");
    expect(written(upserts[1]!).sortBy).toBe("soonest");
    expect(written(upserts[1]!).preferredSports).toEqual(["Basketball"]);
  });

  it("adopts a local copy stored in an older shape once, in the current shape", async () => {
    // A legacy section key from an older version, which normalizing drops.
    setFeedPrefs({
      ...DEFAULT_PREFS,
      sortBy: "soonest",
      sections: { ...DEFAULT_PREFS.sections, freeOnly: false },
    } as Prefs);
    await mount();
    await answer(reads[0], null);
    expect(upserts).toHaveLength(1);
    expect((upserts[0]!.prefs as Prefs).sections).toEqual(DEFAULT_PREFS.sections);
    expect(written(upserts[0]!).sortBy).toBe("soonest");
    // What was saved is what the feed shows, so nothing is saved a second time.
    await advance(5_000);
    expect(upserts).toHaveLength(1);
  });

  it("adopts a stored saved view with no creation time once: later renders do not save it again", async () => {
    // Stored by an older version; normalizing stamps the current time on it.
    setFeedPrefs({
      ...DEFAULT_PREFS,
      savedViews: [{ id: "old", name: "Old", filters: {} }],
    } as unknown as Prefs);
    const { rerender } = await mount();
    await answer(reads[0], null);
    expect(upserts).toHaveLength(1);
    for (let i = 0; i < 3; i++) {
      await advance(1_000);
      rerender();
      await advance(FEED_PREFS_SAVE_DEBOUNCE_MS);
    }
    expect(upserts).toHaveLength(1);
    // The time stamped when it was adopted is the one kept here and the one saved.
    expect(local().savedViews).toEqual(written(upserts[0]!).savedViews);
    expect(local().savedViews.map((v) => v.id)).toEqual(["old"]);
  });

  it("saves a change back to the value the read gave, after an earlier change was saved", async () => {
    await mount();
    await answer(reads[0], A_ROW);
    change({ sortBy: "nearest" });
    await advance(FEED_PREFS_SAVE_DEBOUNCE_MS);
    change({ sortBy: "soonest" });
    await advance(FEED_PREFS_SAVE_DEBOUNCE_MS);
    // The row now holds "soonest" again, not the "nearest" saved in between.
    expect(upserts.map((u) => written(u).sortBy)).toEqual(["nearest", "soonest"]);
  });
});

describe("useFeedPrefsSync: a local change while the first read is out", () => {
  it("still applies the saved row, keeps the field changed here, saves the result, and saves later changes", async () => {
    await mount();
    expect(reads).toHaveLength(1);
    // useProfileSportDefault applies the profile's sports while the read is out.
    change({ preferredSports: ["Basketball"] as Prefs["preferredSports"] });
    await advance(5_000);
    // The read is neither cancelled nor sent again, and nothing is saved before it answers.
    expect(reads).toHaveLength(1);
    expect(reads[0]!.signal?.aborted ?? false).toBe(false);
    expect(upserts).toEqual([]);

    await answer(reads[0], A_ROW);
    const merged = local();
    // The account's saved preferences apply...
    expect(merged.sortBy).toBe("soonest");
    expect(merged.maxDistanceMi).toBe(10);
    expect(merged.savedViews).toEqual([WEEKEND_VIEW]);
    // ...except the field changed on this device during the read.
    expect(merged.preferredSports).toEqual(["Basketball"]);

    await advance(FEED_PREFS_SAVE_DEBOUNCE_MS);
    expect(upserts).toHaveLength(1);
    expect(written(upserts[0]!)).toEqual(merged);

    change({ preferredSports: ["Basketball", "Soccer"] as Prefs["preferredSports"] });
    await advance(FEED_PREFS_SAVE_DEBOUNCE_MS);
    expect(upserts).toHaveLength(2);
    expect(written(upserts[1]!).preferredSports).toEqual(["Basketball", "Soccer"]);
    expect(upserts.map((u) => u.user_id)).toEqual(["A", "A"]);
  });

  it("ends the same for a write that sets a value, whether it comes just before or just after the answer", async () => {
    const run = async (changeBeforeAnswer: boolean) => {
      reads.length = 0;
      upserts.length = 0;
      setFeedPrefs(DEFAULT_PREFS);
      const hook = await mount();
      const sports = { preferredSports: ["Basketball"] as Prefs["preferredSports"] };
      if (changeBeforeAnswer) change(sports);
      await answer(reads[0], A_ROW);
      if (!changeBeforeAnswer) change(sports);
      await advance(FEED_PREFS_SAVE_DEBOUNCE_MS);
      const result = { shown: local(), saved: upserts.map(written) };
      hook.unmount();
      return result;
    };
    const before = await run(true);
    const after = await run(false);
    expect(before).toEqual(after);
    expect(before.saved).toEqual([before.shown]);
    expect(before.shown.preferredSports).toEqual(["Basketball"]);
    expect(before.shown.sortBy).toBe("soonest");
  });

  it("keeps a `?sport=` link applied on the same mount, after the read was sent, over the saved sports", async () => {
    // As the feed route does: useFeedPrefsSync() first, then its one-time hydration from the URL, which writes the
    // normalized copy with the link's fields on top.
    renderHook(() => {
      useFeedPrefsSync();
      useEffect(() => {
        setFeedPrefs({
          ...normalizeFeedPrefs(getFeedPrefsSnapshot()),
          preferredSports: ["Volleyball"] as Prefs["preferredSports"],
          sortBy: "soonest",
        });
      }, []);
    });
    await advance(0);
    expect(reads).toHaveLength(1);
    await answer(reads[0], B_ROW);
    expect(local().preferredSports).toEqual(["Volleyball"]);
    expect(local().sortBy).toBe("soonest");
    // Every field the link did not set comes from the saved row.
    expect(local().moneyFilter).toBe("free");
    await advance(FEED_PREFS_SAVE_DEBOUNCE_MS);
    expect(upserts).toHaveLength(1);
    expect(written(upserts[0]!)).toEqual(local());
    expect(reads).toHaveLength(1);
  });
});

describe("useFeedPrefsSync: a failed first read", () => {
  it("saves nothing over the saved row, tries again, and applies the row once a try answers", async () => {
    await mount();
    await fail(reads[0]);
    // A failure is not "no saved row": the local copy (defaults here) is not written.
    expect(upserts).toEqual([]);
    change({ preferredSports: ["Basketball"] as Prefs["preferredSports"] });
    await advance(READ_RETRY_FIRST_MS - 1);
    expect(reads).toHaveLength(1);
    expect(upserts).toEqual([]);
    await advance(1);
    expect(reads).toHaveLength(2);
    await fail(reads[1]);
    await advance(2 * READ_RETRY_FIRST_MS);
    expect(reads).toHaveLength(3);
    expect(upserts).toEqual([]);

    await answer(reads[2], A_ROW);
    expect(local().sortBy).toBe("soonest");
    expect(local().preferredSports).toEqual(["Basketball"]);
    await advance(FEED_PREFS_SAVE_DEBOUNCE_MS);
    expect(upserts).toHaveLength(1);
    expect(written(upserts[0]!)).toEqual(local());
  });

  it("keeps a view saved here during a failed read beside the account's views, here and in the save", async () => {
    await mount();
    await fail(reads[0]);
    // Saved the way FeedPreferencesSheet saves one: appended to the local list and made the active view.
    const mine = {
      id: "v2",
      name: "Mine",
      filters: { ...DEFAULT_FILTERS, preferredSports: ["Volleyball"] as Prefs["preferredSports"] },
      createdAt: "2026-12-17T00:00:00.000Z",
    };
    change({ savedViews: [...local().savedViews, mine], activeViewId: "v2" });
    await advance(READ_RETRY_FIRST_MS);
    expect(reads).toHaveLength(2);
    expect(upserts).toEqual([]);

    await answer(reads[1], A_ROW);
    // The account's Weekend view stays, and the view saved here is added after it.
    expect(local().savedViews).toEqual([WEEKEND_VIEW, mine]);
    expect(local().activeViewId).toBe("v2");
    expect(local().sortBy).toBe("soonest");
    await advance(FEED_PREFS_SAVE_DEBOUNCE_MS);
    expect(upserts).toHaveLength(1);
    expect(upserts[0]!.saved_views).toEqual([WEEKEND_VIEW, mine]);
    expect(written(upserts[0]!)).toEqual(local());
  });

  it("does not take a missing session as an answer: it asks again once the client has one", async () => {
    authState = { ...authState, session: null };
    clientUserId = null;
    await mount();
    expect(reads).toEqual([]);
    await advance(READ_RETRY_FIRST_MS);
    expect(reads).toEqual([]);
    expect(upserts).toEqual([]);
    clientUserId = "A";
    await advance(2 * READ_RETRY_FIRST_MS);
    expect(reads).toHaveLength(1);
    await answer(reads[0], A_ROW);
    expect(local().sortBy).toBe("soonest");
  });
});

describe("useFeedPrefsSync: a slow first read", () => {
  it("keeps the slow try, starts another beside it, saves nothing meanwhile, and uses the first answer", async () => {
    await mount();
    change({ preferredSports: ["Basketball"] as Prefs["preferredSports"] });
    await advance(READ_TRY_FIRST_DEADLINE_MS);
    expect(reads).toHaveLength(2);
    expect(reads[0]!.signal?.aborted).toBe(false);
    await advance(20_000);
    expect(upserts).toEqual([]);

    await answer(reads[0], A_ROW);
    expect(reads[1]!.signal?.aborted).toBe(true);
    expect(local().sortBy).toBe("soonest");
    expect(local().preferredSports).toEqual(["Basketball"]);
    // The other try's late answer changes nothing.
    await answer(reads[1], B_ROW);
    expect(local().moneyFilter).toBe("all");
    await advance(FEED_PREFS_SAVE_DEBOUNCE_MS);
    expect(upserts).toHaveLength(1);
    expect(written(upserts[0]!)).toEqual(local());
  });

  it("a token refresh while the read is out neither cancels it nor sends it again", async () => {
    const { rerender } = await mount();
    authState = { ...authState, session: sessionFor("A", "token-A-refreshed") };
    rerender();
    await advance(1_000);
    expect(reads).toHaveLength(1);
    expect(reads[0]!.signal?.aborted ?? false).toBe(false);
    await answer(reads[0], A_ROW);
    expect(local().sortBy).toBe("soonest");
  });
});

describe("useFeedPrefsSync: the account changes while the first read is out", () => {
  it("never applies the old account's answer to the new one, and saves only the new account's row", async () => {
    const { rerender } = await mount();
    expect(reads.map((r) => r.userId)).toEqual(["A"]);
    signIn("B");
    rerender();
    await advance(0);
    expect(reads[0]!.signal?.aborted ?? true).toBe(true);
    expect(reads.map((r) => r.userId)).toEqual(["A", "B"]);

    await answer(reads[0], A_ROW);
    expect(local()).toEqual(normalizeFeedPrefs(DEFAULT_PREFS));
    await answer(reads[1], B_ROW);
    expect(local().preferredSports).toEqual(["Tennis"]);
    expect(local().moneyFilter).toBe("free");
    expect(local().sortBy).toBe("nearest");

    change({ sortBy: "soonest" });
    await advance(FEED_PREFS_SAVE_DEBOUNCE_MS);
    expect(upserts.map((u) => u.user_id)).toEqual(["B"]);
    expect(written(upserts[0]!).preferredSports).toEqual(["Tennis"]);
  });

  it("never adopts the old account's answer as the new account's first row", async () => {
    const { rerender } = await mount();
    signIn("B");
    rerender();
    await advance(0);
    await answer(reads[0], A_ROW);
    // B has no saved row yet: B adopts this device's copy, which A's answer never reached.
    await answer(reads[1], null);
    expect(upserts.map((u) => u.user_id)).toEqual(["B"]);
    expect(written(upserts[0]!)).toEqual(normalizeFeedPrefs(DEFAULT_PREFS));
    expect(local()).toEqual(normalizeFeedPrefs(DEFAULT_PREFS));
  });

  it("drops an answer that comes after the client moved to another account, before the page caught up", async () => {
    await mount();
    // The browser client already holds B; useAuth has not published it yet.
    clientUserId = "B";
    await answer(reads[0], A_ROW);
    expect(local()).toEqual(normalizeFeedPrefs(DEFAULT_PREFS));
    change({ sortBy: "soonest" });
    await advance(FEED_PREFS_SAVE_DEBOUNCE_MS);
    expect(upserts).toEqual([]);
  });

  it("does not adopt a no-row answer read after the client signed out, before the page caught up", async () => {
    await mount();
    // The browser client holds no session any more; useAuth still shows A.
    clientUserId = null;
    await answer(reads[0], null);
    change({ sortBy: "soonest" });
    await advance(5_000);
    // Nothing is adopted or saved for A on an answer read without A's session.
    expect(upserts).toEqual([]);
    expect(reads).toHaveLength(2);

    // A's session is back: the try still out answers for A, and only then is the local copy adopted.
    clientUserId = "A";
    await answer(reads[1], null);
    expect(upserts).toHaveLength(1);
    expect(upserts[0]!.user_id).toBe("A");
    expect(written(upserts[0]!).sortBy).toBe("soonest");
  });

  it("drops the answer and saves nothing when the member signs out while the read is out", async () => {
    const { rerender } = await mount();
    authState = { user: null, session: null, loading: false };
    clientUserId = null;
    rerender();
    await answer(reads[0], A_ROW);
    expect(local()).toEqual(normalizeFeedPrefs(DEFAULT_PREFS));
    change({ sortBy: "soonest" });
    await advance(30_000);
    expect(upserts).toEqual([]);
    expect(reads).toHaveLength(1);
  });

  it("saves nothing for an account that signs in again until its new first read answers", async () => {
    const { rerender } = await mount();
    await answer(reads[0], A_ROW);
    authState = { user: null, session: null, loading: false };
    clientUserId = null;
    rerender();
    await advance(0);
    signIn("A");
    rerender();
    await advance(0);
    expect(reads).toHaveLength(2);

    // A change while A's new first read is out (it may still fail) is not written over A's row.
    change({ sortBy: "nearest" });
    await advance(5_000);
    expect(upserts).toEqual([]);

    await answer(reads[1], A_ROW);
    expect(local().sortBy).toBe("nearest");
    expect(local().maxDistanceMi).toBe(10);
    await advance(FEED_PREFS_SAVE_DEBOUNCE_MS);
    expect(upserts).toHaveLength(1);
    expect(upserts[0]!.user_id).toBe("A");
    expect(written(upserts[0]!).sortBy).toBe("nearest");
  });

  it("cancels the read when the page closes while it is out, and its answer changes nothing", async () => {
    const hook = await mount();
    hook.unmount();
    expect(reads[0]!.signal?.aborted).toBe(true);
    await answer(reads[0], A_ROW);
    expect(local()).toEqual(normalizeFeedPrefs(DEFAULT_PREFS));
    await advance(60_000);
    expect(reads).toHaveLength(1);
    expect(upserts).toEqual([]);
  });
});

describe("useFeedPrefsSync: a later change while the browser client holds another account", () => {
  it("is not saved until the client holds the account it was made for again", async () => {
    await mount();
    await answer(reads[0], A_ROW);
    // The browser client already holds B; useAuth has not published it yet.
    clientUserId = "B";
    change({ sortBy: "nearest" });
    await advance(FEED_PREFS_SAVE_DEBOUNCE_MS);
    expect(upserts).toEqual([]);

    clientUserId = "A";
    change({ maxDistanceMi: 5 });
    await advance(FEED_PREFS_SAVE_DEBOUNCE_MS);
    expect(upserts.map((u) => u.user_id)).toEqual(["A"]);
    expect(written(upserts[0]!).maxDistanceMi).toBe(5);
    expect(written(upserts[0]!).sortBy).toBe("nearest");
  });
});

describe("useFeedPrefsSync: this browser's storage refuses the local write", () => {
  it("still records a no-row answer, saves the account's first row once, and saves later changes", async () => {
    setFeedPrefs({ ...DEFAULT_PREFS, preferredSports: ["Basketball"] } as Prefs);
    await mount();
    await withStorageRefusingOnce(() => answer(reads[0], null));

    expect(upserts).toHaveLength(1);
    expect(upserts[0]!.user_id).toBe("A");
    expect(written(upserts[0]!).preferredSports).toEqual(["Basketball"]);
    expect(local()).toEqual(written(upserts[0]!));
    await advance(5_000);
    expect(upserts).toHaveLength(1);

    change({ sortBy: "soonest" });
    await advance(FEED_PREFS_SAVE_DEBOUNCE_MS);
    expect(upserts).toHaveLength(2);
    expect(upserts[1]!.user_id).toBe("A");
    expect(written(upserts[1]!).sortBy).toBe("soonest");
  });

  it("still applies a saved row and saves later changes", async () => {
    await mount();
    await withStorageRefusingOnce(() => answer(reads[0], A_ROW));

    expect(local()).toEqual(A_PREFS);
    // This page's copy is A's; the stored copy, which the refused write did not replace, is still the copy A's read was
    // sent with, claimed for A then.
    expect(getFeedPrefsOwner()).toBe("A");
    expect(storedCopy()).toEqual({ ...DEFAULT_PREFS, syncedFor: "A" });
    await advance(5_000);
    expect(upserts).toEqual([]);

    change({ sortBy: "nearest" });
    await advance(FEED_PREFS_SAVE_DEBOUNCE_MS);
    expect(upserts).toHaveLength(1);
    expect(upserts[0]!.user_id).toBe("A");
    expect(written(upserts[0]!).sortBy).toBe("nearest");
  });

  it("never stores the previous account's copy as the next account's when the next account's copy is not stored", async () => {
    const { rerender } = await aSyncsThenSignsOut();
    signIn("B");
    rerender();
    await advance(0);
    await withStorageRefusingOnce(() => answer(reads[1], null));

    expect(upserts.map((u) => u.user_id)).toEqual(["B"]);
    expect(local()).toEqual(normalizeFeedPrefs(DEFAULT_PREFS));
    expect(getFeedPrefsOwner()).toBe("B");
    // The stored copy is still the previous account's, which B's claim marked, when B's read was sent, as a copy whose
    // owner cannot be read: neither account adopts it.
    expect(storedCopy()).toEqual({ ...A_PREFS, syncedFor: "unknown" });
  });

  it("keeps the change in memory for this page and shows it to every reader", async () => {
    const reader = renderHook(() => useFeedPrefs());
    await withStorageRefusingOnce(() => change({ sortBy: "soonest" }));
    expect(reader.result.current.sortBy).toBe("soonest");
    expect(local().sortBy).toBe("soonest");
  });

  it("gives the next account none of the previous account's copy after its answer write was refused", async () => {
    const hook = await mount();
    await withStorageRefusingOnce(() => answer(reads[0], A_ROW));
    // A's later change is stored, with A's copy, as A's.
    change({ sortBy: "nearest" });
    await advance(FEED_PREFS_SAVE_DEBOUNCE_MS);
    expect(storedCopy()).toEqual({ ...A_PREFS, sortBy: "nearest", syncedFor: "A" });
    await switchAccount(hook, "B");
    await answer(reads[1], null);
    expect(upserts.map((u) => u.user_id)).toEqual(["A", "B"]);
    expectDefaultsOnly(upserts[1]);
  });

  it("gives the next account on this page none of the previous account's copy when every write is refused", async () => {
    const hook = await mount();
    const refuse = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("Storage is full", "QuotaExceededError");
    });
    try {
      await answer(reads[0], A_ROW);
      expect(local()).toEqual(A_PREFS);
      await switchAccount(hook, "B");
      await answer(reads[1], null);
    } finally {
      refuse.mockRestore();
    }
    expect(upserts.map((u) => u.user_id)).toEqual(["B"]);
    expectDefaultsOnly(upserts[0]);
    expect(local()).toEqual(written(upserts[0]!));
  });

  it("keeps the owner with the stored copy when only the copy's own key can be written, over a page load", async () => {
    const setItem = Storage.prototype.setItem;
    const refuse = vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (
      this: Storage,
      key: string,
      value: string,
    ) {
      if (key !== PREFS_KEY) throw new DOMException("Storage is full", "QuotaExceededError");
      setItem.call(this, key, value);
    });
    try {
      await mount();
      await answer(reads[0], A_ROW);
      change({ sortBy: "nearest" });
      await advance(FEED_PREFS_SAVE_DEBOUNCE_MS);
      signIn("B");
      await loadPageAgain();
      await answer(reads[1], null);
    } finally {
      refuse.mockRestore();
    }
    expect(upserts.map((u) => u.user_id)).toEqual(["A", "B"]);
    expectDefaultsOnly(upserts[1]);
  });

  it("gives a third account none of the copy of an account whose answer write was refused", async () => {
    const hook = await aSyncsThenSignsOut();
    signIn("B");
    hook.rerender();
    await advance(0);
    const mine = { ...WEEKEND_VIEW, id: "b1", name: "Mine" };
    await withStorageRefusingOnce(() => answer(reads[1], { ...B_ROW!, saved_views: [mine] }));
    change({ sortBy: "soonest" });
    await advance(FEED_PREFS_SAVE_DEBOUNCE_MS);
    await switchAccount(hook, "C");
    await answer(reads[2], null);
    expect(upserts.map((u) => u.user_id)).toEqual(["B", "C"]);
    expect(upserts[0]!.saved_views).toEqual([mine]);
    expectDefaultsOnly(upserts[1]);
  });

  it("still records the answer and saves a later change when the copy and its owner are never stored", async () => {
    await mount();
    const refuse = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("Storage is full", "QuotaExceededError");
    });
    try {
      await answer(reads[0], A_ROW);
      change({ sortBy: "nearest" });
      await advance(FEED_PREFS_SAVE_DEBOUNCE_MS);
    } finally {
      refuse.mockRestore();
    }
    expect(upserts.map((u) => [u.user_id, written(u).sortBy])).toEqual([["A", "nearest"]]);
    // This page holds A's copy as A's; the stored copy is still the one A's read was sent with, claimed for A then.
    expect(getFeedPrefsOwner()).toBe("A");
    expect(storedCopy()).toEqual({ ...DEFAULT_PREFS, syncedFor: "A" });
  });

  it("counts a stored copy whose owner cannot be read as another account's, shows it, and saves one row", async () => {
    // Stored by an earlier build, which kept the owner under its own key.
    window.localStorage.setItem(PREFS_KEY, JSON.stringify(A_PREFS));
    const getItem = Storage.prototype.getItem;
    const refuse = vi.spyOn(Storage.prototype, "getItem").mockImplementation(function (
      this: Storage,
      key: string,
    ) {
      if (key === LEGACY_OWNER_KEY)
        throw new DOMException("Storage is unavailable", "SecurityError");
      return getItem.call(this, key);
    });
    try {
      const store = await loadPageAgain();
      expect(normalizeFeedPrefs(store.getFeedPrefsSnapshot())).toEqual(A_PREFS);
      await answer(reads[0], null);
      await advance(5_000);
    } finally {
      refuse.mockRestore();
    }
    expect(upserts.map((u) => u.user_id)).toEqual(["A"]);
    expectDefaultsOnly(upserts[0]);
  });

  it("raises no error when a save throws, and still saves a later change", async () => {
    await mount();
    await answer(reads[0], A_ROW);
    throwOnNextUpsert = true;
    change({ sortBy: "nearest" });
    await advance(FEED_PREFS_SAVE_DEBOUNCE_MS);
    expect(upserts).toEqual([]);
    change({ maxDistanceMi: 5 });
    await advance(FEED_PREFS_SAVE_DEBOUNCE_MS);
    expect(upserts.map((u) => [written(u).sortBy, written(u).maxDistanceMi])).toEqual([
      ["nearest", 5],
    ]);
  });
});

/** A's preferences as its row gives them. */
const A_PREFS = normalizeFeedPrefs({ ...A_ROW!.prefs, savedViews: [WEEKEND_VIEW] });

/** A's saved view as the next account renames it on this device. */
const RENAMED_WEEKEND_VIEW = { ...WEEKEND_VIEW, name: "Renamed" } as Prefs["savedViews"][number];

/** A signs in and its first read answers with A's row; then A signs out, and this device keeps A's copy. */
async function aSyncsThenSignsOut() {
  const hook = await mount();
  await answer(reads[0], A_ROW);
  authState = { user: null, session: null, loading: false };
  clientUserId = null;
  hook.rerender();
  await advance(0);
  expect(local()).toEqual(A_PREFS);
  return hook;
}

/** The signed-in account signs out, then `id` signs in, on the same page. */
async function switchAccount(hook: { rerender: () => void }, id: string) {
  authState = { user: null, session: null, loading: false };
  clientUserId = null;
  hook.rerender();
  await advance(0);
  signIn(id);
  hook.rerender();
  await advance(0);
}

/** A page load: this page closes, and a new one loads the stored copy and its owner again, and mounts the sync. */
async function loadPageAgain({ mountSync = true } = {}) {
  cleanup();
  vi.resetModules();
  const store = await import("@/lib/user-prefs-store");
  const sync = await import("@/hooks/use-feed-prefs-sync");
  if (mountSync) {
    renderHook(() => sync.useFeedPrefsSync());
    await advance(0);
  }
  return store;
}

/** A first row with none of A's views or filters: the defaults. */
function expectDefaultsOnly(row: Record<string, unknown> | undefined) {
  expect(row!.saved_views).toEqual([]);
  expect(written(row!)).toEqual(normalizeFeedPrefs(DEFAULT_PREFS));
}

describe("useFeedPrefsSync: an account with no saved row on a device another account used", () => {
  it("starts the next account from the defaults, without the previous account's saved views", async () => {
    const { rerender } = await aSyncsThenSignsOut();
    signIn("B");
    rerender();
    await advance(0);
    expect(reads.map((r) => r.userId)).toEqual(["A", "B"]);
    await answer(reads[1], null);

    expect(upserts.map((u) => u.user_id)).toEqual(["B"]);
    expect(upserts[0]!.saved_views).toEqual([]);
    expect(written(upserts[0]!)).toEqual(normalizeFeedPrefs(DEFAULT_PREFS));
    expect(local()).toEqual(normalizeFeedPrefs(DEFAULT_PREFS));
    await advance(5_000);
    expect(upserts).toHaveLength(1);

    // Later changes are B's own and are saved for B.
    change({ sortBy: "soonest" });
    await advance(FEED_PREFS_SAVE_DEBOUNCE_MS);
    expect(upserts.map((u) => u.user_id)).toEqual(["B", "B"]);
    expect(upserts[1]!.saved_views).toEqual([]);
  });

  it("keeps what was set during the next account's read, and only that", async () => {
    const { rerender } = await aSyncsThenSignsOut();
    signIn("B");
    rerender();
    await advance(0);
    // While B's read is out: B's profile sports are applied and B saves a view, appended to the list on screen.
    const mine = {
      id: "mine",
      name: "Mine",
      filters: { ...DEFAULT_FILTERS, preferredSports: ["Volleyball"] as Prefs["preferredSports"] },
      createdAt: "2026-12-17T00:00:00.000Z",
    };
    change({
      preferredSports: ["Basketball"] as Prefs["preferredSports"],
      savedViews: [...local().savedViews, mine],
      activeViewId: "mine",
    });
    await answer(reads[1], null);

    expect(upserts.map((u) => u.user_id)).toEqual(["B"]);
    expect(upserts[0]!.saved_views).toEqual([mine]);
    expect(written(upserts[0]!)).toEqual({
      ...normalizeFeedPrefs(DEFAULT_PREFS),
      preferredSports: ["Basketball"],
      savedViews: [mine],
      activeViewId: "mine",
    });
    expect(local()).toEqual(written(upserts[0]!));
  });

  it("still adopts a local copy that was never synced, saved views included, on the first sign-in", async () => {
    setFeedPrefs({
      ...DEFAULT_PREFS,
      preferredSports: ["Basketball"],
      savedViews: [WEEKEND_VIEW],
    } as Prefs);
    await mount();
    await answer(reads[0], null);
    expect(upserts).toHaveLength(1);
    expect(upserts[0]!.user_id).toBe("A");
    expect(upserts[0]!.saved_views).toEqual([WEEKEND_VIEW]);
    expect(written(upserts[0]!).preferredSports).toEqual(["Basketball"]);
    expect(local()).toEqual(written(upserts[0]!));
  });

  it("counts a copy adopted as an account's first row as that account's", async () => {
    setFeedPrefs({ ...DEFAULT_PREFS, savedViews: [WEEKEND_VIEW] } as Prefs);
    const { rerender } = await mount();
    await answer(reads[0], null);
    expect(upserts[0]!.saved_views).toEqual([WEEKEND_VIEW]);
    authState = { user: null, session: null, loading: false };
    clientUserId = null;
    rerender();
    await advance(0);
    signIn("B");
    rerender();
    await advance(0);
    await answer(reads[1], null);
    expect(upserts.map((u) => u.user_id)).toEqual(["A", "B"]);
    expect(upserts[1]!.saved_views).toEqual([]);
  });

  it("adopts the local copy for the account it was last synced for", async () => {
    const first = await mount();
    await answer(reads[0], A_ROW);
    first.unmount();
    // A later page load for the same account, whose read now finds no row.
    await mount();
    await answer(reads[1], null);
    expect(upserts).toHaveLength(1);
    expect(upserts[0]!.user_id).toBe("A");
    expect(written(upserts[0]!)).toEqual(A_PREFS);
  });

  it("loads a stored copy's owner with it: the copy is adopted only when never synced or this account's", async () => {
    const cases: { owner?: unknown; earlierKey?: string; adopted: boolean }[] = [
      { owner: "A", adopted: true },
      { owner: "B", adopted: false },
      { owner: null, adopted: true },
      // Not an account id: counts as another account's.
      { owner: 42, adopted: false },
      { owner: "", adopted: false },
      // Stored without the owner field: by an earlier build, with the owner under its own key, or before owners were
      // recorded, which counts as never synced, as does an empty owner under that key.
      { earlierKey: "B", adopted: false },
      { earlierKey: "A", adopted: true },
      { earlierKey: "", adopted: true },
      { adopted: true },
      // Stored with both: the owner field decides, whatever the earlier key says.
      { owner: "B", earlierKey: "A", adopted: false },
      { owner: "A", earlierKey: "B", adopted: true },
    ];
    const results: boolean[] = [];
    for (const { owner, earlierKey } of cases) {
      window.localStorage.clear();
      upserts.length = 0;
      reads.length = 0;
      const copy = { ...DEFAULT_PREFS, savedViews: [WEEKEND_VIEW] };
      window.localStorage.setItem(
        PREFS_KEY,
        JSON.stringify(owner === undefined ? copy : { ...copy, syncedFor: owner }),
      );
      if (earlierKey !== undefined) window.localStorage.setItem(LEGACY_OWNER_KEY, earlierKey);
      await loadPageAgain();
      await answer(reads[0], null);
      expect(upserts.map((u) => u.user_id)).toEqual(["A"]);
      results.push((upserts[0]!.saved_views as unknown[]).length > 0);
    }
    expect(results).toEqual(cases.map((c) => c.adopted));
  });

  it("keeps the stored copy's owner for a change made before the page read the stored copy", async () => {
    window.localStorage.setItem(PREFS_KEY, JSON.stringify({ ...A_PREFS, syncedFor: "A" }));
    const store = await loadPageAgain({ mountSync: false });
    store.setFeedPrefs({ ...A_PREFS, sortBy: "nearest" });
    expect(store.getFeedPrefsOwner()).toBe("A");
    expect(storedCopy()).toEqual({ ...A_PREFS, sortBy: "nearest", syncedFor: "A" });
  });

  it("gives the next account none of the copy this page holds when another tab stored that account's copy", async () => {
    const { rerender } = await aSyncsThenSignsOut();
    // Another tab signed B in first, and its read stored B's defaults as B's (an earlier build also marked them under
    // its own key). This page still holds A's copy when it catches up with B's sign-in.
    window.localStorage.setItem(PREFS_KEY, JSON.stringify({ ...DEFAULT_PREFS, syncedFor: "B" }));
    window.localStorage.setItem(LEGACY_OWNER_KEY, "B");
    signIn("B");
    rerender();
    await advance(0);
    expect(local()).toEqual(A_PREFS);
    await answer(reads[1], null);
    expect(upserts.map((u) => u.user_id)).toEqual(["B"]);
    expectDefaultsOnly(upserts[0]);
    expect(local()).toEqual(written(upserts[0]!));
    expect(storedCopy()).toEqual({ ...written(upserts[0]!), syncedFor: "B" });
  });

  it("does not save a view of the previous account's that the next account edited during its read", async () => {
    const { rerender } = await aSyncsThenSignsOut();
    signIn("B");
    rerender();
    await advance(0);
    change({ savedViews: [RENAMED_WEEKEND_VIEW] });
    await answer(reads[1], null);

    expect(upserts.map((u) => u.user_id)).toEqual(["B"]);
    expect(upserts[0]!.saved_views).toEqual([]);
    expect(written(upserts[0]!)).toEqual(normalizeFeedPrefs(DEFAULT_PREFS));
    expect(local()).toEqual(written(upserts[0]!));
  });

  it("does not save a previous account's view applied during the read as the active view", async () => {
    const { rerender } = await aSyncsThenSignsOut();
    signIn("B");
    rerender();
    await advance(0);
    // Applying the view sets its filters and marks it active.
    change({
      ...DEFAULT_FILTERS,
      preferredSports: ["Soccer"] as Prefs["preferredSports"],
      sortBy: "soonest",
      activeViewId: WEEKEND_VIEW.id,
    });
    // B also picks a filter of its own.
    change({ mineFilter: "joined" });
    await answer(reads[1], null);

    expect(upserts.map((u) => u.user_id)).toEqual(["B"]);
    expect(written(upserts[0]!)).toEqual({
      ...normalizeFeedPrefs(DEFAULT_PREFS),
      mineFilter: "joined",
    });
    expect(upserts[0]!.saved_views).toEqual([]);
    expect(local()).toEqual(written(upserts[0]!));
  });
});

describe("useFeedPrefsSync: an account with a saved row on a device another account used", () => {
  const MINE_VIEW = {
    id: "b1",
    name: "Mine",
    filters: { ...DEFAULT_FILTERS, preferredSports: ["Tennis"] as Prefs["preferredSports"] },
    createdAt: "2026-12-02T10:00:00.000Z",
  };
  const B_ROW_WITH_VIEW: SavedRow = { ...B_ROW!, saved_views: [MINE_VIEW] };

  it("takes none of the previous account's views edited or applied during its read, and keeps its own", async () => {
    const { rerender } = await aSyncsThenSignsOut();
    signIn("B");
    rerender();
    await advance(0);
    // While B's read is out: B renames the previous account's view, applies it, and picks a filter of its own.
    change({ savedViews: [RENAMED_WEEKEND_VIEW] });
    change({ maxDistanceMi: null, activeViewId: WEEKEND_VIEW.id });
    change({ mineFilter: "joined" });
    await answer(reads[1], B_ROW_WITH_VIEW);

    const expected = {
      ...normalizeFeedPrefs({ ...B_ROW_WITH_VIEW!.prefs, savedViews: [MINE_VIEW] }),
      mineFilter: "joined",
    };
    expect(local()).toEqual(expected);
    await advance(FEED_PREFS_SAVE_DEBOUNCE_MS);
    expect(upserts.map((u) => u.user_id)).toEqual(["B"]);
    expect(upserts[0]!.saved_views).toEqual([MINE_VIEW]);
    expect(written(upserts[0]!)).toEqual(expected);
  });

  it("keeps the account's own views when the local copy is marked as another account's", async () => {
    // The copy holds views the account's own list has too.
    setFeedPrefsFor("B", A_PREFS);
    await mount();
    await answer(reads[0], A_ROW);
    expect(local()).toEqual(A_PREFS);
    await advance(5_000);
    expect(upserts).toEqual([]);
  });

  it("makes the copy the account's own: an account with no row on this device later takes none of it", async () => {
    // A's first read found no row and saving A's first row failed, so A still has none.
    throwOnNextUpsert = true;
    const hook = await mount();
    await answer(reads[0], null);
    expect(upserts).toEqual([]);
    await switchAccount(hook, "B");
    await answer(reads[1], B_ROW_WITH_VIEW);
    expect(getFeedPrefsOwner()).toBe("B");
    await switchAccount(hook, "A");
    await answer(reads[2], null);
    expect(upserts.map((u) => u.user_id)).toEqual(["A"]);
    expectDefaultsOnly(upserts[0]);
  });
});

/** A's saved view, made on this device before any read of A's answered. */
const A_UNSYNCED_VIEW = { ...WEEKEND_VIEW, id: "a-unsynced", name: "A only" };
/** What A sets in a copy never synced: sports, a distance, a saved view made active. */
const A_UNSYNCED_CHANGE = {
  preferredSports: ["Soccer"],
  maxDistanceMi: 7,
  savedViews: [A_UNSYNCED_VIEW],
  activeViewId: A_UNSYNCED_VIEW.id,
} as Partial<Prefs>;

/**
 * A change made as onboarding and profile edit make one, at the end of a save for `userId`, without the feed's sync:
 * claimed and written only while the browser client holds that account. Returns whether it was written.
 */
async function saveOutsideFeed(userId: string, patch: Partial<Prefs>) {
  let wrote = false;
  await act(async () => {
    wrote = await setFeedPrefsWhileClientHolds(
      userId,
      (current) => ({ ...current, ...patch }) as Prefs,
    );
  });
  return wrote;
}
/** The same, for the account the browser client holds, so it is written. */
const changeOutsideFeed = async (userId: string, patch: Partial<Prefs>) =>
  expect(await saveOutsideFeed(userId, patch)).toBe(true);

describe("useFeedPrefsSync: a copy never synced that an account changed before any of its reads answered", () => {
  it("gives the next account on this page none of it when the account's first read never answered", async () => {
    const hook = await mount();
    // A's read never answers. Meanwhile A's profile sports are applied, and A picks a distance and saves a view.
    change(A_UNSYNCED_CHANGE);
    await switchAccount(hook, "B");
    await answer(
      reads.find((r) => r.userId === "B"),
      null,
    );
    expect(upserts.map((u) => u.user_id)).toEqual(["B"]);
    expectDefaultsOnly(upserts[0]);
  });

  it("gives the next account none of it over a page load, and the same account still adopts it", async () => {
    for (const [next, adopted] of [
      ["B", false],
      ["A", true],
    ] as const) {
      window.localStorage.clear();
      upserts.length = 0;
      reads.length = 0;
      signIn("A");
      const store = await loadPageAgain();
      // A's read never answers on this page.
      act(() => {
        store.setFeedPrefs({ ...store.getFeedPrefsSnapshot(), ...A_UNSYNCED_CHANGE } as Prefs);
      });
      signIn(next);
      await loadPageAgain();
      await answer(reads[1], null);
      expect(upserts.map((u) => u.user_id)).toEqual([next]);
      if (adopted) expect(written(upserts[0]!).savedViews).toEqual([A_UNSYNCED_VIEW]);
      else expectDefaultsOnly(upserts[0]);
    }
  });

  it("gives the next account none of what a screen without the sync set, on this page or after a page load", async () => {
    for (const pageLoad of [false, true]) {
      cleanup();
      window.localStorage.clear();
      upserts.length = 0;
      reads.length = 0;
      setFeedPrefsFor(null, DEFAULT_PREFS);
      signIn("A");
      // A, signed in on onboarding or profile edit, sets A's sports and radius, and the copy has A's view.
      await changeOutsideFeed("A", A_UNSYNCED_CHANGE);
      expect(storedCopy().syncedFor).toBe("A");
      // A signs out without opening the feed; B signs in and opens it.
      signIn("B");
      if (pageLoad) await loadPageAgain();
      else await mount();
      await answer(reads[0], null);
      expect(upserts.map((u) => u.user_id)).toEqual(["B"]);
      expectDefaultsOnly(upserts[0]);
    }
  });

  it("marks another account's copy as one whose owner cannot be read when a screen without the sync writes it", async () => {
    const hook = await aSyncsThenSignsOut();
    hook.unmount();
    // B, signed in on onboarding, sets B's sports and radius in the copy, which is A's: B's claim never makes it B's,
    // and it is no longer A's either.
    signIn("B");
    await changeOutsideFeed("B", { preferredSports: ["Tennis"], maxDistanceMi: 5 });
    expect(getFeedPrefsOwner()).toBe("unknown");
    expect(storedCopy().syncedFor).toBe("unknown");
    await mount();
    await answer(reads[1], null);
    expect(upserts.map((u) => u.user_id)).toEqual(["B"]);
    expectDefaultsOnly(upserts[0]);
  });

  it("marks another account's copy as one whose owner cannot be read when the next account's read is sent", async () => {
    const hook = await aSyncsThenSignsOut();
    signIn("B");
    hook.rerender();
    await advance(0);
    // B's claim never makes A's copy B's, and the copy is no longer A's either; its content is unchanged.
    expect(getFeedPrefsOwner()).toBe("unknown");
    expect(storedCopy()).toEqual({ ...A_PREFS, syncedFor: "unknown" });
    // B's read never answers on this page; B's read on the next page finds no row.
    await loadPageAgain();
    await answer(reads[2], null);
    expect(upserts.map((u) => u.user_id)).toEqual(["B"]);
    expectDefaultsOnly(upserts[0]);
  });

  it("still adopts a copy made while signed out for the first account that reads for it", async () => {
    authState = { user: null, session: null, loading: false };
    clientUserId = null;
    const hook = await mount();
    change(A_UNSYNCED_CHANGE);
    expect(getFeedPrefsOwner()).toBeNull();
    signIn("A");
    hook.rerender();
    await advance(0);
    // A's read claims the copy when it is sent, and A's no-row answer adopts it.
    expect(getFeedPrefsOwner()).toBe("A");
    await answer(reads[0], null);
    expect(upserts.map((u) => u.user_id)).toEqual(["A"]);
    expect(written(upserts[0]!)).toEqual(local());
    expect(written(upserts[0]!).savedViews).toEqual([A_UNSYNCED_VIEW]);
    expect(written(upserts[0]!).preferredSports).toEqual(["Soccer"]);
  });
});

/** A saved view of B's, made while B's read was out. */
const B_SECRET_VIEW = {
  ...WEEKEND_VIEW,
  id: "b-secret",
  name: "B secret",
} as Prefs["savedViews"][number];
/** What B sets in A's copy: sports, a distance, a saved view made active. */
const B_CHANGE = {
  preferredSports: ["Tennis"],
  maxDistanceMi: 3,
  savedViews: [B_SECRET_VIEW],
  activeViewId: B_SECRET_VIEW.id,
} as Partial<Prefs>;

/** A's first row with none of what B set (no Tennis, no "b-secret" view): the defaults only. */
function expectNoneOfB(row: Record<string, unknown> | undefined) {
  expect(written(row!).preferredSports).not.toContain("Tennis");
  expect((row!.saved_views as { id: string }[]).map((v) => v.id)).not.toContain(B_SECRET_VIEW.id);
  expectDefaultsOnly(row);
}

describe("useFeedPrefsSync: a copy that is neither the account's own nor never synced when it claims it", () => {
  it("gives an account with no row none of what the next account set in its copy while its read never answered", async () => {
    const hook = await mount();
    // A's read never answers: the copy is claimed for A, and A has no row.
    expect(getFeedPrefsOwner()).toBe("A");
    await switchAccount(hook, "B");
    // B's read never answers either. B sets sports, a distance and a saved view in the copy.
    change(B_CHANGE);
    await switchAccount(hook, "A");
    expect(reads.map((r) => r.userId)).toEqual(["A", "B", "A"]);
    await answer(reads[2], null);
    expect(upserts.map((u) => u.user_id)).toEqual(["A"]);
    expectNoneOfB(upserts[0]);
  });

  it("gives an account with no row none of what the next account set in its copy, over page loads", async () => {
    await mount();
    // A's read never answers on this page, where A sets sports, a distance and a view of its own.
    change(A_UNSYNCED_CHANGE);
    signIn("B");
    const storeB = await loadPageAgain();
    // B's read never answers on the next page either, where B sets its own.
    act(() => {
      storeB.setFeedPrefs({ ...storeB.getFeedPrefsSnapshot(), ...B_CHANGE } as Prefs);
    });
    signIn("A");
    await loadPageAgain();
    expect(reads.map((r) => r.userId)).toEqual(["A", "B", "A"]);
    await answer(reads[2], null);
    // Fail closed: A's own settings, made in the copy B later read for, go with B's.
    expect(upserts.map((u) => u.user_id)).toEqual(["A"]);
    expectNoneOfB(upserts[0]);
  });

  it("gives an account with no row none of the sports and radius the next account set on onboarding or profile edit", async () => {
    // A's first read finds no row and saving A's first row fails: A still has no row, and the copy is A's.
    throwOnNextUpsert = true;
    const hook = await mount();
    await answer(reads[0], null);
    expect(upserts).toEqual([]);
    expect(getFeedPrefsOwner()).toBe("A");
    hook.unmount();
    // B, signed in on onboarding or profile edit, sets B's sports and radius in the copy.
    signIn("B");
    await changeOutsideFeed("B", {
      preferredSports: ["Tennis"],
      maxDistanceMi: 3,
    } as Partial<Prefs>);
    signIn("A");
    await mount();
    await answer(reads[1], null);
    expect(upserts.map((u) => u.user_id)).toEqual(["A"]);
    expectNoneOfB(upserts[0]);
  });

  it("leaves a copy whose owner cannot be read as it is when the account's read is sent, and never adopts it", async () => {
    window.localStorage.setItem(PREFS_KEY, JSON.stringify({ ...A_PREFS, syncedFor: 42 }));
    const store = await loadPageAgain();
    // A's read never answers on this page. The claim does not make the copy A's.
    expect(reads.map((r) => r.userId)).toEqual(["A"]);
    expect(store.getFeedPrefsOwner()).toBe("unknown");
    expect(storedCopy().syncedFor).toBe(42);
    // A's read on the next page finds no row.
    await loadPageAgain();
    await answer(reads[1], null);
    expect(upserts.map((u) => u.user_id)).toEqual(["A"]);
    expectDefaultsOnly(upserts[0]);
  });
});

/** What account A's onboarding or profile-edit save writes into the copy: sports and a distance. */
const A_SCREEN_CHANGE = { preferredSports: ["Pickleball"], maxDistanceMi: 3 } as Partial<Prefs>;

/** A row or a copy with none of A_SCREEN_CHANGE in it. */
function expectNoneOfAsScreen(prefs: Prefs) {
  expect(prefs.preferredSports).not.toContain("Pickleball");
  expect(prefs.maxDistanceMi).not.toBe(3);
}

/** A copy with two saved views, one of them active, and every filter and section away from the defaults. */
const FULL_COPY = normalizeFeedPrefs({
  ...DEFAULT_PREFS,
  preferredSports: ["Soccer"],
  maxDistanceMi: 10,
  distanceUnit: "km",
  sortBy: "soonest",
  moneyFilter: "paid",
  mineFilter: "hosting",
  sections: { showUrgent: false, showForYou: true },
  savedViews: [WEEKEND_VIEW, { ...WEEKEND_VIEW, id: "v2", name: "Weeknights" }],
  activeViewId: "v2",
});
/** Account C's copy: Golf, 40 mi, km, paid games only, games C hosts, the urgent section hidden, C's view applied. */
const C_COPY = normalizeFeedPrefs({
  ...DEFAULT_PREFS,
  preferredSports: ["Golf"],
  maxDistanceMi: 40,
  distanceUnit: "km",
  moneyFilter: "paid",
  mineFilter: "hosting",
  sections: { showUrgent: false, showForYou: true },
  savedViews: [{ ...WEEKEND_VIEW, id: "c-view", name: "C only" }],
  activeViewId: "c-view",
});

describe("onboarding and profile edit: the copy is claimed and written only while the client holds the save's account", () => {
  it("claims and writes the copy when the client still holds the account, and that account's no-row read keeps it", async () => {
    expect(await saveOutsideFeed("A", A_SCREEN_CHANGE)).toBe(true);
    expect(getFeedPrefsOwner()).toBe("A");
    expect(storedCopy()).toEqual({ ...DEFAULT_PREFS, ...A_SCREEN_CHANGE, syncedFor: "A" });
    await mount();
    await answer(reads[0], null);
    expect(upserts.map((u) => u.user_id)).toEqual(["A"]);
    expect(written(upserts[0]!).preferredSports).toEqual(["Pickleball"]);
    expect(written(upserts[0]!).maxDistanceMi).toBe(3);
  });

  it("writes nothing, and leaves the owner as it was, when the client holds another account or none", async () => {
    for (const holder of ["B", null]) {
      for (const owner of [null, "A", "C"]) {
        window.localStorage.clear();
        setFeedPrefsFor(owner, A_PREFS);
        clientUserId = holder;
        const stored = storedCopy();
        expect(await saveOutsideFeed("A", A_SCREEN_CHANGE), `${holder} ${owner}`).toBe(false);
        expect(getFeedPrefsOwner(), `${holder} ${owner}`).toBe(owner);
        expect(storedCopy(), `${holder} ${owner}`).toEqual(stored);
        expect(local(), `${holder} ${owner}`).toEqual(A_PREFS);
      }
    }
  });

  it("writes nothing when the check of the account the client holds fails", async () => {
    const check = vi.spyOn(supabase.auth, "getSession").mockRejectedValueOnce(new Error("offline"));
    try {
      expect(await saveOutsideFeed("A", A_SCREEN_CHANGE)).toBe(false);
      expect(check).toHaveBeenCalled();
    } finally {
      check.mockRestore();
    }
    expect(getFeedPrefsOwner()).toBeNull();
    expect(storedCopy()).toEqual({ ...DEFAULT_PREFS, syncedFor: null });
    expect(local()).toEqual(normalizeFeedPrefs(DEFAULT_PREFS));
  });

  it("gives the next account's no-row first read none of a save that resumes during it, on a copy never synced", async () => {
    // A signed out while its save was out; B signed in and opened the feed, so B's read is out and the copy is B's.
    signIn("B");
    await mount();
    expect(getFeedPrefsOwner()).toBe("B");
    // A's save resumes now.
    expect(await saveOutsideFeed("A", A_SCREEN_CHANGE)).toBe(false);
    expect(getFeedPrefsOwner()).toBe("B");
    await answer(reads[0], null);
    expect(upserts.map((u) => u.user_id)).toEqual(["B"]);
    expectNoneOfAsScreen(written(upserts[0]!));
    expectDefaultsOnly(upserts[0]);
  });

  it("gives the next account's no-row first read none of a save that resumes during it, on a third account's copy", async () => {
    setFeedPrefsFor("C", A_PREFS);
    signIn("B");
    await mount();
    expect(getFeedPrefsOwner()).toBe("unknown");
    expect(await saveOutsideFeed("A", A_SCREEN_CHANGE)).toBe(false);
    await answer(reads[0], null);
    expect(upserts.map((u) => u.user_id)).toEqual(["B"]);
    expectNoneOfAsScreen(written(upserts[0]!));
    expectDefaultsOnly(upserts[0]);
  });

  it("puts none of a save that resumes during the next account's first read into that account's row", async () => {
    signIn("B");
    await mount();
    expect(await saveOutsideFeed("A", A_SCREEN_CHANGE)).toBe(false);
    await answer(reads[0], B_ROW);
    await advance(FEED_PREFS_SAVE_DEBOUNCE_MS);
    for (const u of upserts) expectNoneOfAsScreen(written(u));
    expectNoneOfAsScreen(local());
    expect(local().preferredSports).toEqual(["Tennis"]);
  });

  it("keeps the copy's saved views, active view and filters, and changes only what the save sets", async () => {
    for (const owner of [null, "A"]) {
      window.localStorage.clear();
      setFeedPrefsFor(owner, FULL_COPY);
      expect(await saveOutsideFeed("A", A_SCREEN_CHANGE), String(owner)).toBe(true);
      expect(local(), String(owner)).toEqual({ ...FULL_COPY, ...A_SCREEN_CHANGE });
      expect(storedCopy(), String(owner)).toEqual({
        ...FULL_COPY,
        ...A_SCREEN_CHANGE,
        syncedFor: "A",
      });
    }
  });

  it("builds on the copy as it is when written: the account's own views stay, and no earlier copy's view is saved", async () => {
    // The copy was C's, with C's view applied, when the screen opened; A's feed read A's row before the save wrote.
    setFeedPrefsFor("C", C_COPY);
    await mount();
    await answer(reads[0], A_ROW);
    expect(await saveOutsideFeed("A", A_SCREEN_CHANGE)).toBe(true);
    await advance(FEED_PREFS_SAVE_DEBOUNCE_MS);
    expect(upserts.map((u) => u.user_id)).toEqual(["A"]);
    expect(written(upserts[0]!)).toEqual({ ...A_PREFS, ...A_SCREEN_CHANGE });
    expect(local()).toEqual({ ...A_PREFS, ...A_SCREEN_CHANGE });
  });

  it("builds on the copy as it is once the check answers, when the copy changes while the check is out", async () => {
    // The copy is C's when the step starts. While its check of the held account is out, A's feed read answers with
    // A's row, so the copy becomes A's, with A's view.
    setFeedPrefsFor("C", C_COPY);
    const check = vi.spyOn(supabase.auth, "getSession").mockImplementationOnce(async () => {
      setFeedPrefsFor("A", A_PREFS);
      return { data: { session: sessionFor("A") }, error: null } as never;
    });
    try {
      expect(await saveOutsideFeed("A", A_SCREEN_CHANGE)).toBe(true);
      expect(check).toHaveBeenCalledTimes(1);
    } finally {
      check.mockRestore();
    }
    expect(getFeedPrefsOwner()).toBe("A");
    expect(storedCopy()).toEqual({ ...A_PREFS, ...A_SCREEN_CHANGE, syncedFor: "A" });
  });

  it("claims and writes nothing, and does not throw, when the new copy cannot be worked out or stored", async () => {
    const cycle: Record<string, unknown> = {};
    cycle.self = cycle;
    const changes: Record<string, (current: Prefs) => Prefs> = {
      // A stored copy whose sports are not a list: a change that adds to them throws on it.
      "sports not a list": (current) => ({
        ...current,
        preferredSports: Array.from(new Set(["Pickleball", ...current.preferredSports])),
      }),
      // Values JSON cannot write.
      "a BigInt": (current) => ({ ...current, maxDistanceMi: BigInt(3) }) as unknown as Prefs,
      "a cycle": (current) => ({ ...current, sections: cycle }) as unknown as Prefs,
    };
    const copy = { ...DEFAULT_PREFS, preferredSports: null } as unknown as Prefs;
    for (const owner of [null, "C"]) {
      for (const [name, next] of Object.entries(changes)) {
        window.localStorage.clear();
        setFeedPrefsFor(owner, copy);
        const stored = storedCopy();
        let wrote: boolean | undefined;
        await act(async () => {
          wrote = await setFeedPrefsWhileClientHolds("A", next);
        });
        expect(wrote, `${owner} ${name}`).toBe(false);
        expect(getFeedPrefsOwner(), `${owner} ${name}`).toBe(owner);
        expect(storedCopy(), `${owner} ${name}`).toEqual(stored);
        expect(getFeedPrefsSnapshot(), `${owner} ${name}`).toEqual(copy);
      }
    }
  });
});

describe("useFeedPrefsSync: sports and sections set during the account's own read, on another account's copy", () => {
  /** Onboarding's change for a save of Soccer within 5 mi: Soccer added to the copy's sports. */
  const onboarding = (current: Prefs) =>
    ({
      ...current,
      preferredSports: Array.from(new Set(["Soccer", ...current.preferredSports])),
      maxDistanceMi: 5,
    }) as Prefs;
  /** Profile edit's change: the sports on the screen, filled from C's copy (Golf) when it opened, plus Tennis. */
  const profileEdit = (current: Prefs) =>
    ({ ...current, preferredSports: ["Golf", "Tennis"], maxDistanceMi: 12 }) as Prefs;
  /** A screen's save for A, written while A's read is out. */
  const onScreen = (next: (current: Prefs) => Prefs) => async () => {
    let wrote = false;
    await act(async () => {
      wrote = await setFeedPrefsWhileClientHolds("A", next);
    });
    expect(wrote).toBe(true);
  };
  /** The feed's chip for a sport, tapped on the list on screen. */
  const chip = (sport: Prefs["preferredSports"][number]) => () => {
    const shown = local().preferredSports;
    change({
      preferredSports: shown.includes(sport) ? shown.filter((s) => s !== sport) : [...shown, sport],
    });
  };
  /** The copy is `copy`, as `owner`'s, when A's read is sent; `during` runs while it is out; then it answers `row`. */
  async function aReadsWith(
    owner: string | null,
    copy: Prefs,
    row: SavedRow,
    during: () => unknown,
  ) {
    cleanup();
    reads.length = 0;
    upserts.length = 0;
    window.localStorage.clear();
    setFeedPrefsFor(owner, copy);
    await mount();
    await during();
    await answer(reads[0], row);
    await advance(FEED_PREFS_SAVE_DEBOUNCE_MS);
    expect(upserts.map((u) => u.user_id)).toEqual(["A"]);
    expect(written(upserts[0]!)).toEqual(local());
    // Stored as it is read and saved.
    expect(storedCopy()).toEqual({ ...local(), syncedFor: "A" });
    return local();
  }
  const DEFAULTS = normalizeFeedPrefs(DEFAULT_PREFS);

  it("gives an account with no row the sports onboarding added, and none of the copy's", async () => {
    const first = await aReadsWith("C", C_COPY, null, onScreen(onboarding));
    expect(first).toEqual({ ...DEFAULTS, preferredSports: ["Soccer"], maxDistanceMi: 5 });
  });

  it("saves into the account's row the sports onboarding added, and none of the copy's", async () => {
    const saved = await aReadsWith("C", C_COPY, A_ROW, onScreen(onboarding));
    expect(saved).toEqual({ ...A_PREFS, preferredSports: ["Soccer"], maxDistanceMi: 5 });
  });

  it("gives an account with no row the sport picked on profile edit, and none of the copy's it was filled with", async () => {
    const first = await aReadsWith("C", C_COPY, null, onScreen(profileEdit));
    expect(first).toEqual({ ...DEFAULTS, preferredSports: ["Tennis"], maxDistanceMi: 12 });
  });

  it("adds a sport tapped on the feed to the account's own, and removes one untapped there", async () => {
    const added = await aReadsWith("C", C_COPY, A_ROW, chip("Tennis"));
    expect(added).toEqual({ ...A_PREFS, preferredSports: ["Soccer", "Tennis"] });
    const both = { ...C_COPY, preferredSports: ["Golf", "Soccer"] } as Prefs;
    const removed = await aReadsWith("C", both, A_ROW, chip("Soccer"));
    expect(removed).toEqual({ ...A_PREFS, preferredSports: [] });
  });

  it("takes a filter or a section toggle set during the read, and none of the copy's others", async () => {
    const aRow = (showUrgent: boolean, showForYou: boolean): SavedRow => ({
      ...A_ROW!,
      prefs: { ...A_ROW!.prefs, sections: { showUrgent, showForYou } },
    });
    // C's copy hides the urgent section, A's row the "for you" one. A shows the urgent one and picks games it joined.
    const shown = await aReadsWith("C", C_COPY, aRow(true, false), () =>
      change({ sections: { showUrgent: true, showForYou: true }, mineFilter: "joined" }),
    );
    const own = {
      ...A_PREFS,
      mineFilter: "joined",
      sections: { showUrgent: true, showForYou: false },
    };
    expect(shown).toEqual(own);
    // A hides the urgent section in a copy that shows both: one section stays shown.
    const copy = { ...C_COPY, sections: { showUrgent: true, showForYou: true } };
    const hidden = await aReadsWith("C", copy, aRow(true, false), () =>
      change({ sections: { showUrgent: false, showForYou: true } }),
    );
    expect(hidden).toEqual({ ...A_PREFS, sections: { showUrgent: false, showForYou: true } });
  });

  it("still takes the sports whole on a copy never synced or the account's own", async () => {
    const adopted = await aReadsWith(null, C_COPY, null, onScreen(onboarding));
    expect(adopted).toEqual({ ...C_COPY, preferredSports: ["Soccer", "Golf"], maxDistanceMi: 5 });
    const own = await aReadsWith("A", C_COPY, A_ROW, chip("Tennis"));
    expect(own).toEqual({ ...A_PREFS, preferredSports: ["Golf", "Tennis"] });
  });
});

describe("useFeedPrefsSync: a change still in its wait when the feed closes", () => {
  it("is saved at once for the account it was made for", async () => {
    const hook = await mount();
    await answer(reads[0], A_ROW);
    change({ sortBy: "nearest" });
    await advance(FEED_PREFS_SAVE_DEBOUNCE_MS - 100);
    expect(upserts).toEqual([]);
    hook.unmount();
    await advance(0);
    expect(upserts).toHaveLength(1);
    expect(upserts[0]!.user_id).toBe("A");
    expect(written(upserts[0]!).sortBy).toBe("nearest");
    expect(written(upserts[0]!).savedViews).toEqual([WEEKEND_VIEW]);
    await advance(5_000);
    expect(upserts).toHaveLength(1);
  });

  it("saves nothing more when the change was already saved", async () => {
    const hook = await mount();
    await answer(reads[0], A_ROW);
    change({ sortBy: "nearest" });
    await advance(FEED_PREFS_SAVE_DEBOUNCE_MS);
    expect(upserts).toHaveLength(1);
    hook.unmount();
    await advance(5_000);
    expect(upserts).toHaveLength(1);
  });

  it("saves nothing when the change was undone within the wait", async () => {
    const hook = await mount();
    await answer(reads[0], A_ROW);
    change({ sortBy: "nearest" });
    change({ sortBy: "soonest" });
    hook.unmount();
    await advance(5_000);
    expect(upserts).toEqual([]);
  });

  it("saves nothing when the account's first read has not answered", async () => {
    const hook = await mount();
    change({ sortBy: "soonest" });
    hook.unmount();
    await advance(5_000);
    expect(upserts).toEqual([]);
  });

  it("saves nothing when the browser client already holds another account", async () => {
    const hook = await mount();
    await answer(reads[0], A_ROW);
    change({ sortBy: "nearest" });
    // useAuth has not published the move yet.
    clientUserId = "B";
    hook.unmount();
    await advance(5_000);
    expect(upserts).toEqual([]);
  });

  it("saves nothing for the previous account after an account switch", async () => {
    const hook = await mount();
    await answer(reads[0], A_ROW);
    change({ sortBy: "nearest" });
    await advance(300);
    signIn("B");
    hook.rerender();
    await advance(0);
    hook.unmount();
    await advance(5_000);
    expect(upserts).toEqual([]);
  });

  it("saves nothing from before a sign-out when the same account signs in again and its read is out", async () => {
    const hook = await mount();
    await answer(reads[0], A_ROW);
    change({ sortBy: "nearest" });
    await advance(300);
    authState = { user: null, session: null, loading: false };
    clientUserId = null;
    hook.rerender();
    await advance(0);
    signIn("A");
    hook.rerender();
    await advance(0);
    expect(reads).toHaveLength(2);
    hook.unmount();
    await advance(5_000);
    expect(upserts).toEqual([]);
  });
});
