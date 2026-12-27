// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, renderHook } from "@testing-library/react";

/**
 * The feed's sports follow the profile until the person picks their own, and a pick follows the account to every
 * device: the feed runs the sync and the default together, as here (useFeedPrefsSync, then useFeedSportDefault with its
 * answer). The profile's sports used to be applied while the account's row was still being read, which replaced the
 * sports picked on another device, here and in the account.
 */

type SavedRow = { prefs: Record<string, unknown>; saved_views: unknown[]; updated_at: string };
/** Each read of the feed_preferences row, in the order sent, answered by the test. */
const reads: ((row: SavedRow | null) => void)[] = [];
/** The preferences of each row written, in order. */
const saves: Record<string, unknown>[] = [];
const profile = { sports: ["Soccer"], loaded: true };

vi.mock("@/hooks/use-auth", () => ({
  useAuth: () => ({ user: { id: "A" }, session: SESSION, loading: false }),
}));
vi.mock("@/lib/feed-prefs.functions", () => ({}));
vi.mock("@/lib/user-prefs-store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/user-prefs-store")>()),
  useMyProfileState: () => ({
    profile: { sports: profile.sports.map((name) => ({ name })) },
    loaded: profile.loaded,
  }),
}));
vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    auth: { getSession: async () => ({ data: { session: SESSION }, error: null }) },
    from: () => ({
      select: () => ({
        eq: () => ({
          abortSignal: () => ({
            maybeSingle: () =>
              new Promise((resolve) => {
                reads.push((data) => resolve({ data, error: null }));
              }),
          }),
        }),
      }),
      upsert: async (row: { prefs: Record<string, unknown> }) => {
        saves.push(row.prefs);
        return { error: null };
      },
    }),
  },
}));
const SESSION = { access_token: "token-A", user: { id: "A" } };

const { useFeedPrefsSync, FEED_PREFS_SAVE_DEBOUNCE_MS } =
  await import("@/hooks/use-feed-prefs-sync");
const { useFeedSportDefault } = await import("@/lib/default-sports");
const { DEFAULT_PREFS, getFeedPrefsSnapshot, setFeedPrefs, setFeedPrefsFor } =
  await import("@/lib/user-prefs-store");

type Prefs = typeof DEFAULT_PREFS;
/** Where an earlier build marked, on this device only, that the feed's sports were picked. */
const OLD_MARK = "openrun:sport-choice.feed";
const row = (preferredSports: string[], sportsPicked?: true): SavedRow => ({
  prefs: { ...DEFAULT_PREFS, preferredSports, ...(sportsPicked ? { sportsPicked } : {}) },
  saved_views: [],
  updated_at: "2026-12-01T10:00:00.000Z",
});
const copy = (preferredSports: string[], sportsPicked?: true) =>
  ({ ...DEFAULT_PREFS, preferredSports, ...(sportsPicked ? { sportsPicked } : {}) }) as Prefs;

async function advance(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}
/** Opens the feed; its read is out until `answer`. */
async function openFeed() {
  const feed = renderHook(() => {
    const answered = useFeedPrefsSync();
    useFeedSportDefault(answered);
    return answered;
  });
  await advance(0);
  return {
    ...feed,
    answer: async (saved: SavedRow | null) => {
      await act(async () => {
        reads.at(-1)!(saved);
        await vi.advanceTimersByTimeAsync(0);
      });
    },
  };
}
const shown = () => getFeedPrefsSnapshot().preferredSports;
const saved = () => advance(FEED_PREFS_SAVE_DEBOUNCE_MS).then(() => saves.at(-1));

beforeEach(() => {
  vi.useFakeTimers();
  reads.length = 0;
  saves.length = 0;
  profile.sports = ["Soccer"];
  profile.loaded = true;
  window.localStorage.clear();
  setFeedPrefsFor(null, DEFAULT_PREFS);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("a new device", () => {
  it("shows the sports picked on another one, and leaves the account's as they are", async () => {
    const feed = await openFeed();
    await advance(5_000);
    // The row is still being read: whether the sports were picked is not known yet.
    expect(feed.result.current).toBe(false);
    expect(shown()).toEqual([]);

    await feed.answer(row(["Golf"], true));
    expect(feed.result.current).toBe(true);
    expect(shown()).toEqual(["Golf"]);
    await advance(10_000);
    expect(shown()).toEqual(["Golf"]);
    expect(saves).toEqual([]);
  });

  it("keeps every sport when that was the pick", async () => {
    const feed = await openFeed();
    await feed.answer(row([], true));
    await advance(10_000);
    expect(shown()).toEqual([]);
    expect(saves).toEqual([]);
  });

  it("takes the profile's sports when none were picked, whichever answers last, without calling that a pick", async () => {
    const feed = await openFeed();
    await feed.answer(row(["Basketball"]));
    expect(shown()).toEqual(["Soccer"]);
    expect(await saved()).toMatchObject({ preferredSports: ["Soccer"] });
    expect(saves.at(-1)).not.toHaveProperty("sportsPicked");
    feed.unmount();

    profile.loaded = false;
    const again = await openFeed();
    await again.answer(row(["Basketball"]));
    expect(shown()).toEqual(["Basketball"]);
    profile.loaded = true;
    again.rerender();
    expect(shown()).toEqual(["Soccer"]);
  });

  it("is the account's first: the profile's sports, saved", async () => {
    const feed = await openFeed();
    await feed.answer(null);
    expect(shown()).toEqual(["Soccer"]);
    expect(await saved()).toMatchObject({ preferredSports: ["Soccer"] });
  });
});

describe("later changes to the profile's sports", () => {
  it("reach a feed that follows them", async () => {
    const feed = await openFeed();
    await feed.answer(row(["Soccer"]));
    profile.sports = ["Soccer", "Tennis"];
    feed.rerender();
    expect(shown()).toEqual(["Soccer", "Tennis"]);
  });

  it("never replace a pick, which the account keeps with the sports", async () => {
    const feed = await openFeed();
    await feed.answer(row(["Soccer"]));
    act(() => {
      setFeedPrefs({ ...copy(["Golf"]), sportsPicked: true });
    });
    expect(await saved()).toMatchObject({ preferredSports: ["Golf"], sportsPicked: true });
    profile.sports = ["Soccer", "Tennis"];
    feed.rerender();
    await advance(10_000);
    expect(shown()).toEqual(["Golf"]);
    expect(saves).toHaveLength(1);
  });
});

describe("a pick and a list that only follows the profile", () => {
  it("the pick made here stays when a feed that did not know of it saved the profile's sports since", async () => {
    setFeedPrefsFor("A", copy(["Golf"], true), copy(["Golf"], true));
    const feed = await openFeed();
    await feed.answer(row(["Soccer"]));
    expect(shown()).toEqual(["Golf"]);
    expect(await saved()).toMatchObject({ preferredSports: ["Golf"], sportsPicked: true });
  });

  it("the pick made on another device stays when the profile's sports set here were never saved", async () => {
    // The tab was closed just after the feed had followed the profile: the row still held Basketball then.
    setFeedPrefsFor("A", copy(["Soccer"]), copy(["Basketball"]));
    const feed = await openFeed();
    await feed.answer(row(["Golf"], true));
    expect(shown()).toEqual(["Golf"]);
    await advance(10_000);
    expect(shown()).toEqual(["Golf"]);
    expect(saves).toEqual([]);
  });

  it.each([
    ["follow the profile", undefined],
    ["were picked on another device", true as const],
  ])(
    "every sport, picked while the row is read, stays when the row's sports %s",
    async (_name, elsewhere) => {
      const feed = await openFeed();
      act(() => {
        setFeedPrefs({ ...getFeedPrefsSnapshot(), preferredSports: [], sportsPicked: true });
      });
      await feed.answer(row(["Golf"], elsewhere));
      expect(shown()).toEqual([]);
      expect(await saved()).toMatchObject({ preferredSports: [], sportsPicked: true });
    },
  );

  it("a link opened while the row is read still shows its sport", async () => {
    const feed = await openFeed();
    act(() => {
      setFeedPrefs({ ...getFeedPrefsSnapshot(), preferredSports: ["Tennis"] });
    });
    await feed.answer(row(["Golf"], true));
    await advance(10_000);
    expect(shown()).toEqual(["Tennis"]);
  });

  it("the later of two picks stays", async () => {
    // Golf was picked here and saved; Tennis on another device since.
    setFeedPrefsFor("A", copy(["Golf"], true), copy(["Golf"], true));
    const feed = await openFeed();
    await feed.answer(row(["Tennis"], true));
    expect(shown()).toEqual(["Tennis"]);
    feed.unmount();
    // Basketball was picked here, and its save never reached the account.
    setFeedPrefsFor("A", copy(["Basketball"], true), copy(["Tennis"], true));
    const again = await openFeed();
    await again.answer(row(["Tennis"], true));
    expect(shown()).toEqual(["Basketball"]);
    expect(await saved()).toMatchObject({ preferredSports: ["Basketball"], sportsPicked: true });
  });
});

describe("a pick an earlier build marked on this device", () => {
  it("stays, and moves into the account's copy", async () => {
    window.localStorage.setItem(OLD_MARK, "1");
    setFeedPrefsFor("A", copy(["Golf"]), copy(["Golf"]));
    const feed = await openFeed();
    await feed.answer(row(["Golf"]));
    expect(shown()).toEqual(["Golf"]);
    expect(await saved()).toMatchObject({ preferredSports: ["Golf"], sportsPicked: true });
    expect(window.localStorage.getItem(OLD_MARK)).toBeNull();
  });

  it("stays when another device, without the mark, saved the profile's sports to the account", async () => {
    window.localStorage.setItem(OLD_MARK, "1");
    setFeedPrefsFor("A", copy(["Golf"]), copy(["Golf"]));
    const feed = await openFeed();
    await feed.answer(row(["Soccer"]));
    expect(shown()).toEqual(["Golf"]);
    expect(await saved()).toMatchObject({ preferredSports: ["Golf"], sportsPicked: true });
  });

  it("does not replace what was picked on another device since", async () => {
    window.localStorage.setItem(OLD_MARK, "1");
    setFeedPrefsFor("A", copy(["Golf"]), copy(["Golf"]));
    const feed = await openFeed();
    await feed.answer(row(["Tennis"], true));
    expect(shown()).toEqual(["Tennis"]);
    await advance(10_000);
    expect(saves).toEqual([]);
  });

  it("keeps a change that had not reached the account before the update", async () => {
    window.localStorage.setItem(OLD_MARK, "1");
    // Golf was picked just before the page was closed: the row still held Basketball.
    setFeedPrefsFor("A", copy(["Golf"]), copy(["Basketball"]));
    const feed = await openFeed();
    await feed.answer(row(["Basketball"]));
    expect(shown()).toEqual(["Golf"]);
    expect(await saved()).toMatchObject({ preferredSports: ["Golf"], sportsPicked: true });
  });

  it("goes with a copy never synced to the account's first row", async () => {
    window.localStorage.setItem(OLD_MARK, "1");
    setFeedPrefsFor(null, copy(["Golf"]));
    const feed = await openFeed();
    await feed.answer(null);
    expect(shown()).toEqual(["Golf"]);
    expect(saves.at(-1)).toMatchObject({ preferredSports: ["Golf"], sportsPicked: true });
  });

  it("is not the next account's: it goes with the other account's copy", async () => {
    window.localStorage.setItem(OLD_MARK, "1");
    setFeedPrefsFor("C", copy(["Golf"]));
    const feed = await openFeed();
    await feed.answer(row(["Basketball"]));
    expect(shown()).toEqual(["Soccer"]);
    expect(await saved()).toMatchObject({ preferredSports: ["Soccer"] });
    expect(saves.at(-1)).not.toHaveProperty("sportsPicked");
    expect(window.localStorage.getItem(OLD_MARK)).toBeNull();
  });
});
