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
 * The feed page itself, with its address: what a link asks for ("Find tennis games", or a shared address with its order
 * and its distance) holds for the visit, and the feed's own settings, which it puts in its address too, are never taken
 * for a link's. Which sports are saved and which are shown is in src/hooks/use-feed-prefs-sync.sports.test.tsx.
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
    account(["Volleyball"], true, { maxDistanceMi: 5 });
    const history = await load("/feed");
    await vi.waitFor(() => expect(inAddress(history, "dist")).toBe("5"));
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

/** What the feed shows of the settings an address can name, as its own address says it. */
const says = (history: History) =>
  ["sport", "sort", "dist", "urgent"]
    // "null": the router writes out a distance that is not set.
    .map((key) => inAddress(history, key).replace("null", ""))
    .join("|");
/** The saved settings of whoever is signed in: in this browser, and in the account once a change has been saved. */
const saved = async () => {
  await settle(FEED_PREFS_SAVE_DEBOUNCE_MS + 50);
  const pick = ({ preferredSports, sortBy, maxDistanceMi, sections }: typeof DEFAULT_PREFS) =>
    [preferredSports.join(), sortBy, maxDistanceMi, sections.showUrgent].join("|");
  const here = pick(getFeedPrefsSnapshot());
  expect(pick(world.row!.prefs as typeof DEFAULT_PREFS)).toBe(here);
  return here;
};
/** As the sync does with a change made on another device, or Edit profile with a distance. */
const changedElsewhere = (next: object) =>
  act(() => setFeedPrefs({ ...getFeedPrefsSnapshot(), ...next }));

describe("a shared address, with the sender's order, distance and layout", () => {
  const SHARED = "/feed?sport=Tennis&sort=nearest&dist=3&urgent=false";
  const THEIRS = "Tennis|nearest|3|false";
  const OWN = "Volleyball|soonest|25|true";
  beforeEach(() => account(["Volleyball"], true, { maxDistanceMi: 25 }));

  it("holds for the visit, on the way back from a game and after a reload too, and is never saved", async () => {
    const history = await load(SHARED);
    expect(says(history)).toBe(THEIRS);
    expect(await saved()).toBe(OWN);
    await tap("A game");
    await back(history);
    expect(says(history)).toBe(THEIRS);
    await load(history);
    expect(says(history)).toBe(THEIRS);
    expect(await saved()).toBe(OWN);
  });

  it("gives way to the member's own after a tap on Home, and when the app is opened again", async () => {
    const history = await load(SHARED);
    await tap("Home");
    expect(says(history)).toBe("Volleyball||25|");
    expect(await saved()).toBe(OWN);

    await load(SHARED);
    const again = await load("/");
    await tap("Start");
    expect(says(again)).toBe("Volleyball||25|");
    expect(await saved()).toBe(OWN);
  });

  it("gives way one by one to what the member picks there, which is all that is saved", async () => {
    const history = await load(SHARED);
    await tap(/Soccer/);
    expect(says(history)).toBe("Tennis,Soccer|nearest|3|false");
    expect(await saved()).toBe("Tennis,Soccer|soonest|25|true");
    // Those sports are the member's own there by now: what they pick elsewhere holds on the way back, and the rest is
    // still the link's.
    await tap("A game");
    changedElsewhere({ preferredSports: ["Golf"], maxDistanceMi: 10 });
    await back(history);
    expect(says(history)).toBe("Golf|nearest|3|false");
    expect(await saved()).toBe("Golf|soonest|10|true");
    await load(history);
    expect(says(history)).toBe("Golf|nearest|3|false");
  });

  it("has ended for good after a tap on Home, also when the address comes to say the same again", async () => {
    const history = await load(SHARED);
    await tap("Home");
    for (const maxDistanceMi of [3, 10]) {
      changedElsewhere({ maxDistanceMi });
      await vi.waitFor(() => expect(says(history)).toBe(`Volleyball||${maxDistanceMi}|`));
    }
  });

  it("leaves alone what it does not name", async () => {
    const history = await load("/feed?dist=3");
    expect(says(history)).toBe("Volleyball||3|");
    expect(await saved()).toBe(OWN);
    await load("/feed?sport=Tennis");
    expect(await saved()).toBe(OWN);
  });

  it("can ask for what the feed starts with, where the member has picked something else", async () => {
    account(["Volleyball"], true, {
      sortBy: "nearest",
      sortPicked: true,
      sections: { showUrgent: false, showForYou: true },
    });
    const history = await load("/feed?sort=soonest&urgent=true");
    expect(says(history)).toBe("Volleyball|soonest||true");
    await tap("A game");
    await back(history);
    expect(says(history)).toBe("Volleyball|soonest||true");
    expect(await saved()).toBe("Volleyball|nearest||false");
  });

  it("goes on to the next member who signs in there, without what the last one had set, and is not saved for them", async () => {
    await load("/feed?dist=3");
    await signIn(null);
    const next = screen.getByText("Sign in").getAttribute("href")!;
    expect(next).toBe("/feed?dist=3");
    account(["Basketball"], true, { maxDistanceMi: 10 });
    await signIn("B");
    const history = await load(next);
    expect(says(history)).toBe("Basketball||3|");
    expect(await saved()).toBe("Basketball|soonest|10|true");
  });
});

describe("what the member set is in the feed's own address as well, and there it is no link's", () => {
  it.each([
    ["the order", { sortBy: "nearest", sortPicked: true }, { sortBy: "soonest" }, "sort", ""],
    ["the distance", { maxDistanceMi: 25 }, { maxDistanceMi: 5 }, "dist", "5"],
    [
      "a section",
      { sections: { showUrgent: false, showForYou: true } },
      { sections: { showUrgent: true, showForYou: true } },
      "urgent",
      "",
    ],
  ])("%s: on the way back, the one set since holds", async (_name, first, since, key, then) => {
    account([], true, first);
    const history = await load("/feed");
    await vi.waitFor(() => expect(inAddress(history, key)).not.toBe(""));
    await tap("A game");
    changedElsewhere(since);
    await back(history);
    expect(getFeedPrefsSnapshot()).toMatchObject(since);
    expect(inAddress(history, key)).toBe(then);
  });

  it("also on a link's visit, for what the link did not ask for", async () => {
    account([], true, { maxDistanceMi: 25 });
    const history = await load("/feed?sport=Tennis");
    await vi.waitFor(() => expect(inAddress(history, "dist")).toBe("25"));
    await tap("A game");
    changedElsewhere({ maxDistanceMi: 5 });
    await back(history);
    expect(inAddress(history, "dist")).toBe("5");
    expect(shown()).toEqual(["Tennis"]);
  });

  it("is not brought back when the app is opened again, after another device has changed it", async () => {
    account([], true, { maxDistanceMi: 25, sections: { showUrgent: false, showForYou: true } });
    await load("/feed");
    account([], true, { maxDistanceMi: 10 });
    await load("/");
    await tap("Start");
    await settle(100);
    expect(getFeedPrefsSnapshot()).toMatchObject({
      maxDistanceMi: 10,
      sections: { showUrgent: true },
    });
  });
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
