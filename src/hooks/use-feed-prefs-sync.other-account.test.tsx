// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, renderHook } from "@testing-library/react";

/**
 * The account's first read when the local copy was last synced for another account on this device, or its owner
 * cannot be read, when the read was sent (src/hooks/use-feed-prefs-sync.ts): nothing set on this device while the read
 * is out is kept. With a row, the feed shows the row exactly and the answer alone saves nothing; with no row, it shows
 * the defaults exactly, saved as the account's first row. A change made after the answer is saved as usual. The
 * controls at the end pin that a copy never synced, and the account's own copy, still keep what was set during the
 * read. The mocks are a minimal copy of those in use-feed-prefs-sync.test.tsx.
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
/** Each row written with upsert, in order. */
const upserts: Record<string, unknown>[] = [];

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
        upsert: async (row: Record<string, unknown>) => {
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
const { applyView, clearFilters, filterSnapshot } = await import("@/lib/feed-views");

type Prefs = typeof DEFAULT_PREFS;
type Sports = Prefs["preferredSports"];

const view = (id: string, filters: Partial<Prefs>) => ({
  id,
  name: id,
  filters: { ...DEFAULT_FILTERS, ...filters },
  createdAt: "2026-11-01T10:00:00.000Z",
});
/** Account A's saved row: Soccer, nearest first, within 10 mi, "for you" hidden, one saved view, applied. */
const A_ROW: SavedRow = {
  prefs: {
    ...DEFAULT_PREFS,
    preferredSports: ["Soccer"],
    sortBy: "nearest",
    sortPicked: true,
    maxDistanceMi: 10,
    sections: { showUrgent: true, showForYou: false },
    activeViewId: "v1",
  },
  saved_views: [view("v1", { preferredSports: ["Soccer"] as Sports, sortBy: "nearest" })],
  updated_at: "2026-12-01T10:00:00.000Z",
};
/** Account B's saved row: Tennis, free games only, no views. */
const B_ROW: SavedRow = {
  prefs: { ...DEFAULT_PREFS, preferredSports: ["Tennis"], moneyFilter: "free" },
  saved_views: [],
  updated_at: "2026-12-02T10:00:00.000Z",
};
const prefsOf = (row: SavedRow) =>
  normalizeFeedPrefs({ ...row!.prefs, savedViews: row!.saved_views });
const A_PREFS = prefsOf(A_ROW);
const B_PREFS = prefsOf(B_ROW);
const DEFAULTS = normalizeFeedPrefs(DEFAULT_PREFS);

/** C's other saved view: every filter differs from C's copy's. */
const C_OTHER_VIEW = view("c-other", {
  preferredSports: ["Basketball"] as Sports,
  maxDistanceMi: 25,
  distanceUnit: "km",
  sortBy: "nearest",
  moneyFilter: "free",
  mineFilter: "hosting",
});
/** Account C's copy: Baseball, 40 mi, paid, games C joined, urgent hidden, two views of C's, one applied. */
const C_COPY = normalizeFeedPrefs({
  ...DEFAULT_PREFS,
  preferredSports: ["Baseball"],
  maxDistanceMi: 40,
  moneyFilter: "paid",
  mineFilter: "joined",
  sections: { showUrgent: false, showForYou: true },
  savedViews: [view("c-active", { preferredSports: ["Baseball"] as Sports }), C_OTHER_VIEW],
  activeViewId: "c-active",
});

const local = (): Prefs => normalizeFeedPrefs(getFeedPrefsSnapshot());
const storedCopy = () =>
  JSON.parse(window.localStorage.getItem("openrun.feedPrefs.v1") ?? "null") as Record<
    string,
    unknown
  >;
/** A local change, the way the feed makes one: on the copy on screen. */
const change = (patch: Partial<Prefs>) =>
  act(() => setFeedPrefs({ ...local(), ...patch, ...(patch.sortBy ? { sortPicked: true } : {}) }));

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

/** The feed: the sync, and what it shows. */
async function mountFeed() {
  const feed = renderHook(() => {
    useFeedPrefsSync();
    return useFeedPrefs();
  });
  await advance(0);
  return feed;
}

/** The signed-in account signs out, then `id` signs in, on the same page. */
async function switchAccount(feed: { rerender: () => void }, id: string) {
  signIn(null);
  feed.rerender();
  await advance(0);
  signIn(id);
  feed.rerender();
  await advance(0);
}

/**
 * What the feed shows, this device's copy, and the stored copy with its owner and its synced value: once every save
 * was accepted, the account's row holds what the feed shows.
 */
function expectShown(shown: Prefs, expected: Prefs, owner = "A") {
  expect(shown).toEqual(expected);
  expect(local()).toEqual(expected);
  expect(storedCopy()).toEqual({ ...expected, syncedFor: owner, syncedValue: expected });
}

/** The account's only upsert: exactly `expected`, its saved views in their own column. */
function expectOnlyRow(id: string, expected: Prefs) {
  expect(upserts.map((u) => u.user_id)).toEqual([id]);
  const { savedViews, ...prefs } = expected;
  expect(upserts[0]!.prefs).toEqual(prefs);
  expect(upserts[0]!.saved_views).toEqual(savedViews);
}

/** A screen's save for A (onboarding, profile edit), written while A's read is out. */
const onScreen = (next: (current: Prefs) => Prefs) => async () => {
  let wrote = false;
  await act(async () => {
    wrote = await setFeedPrefsWhileClientHolds("A", next);
  });
  expect(wrote).toBe(true);
};
/** Onboarding's change for a save of Soccer within 5 mi, as onboarding.welcome.tsx makes it. */
const onboarding = onScreen((current) => ({
  ...current,
  preferredSports: Array.from(new Set(["Soccer", ...current.preferredSports])) as Sports,
  maxDistanceMi: 5,
}));
/** Profile edit's change: the sports on the screen, filled from C's copy (Baseball) when it opened, plus Tennis. */
const profileEdit = onScreen((current) => ({
  ...current,
  preferredSports: ["Baseball", "Tennis"] as Sports,
  maxDistanceMi: 12,
}));
/** The feed's chip for a sport, tapped on the list on screen. */
const chip = (sport: Sports[number]) => () => {
  const shown = local().preferredSports;
  change({
    preferredSports: shown.includes(sport) ? shown.filter((s) => s !== sport) : [...shown, sport],
  });
};

/**
 * The copy is `copy`, as `owner`'s, when A's read is sent; `during` runs while it is out; then it answers `row`, and
 * the wait for a save runs out. Returns the feed, and what it showed just before the answer.
 */
async function aReads(owner: string | null, copy: Prefs, row: SavedRow, during: () => unknown) {
  cleanup();
  reads.length = 0;
  upserts.length = 0;
  window.localStorage.clear();
  signIn("A");
  setFeedPrefsFor(owner, copy);
  const feed = await mountFeed();
  await during();
  const shownDuring = feed.result.current;
  await answer(reads[0], row);
  await advance(FEED_PREFS_SAVE_DEBOUNCE_MS * 5);
  return { feed, shownDuring };
}

/**
 * A's first read on C's copy, with `during` run while it is out. Nothing set meanwhile is kept: with a row, the feed
 * shows the row exactly and nothing is saved; with none, it shows the defaults, saved as A's first row. Returns what
 * the feed showed during the read.
 */
async function nothingKept(row: SavedRow, during: () => unknown) {
  const { feed, shownDuring } = await aReads("C", C_COPY, row, during);
  expectShown(feed.result.current, row ? A_PREFS : DEFAULTS);
  if (row) expect(upserts).toEqual([]);
  else expectOnlyRow("A", DEFAULTS);
  return shownDuring;
}

beforeEach(() => {
  vi.useFakeTimers();
  reads.length = 0;
  upserts.length = 0;
  window.localStorage.clear();
  setFeedPrefsFor(null, DEFAULT_PREFS);
  signIn("A");
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("useFeedPrefsSync: the first read on another account's copy keeps nothing set while it is out", () => {
  it("(R01) onboarding's save during the read, no row: the defaults, saved as the first row", async () => {
    const shown = await nothingKept(null, onboarding);
    expect(shown).toEqual({ ...C_COPY, preferredSports: ["Soccer", "Baseball"], maxDistanceMi: 5 });
  });

  it("(R02) onboarding's save during the read, with a row: the row exactly, and nothing is saved", async () => {
    const shown = await nothingKept(A_ROW, onboarding);
    expect(shown).toEqual({ ...C_COPY, preferredSports: ["Soccer", "Baseball"], maxDistanceMi: 5 });
  });

  it("(R03) profile edit's save during the read: the defaults with no row, the row exactly with one", async () => {
    for (const row of [null, A_ROW]) {
      const shown = await nothingKept(row, profileEdit);
      expect(shown).toEqual({
        ...C_COPY,
        preferredSports: ["Baseball", "Tennis"],
        maxDistanceMi: 12,
      });
    }
  });

  it("(R16) a sport chip tapped during the read: the row exactly and nothing saved, or the defaults", async () => {
    for (const row of [A_ROW, null]) {
      const shown = await nothingKept(row, chip("Tennis"));
      expect(shown.preferredSports).toEqual(["Baseball", "Tennis"]);
    }
  });

  it("'All sports' or 'Clear all filters' during the read: the row exactly, or the defaults", async () => {
    const allSports = () => change({ preferredSports: [], sportsPicked: true });
    const clearAll = () => act(() => setFeedPrefs(clearFilters(local())));
    for (const row of [A_ROW, null]) {
      expect((await nothingKept(row, allSports)).preferredSports).toEqual([]);
      expect(await nothingKept(row, clearAll)).toEqual({
        ...C_COPY,
        ...DEFAULT_FILTERS,
        sportsPicked: true,
        sortPicked: true,
        activeViewId: null,
      });
    }
  });

  it("applying the other account's saved view during the read: the row exactly, or the defaults", async () => {
    for (const row of [A_ROW, null]) {
      const shown = await nothingKept(row, () =>
        act(() => setFeedPrefs(applyView(local(), C_OTHER_VIEW))),
      );
      expect(shown).toEqual({
        ...C_COPY,
        ...C_OTHER_VIEW.filters,
        sportsPicked: true,
        sortPicked: true,
        activeViewId: C_OTHER_VIEW.id,
      });
    }
  });

  it("'Save current' during the read: the row exactly and no view saved, or the defaults", async () => {
    // As FeedViewsRow's saveCurrent does it: the view takes the filters on screen, which are C's copy's.
    const saveCurrent = () => {
      const prefs = local();
      const saved = { ...view("a-new", {}), filters: filterSnapshot(prefs) };
      return act(() =>
        setFeedPrefs({ ...prefs, savedViews: [...prefs.savedViews, saved], activeViewId: "a-new" }),
      );
    };
    for (const row of [A_ROW, null]) {
      const shown = await nothingKept(row, saveCurrent);
      expect(shown.savedViews.map((v) => v.id)).toEqual(["c-active", "c-other", "a-new"]);
      expect(JSON.stringify(upserts)).not.toContain("a-new");
    }
  });

  it("deleting the other account's active view during the read keeps the row's active view", async () => {
    const remove = () => change({ savedViews: [C_OTHER_VIEW], activeViewId: null });
    const shown = await nothingKept(A_ROW, remove);
    expect(shown.activeViewId).toBeNull();
    expect(local().activeViewId).toBe("v1");
  });

  it("a renamed view of the other account's, a section shown and a filter picked during the read: none kept", async () => {
    const edits = () => {
      change({ savedViews: C_COPY.savedViews.map((v) => ({ ...v, name: "Renamed" })) });
      change({ sections: { showUrgent: true, showForYou: true }, mineFilter: "hosting" });
    };
    for (const row of [A_ROW, null]) {
      const shown = await nothingKept(row, edits);
      expect(shown.sections.showUrgent).toBe(true);
      expect(shown.mineFilter).toBe("hosting");
    }
  });

  it("a sort changed with a row, or a section hidden with none, during the read: not kept", async () => {
    // The copy sorts as A's row does, so only a sort kept from the read would differ from the row.
    const asARow = { ...C_COPY, sortBy: "nearest" as const, sortPicked: true as const };
    const { feed, shownDuring } = await aReads("C", asARow, A_ROW, () =>
      change({ sortBy: "soonest" }),
    );
    expect(shownDuring.sortBy).toBe("soonest");
    expectShown(feed.result.current, A_PREFS);
    expect(upserts).toEqual([]);
    // With no row, "for you" hidden during the read: A's first row shows both sections, as the defaults do.
    const shown = await nothingKept(null, () =>
      change({ sections: { showUrgent: true, showForYou: false } }),
    );
    expect(shown.sections).toEqual({ showUrgent: true, showForYou: false });
    expect(DEFAULTS.sections).toEqual({ showUrgent: true, showForYou: true });
  });

  it("saves a change made after the answer as usual", async () => {
    const { feed } = await aReads("C", C_COPY, A_ROW, chip("Tennis"));
    expect(upserts).toEqual([]);
    chip("Tennis")();
    await advance(FEED_PREFS_SAVE_DEBOUNCE_MS);
    const next = { ...A_PREFS, preferredSports: ["Soccer", "Tennis"] as Sports };
    expectShown(feed.result.current, next);
    expectOnlyRow("A", next);

    const first = await aReads("C", C_COPY, null, chip("Tennis"));
    change({ sortBy: "nearest" });
    await advance(FEED_PREFS_SAVE_DEBOUNCE_MS);
    expectShown(first.feed.result.current, { ...DEFAULTS, sortBy: "nearest", sortPicked: true });
    expect(upserts.map((u) => [u.user_id, (u.prefs as Prefs).sortBy])).toEqual([
      ["A", "soonest"],
      ["A", "nearest"],
    ]);
  });

  it("a copy whose owner cannot be read (a third account's, claimed by another) behaves the same", async () => {
    for (const row of [A_ROW, null]) {
      cleanup();
      reads.length = 0;
      upserts.length = 0;
      window.localStorage.clear();
      // C's copy; B's read is sent (B's claim makes it unknown-owner) and never answers; then A signs in.
      setFeedPrefsFor("C", C_COPY);
      signIn("B");
      const feed = await mountFeed();
      expect(getFeedPrefsOwner()).toBe("unknown");
      await switchAccount(feed, "A");
      // While A's read is out: A taps a chip, and onboarding's save for A lands.
      chip("Tennis")();
      await onboarding();
      await answer(
        reads.find((r) => r.userId === "A"),
        row,
      );
      await advance(FEED_PREFS_SAVE_DEBOUNCE_MS * 5);
      expectShown(feed.result.current, row ? A_PREFS : DEFAULTS);
      if (row) expect(upserts).toEqual([]);
      else expectOnlyRow("A", DEFAULTS);
    }
  });

  it("the next account on this page, after an account synced and signed out, gets its row or the defaults", async () => {
    for (const row of [B_ROW, null]) {
      cleanup();
      reads.length = 0;
      upserts.length = 0;
      window.localStorage.clear();
      setFeedPrefsFor(null, DEFAULTS);
      signIn("A");
      const feed = await mountFeed();
      await answer(reads[0], A_ROW);
      await switchAccount(feed, "B");
      // While B's read is out: B's profile sports are applied, and B picks a filter.
      change({ preferredSports: ["Basketball"] as Sports, mineFilter: "joined" });
      await answer(reads[1], row);
      await advance(FEED_PREFS_SAVE_DEBOUNCE_MS * 5);
      expectShown(feed.result.current, row ? B_PREFS : DEFAULTS, "B");
      if (row) expect(upserts).toEqual([]);
      else expectOnlyRow("B", DEFAULTS);
    }
  });
});

describe("useFeedPrefsSync: the first read on a copy never synced, or the account's own (controls)", () => {
  it("adopts a copy never synced whole, with what was set during the read, when there is no row", async () => {
    const { feed } = await aReads(null, C_COPY, null, onboarding);
    const adopted = {
      ...C_COPY,
      preferredSports: ["Soccer", "Baseball"] as Sports,
      maxDistanceMi: 5,
    };
    expectShown(feed.result.current, adopted);
    expectOnlyRow("A", adopted);
  });

  it("keeps a chip tapped during the read over the row on the account's own copy, and saves it", async () => {
    const { feed } = await aReads("A", A_PREFS, A_ROW, chip("Tennis"));
    const kept = { ...A_PREFS, preferredSports: ["Soccer", "Tennis"] as Sports };
    expectShown(feed.result.current, kept);
    expectOnlyRow("A", kept);
  });
});
