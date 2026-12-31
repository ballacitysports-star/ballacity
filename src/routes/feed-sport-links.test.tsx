// @vitest-environment jsdom
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  type AnyRoute,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Link,
  Outlet,
  RouterProvider,
  useNavigate,
} from "@tanstack/react-router";

/**
 * The feed page itself, with its address: a link's sports ("Find tennis games") hold for the visit, and the feed's own
 * sports, which it puts in its address too, are never taken for a link's. Which sports are saved and which are shown is
 * in src/hooks/use-feed-prefs-sync.sports.test.tsx.
 */

const world = vi.hoisted(() => ({
  user: { id: "A" } as { id: string } | null,
  userChanged: new Set<() => void>(),
  /** The saved feed_preferences row of whoever is signed in. */
  row: null as { prefs: Record<string, unknown>; saved_views: unknown[] } | null,
}));

vi.mock("@/hooks/use-auth", async () => {
  const { useSyncExternalStore } = await import("react");
  const sessions: Record<string, { access_token: string; user: { id: string } }> = {};
  const subscribe = (changed: () => void) => {
    world.userChanged.add(changed);
    return () => world.userChanged.delete(changed);
  };
  return {
    useAuth: () => {
      const user = useSyncExternalStore(subscribe, () => world.user);
      const session = user ? (sessions[user.id] ??= { access_token: user.id, user }) : null;
      return { user: session?.user ?? null, session, loading: false };
    },
  };
});
vi.mock("@/lib/feed-prefs.functions", () => ({}));
vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    auth: {
      getSession: async () => ({
        data: { session: world.user && { access_token: world.user.id, user: world.user } },
        error: null,
      }),
    },
    from: () => ({
      select: () => ({
        eq: () => ({
          abortSignal: () => ({
            maybeSingle: async () => {
              await new Promise((resolve) => setTimeout(resolve, 10));
              return { data: world.row, error: null };
            },
          }),
        }),
      }),
      upsert: async (row: { prefs: Record<string, unknown>; saved_views: unknown[] }) => {
        world.row = row;
        return { error: null };
      },
    }),
  },
}));
vi.mock("@/lib/user-prefs-store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/user-prefs-store")>()),
  useMyProfileState: () => ({ profile: { sports: [{ name: "Soccer" }] }, loaded: true }),
  useMyProfile: () => ({ city: "Austin", sports: [] }),
}));
vi.mock("@/lib/hosted-games-store", () => ({
  HOSTED_GAMES_READ_DEADLINE_MS: 10_000,
  fetchMyHiddenGames: async () => [],
  retryHostedGames: () => {},
  useHostedGames: () => [],
  useHostedGamesPagesSent: () => 0,
  useHostedGamesStatus: () => "ready",
}));
vi.mock("@/lib/games-store", () => ({
  retryRosterLoad: () => {},
  useJoinedGameIds: () => [],
  useRosterLoadState: () => "ready",
}));
vi.mock("@/hooks/use-parent-mode", () => ({ useParentMode: () => ({ upcomingOnMe: true }) }));
vi.mock("@/lib/notifications", () => ({ useUnreadNotificationCount: () => 0 }));
vi.mock("@/lib/events-read", () => ({
  isAppSwitchOn: async () => false,
  isEventsV2Enabled: async () => false,
}));
vi.mock("@/components/DistanceSlider", () => ({ DistanceSlider: () => null }));
vi.mock("@/components/UserAvatar", () => ({ MyAvatar: () => null }));
vi.mock("@/components/home/NeedsActionStrip", () => ({ NeedsActionStrip: () => null }));
vi.mock("@/components/home/AvailabilityHome", () => ({
  AvailabilityHome: () => null,
  HomeShortcuts: ({ onFindGames }: { onFindGames: () => void }) => (
    <button onClick={onFindGames}>Find games</button>
  ),
}));
vi.mock("@/components/home/KidsUpcomingSection", () => ({ KidsUpcomingSection: () => null }));
vi.mock("@/components/home/HomeInsert", () => ({ HomeInsert: () => null }));
vi.mock("@/components/feed/FeedEvents", () => ({ FeedTypeChips: () => null }));
vi.mock("@/components/FilterBar", () => ({
  FilterBar: ({ chips }: { chips: ReactNode }) => <>{chips}</>,
}));
vi.mock("@/components/public/SignedOutPreview", () => ({
  SignedOutPreview: ({ next }: { next: string }) => <a href={next}>Sign in</a>,
}));

const { Route: FeedRoute } = await import("@/routes/_tabs.feed");
const { DEFAULT_PREFS, getFeedPrefsSnapshot, setFeedPrefs, setFeedPrefsFor } =
  await import("@/lib/user-prefs-store");
const { readLastVisited, rememberLastVisited } = await import("@/lib/last-visited");
const { FEED_PREFS_SAVE_DEBOUNCE_MS } = await import("@/hooks/use-feed-prefs-sync");

const root = createRootRoute({
  component: () => (
    <>
      <Link to={"/feed" as never}>Home</Link>
      <Link to={"/game" as never}>A game</Link>
      <Link to={"/feed" as never} search={{ sport: "Tennis" } as never}>
        Find tennis games
      </Link>
      <Outlet />
    </>
  ),
});
const routes = [
  (FeedRoute as unknown as ReturnType<typeof createRoute>).update({
    id: "/feed",
    path: "/feed",
    getParentRoute: () => root,
  } as never),
  createRoute({ getParentRoute: () => root, path: "/game" }),
  // As src/routes/index.tsx does for a signed-in member.
  createRoute({
    getParentRoute: () => root,
    path: "/",
    component: function Start() {
      const navigate = useNavigate();
      return (
        <button onClick={() => navigate({ to: readLastVisited() ?? "/feed", replace: true })}>
          Start
        </button>
      );
    },
  }),
] as unknown as AnyRoute[];

type History = ReturnType<typeof createMemoryHistory>;
/** In short steps: on a busy machine one long wait can be over before what it waits for has had its turns. */
const settle = async (ms = 40) => {
  const step = () => new Promise((resolve) => setTimeout(resolve, ms / 10));
  for (let i = 0; i < 10; i++) await act(step);
};
/** The app loaded at this address, or loaded again: a reload keeps the browser's history. */
async function load(at: string | History) {
  cleanup();
  const history = typeof at === "string" ? createMemoryHistory({ initialEntries: [at] }) : at;
  const router = createRouter({ routeTree: root.addChildren(routes), history });
  // As src/routes/__root.tsx does.
  router.subscribe("onResolved", () => rememberLastVisited(router.state.location.href));
  render(
    <QueryClientProvider client={new QueryClient()}>
      <RouterProvider router={router as never} />
    </QueryClientProvider>,
  );
  await settle();
  return history;
}
const tap = async (name: string | RegExp) => {
  fireEvent.click(screen.getByText(name));
  await settle();
};
const back = async (history: History, times = 1) => {
  for (let i = 0; i < times; i++) {
    act(() => history.back());
    await settle();
  }
};
const signIn = async (id: string | null) => {
  act(() => {
    world.user = id ? { id } : null;
    world.userChanged.forEach((changed) => changed());
  });
  await settle();
};
/** The sports whose chips are on. */
const shown = () =>
  within(screen.getByRole("group", { name: "Filter by sport" }))
    .getAllByRole("button", { pressed: true })
    .map((chip) => chip.textContent!.replace(/^\W+/, ""));
const inAddress = (history: History, key = "sport") =>
  new URLSearchParams(history.location.search).get(key) ?? "";
/** The account's saved sports: a pick, or a list that follows the profile (soccer). `others`: its other settings. */
const account = (preferredSports: string[], sportsPicked?: true, others: object = {}) => {
  const prefs = {
    ...DEFAULT_PREFS,
    ...others,
    preferredSports,
    ...(sportsPicked ? { sportsPicked } : {}),
  };
  world.row = { prefs, saved_views: [] };
};

beforeEach(() => {
  window.scrollTo = () => {};
  Element.prototype.scrollIntoView = () => {};
  window.localStorage.clear();
  setFeedPrefsFor(null, DEFAULT_PREFS);
  world.user = { id: "A" };
  account(["Volleyball"], true);
});
afterEach(cleanup);

describe.each([
  ["picked their own sports", ["Volleyball"], true as const],
  ["follows the profile", ["Soccer"], undefined],
  ["picked all sports", [], true as const],
])('"Find tennis games" for a member who %s', (_name, sports, picked) => {
  const own = sports.length > 0 ? sports : ["All sports"];
  beforeEach(() => account(sports, picked));

  it("shows tennis once everything has loaded, after a reload and on the way back from a game", async () => {
    const history = await load("/game");
    await tap("Find tennis games");
    await settle(100);
    expect(shown()).toEqual(["Tennis"]);
    expect(inAddress(history)).toBe("Tennis");
    await tap("A game");
    await back(history);
    expect(shown()).toEqual(["Tennis"]);
    await load(history);
    await settle(FEED_PREFS_SAVE_DEBOUNCE_MS + 50);
    expect(shown()).toEqual(["Tennis"]);
    expect(getFeedPrefsSnapshot().preferredSports).toEqual(sports);
    expect(world.row!.prefs.preferredSports).toEqual(sports);
  });

  it("shows their own after a tap on Home, and when the app is opened again", async () => {
    const history = await load("/feed?sport=Tennis");
    await tap("Home");
    expect(shown()).toEqual(own);
    expect(inAddress(history)).toBe(sports.join());

    await load("/feed?sport=Tennis");
    await load("/");
    await tap("Start");
    expect(shown()).toEqual(own);
  });
});

it("a sport tapped on that visit is added to tennis, and saved as the pick", async () => {
  const history = await load("/feed?sport=Tennis");
  await tap(/Soccer/);
  expect(shown().sort()).toEqual(["Soccer", "Tennis"]);
  expect(inAddress(history)).toBe("Tennis,Soccer");
  await settle(FEED_PREFS_SAVE_DEBOUNCE_MS + 50);
  expect(world.row!.prefs).toMatchObject({
    preferredSports: ["Tennis", "Soccer"],
    sportsPicked: true,
  });
  await load(history);
  expect(shown().sort()).toEqual(["Soccer", "Tennis"]);
});

it("a link for two sports keeps both, and another setting changed on that visit does not save them", async () => {
  account(["Volleyball"], true, { mineFilter: "joined" });
  await load("/feed?sport=Tennis,Basketball");
  await settle(100);
  expect(shown().sort()).toEqual(["Basketball", "Tennis"]);
  await tap("Find games");
  await settle(FEED_PREFS_SAVE_DEBOUNCE_MS + 50);
  expect(shown().sort()).toEqual(["Basketball", "Tennis"]);
  expect(world.row!.prefs).toMatchObject({ mineFilter: "all", preferredSports: ["Volleyball"] });
});

it('"Show all games" on that visit ends the link\'s sport and the position, and is saved as the pick', async () => {
  account(["Volleyball"], true, { mineFilter: "joined" });
  const history = await load("/feed?sport=Basketball&pos=Center");
  await settle(100);
  // As `inAddress` reads the sport: the route gives a position that is not set the empty text.
  const position = () => new URLSearchParams(history.location.search).get("pos") ?? "";
  expect(shown()).toEqual(["Basketball"]);
  expect(position()).toBe("Center");
  await tap("Show all games");
  expect(shown()).toEqual(["All sports"]);
  expect(inAddress(history)).toBe("");
  expect(position()).toBe("");
  await settle(FEED_PREFS_SAVE_DEBOUNCE_MS + 50);
  expect(world.row!.prefs).toMatchObject({
    mineFilter: "all",
    preferredSports: [],
    sportsPicked: true,
  });
});

describe("the feed's own sports in its address are not a link's", () => {
  it("on the way back to an older entry, after another pick", async () => {
    const history = await load("/feed");
    await vi.waitFor(() => expect(inAddress(history)).toBe("Volleyball"));
    await tap("A game");
    await tap("Home");
    await tap(/Volleyball/);
    await tap(/Basketball/);
    await tap("A game");
    await back(history, 3);
    expect(shown()).toEqual(["Basketball"]);
    expect(inAddress(history)).toBe("Basketball");
  });

  it("on a reload, after a pick in another tab or on another device", async () => {
    const history = await load("/feed");
    account(["Basketball"], true);
    await load(history);
    expect(shown()).toEqual(["Basketball"]);
  });

  it("for the next member who signs in there", async () => {
    const history = await load("/feed?dist=5");
    expect(shown()).toEqual(["Volleyball"]);
    await signIn(null);
    const next = screen.getByText("Sign in").getAttribute("href")!;
    expect(next).toBe("/feed");
    account(["Basketball"], true);
    await signIn("B");
    expect(shown()).toEqual(["Basketball"]);
    expect(inAddress(history)).toBe("Basketball");
    // The sign-in page sends them on to `next`.
    await load(next);
    expect(shown()).toEqual(["Basketball"]);
  });

  it("while a link for the sport it had before is one", async () => {
    account(["Tennis"], true);
    await load("/feed");
    await tap("A game");
    // Volleyball, picked in Edit profile.
    account(["Volleyball"], true);
    act(() => {
      setFeedPrefs({ ...DEFAULT_PREFS, preferredSports: ["Volleyball"], sportsPicked: true });
    });
    await tap("Find tennis games");
    await settle(100);
    expect(shown()).toEqual(["Tennis"]);
  });
});

describe("the order of the games in an address", () => {
  it("is a link's to pick", async () => {
    await load("/feed?sort=nearest");
    await settle(100);
    expect(getFeedPrefsSnapshot()).toMatchObject({ sortBy: "nearest", sortPicked: true });
  });

  it("is picked by a link once: on the way back to it, the one picked since holds", async () => {
    // Nothing to write there: the address says all that is shown, and still has to be marked as read.
    account([], true);
    const history = await load("/feed?sort=nearest");
    await settle(100);
    expect(getFeedPrefsSnapshot().sortBy).toBe("nearest");
    await tap("A game");
    act(() => setFeedPrefs({ ...getFeedPrefsSnapshot(), sortBy: "soonest" }));
    await back(history);
    expect(getFeedPrefsSnapshot().sortBy).toBe("soonest");
    expect(inAddress(history, "sort")).toBe("");
  });

  it("is no pick in the feed's own address: on the way back, the one picked since holds", async () => {
    account([], true, { sortBy: "nearest", sortPicked: true });
    const history = await load("/feed");
    await vi.waitFor(() => expect(inAddress(history, "sort")).toBe("nearest"));
    await tap("A game");
    // As the sync does with a pick made on another device.
    act(() => setFeedPrefs({ ...getFeedPrefsSnapshot(), sortBy: "soonest" }));
    await back(history);
    expect(getFeedPrefsSnapshot().sortBy).toBe("soonest");
    expect(inAddress(history, "sort")).toBe("");
  });
});

describe("the distance in an address", () => {
  const limit = () => getFeedPrefsSnapshot().maxDistanceMi;

  it("is a link's to set", async () => {
    account([], true, { maxDistanceMi: 25 });
    await load("/feed?dist=10");
    await settle(100);
    expect(limit()).toBe(10);
  });

  it("is no wish for any distance where a link names none", async () => {
    account([], true, { maxDistanceMi: 25 });
    await load("/feed?sport=Tennis");
    await settle(FEED_PREFS_SAVE_DEBOUNCE_MS + 50);
    expect(limit()).toBe(25);
    expect(world.row!.prefs.maxDistanceMi).toBe(25);
  });

  it("is no wish in the feed's own address: on the way back, the one set since holds", async () => {
    account([], true, { maxDistanceMi: 25 });
    const history = await load("/feed");
    await vi.waitFor(() => expect(inAddress(history, "dist")).toBe("25"));
    await tap("A game");
    act(() => setFeedPrefs({ ...getFeedPrefsSnapshot(), maxDistanceMi: 5 }));
    await back(history);
    expect(limit()).toBe(5);
    expect(inAddress(history, "dist")).toBe("5");
  });

  it("is not brought back when the app is opened again, after another device has changed it", async () => {
    account([], true, { maxDistanceMi: 25 });
    await load("/feed");
    account([], true, { maxDistanceMi: 10 });
    await load("/");
    await tap("Start");
    await settle(100);
    expect(limit()).toBe(10);
  });
});

describe("a section turned off in an address", () => {
  const on = () => getFeedPrefsSnapshot().sections.showUrgent;
  const turn = (showUrgent: boolean) =>
    act(() => {
      const prefs = getFeedPrefsSnapshot();
      setFeedPrefs({ ...prefs, sections: { ...prefs.sections, showUrgent } });
    });

  it("is a link's to turn off", async () => {
    await load("/feed?urgent=false");
    await settle(100);
    expect(on()).toBe(false);
  });

  it.each(["Home", "Find tennis games"])(
    "stays on once it is back on: not on the way back to an older visit (%s), nor when the app is opened again",
    async (visit) => {
      const history = await load("/game");
      await tap(visit);
      turn(false);
      await settle();
      expect(inAddress(history, "urgent")).toBe("false");
      await tap("A game");
      turn(true);
      await back(history);
      expect(on()).toBe(true);
      expect(inAddress(history, "urgent")).toBe("");

      turn(false);
      await settle();
      await tap("A game");
      turn(true);
      rememberLastVisited("/feed?urgent=false");
      await load("/");
      await tap("Start");
      expect(on()).toBe(true);
    },
  );
});

it("a visitor who is not signed in keeps the link's sport through the sign-in", async () => {
  world.user = null;
  await load("/feed?sport=Tennis");
  const next = screen.getByText("Sign in").getAttribute("href")!;
  world.user = { id: "A" };
  await load(next);
  await settle(100);
  expect(shown()).toEqual(["Tennis"]);
});
