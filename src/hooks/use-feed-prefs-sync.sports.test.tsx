// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, renderHook, screen } from "@testing-library/react";

/**
 * The feed's sports follow the profile until the person picks their own, and a pick follows the account to every
 * device: the feed runs the sync and the default together, as here (useFeedPrefsSync, then useFeedSportDefault with its
 * answer). The profile's sports used to be applied while the account's row was still being read, which replaced the
 * sports picked on another device, here and in the account.
 *
 * A link's sports ("Find tennis games") are shown for the visit and never saved (useShownFeedPrefs), and so are the
 * order and the distance in a shared address. They used to be written into the saved settings, where the profile's
 * sports then replaced them, or where they replaced a pick. The feed itself, with its address, is in
 * src/routes/feed-sport-links.test.tsx.
 */

type SavedRow = { prefs: Record<string, unknown>; saved_views: unknown[]; updated_at: string };
/** Each read of the feed_preferences row, in the order sent, answered by the test. */
const reads: ((row: SavedRow | null) => void)[] = [];
/** The preferences of each row written, in order. */
const saves: Record<string, unknown>[] = [];
const profile = { sports: ["Soccer"], loaded: true };
const signedIn = { id: "A" };
/** What the history entry says of the feed's address: the feed wrote it itself, or a link did. */
const entry: { state: { ownSports?: true } } = { state: {} };

vi.mock("@tanstack/react-router", () => ({
  useRouter: () => ({ state: { location: { state: entry.state } } }),
}));
vi.mock("@/hooks/use-auth", () => ({
  useAuth: () => ({ user: { id: signedIn.id }, session: sessionOf(signedIn.id), loading: false }),
}));
vi.mock("@/lib/feed-prefs.functions", () => ({}));
vi.mock("@/components/DistanceSlider", () => ({ DistanceSlider: () => null }));
vi.mock("@/lib/user-prefs-store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/user-prefs-store")>()),
  useMyProfileState: () => ({
    profile: { sports: profile.sports.map((name) => ({ name })) },
    loaded: profile.loaded,
  }),
  useMyProfile: () => ({ city: "Austin" }),
}));
vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    auth: { getSession: async () => ({ data: { session: sessionOf(signedIn.id) }, error: null }) },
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
const sessions: Record<string, { access_token: string; user: { id: string } }> = {};
/** One object for an account, as the client keeps it. */
const sessionOf = (id: string) => (sessions[id] ??= { access_token: `token-${id}`, user: { id } });

const { useFeedPrefsSync, FEED_PREFS_SAVE_DEBOUNCE_MS } =
  await import("@/hooks/use-feed-prefs-sync");
const { useFeedSportDefault, useShownFeedPrefs } = await import("@/lib/default-sports");
const { feedSearchSchema } = await import("@/lib/feed-search");
const { FeedPreferencesBody, FeedViewsRow } =
  await import("@/components/feed/FeedPreferencesSheet");
const { DEFAULT_PREFS, getFeedPrefsSnapshot, setFeedPrefs, setFeedPrefsFor } =
  await import("@/lib/user-prefs-store");

type Prefs = typeof DEFAULT_PREFS;
/** The address with these sports, as the page reads it. */
const naming = (sports: string[], others: object = {}) =>
  feedSearchSchema.parse({ sport: sports.join(), ...others });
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
/** Opens the feed, with the sports a link put in its address, or the feed itself; its read is out until `answer`. */
async function openFeed(address: string[] = [], by: "link" | "feed" = "link") {
  entry.state = by === "feed" ? { ownSports: true } : {};
  const feed = renderHook(
    (props) => {
      const visit = useShownFeedPrefs(naming(props.address));
      const answered = useFeedPrefsSync();
      useFeedSportDefault(answered);
      return { answered, ...visit };
    },
    { initialProps: { address } },
  );
  await advance(0);
  return {
    ...feed,
    /** Renders the open feed again, with what its address has by then. */
    rerender: (now = address) => feed.rerender({ address: now }),
    /** The sports the feed shows. */
    sports: () => feed.result.current.prefs.preferredSports as string[],
    /** Whether they are a link's. */
    fromLink: () => "preferredSports" in feed.result.current.link,
    change: (next: Partial<Prefs>) => act(() => feed.result.current.change(next)),
    answer: async (saved: SavedRow | null) => {
      await act(async () => {
        reads.at(-1)!(saved);
        await vi.advanceTimersByTimeAsync(0);
      });
    },
  };
}
/** The saved sports, which the feed shows unless a link asked for others. */
const shown = () => getFeedPrefsSnapshot().preferredSports as string[];
const saved = () => advance(FEED_PREFS_SAVE_DEBOUNCE_MS).then(() => saves.at(-1));

beforeEach(() => {
  vi.useFakeTimers();
  reads.length = 0;
  saves.length = 0;
  profile.sports = ["Soccer"];
  profile.loaded = true;
  signedIn.id = "A";
  entry.state = {};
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
    expect(feed.result.current.answered).toBe(false);
    expect(shown()).toEqual([]);

    await feed.answer(row(["Golf"], true));
    expect(feed.result.current.answered).toBe(true);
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

describe("a link's sports", () => {
  it.each([
    ["follow the profile", row(["Soccer"]), ["Soccer"]],
    ["were picked", row(["Golf"], true), ["Golf"]],
    ["were never saved", null, ["Soccer"]],
  ])(
    "stay for the visit when the account's %s, which are back on the next one",
    async (_name, saved, own) => {
      const feed = await openFeed(["Tennis"]);
      expect(feed.sports()).toEqual(["Tennis"]);
      await feed.answer(saved);
      await advance(10_000);
      expect(feed.sports()).toEqual(["Tennis"]);
      expect(feed.fromLink()).toBe(true);
      // A profile edited meanwhile does not end the visit either.
      profile.sports = [...profile.sports, "Volleyball"];
      feed.rerender();
      await advance(10_000);
      expect(feed.sports()).toEqual(["Tennis"]);
      profile.sports = ["Soccer"];
      feed.rerender();
      await advance(10_000);
      // Nothing of the link is saved.
      expect(shown()).toEqual(own);
      expect(JSON.stringify(saves)).not.toContain("Tennis");
      feed.unmount();

      const next = await openFeed();
      expect(next.sports()).toEqual(own);
      expect(next.fromLink()).toBe(false);
    },
  );

  it("are still there after a reload, or on the way back from a game", async () => {
    setFeedPrefsFor("A", copy(["Soccer"]), copy(["Soccer"]));
    const feed = await openFeed(["Tennis"]);
    await feed.answer(row(["Soccer"]));
    feed.unmount();
    const again = await openFeed(["Tennis"]);
    await again.answer(row(["Soccer"]));
    await advance(10_000);
    expect(again.sports()).toEqual(["Tennis"]);
  });

  it("are the ones asked for, also when they are among the profile's", async () => {
    profile.sports = ["Soccer", "Tennis"];
    setFeedPrefsFor("A", copy(["Soccer", "Tennis"]), copy(["Soccer", "Tennis"]));
    const feed = await openFeed(["Tennis"]);
    await feed.answer(row(["Soccer", "Tennis"]));
    await advance(10_000);
    expect(feed.sports()).toEqual(["Tennis"]);
  });

  it("stay when this device had the same ones saved, and others were picked elsewhere since", async () => {
    setFeedPrefsFor("A", copy(["Tennis"], true), copy(["Tennis"], true));
    const feed = await openFeed(["Tennis"]);
    await feed.answer(row(["Golf"], true));
    await advance(10_000);
    expect(feed.sports()).toEqual(["Tennis"]);
    expect(shown()).toEqual(["Golf"]);
  });

  it("give way to the feed opened again without them: a tap on Home", async () => {
    const feed = await openFeed(["Tennis"]);
    await feed.answer(row(["Golf"], true));
    feed.rerender([]);
    expect(feed.sports()).toEqual(["Golf"]);
    // The feed puts its own sports in the address, which does not start a visit.
    feed.rerender(["Golf"]);
    expect(feed.sports()).toEqual(["Golf"]);
    expect(feed.fromLink()).toBe(false);
  });

  it.each([
    ["a sport tapped on top of them", ["Tennis", "Golf"]],
    ["All sports", []],
  ])("give way to a pick, which is saved: %s", async (_name, picked) => {
    const feed = await openFeed(["Tennis"]);
    await feed.answer(row(["Soccer"]));
    feed.change({ preferredSports: picked as Prefs["preferredSports"], sportsPicked: true });
    expect(feed.sports()).toEqual(picked);
    expect(feed.fromLink()).toBe(false);
    expect(await saved()).toMatchObject({ preferredSports: picked, sportsPicked: true });
    feed.rerender(picked);
    await advance(10_000);
    expect(feed.sports()).toEqual(picked);
  });

  it("are not saved with another setting changed during the visit", async () => {
    const feed = await openFeed(["Tennis"]);
    await feed.answer(row(["Golf"], true));
    feed.change({ sortBy: "nearest", sortPicked: true });
    expect(feed.result.current.prefs).toMatchObject({
      preferredSports: ["Tennis"],
      sortBy: "nearest",
    });
    expect(await saved()).toMatchObject({
      preferredSports: ["Golf"],
      sportsPicked: true,
      sortBy: "nearest",
    });
  });
});

describe("the feed's own sports in its address, on a reload or on the way back", () => {
  /** The address the feed left behind, showing these sports. */
  async function visited(saved: SavedRow) {
    const feed = await openFeed();
    await feed.answer(saved);
    const address = feed.sports();
    feed.unmount();
    return address;
  }

  it("go on following the profile", async () => {
    const address = await visited(row(["Soccer"]));
    expect(address).toEqual(["Soccer"]);
    profile.sports = ["Soccer", "Tennis"];
    const feed = await openFeed(address, "feed");
    await feed.answer(row(["Soccer"]));
    expect(feed.sports()).toEqual(["Soccer", "Tennis"]);
    expect(feed.fromLink()).toBe(false);
  });

  it("give way to the ones picked on another device since", async () => {
    const address = await visited(row(["Golf"], true));
    const feed = await openFeed(address, "feed");
    await feed.answer(row(["Basketball"], true));
    expect(feed.sports()).toEqual(["Basketball"]);
  });

  it("give way to the ones picked in Edit profile since", async () => {
    const address = await visited(row(["Golf"], true));
    act(() => {
      setFeedPrefs(copy(["Basketball"], true));
    });
    const feed = await openFeed(address, "feed");
    expect(feed.sports()).toEqual(["Basketball"]);
    await feed.answer(row(["Basketball"], true));
    expect(feed.sports()).toEqual(["Basketball"]);
  });

  it("give way to the next account's, signed in there", async () => {
    const address = await visited(row(["Golf"], true));
    signedIn.id = "B";
    const feed = await openFeed(address, "feed");
    await feed.answer(row(["Basketball"], true));
    expect(feed.sports()).toEqual(["Basketball"]);
  });
});

describe("the feed's filters while a link's sports are shown", () => {
  const VIEW = {
    id: "v1",
    name: "Golf nearby",
    filters: {
      preferredSports: ["Golf"],
      maxDistanceMi: 10,
      distanceUnit: "auto",
      sortBy: "nearest",
      moneyFilter: "all",
      mineFilter: "all",
    },
    createdAt: "2026-11-01T10:00:00.000Z",
  };
  /** The feed's filter sheet, in a feed that a link for tennis opened. The account picked golf. */
  async function openSheet(prefs: Record<string, unknown> = {}, others: object = {}) {
    function Feed() {
      const visit = useShownFeedPrefs(naming(["Tennis"], others));
      const answered = useFeedPrefsSync();
      useFeedSportDefault(answered);
      return (
        <>
          <p data-testid="sports">{visit.prefs.preferredSports.join(", ")}</p>
          <FeedViewsRow shown={visit} compact />
          <FeedPreferencesBody shown={visit} />
        </>
      );
    }
    render(<Feed />);
    await advance(0);
    const golf = row(["Golf"], true);
    await act(async () => {
      reads.at(-1)!({ ...golf, prefs: { ...golf.prefs, ...prefs }, saved_views: [VIEW] });
      await vi.advanceTimersByTimeAsync(0);
    });
  }
  const sports = () => screen.getByTestId("sports").textContent;
  const tap = (name: string | RegExp, at = 0) =>
    fireEvent.click(screen.getAllByRole("button", { name })[at]!);

  it("change what they say, and leave the person's own sports saved", async () => {
    await openSheet();
    tap("Nearest first");
    tap("Free only");
    expect(sports()).toBe("Tennis");
    expect(await saved()).toMatchObject({
      preferredSports: ["Golf"],
      sportsPicked: true,
      sortBy: "nearest",
      sortPicked: true,
      moneyFilter: "free",
    });
  });

  it("start from the sports shown when a sport is tapped, and save that as the pick", async () => {
    await openSheet();
    tap(/Soccer/);
    expect(sports()).toBe("Tennis, Soccer");
    expect(await saved()).toMatchObject({
      preferredSports: ["Tennis", "Soccer"],
      sportsPicked: true,
    });
  });

  it("save a view with the sports shown, which are the person's pick from then on", async () => {
    await openSheet();
    tap("Save current");
    tap("Save view");
    const row = await saved();
    expect(row).toMatchObject({ preferredSports: ["Tennis"], sportsPicked: true });
    expect(sports()).toBe("Tennis");
    const { savedViews, activeViewId } = getFeedPrefsSnapshot();
    expect(savedViews.map((v) => v.filters.preferredSports)).toEqual([["Golf"], ["Tennis"]]);
    expect(savedViews.at(-1)!.id).toBe(activeViewId);
  });

  it("put the sports shown in the saved view that is updated, and make them the pick", async () => {
    await openSheet({ activeViewId: "v1", maxDistanceMi: 10 });
    tap("Update saved view with current filters");
    expect(await saved()).toMatchObject({ preferredSports: ["Tennis"], sportsPicked: true });
    expect(getFeedPrefsSnapshot().savedViews[0]!.filters.preferredSports).toEqual(["Tennis"]);
  });

  it("save a view with the order and the distance a link asked for too, and leave its section to the visit", async () => {
    await openSheet({ maxDistanceMi: 25 }, { sort: "nearest", dist: 3, urgent: false });
    tap("Save current");
    tap("Save view");
    expect(await saved()).toMatchObject({
      sortBy: "nearest",
      sortPicked: true,
      maxDistanceMi: 3,
      sections: { showUrgent: true },
    });
    expect(getFeedPrefsSnapshot().savedViews.at(-1)!.filters).toMatchObject({
      preferredSports: ["Tennis"],
      sortBy: "nearest",
      maxDistanceMi: 3,
    });
  });

  it.each(["Golf nearby", "Clear all filters"])(
    "leave a section the link turned off to the visit: %s",
    async (button) => {
      await openSheet({}, { urgent: false });
      tap(button);
      expect((await saved())!.sections).toEqual({ showUrgent: true, showForYou: true });
      // And one that is turned back on is the person's.
      tap(/Needs players now/);
      tap(/"For you" list/);
      expect((await saved())!.sections).toEqual({ showUrgent: true, showForYou: false });
    },
  );

  it("delete a view without touching the sports", async () => {
    await openSheet();
    tap("Delete view Golf nearby");
    expect(sports()).toBe("Tennis");
    expect(await saved()).toMatchObject({ preferredSports: ["Golf"], sportsPicked: true });
    expect(getFeedPrefsSnapshot().savedViews).toEqual([]);
  });

  it.each([
    ["a saved view", "Golf nearby", "Golf"],
    ["Clear all filters", "Clear all filters", ""],
  ])("end the link's sports: %s", async (_name, button, then) => {
    await openSheet();
    tap(button);
    expect(sports()).toBe(then);
    await advance(10_000);
    expect(sports()).toBe(then);
  });
});
