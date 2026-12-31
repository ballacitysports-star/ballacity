// @vitest-environment jsdom
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  type AnyRoute,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";

/**
 * What stands on Home and in which order (docs/design/home-feed.md): the page itself, with each block of it reduced to
 * its name. What the blocks show is in their own tests.
 */

const world = vi.hoisted(() => ({
  games: [] as Record<string, unknown>[],
  gamesChanged: new Set<() => void>(),
  city: "Brooklyn",
  /** Where a city is that the app does not know by itself. */
  geocode: vi.fn(),
  observers: [] as { seen: () => void; target?: Element }[],
  /** The switches of tryouts and clinics, and of those that venues list. */
  events: async () => true,
  venueEvents: async () => false,
}));

vi.mock("@/hooks/use-auth", () => {
  const user = { id: "A" };
  return { useAuth: () => ({ user, session: { access_token: "A", user }, loading: false }) };
});
vi.mock("@/lib/feed-prefs.functions", () => ({}));
vi.mock("@/lib/geocode.functions", () => ({ geocodeAddress: world.geocode }));
vi.mock("@/integrations/supabase/client", () => ({ supabase: {} }));
vi.mock("@/hooks/use-feed-prefs-sync", () => ({ useFeedPrefsSync: () => true }));
vi.mock("@/lib/user-prefs-store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/user-prefs-store")>()),
  useMyProfileState: () => ({ profile: { sports: [] }, loaded: true }),
  useMyProfile: () => ({ city: world.city, sports: [] }),
}));
vi.mock("@/lib/hosted-games-store", async () => {
  const { useSyncExternalStore } = await import("react");
  const subscribe = (changed: () => void) => {
    world.gamesChanged.add(changed);
    return () => world.gamesChanged.delete(changed);
  };
  return {
    HOSTED_GAMES_READ_DEADLINE_MS: 10_000,
    fetchMyHiddenGames: async () => [],
    retryHostedGames: () => {},
    useHostedGames: () => useSyncExternalStore(subscribe, () => world.games),
    useHostedGamesPagesSent: () => 0,
    useHostedGamesStatus: () => "ready",
  };
});
vi.mock("@/lib/games-store", () => ({
  retryRosterLoad: () => {},
  useJoinedGameIds: () => ["g2"],
  useRosterLoadState: () => "ready",
}));
vi.mock("@/hooks/use-parent-mode", () => ({ useParentMode: () => ({ upcomingOnMe: true }) }));
vi.mock("@/lib/notifications", () => ({ useUnreadNotificationCount: () => 0 }));
vi.mock("@/lib/events-read", () => ({
  isAppSwitchOn: () => world.venueEvents(),
  isEventsV2Enabled: () => world.events(),
}));
vi.mock("@/components/DistanceSlider", () => ({ DistanceSlider: () => null }));
vi.mock("@/components/UserAvatar", () => ({ MyAvatar: () => null }));
vi.mock("@/components/home/NeedsActionStrip", () => ({
  NeedsActionStrip: () => <p>[needs you now]</p>,
}));
vi.mock("@/components/home/AvailabilityHome", () => ({
  AvailabilityHome: () => <p>[I'm available]</p>,
  HomeShortcuts: ({ onFindGames }: { onFindGames: () => void }) => (
    <button onClick={onFindGames}>[shortcuts]</button>
  ),
}));
vi.mock("@/components/home/KidsUpcomingSection", () => ({
  KidsUpcomingSection: () => <p>[kids]</p>,
}));
vi.mock("@/components/home/HomeInsert", () => ({
  HomeInsert: (
    p: Record<"gamesBelow" | "dayPicked" | "switchesWaiting" | "findingPlace", boolean>,
  ) => (
    <p>{`[tryouts, posts${p.gamesBelow ? "; games below" : ""}${p.dayPicked ? "; a day" : ""}${p.switchesWaiting ? "; not known yet" : ""}${p.findingPlace ? "; held in place" : ""}]`}</p>
  ),
}));
vi.mock("@/components/LocationAccessDialog", () => ({
  LocationAccessDialog: ({ open }: { open: boolean }) => (open ? <p>[the place dialog]</p> : null),
}));
vi.mock("@/components/FilterBar", () => ({
  FilterBar: (p: { chips: ReactNode; q: string; onQChange: (q: string) => void }) => (
    <>
      <p>[search]</p>
      <input aria-label="Search" value={p.q} onChange={(e) => p.onQChange(e.target.value)} />
      {p.chips}
    </>
  ),
  FiltersOnRow: ({ count }: { count: number }) => (count > 0 ? <p>{`[${count} on]`}</p> : null),
}));
vi.mock("@/components/GameCard", () => ({
  GameCard: ({ game }: { game: { id: string } }) => <p>{game.id}</p>,
  GameCardSkeleton: () => <p>[placeholder]</p>,
}));
vi.mock("@/components/PlayMapView", () => ({
  PlayMapView: ({ items }: { items: unknown[] }) => <p>{`[map of ${items.length}]`}</p>,
}));
vi.mock("@/components/public/SignedOutPreview", () => ({ SignedOutPreview: () => null }));

const { Route: FeedRoute } = await import("@/routes/_tabs.feed");
const { DEFAULT_PREFS, getFeedPrefsSnapshot, setFeedPrefs } =
  await import("@/lib/user-prefs-store");
const { __resetViewerLocationForTests, setManualViewerLocation } = await import("@/lib/geo");

const root = createRootRoute();
const feed = FeedRoute.update({
  id: "/feed",
  path: "/feed",
  getParentRoute: () => root,
} as never) as unknown as AnyRoute;
const create = createRoute({ getParentRoute: () => root, path: "/create" });

const settle = async () => {
  for (let i = 0; i < 6; i++) await act(() => new Promise((resolve) => setTimeout(resolve, 5)));
};
async function load(at = "/feed", { leftAt }: { leftAt?: number } = {}) {
  const history = createMemoryHistory({ initialEntries: [at] });
  // As after a reload: the page was left further down on this very entry (use-scroll-restore.ts).
  if (leftAt !== undefined)
    window.sessionStorage.setItem(
      "openrun:scroll:feed",
      JSON.stringify([{ at: history.location.state.__TSR_key, y: leftAt }]),
    );
  const router = createRouter({ routeTree: root.addChildren([feed, create]), history });
  const client = new QueryClient({ defaultOptions: { queries: { retryDelay: 0 } } });
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router as never} />
    </QueryClientProvider>,
  );
  await settle();
  return history;
}
const tap = async (name: string | RegExp) => {
  fireEvent.click(screen.getByRole("button", { name }));
  await settle();
};
const search = async (value: string) => {
  fireEvent.change(screen.getByLabelText("Search"), { target: { value } });
  await settle();
};

/** The page from top to bottom: its blocks, its headings, the place and count, and its games. */
const page = () =>
  [...document.body.querySelectorAll("p, h2, button, [role=radiogroup], [role=group]")]
    .map((el) => el.getAttribute("aria-label") ?? el.textContent ?? "")
    .map((text) => text.replace(/\s*·\s*/g, " · "))
    .filter((text) =>
      /^\[|^g-?\d+$|games|results|What to show|Filter by sport|Which day| · \d+ game/i.test(text),
    );
const games = () => page().filter((text) => /^g-?\d+$/.test(text));

const HOUR = 60 * 60_000;
// Friday, noon in New York.
const NOW = Date.parse("2026-07-10T12:00:00-04:00");
const game = (n: number, over: Record<string, unknown> = {}) => ({
  id: `g${n}`,
  title: `Run ${n}`,
  sport: "Basketball",
  date: new Date(NOW + n * HOUR).toISOString(),
  durationMin: 90,
  location: "Pier 2, Brooklyn",
  host: { name: "Sam" },
  joined: 1,
  maxPlayers: 10,
  price: 0,
  ...over,
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
  world.city = "Brooklyn";
  world.games = [5, 3, 1, 2, 4].map((n) => game(n));
  world.observers = [];
  world.events = async () => true;
  world.venueEvents = async () => false;
  window.localStorage.clear();
  window.sessionStorage.clear();
  __resetViewerLocationForTests();
  window.scrollTo = (() => {}) as typeof window.scrollTo;
  Element.prototype.scrollIntoView = vi.fn();
  setFeedPrefs(DEFAULT_PREFS);
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      mine: (typeof world.observers)[number];
      constructor(cb: (entries: { isIntersecting: boolean }[]) => void) {
        this.mine = { seen: () => cb([{ isIntersecting: true }]) };
      }
      observe(target: Element) {
        this.mine.target = target;
        world.observers.push(this.mine);
      }
      unobserve() {}
      disconnect() {
        world.observers = world.observers.filter((o) => o !== this.mine);
      }
    },
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("the order of Home", () => {
  it("is the same for everyone: the first three games, the soonest first, come before tryouts and posts", async () => {
    await load();
    expect(page()).toEqual([
      "[I'm available]",
      "[needs you now]",
      "[kids]",
      "[shortcuts]",
      "What to show",
      "Games near you",
      "Brooklyn · 5 games · Change",
      "[search]",
      "Filter by sport",
      "Which day",
      "g1",
      "g2",
      "g3",
      "[tryouts, posts; games below]",
      "g4",
      "g5",
    ]);
  });

  it("keeps the results of a search together, and the posts after them", async () => {
    await load();
    await search("run");
    expect(page().slice(5)).toEqual([
      '5 results for "run"',
      "Brooklyn · 5 games · Change",
      "[search]",
      "Filter by sport",
      "Which day",
      ..."g1 g2 g3 g4 g5".split(" "),
      "[tryouts, posts]",
    ]);
  });

  it("keeps the member's own games together", async () => {
    setFeedPrefs({ ...DEFAULT_PREFS, mineFilter: "joined" });
    await load();
    expect(page().slice(5)).toEqual([
      "Games you joined",
      "Brooklyn · 1 game · Change",
      "[search]",
      "Filter by sport",
      "Which day",
      "g2",
      "[tryouts, posts]",
    ]);
  });

  it("is one list for pickup games alone, and no games for the other types, which go by the sports as well", async () => {
    await load("/feed?type=pickup");
    expect(games()).toHaveLength(5);
    expect(page().at(-1)).toBe("[tryouts, posts]");
    cleanup();
    await load("/feed?type=tryouts");
    expect(page().slice(4)).toEqual(["What to show", "Filter by sport", "[tryouts, posts]"]);
    fireEvent.click(screen.getByRole("button", { name: /Tennis/ }));
    expect(getFeedPrefsSnapshot()).toMatchObject({
      preferredSports: ["Tennis"],
      sportsPicked: true,
    });
  });

  it("puts the map in the place of the games, with the days and the filters that are on", async () => {
    await load("/feed?view=map&day=today");
    expect(page().slice(5)).toEqual([
      "Games near you",
      "Brooklyn · 5 games · Change",
      "[1 on]",
      "Which day",
      "[map of 5]",
      "[tryouts, posts; a day]",
    ]);
  });

  // Which tryouts there are to show depends on both.
  it("lets the tryouts wait for the switches of the events, and of the venues' events", async () => {
    let answer = (_on: boolean) => {};
    const asked = () => new Promise<boolean>((resolve) => (answer = resolve));
    world.events = asked;
    world.venueEvents = asked;
    const waiting = () => page().includes("[tryouts, posts; games below; not known yet]");
    await load();
    expect(waiting()).toBe(true);
    answer(true);
    await settle();
    expect(waiting()).toBe(true);
    answer(false);
    await settle();
    expect(waiting()).toBe(false);
    expect(page()).toContain("[tryouts, posts; games below]");
  });

  it("tells what stands between the games when the page is held where it was left", async () => {
    // Home writes its whole address, and a reload starts from that.
    const { location } = await load();
    expect(page()).toContain("[tryouts, posts; games below]");
    cleanup();
    await load(location.href, { leftAt: 900 });
    expect(page()).toContain("[tryouts, posts; games below; held in place]");
  });

  it("is the finished games alone, with none of the blocks and no days, on their list", async () => {
    world.games = [game(1), game(-30), game(-4)];
    await load("/feed?tab=archive&day=today");
    expect(page()).toEqual(["[search]", "Filter by sport", "g-4", "g-30"]);
  });
});

describe("the heading over the games", () => {
  it("says near you only when the first ones are in the member's city or within reach", async () => {
    world.games[2] = game(1, { location: "Austin" });
    await load();
    expect(page()).toContain("Upcoming games");
    cleanup();
    world.city = "";
    world.games = [game(1)];
    await load();
    expect(page()).toContain("Upcoming games");
  });
});

describe("where distances are measured from", () => {
  /** The line over the list: the place, the count and the way to change it. */
  const line = () => document.querySelector("#feed-games button")!;
  const place = () => line().textContent!.replace(/\s*·\s*/g, " · ");
  // About 3 and 9 miles from the middle of Brooklyn, one in Atlanta, and one whose place is not known.
  const near = game(4, { lat: 40.72, lng: -73.95 });
  const across = game(3, { lat: 40.8, lng: -73.97 });
  const atlanta = game(1, { lat: 33.75, lng: -84.39, location: "Atlanta" });
  const unknown = game(2, { location: "Prospect Park, Brooklyn" });
  beforeEach(() => {
    world.games = [near, across, atlanta, unknown];
  });

  it("is the member's city, and a tap on the line changes it", async () => {
    await load();
    expect(place()).toBe("Brooklyn · 4 games · Change");
    fireEvent.click(line());
    await settle();
    expect(page()).toContain("[the place dialog]");
  });

  it("is the place the member set, over their city", async () => {
    await load();
    act(() => setManualViewerLocation({ lat: 33.75, lng: -84.39 }, "Atlanta"));
    await settle();
    expect(place()).toBe("Atlanta · 4 games · Change");
    // Away from home, a game that names the city on the profile is not near.
    world.games = [unknown];
    cleanup();
    await load();
    expect(page()).toContain("Upcoming games");
  });

  it("is their city while that is looked up, and not once it cannot be found", async () => {
    let answer = () => {};
    const asked = new Promise<void>((resolve) => (answer = resolve));
    world.geocode.mockImplementation(() => asked.then(() => Promise.reject(new Error("none"))));
    world.city = "Sprngfield";
    await load();
    expect(place()).toBe("Sprngfield · 4 games · Change");
    answer();
    await settle();
    // Nothing is measured from it: the filters ask for a place too.
    expect(place()).toBe("Set location · 4 games");
  });

  it("the distance filter and Nearest first work from the city alone", async () => {
    setFeedPrefs({ ...DEFAULT_PREFS, maxDistanceMi: 5, sortBy: "nearest", sortPicked: true });
    await load();
    // Atlanta and the far side are left out; a game that cannot be measured is not hidden, and comes last.
    expect(games()).toEqual(["g4", "g2"]);
    expect(page()).toContain("Games near you");
    await tap("Show map");
    expect(page()).toContain("[1 on]");
  });

  it("Nearest first goes by the place that was set, whatever city is on the profile", async () => {
    setFeedPrefs({ ...DEFAULT_PREFS, sortBy: "nearest", sortPicked: true });
    act(() => setManualViewerLocation({ lat: 33.75, lng: -84.39 }, "Atlanta"));
    await load();
    expect(games()[0]).toBe("g1");
  });

  it("without a place, a saved distance hides nothing and is not counted as a filter", async () => {
    world.city = "";
    setFeedPrefs({ ...DEFAULT_PREFS, maxDistanceMi: 5 });
    await load();
    expect(place()).toBe("Set location · 4 games");
    expect(games()).toEqual(["g1", "g2", "g3", "g4"]);
    await tap("Show map");
    expect(page().filter((text) => / on\]$/.test(text))).toEqual([]);
  });
});

describe("the day buttons", () => {
  beforeEach(() => {
    // Friday at 1 PM and 11 PM, Saturday at noon, Monday at noon.
    world.games = [game(1), game(11), game(24), game(72)];
  });

  it("show that day's games only", async () => {
    await load();
    await tap("Today");
    expect(games()).toEqual(["g1", "g11"]);
    await tap("Tomorrow");
    expect(games()).toEqual(["g24"]);
    await tap("This weekend");
    expect(games()).toEqual(["g24"]);
    await tap("Any day");
    expect(games()).toEqual(["g1", "g11", "g24", "g72"]);
  });

  it("say so when only the day leaves nothing, with the way back to any day and every other filter kept", async () => {
    setFeedPrefs({ ...DEFAULT_PREFS, moneyFilter: "free" });
    world.games = [game(72)];
    await load();
    await tap("Tomorrow");
    expect(screen.getByText(/No games tomorrow/)).toBeTruthy();
    expect(games()).toEqual([]);
    // The one on the empty list, not the one in the row.
    fireEvent.click(screen.getAllByRole("button", { name: /Any day|any day/ }).at(-1)!);
    await settle();
    expect(games()).toEqual(["g72"]);
  });

  it("are back on Any day after Find games, which goes to the list", async () => {
    await load();
    await tap("Tomorrow");
    await tap("[shortcuts]");
    expect(games()).toHaveLength(4);
    await vi.waitFor(() => expect(Element.prototype.scrollIntoView).toHaveBeenCalled());
    const [at] = vi.mocked(Element.prototype.scrollIntoView).mock.contexts as Element[];
    expect(at.id).toBe("feed-games");
  });
});

describe("the rest of the games", () => {
  const more = async () => {
    act(() => world.observers.forEach((o) => o.seen()));
    await settle();
  };

  it("keep coming as the end of the list comes near, also after the map or a search", async () => {
    world.games = Array.from({ length: 40 }, (_, i) => game(i + 1));
    await load();
    expect(games()).toHaveLength(12);
    await more();
    expect(games()).toHaveLength(24);
    await tap("Show map");
    await tap("Show list");
    expect(world.observers.every((o) => o.target?.isConnected)).toBe(true);
    await more();
    expect(games()).toHaveLength(36);
    // Every game matches, so neither the count nor "there are more" changes.
    await search("run");
    expect(games()).toHaveLength(12);
    expect(world.observers.map((o) => o.target?.isConnected)).toEqual([true]);
    await more();
    expect(games()).toHaveLength(24);
  });

  it("stay when someone lists a game or takes one off, wherever the member is in the list", async () => {
    world.games = Array.from({ length: 40 }, (_, i) => game(i + 1));
    await load();
    await more();
    await more();
    expect(games()).toHaveLength(36);
    const first = game(41, { date: new Date(NOW + HOUR / 2).toISOString() });
    for (const now of [[...world.games, first], world.games.slice(1)]) {
      act(() => {
        world.games = now;
        world.gamesChanged.forEach((changed) => changed());
      });
      await settle();
      expect(games()).toHaveLength(36);
    }
  });
});
