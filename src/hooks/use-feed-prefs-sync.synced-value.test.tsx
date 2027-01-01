// @vitest-environment jsdom
import { createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "@testing-library/react";
import type { FeedPrefs } from "@/lib/user-prefs-store";

/**
 * The copy's synced value (src/lib/user-prefs-store.ts): what the account's row held when the copy and the row last
 * matched. On the account's own copy, the first read (src/hooks/use-feed-prefs-sync.ts) keeps each field that differs
 * from it, or from the copy as it was when the read was sent, so a change made on an earlier page whose save never
 * reached the account is kept and saved, as is a change made while the read was out, and every other field, a field
 * another device changed included, comes from the row.
 *
 * A page load is simulated as a browser does one: the page's timers stop and no React cleanup runs (a change still in
 * its wait is never saved), then fresh modules load the same localStorage and mount the feed. The mocks are a minimal
 * copy of those in use-feed-prefs-sync.test.tsx, with saves the test can accept, refuse, leave unanswered or hold.
 */

type SavedRow = {
  prefs: Record<string, unknown>;
  saved_views: unknown[];
  updated_at: string;
} | null;
type ReadAnswer = { data: SavedRow; error: { message: string } | null };
type OutRead = { userId: string; answer: (row: SavedRow) => void };

/** Each read of the feed_preferences row, in the order sent, answered by the test. */
const reads: OutRead[] = [];
/** Each row sent with upsert, in order, whatever its answer. */
const upserts: Record<string, unknown>[] = [];
/** How the server answers the next upserts: accepted, refused (an error status), never, or when the test says. */
let upsertAnswer: "accept" | "refuse" | "never" | "hold" = "accept";
/** Answers for held upserts, in the order sent: each accepts its upsert. */
const held: (() => void)[] = [];

/** What useAuth publishes (the page's view of the account). */
let authState: {
  user: { id: string } | null;
  session: { access_token: string; user: { id: string } } | null;
  loading: boolean;
};
/** The account the browser client itself holds. */
let clientUserId: string | null;

const sessionFor = (id: string) => ({ access_token: `token-${id}`, user: { id } });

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
              abortSignal: () => query,
              maybeSingle: () =>
                new Promise<ReadAnswer>((resolve) => {
                  reads.push({ userId, answer: (row) => resolve({ data: row, error: null }) });
                }),
            };
            return query;
          },
        }),
        upsert: (row: Record<string, unknown>) => {
          upserts.push(row);
          if (upsertAnswer === "refuse") {
            return Promise.resolve({ error: { message: "upstream request timeout" } });
          }
          if (upsertAnswer === "never") return new Promise(() => {});
          if (upsertAnswer === "hold") {
            return new Promise((resolve) => held.push(() => resolve({ error: null })));
          }
          return Promise.resolve({ error: null });
        },
      };
    },
  },
}));

const { FEED_PREFS_SAVE_DEBOUNCE_MS } = await import("@/hooks/use-feed-prefs-sync");
const { DEFAULT_FILTERS, DEFAULT_PREFS, normalizeFeedPrefs } =
  await import("@/lib/user-prefs-store");

type Prefs = FeedPrefs;
type Sports = Prefs["preferredSports"];
type Store = typeof import("@/lib/user-prefs-store");

const PREFS_KEY = "openrun.feedPrefs.v1";

const view = (id: string, filters: Partial<Prefs>) => ({
  id,
  name: id,
  filters: { ...DEFAULT_FILTERS, ...filters },
  createdAt: "2026-11-01T10:00:00.000Z",
});
const WEEKEND_VIEW = view("weekend", { preferredSports: ["Soccer"] as Sports, sortBy: "nearest" });
/** The row the CI run read: one saved with no sport. */
const NO_SPORT_ROW: SavedRow = {
  prefs: {},
  saved_views: [],
  updated_at: "2026-12-01T10:00:00.000Z",
};
/** Account A's saved row: Soccer, nearest first, within 10 mi, one saved view. */
const A_ROW: SavedRow = {
  prefs: {
    ...DEFAULT_PREFS,
    preferredSports: ["Soccer"],
    sortBy: "nearest",
    sortPicked: true,
    maxDistanceMi: 10,
  },
  saved_views: [WEEKEND_VIEW],
  updated_at: "2026-12-01T10:00:00.000Z",
};
/** Account B's saved row: Tennis, free games only. */
const B_ROW: SavedRow = {
  prefs: { ...DEFAULT_PREFS, preferredSports: ["Tennis"], moneyFilter: "free" },
  saved_views: [],
  updated_at: "2026-12-02T10:00:00.000Z",
};
const prefsOf = (row: SavedRow) =>
  normalizeFeedPrefs({ ...row!.prefs, savedViews: row!.saved_views });
/** The row another device saved: `prefs`, its saved views in their own column. */
const rowOf = (prefs: Prefs): SavedRow => {
  const { savedViews, ...rest } = prefs;
  return { prefs: rest, saved_views: savedViews, updated_at: "2026-12-10T10:00:00.000Z" };
};
const A_PREFS = prefsOf(A_ROW);
const B_PREFS = prefsOf(B_ROW);
const DEFAULTS = normalizeFeedPrefs(DEFAULT_PREFS);

/** The preferences an upsert wrote, in the shape the feed reads them back. */
const written = (row: Record<string, unknown>): Prefs =>
  normalizeFeedPrefs({ ...(row.prefs as object), savedViews: row.saved_views });
/** The copy this browser stores, with its owner and its synced value. */
const storedCopy = () =>
  JSON.parse(window.localStorage.getItem(PREFS_KEY) ?? "null") as Record<string, unknown>;
/** Stores a copy as an earlier page left it. */
const storeCopy = (value: Record<string, unknown>) =>
  window.localStorage.setItem(PREFS_KEY, JSON.stringify(value));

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

function signIn(id: string | null) {
  authState = { user: id ? { id } : null, session: id ? sessionFor(id) : null, loading: false };
  clientUserId = id;
}

type FeedPage = {
  /** This page's own store module. */
  store: Store;
  /** What the feed shows. */
  shown: () => Prefs;
  /** Re-renders the feed, as a change of the signed-in account does. */
  rerender: () => Promise<void>;
  /** Unmounts the feed with React cleanup, as leaving it within the app does; the page stays. */
  unmountFeed: () => Promise<void>;
  /** Mounts the feed again on this page. */
  mountFeed: () => Promise<void>;
};
/** Every feed root mounted, so afterEach can take each one down. */
const roots: Root[] = [];

/** A page load: fresh modules over the same localStorage, and the feed mounted (its sync, and what it shows). */
async function loadFeedPage(): Promise<FeedPage> {
  vi.resetModules();
  const store = await import("@/lib/user-prefs-store");
  const sync = await import("@/hooks/use-feed-prefs-sync");
  let shown: Prefs = DEFAULTS;
  function Feed() {
    sync.useFeedPrefsSync();
    shown = store.useFeedPrefs();
    return null;
  }
  let root: Root;
  const mountFeed = async () => {
    root = createRoot(document.createElement("div"));
    roots.push(root);
    act(() => root.render(createElement(Feed)));
    await advance(0);
  };
  await mountFeed();
  return {
    store,
    shown: () => shown,
    rerender: async () => {
      act(() => root.render(createElement(Feed)));
      await advance(0);
    },
    unmountFeed: async () => {
      act(() => root.unmount());
      await advance(0);
    },
    mountFeed,
  };
}

/**
 * The page goes away as on a reload or a closed tab: its timers stop and no React cleanup runs, so a change still in
 * its wait is never saved. Its modules stay behind, unused; the next page loads its own.
 */
function unloadPage() {
  vi.clearAllTimers();
}

/** The copy on this page, normalized as the feed reads it. */
const local = (page: FeedPage) => normalizeFeedPrefs(page.store.getFeedPrefsSnapshot());
/** A local change, the way the feed makes one: on the copy on screen. */
const change = (page: FeedPage, patch: Partial<Prefs>) =>
  act(() =>
    page.store.setFeedPrefs({
      ...local(page),
      ...patch,
      ...(patch.sortBy ? { sortPicked: true } : {}),
    }),
  );
/** The feed's chip for a sport, tapped on the list on screen. */
const chip = (page: FeedPage, sport: Sports[number]) => {
  const on = local(page).preferredSports;
  change(page, {
    preferredSports: on.includes(sport) ? on.filter((s) => s !== sport) : [...on, sport],
  });
};

beforeEach(() => {
  vi.useFakeTimers();
  reads.length = 0;
  upserts.length = 0;
  held.length = 0;
  upsertAnswer = "accept";
  window.localStorage.clear();
  signIn("A");
});
afterEach(async () => {
  // Every feed mounted, unloaded or not, is taken down with no account held, so nothing it would save is sent.
  clientUserId = null;
  for (const root of roots.splice(0)) act(() => root.unmount());
  await advance(0);
  vi.useRealTimers();
});

describe("useFeedPrefsSync: a change whose save never reached the account, over page loads", () => {
  it("keeps a chip tapped less than the wait before a reload: the next load shows it and saves it", async () => {
    // The CI run: the account's row holds no sport; Basketball is tapped and the page is reloaded 0.6 s later.
    const first = await loadFeedPage();
    expect(reads.map((r) => r.userId)).toEqual(["A"]);
    await answer(reads[0], NO_SPORT_ROW);
    expect(first.shown()).toEqual(DEFAULTS);
    chip(first, "Basketball");
    await advance(600);
    unloadPage();
    await advance(5_000);
    expect(upserts).toEqual([]);

    const next = await loadFeedPage();
    expect(reads.map((r) => r.userId)).toEqual(["A", "A"]);
    expect(next.shown().preferredSports).toEqual(["Basketball"]);
    await answer(reads[1], NO_SPORT_ROW);
    const kept = { ...DEFAULTS, preferredSports: ["Basketball"] as Sports };
    expect(next.shown()).toEqual(kept);
    expect(local(next)).toEqual(kept);
    await advance(FEED_PREFS_SAVE_DEBOUNCE_MS);
    expect(upserts.map((u) => u.user_id)).toEqual(["A"]);
    expect(written(upserts[0]!)).toEqual(kept);
    // Accepted, so it is what the row holds now: a third load changes nothing and saves nothing.
    expect(next.store.getFeedPrefsSyncedFor("A")).toEqual(kept);
    unloadPage();
    const third = await loadFeedPage();
    await answer(reads[2], rowOf(kept));
    expect(third.shown()).toEqual(kept);
    await advance(5_000);
    expect(upserts).toHaveLength(1);
  });

  it("keeps the change over a row with other settings, and over a second reload before any read answers", async () => {
    const first = await loadFeedPage();
    await answer(reads[0], A_ROW);
    chip(first, "Basketball");
    await advance(FEED_PREFS_SAVE_DEBOUNCE_MS - 1);
    unloadPage();
    // A load whose read never answers changes nothing.
    await loadFeedPage();
    unloadPage();
    const third = await loadFeedPage();
    await answer(reads[2], A_ROW);
    const kept = { ...A_PREFS, preferredSports: ["Soccer", "Basketball"] as Sports };
    expect(third.shown()).toEqual(kept);
    await advance(FEED_PREFS_SAVE_DEBOUNCE_MS);
    expect(upserts.map(written)).toEqual([kept]);
  });

  it("keeps a change whose save was refused or never answered, and saves it on the next load", async () => {
    for (const failure of ["refuse", "never"] as const) {
      reads.length = 0;
      upserts.length = 0;
      window.localStorage.clear();
      const first = await loadFeedPage();
      await answer(reads[0], A_ROW);
      upsertAnswer = failure;
      change(first, { sortBy: "soonest" });
      await advance(FEED_PREFS_SAVE_DEBOUNCE_MS);
      expect(upserts, failure).toHaveLength(1);
      // Nothing recorded: the account's row still holds what its read gave.
      expect(first.store.getFeedPrefsSyncedFor("A"), failure).toEqual(A_PREFS);
      unloadPage();
      upsertAnswer = "accept";

      const next = await loadFeedPage();
      await answer(reads[1], A_ROW);
      const kept = { ...A_PREFS, sortBy: "soonest" as const };
      expect(next.shown(), failure).toEqual(kept);
      await advance(FEED_PREFS_SAVE_DEBOUNCE_MS);
      expect(upserts.map(written), failure).toEqual([kept, kept]);
      expect(next.store.getFeedPrefsSyncedFor("A"), failure).toEqual(kept);
    }
  });

  it("keeps a change whose save, sent when the feed closed, was refused, when the feed opens again", async () => {
    const page = await loadFeedPage();
    await answer(reads[0], A_ROW);
    change(page, { maxDistanceMi: 5 });
    upsertAnswer = "refuse";
    await page.unmountFeed();
    expect(upserts.map((u) => written(u).maxDistanceMi)).toEqual([5]);
    upsertAnswer = "accept";
    await page.mountFeed();
    await answer(reads[1], A_ROW);
    expect(page.shown()).toEqual({ ...A_PREFS, maxDistanceMi: 5 });
    await advance(FEED_PREFS_SAVE_DEBOUNCE_MS);
    expect(upserts.map((u) => written(u).maxDistanceMi)).toEqual([5, 5]);
  });

  it("takes the row exactly after an accepted save: a field another device changed since comes from the row", async () => {
    const first = await loadFeedPage();
    await answer(reads[0], A_ROW);
    change(first, { maxDistanceMi: 5 });
    await advance(FEED_PREFS_SAVE_DEBOUNCE_MS);
    expect(upserts.map((u) => written(u).maxDistanceMi)).toEqual([5]);
    expect(first.store.getFeedPrefsSyncedFor("A")).toEqual({ ...A_PREFS, maxDistanceMi: 5 });
    unloadPage();

    // Another device then set the distance to 25. This device changed nothing since its save.
    const theirs = { ...A_PREFS, maxDistanceMi: 25 };
    const next = await loadFeedPage();
    await answer(reads[1], rowOf(theirs));
    expect(next.shown()).toEqual(theirs);
    await advance(5_000);
    expect(upserts).toHaveLength(1);
  });

  it("records a save sent when the feed closed once it is accepted, so the row decides on the next mount", async () => {
    const page = await loadFeedPage();
    await answer(reads[0], A_ROW);
    change(page, { sortBy: "soonest" });
    await page.unmountFeed();
    expect(upserts.map((u) => written(u).sortBy)).toEqual(["soonest"]);
    expect(page.store.getFeedPrefsSyncedFor("A")).toEqual({ ...A_PREFS, sortBy: "soonest" });
    // Another device set the sort back to nearest.
    await page.mountFeed();
    await answer(reads[1], A_ROW);
    expect(page.shown()).toEqual(A_PREFS);
    await advance(5_000);
    expect(upserts).toHaveLength(1);
  });

  it("keeps a field changed here without a save, and takes another field another device changed", async () => {
    const first = await loadFeedPage();
    await answer(reads[0], A_ROW);
    change(first, { sortBy: "soonest" });
    await advance(300);
    unloadPage();

    const next = await loadFeedPage();
    await answer(reads[1], rowOf({ ...A_PREFS, maxDistanceMi: 25 }));
    const merged = { ...A_PREFS, sortBy: "soonest" as const, maxDistanceMi: 25 };
    expect(next.shown()).toEqual(merged);
    await advance(FEED_PREFS_SAVE_DEBOUNCE_MS);
    expect(upserts.map(written)).toEqual([merged]);
  });

  it("keeps a saved view added and one deleted here, not yet saved, beside a view another device added", async () => {
    const first = await loadFeedPage();
    await answer(reads[0], A_ROW);
    // Saved the way FeedPreferencesSheet saves one, made active; the account's Weekend view deleted.
    const mine = view("mine", { preferredSports: ["Volleyball"] as Sports });
    change(first, { savedViews: [mine], activeViewId: mine.id });
    await advance(300);
    unloadPage();

    const theirs = view("theirs", { preferredSports: ["Pickleball"] as Sports });
    const next = await loadFeedPage();
    await answer(reads[1], rowOf({ ...A_PREFS, savedViews: [WEEKEND_VIEW, theirs] }));
    const merged = { ...A_PREFS, savedViews: [theirs, mine], activeViewId: mine.id };
    expect(next.shown()).toEqual(merged);
    await advance(FEED_PREFS_SAVE_DEBOUNCE_MS);
    expect(upserts).toHaveLength(1);
    expect(upserts[0]!.saved_views).toEqual([theirs, mine]);
    expect(written(upserts[0]!)).toEqual(merged);
  });
});

describe("useFeedPrefsSync: what is recorded as the synced value, over page loads", () => {
  it("records the row, not the merged copy, so a kept change survives a second reload before its own save", async () => {
    const first = await loadFeedPage();
    await answer(reads[0], NO_SPORT_ROW);
    chip(first, "Basketball");
    await advance(300);
    unloadPage();
    // The second load's read keeps the tap, and the page is reloaded again before the merged copy is saved.
    const second = await loadFeedPage();
    await answer(reads[1], NO_SPORT_ROW);
    expect(second.shown().preferredSports).toEqual(["Basketball"]);
    expect(second.store.getFeedPrefsSyncedFor("A")).toEqual(DEFAULTS);
    await advance(300);
    unloadPage();
    expect(upserts).toEqual([]);

    const third = await loadFeedPage();
    await answer(reads[2], NO_SPORT_ROW);
    const kept = { ...DEFAULTS, preferredSports: ["Basketball"] as Sports };
    expect(third.shown()).toEqual(kept);
    await advance(FEED_PREFS_SAVE_DEBOUNCE_MS);
    expect(upserts.map(written)).toEqual([kept]);
  });

  it("records the value a save carried, not a change made while it was out", async () => {
    const first = await loadFeedPage();
    await answer(reads[0], NO_SPORT_ROW);
    upsertAnswer = "hold";
    change(first, { sortBy: "nearest" });
    await advance(FEED_PREFS_SAVE_DEBOUNCE_MS);
    expect(upserts).toHaveLength(1);
    // A second change while the first save is out; then the first save is accepted.
    change(first, { maxDistanceMi: 5 });
    await act(async () => {
      held[0]!();
      await vi.advanceTimersByTimeAsync(0);
    });
    const sortSaved = { ...DEFAULTS, sortBy: "nearest" as const, sortPicked: true as const };
    expect(first.store.getFeedPrefsSyncedFor("A")).toEqual(sortSaved);
    // The page is reloaded inside the second change's wait.
    await advance(300);
    unloadPage();
    expect(upserts).toHaveLength(1);
    upsertAnswer = "accept";

    const next = await loadFeedPage();
    await answer(reads[1], rowOf(sortSaved));
    const kept = { ...sortSaved, maxDistanceMi: 5 };
    expect(next.shown()).toEqual(kept);
    await advance(FEED_PREFS_SAVE_DEBOUNCE_MS);
    expect(upserts.map(written)).toEqual([sortSaved, kept]);
  });

  it("takes the synced value when the read is sent: a save accepted while it is out does not undo the change", async () => {
    const page = await loadFeedPage();
    await answer(reads[0], NO_SPORT_ROW);
    chip(page, "Basketball");
    // Leaving the feed inside the wait sends the change at once; its save is held.
    upsertAnswer = "hold";
    await page.unmountFeed();
    expect(upserts.map((u) => written(u).preferredSports)).toEqual([["Basketball"]]);
    upsertAnswer = "accept";
    // The feed opens again and its first read is sent. The held save is accepted while that read is out, and the read,
    // served before the save landed, answers with the older row.
    await page.mountFeed();
    expect(reads).toHaveLength(2);
    await act(async () => {
      held[0]!();
      await vi.advanceTimersByTimeAsync(0);
    });
    const kept = { ...DEFAULTS, preferredSports: ["Basketball"] as Sports };
    expect(page.store.getFeedPrefsSyncedFor("A")).toEqual(kept);
    await answer(reads[1], NO_SPORT_ROW);
    // The read was sent while the synced value still held the row without the sport, so the tap is kept and saved.
    expect(page.shown()).toEqual(kept);
    await advance(FEED_PREFS_SAVE_DEBOUNCE_MS);
    expect(upserts.map(written)).toEqual([kept, kept]);
  });
});

describe("useFeedPrefsSync: a change made while the read is out, on a copy with a synced value", () => {
  it("keeps a field set during the read back to the value the row last held, over another device's value", async () => {
    // Load 1: the row holds no sport; Basketball is tapped and the page is reloaded inside the wait.
    const first = await loadFeedPage();
    await answer(reads[0], NO_SPORT_ROW);
    chip(first, "Basketball");
    await advance(300);
    unloadPage();
    // Load 2: while the read is out, All sports is tapped (no sport, as the row last held), and the read answers with
    // Soccer, which another device saved meanwhile. What this device did last, during the read, decides.
    const next = await loadFeedPage();
    expect(next.store.getFeedPrefsSyncedFor("A")).toEqual(DEFAULTS);
    change(next, { preferredSports: [] });
    await answer(reads[1], rowOf({ ...DEFAULTS, preferredSports: ["Soccer"] as Sports }));
    expect(next.shown()).toEqual(DEFAULTS);
    await advance(FEED_PREFS_SAVE_DEBOUNCE_MS);
    expect(upserts.map(written)).toEqual([DEFAULTS]);
  });

  it("keeps a view edited during the read back to the form the row last held, over another device's edit", async () => {
    const first = await loadFeedPage();
    await answer(reads[0], A_ROW);
    const edited = { ...WEEKEND_VIEW, filters: { ...WEEKEND_VIEW.filters, maxDistanceMi: 3 } };
    change(first, { savedViews: [edited] });
    await advance(300);
    unloadPage();

    const next = await loadFeedPage();
    change(next, { savedViews: [WEEKEND_VIEW] });
    const theirs = {
      ...WEEKEND_VIEW,
      filters: { ...WEEKEND_VIEW.filters, preferredSports: ["Pickleball"] as Sports },
    };
    await answer(reads[1], rowOf({ ...A_PREFS, savedViews: [theirs] }));
    expect(next.shown()).toEqual(A_PREFS);
    await advance(FEED_PREFS_SAVE_DEBOUNCE_MS);
    expect(upserts.map(written)).toEqual([A_PREFS]);
  });

  it("deletes a view deleted during the read, though a save that never answered had added it to the row", async () => {
    const first = await loadFeedPage();
    await answer(reads[0], A_ROW);
    // A view saved here; its save reaches the account, but its answer never comes back, so nothing is recorded.
    const mine = view("mine", { preferredSports: ["Volleyball"] as Sports });
    upsertAnswer = "never";
    change(first, { savedViews: [WEEKEND_VIEW, mine] });
    await advance(FEED_PREFS_SAVE_DEBOUNCE_MS);
    expect(upserts).toHaveLength(1);
    expect(first.store.getFeedPrefsSyncedFor("A")).toEqual(A_PREFS);
    unloadPage();
    upsertAnswer = "accept";

    // Load 2: the view is deleted while the read is out, and the read answers with the row that save left.
    const next = await loadFeedPage();
    change(next, { savedViews: [WEEKEND_VIEW] });
    await answer(reads[1], rowOf({ ...A_PREFS, savedViews: [WEEKEND_VIEW, mine] }));
    expect(next.shown()).toEqual(A_PREFS);
    await advance(FEED_PREFS_SAVE_DEBOUNCE_MS);
    expect(upserts.map(written)).toEqual([
      { ...A_PREFS, savedViews: [WEEKEND_VIEW, mine] },
      A_PREFS,
    ]);
  });
});

describe("the copy's synced value in the store", () => {
  /** A fresh page's store, with A's copy and a synced value for it, as A's first read leaves them. */
  async function aCopyWithSyncedValue() {
    vi.resetModules();
    const store = await import("@/lib/user-prefs-store");
    store.setFeedPrefsFor("A", { ...A_PREFS, sortBy: "soonest" }, A_PREFS);
    expect(store.getFeedPrefsSyncedFor("A")).toEqual(A_PREFS);
    expect(storedCopy().syncedValue).toEqual(A_PREFS);
    return store;
  }
  /** After a page load, the stored copy's synced value is none for every account. */
  async function noneAfterReload(owner: string | null) {
    vi.resetModules();
    const store = await import("@/lib/user-prefs-store");
    expect(store.getFeedPrefsOwner()).toBe(owner);
    for (const id of ["A", "B", "unknown"]) expect(store.getFeedPrefsSyncedFor(id)).toBeNull();
  }

  it("is cleared when an account claims another account's copy (it becomes one whose owner cannot be read)", async () => {
    const store = await aCopyWithSyncedValue();
    store.claimFeedPrefsCopy("B");
    expect(store.getFeedPrefsOwner()).toBe("unknown");
    for (const id of ["A", "B", "unknown"]) expect(store.getFeedPrefsSyncedFor(id)).toBeNull();
    expect(storedCopy()).toEqual({ ...A_PREFS, sortBy: "soonest", syncedFor: "unknown" });
    await noneAfterReload("unknown");
  });

  it("is none when an account claims a copy never synced", async () => {
    vi.resetModules();
    const store = await import("@/lib/user-prefs-store");
    store.setFeedPrefsFor(null, A_PREFS, A_PREFS);
    expect(store.getFeedPrefsSyncedFor("A")).toBeNull();
    expect(storedCopy()).toEqual({ ...A_PREFS, syncedFor: null });
    store.claimFeedPrefsCopy("A");
    expect(store.getFeedPrefsOwner()).toBe("A");
    expect(store.getFeedPrefsSyncedFor("A")).toBeNull();
    expect(storedCopy()).toEqual({ ...A_PREFS, syncedFor: "A" });
    await noneAfterReload("A");
  });

  it("is cleared when the copy is set for another account, or as never synced", async () => {
    for (const next of ["B", null] as const) {
      window.localStorage.clear();
      const store = await aCopyWithSyncedValue();
      store.setFeedPrefsFor(next, B_PREFS);
      expect(store.getFeedPrefsSyncedFor("A"), String(next)).toBeNull();
      expect(store.getFeedPrefsSyncedFor("B"), String(next)).toBeNull();
      expect(storedCopy(), String(next)).toEqual({ ...B_PREFS, syncedFor: next });
      await noneAfterReload(next);
    }
  });

  it("is none when stored with a copy never synced, or with one whose owner cannot be read", async () => {
    for (const owner of [null, "", 42]) {
      storeCopy({ ...A_PREFS, syncedFor: owner, syncedValue: A_PREFS });
      vi.resetModules();
      const store = await import("@/lib/user-prefs-store");
      const loaded = store.getFeedPrefsOwner();
      expect(loaded === null || loaded === "unknown", String(owner)).toBe(true);
      for (const id of ["A", "unknown"])
        expect(store.getFeedPrefsSyncedFor(id), String(owner)).toBeNull();
    }
  });

  it("stays while the owner stays: a change, a claim by the same account, the copy set for it again", async () => {
    const store = await aCopyWithSyncedValue();
    store.setFeedPrefs({ ...A_PREFS, maxDistanceMi: 3 });
    store.claimFeedPrefsCopy("A");
    store.setFeedPrefsFor("A", { ...A_PREFS, maxDistanceMi: 4 });
    expect(store.getFeedPrefsSyncedFor("A")).toEqual(A_PREFS);
    expect(storedCopy()).toEqual({
      ...A_PREFS,
      maxDistanceMi: 4,
      syncedFor: "A",
      syncedValue: A_PREFS,
    });
    vi.resetModules();
    const reloaded = await import("@/lib/user-prefs-store");
    expect(reloaded.getFeedPrefsSyncedFor("A")).toEqual(A_PREFS);
    expect(reloaded.getFeedPrefsSyncedFor("B")).toBeNull();
  });

  it("is recorded only while the copy's owner is the given account", async () => {
    const store = await aCopyWithSyncedValue();
    expect(store.recordFeedPrefsSynced("A", { ...A_PREFS, sortBy: "soonest" })).toBe(true);
    expect(store.getFeedPrefsSyncedFor("A")).toEqual({ ...A_PREFS, sortBy: "soonest" });

    store.setFeedPrefsFor("B", B_PREFS);
    expect(store.recordFeedPrefsSynced("A", A_PREFS)).toBe(false);
    expect(store.getFeedPrefsSyncedFor("B")).toBeNull();
    expect(storedCopy()).toEqual({ ...B_PREFS, syncedFor: "B" });

    store.claimFeedPrefsCopy("C");
    expect(store.recordFeedPrefsSynced("unknown", A_PREFS)).toBe(false);
    expect(store.recordFeedPrefsSynced("B", A_PREFS)).toBe(false);
    store.setFeedPrefsFor(null, DEFAULTS);
    expect(store.recordFeedPrefsSynced("A", A_PREFS)).toBe(false);
    expect(storedCopy()).toEqual({ ...DEFAULTS, syncedFor: null });
  });

  it("records nothing for a save that answers after the copy became another account's", async () => {
    const page = await loadFeedPage();
    await answer(reads[0], A_ROW);
    upsertAnswer = "hold";
    change(page, { sortBy: "soonest" });
    await advance(FEED_PREFS_SAVE_DEBOUNCE_MS);
    expect(held).toHaveLength(1);
    signIn(null);
    await page.rerender();
    signIn("B");
    await page.rerender();
    await answer(reads[1], B_ROW);
    expect(page.store.getFeedPrefsOwner()).toBe("B");
    await act(async () => {
      held[0]!();
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(page.store.getFeedPrefsSyncedFor("B")).toEqual(B_PREFS);
    expect(storedCopy()).toEqual({ ...B_PREFS, syncedFor: "B", syncedValue: B_PREFS });
  });

  it("treats a copy stored without one, or with one it cannot read, exactly as before", async () => {
    const unreadable: unknown[] = [undefined, null, "A", 42, [], {}, { preferredSports: ["Golf"] }];
    for (const synced of unreadable) {
      const label = JSON.stringify(synced) ?? "missing";
      for (const changeDuringRead of [false, true]) {
        reads.length = 0;
        upserts.length = 0;
        window.localStorage.clear();
        // A's copy, with a sort this device set before; an earlier build stored no synced value.
        storeCopy({
          ...A_PREFS,
          sortBy: "soonest",
          syncedFor: "A",
          ...(synced === undefined ? {} : { syncedValue: synced }),
        });
        const page = await loadFeedPage();
        expect(page.store.getFeedPrefsSyncedFor("A"), label).toBeNull();
        if (changeDuringRead) change(page, { maxDistanceMi: 3 });
        await answer(reads[0], A_ROW);
        // The copy as it was when the read was sent decides: only what changed during the read is kept.
        const expected = changeDuringRead ? { ...A_PREFS, maxDistanceMi: 3 } : A_PREFS;
        expect(page.shown(), label).toEqual(expected);
        await advance(FEED_PREFS_SAVE_DEBOUNCE_MS);
        expect(upserts.map(written), label).toEqual(changeDuringRead ? [expected] : []);
        unloadPage();
      }
    }
  });
});

describe("useFeedPrefsSync: recording the synced value when the first read answers", () => {
  it("records the value adopted with no row at once, before its save answers", async () => {
    storeCopy({ ...DEFAULT_PREFS, preferredSports: ["Basketball"], syncedFor: null });
    upsertAnswer = "never";
    const first = await loadFeedPage();
    await answer(reads[0], null);
    const adopted = { ...DEFAULTS, preferredSports: ["Basketball"] as Sports };
    expect(upserts.map(written)).toEqual([adopted]);
    expect(first.store.getFeedPrefsSyncedFor("A")).toEqual(adopted);
    expect(storedCopy()).toEqual({ ...adopted, syncedFor: "A", syncedValue: adopted });
    unloadPage();
    upsertAnswer = "accept";

    // Another device saved a first row of its own with the sort set to nearest; nothing changed here since.
    const theirs = { ...adopted, sortBy: "nearest" as const, sortPicked: true as const };
    const next = await loadFeedPage();
    await answer(reads[1], rowOf(theirs));
    expect(next.shown()).toEqual(theirs);
    await advance(5_000);
    expect(upserts).toHaveLength(1);
  });

  it("leaves another account's copy as before: the row exactly, or the defaults; then records the answer", async () => {
    for (const row of [A_ROW, null]) {
      reads.length = 0;
      upserts.length = 0;
      window.localStorage.clear();
      // B's copy, with a synced value of B's, as B's page left it.
      storeCopy({
        ...B_PREFS,
        sortBy: "nearest",
        sortPicked: true,
        syncedFor: "B",
        syncedValue: B_PREFS,
      });
      const page = await loadFeedPage();
      chip(page, "Basketball");
      await answer(reads[0], row);
      const expected = row ? A_PREFS : DEFAULTS;
      expect(page.shown()).toEqual(expected);
      await advance(FEED_PREFS_SAVE_DEBOUNCE_MS * 5);
      expect(upserts.map(written)).toEqual(row ? [] : [DEFAULTS]);
      expect(page.store.getFeedPrefsSyncedFor("A")).toEqual(expected);
      expect(page.store.getFeedPrefsSyncedFor("B")).toBeNull();
      expect(storedCopy()).toEqual({ ...expected, syncedFor: "A", syncedValue: expected });
      unloadPage();
    }
  });

  it("never sends the synced value in a save, and never shows it in the copy readers get", async () => {
    const first = await loadFeedPage();
    await answer(reads[0], A_ROW);
    change(first, { sortBy: "soonest" });
    await advance(FEED_PREFS_SAVE_DEBOUNCE_MS);
    chip(first, "Basketball");
    await advance(300);
    unloadPage();
    const next = await loadFeedPage();
    await answer(reads[1], A_ROW);
    await advance(FEED_PREFS_SAVE_DEBOUNCE_MS);

    expect(upserts).toHaveLength(2);
    expect(storedCopy().syncedValue).toBeDefined();
    for (const row of upserts) {
      expect(Object.keys(row).sort()).toEqual(["prefs", "saved_views", "updated_at", "user_id"]);
      expect(JSON.stringify(row)).not.toMatch(/syncedValue|syncedFor/);
    }
    for (const copy of [next.shown(), next.store.getFeedPrefsSnapshot(), local(next)]) {
      expect(Object.keys(copy)).not.toContain("syncedValue");
      expect(Object.keys(copy)).not.toContain("syncedFor");
    }
  });
});
