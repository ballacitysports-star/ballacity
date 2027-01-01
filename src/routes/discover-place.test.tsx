// @vitest-environment jsdom
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  type AnyRoute,
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { toast } from "sonner";
import { setManualViewerLocation, __resetViewerLocationForTests } from "@/lib/geo";
import { forgetLoadedData } from "@/lib/per-user-state";

/**
 * Players, Teams and Trainers measure from the one place Home measures from: the member's position, a place they
 * typed, or the city on their profile. Each says which place that is, with the way to change it, and none says "near"
 * a place it did not measure from.
 */
const world = vi.hoisted(() => ({
  city: "",
  near: vi.fn(async (_query: { lat: number; lng: number; radiusMi: number }) => [] as unknown[]),
  newest: vi.fn(async (_query: unknown) => [] as unknown[]),
  askDevice: vi.fn(),
}));

vi.mock("@/hooks/use-auth", () => {
  const user = { id: "A", app_metadata: {} };
  return { useAuth: () => ({ user, session: { user, access_token: "A" }, loading: false }) };
});
vi.mock("@/integrations/supabase/client", () => {
  const answer = Promise.resolve({ data: [], error: null });
  const query: unknown = new Proxy(() => query, {
    get: (_target, key) => (key === "then" ? answer.then.bind(answer) : query),
  });
  const channel = { on: () => channel, subscribe: () => channel };
  return {
    supabase: {
      auth: {
        getSession: async () => ({ data: { session: null }, error: null }),
        onAuthStateChange: () => ({ data: { subscription: { unsubscribe() {} } } }),
      },
      from: query,
      rpc: query,
      channel: () => channel,
      removeChannel() {},
    },
  };
});
vi.mock("@/lib/availability", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/availability")>()),
  listAvailabilityNear: world.near,
  listOpenAvailabilities: world.newest,
}));
vi.mock("@/lib/user-prefs-store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/user-prefs-store")>()),
  useMyProfileState: () => ({ profile: { sports: [] }, loaded: true }),
  useMyProfile: () => ({ city: world.city, sports: [] }),
}));
vi.mock("@/lib/trainer-orgs.functions", () => ({
  listTrainerIdsForOrg: async () => [],
  listTrainerOrgs: async () => [],
}));
vi.mock("@/lib/trainer-directory-data", () => ({
  useTrainerDirectoryData: () => ({ orgs: [], settled: true, trainers: [] }),
}));
vi.mock("@/components/LocationAccessDialog", () => ({
  LocationAccessDialog: ({ open }: { open: boolean }) => (open ? <p>The dialog</p> : null),
}));
vi.mock("@/components/NearbyPlayersPanel", () => ({
  NearbyPlayersPanel: ({ withinMi }: { withinMi: number }) => (
    <p>{`Near you is ${withinMi} mi here`}</p>
  ),
}));
vi.mock("@/components/UserAvatar", () => ({ MyAvatar: () => null, UserAvatar: () => null }));
vi.mock("@/components/ui/slider", () => ({
  // Its tenth position is 10 mi on Trainers and a stop of 40 mi on Find players.
  Slider: ({ onValueChange }: { onValueChange: (v: number[]) => void }) => (
    <button onClick={() => onValueChange([10])}>Slide to 10</button>
  ),
}));
vi.mock("@/components/FilterBar", () => ({
  FilterBar: (props: {
    sheet: ReactNode;
    activeFilterCount: number;
    onReset: () => void;
    resetDisabled?: boolean;
  }) => (
    <>
      <p data-testid="filters-on">{props.activeFilterCount}</p>
      <button onClick={props.onReset} disabled={props.resetDisabled}>
        Clear all
      </button>
      {props.sheet}
    </>
  ),
}));
vi.mock("@/components/PlayersMapView", () => ({
  PlayersMapView: ({ players }: { players: unknown[] }) => <p>{players.length} on the map</p>,
}));

const root = createRootRoute();
const routes = [] as AnyRoute[];
for (const { path, Route } of [
  { path: "/players", ...(await import("@/routes/_tabs.players")) },
  { path: "/teams", ...(await import("@/routes/_tabs.teams")) },
  { path: "/trainers", ...(await import("@/routes/_tabs.trainers")) },
]) {
  routes.push(
    (Route as AnyRoute).update({ id: path, path, getParentRoute: () => root } as never) as never,
  );
}
const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 40)));
async function open(path: string) {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <RouterProvider
        router={
          createRouter({
            routeTree: root.addChildren(routes),
            history: createMemoryHistory({ initialEntries: [path] }),
          }) as never
        }
      />
    </QueryClientProvider>,
  );
  await settle();
}
/** The line under the page's title. */
const line = () =>
  document.querySelector("h1.page-title + p")!.textContent!.replace(/\s+/g, " ").trim();
/**
 * The buttons of this name. Not by role: that works out the name of every button, 200 of them on a page of thirty cards,
 * and takes a quarter of a second a look. A test that looks six times ran out of its five seconds on a slow machine.
 */
const buttons = (name: string) =>
  [...document.querySelectorAll("button")].filter(
    (button) => (button.getAttribute("aria-label") ?? button.textContent) === name,
  );
const tap = async (name: string) => {
  fireEvent.click(buttons(name)[0]!);
  await settle();
};
const setPlace = async (lat: number, lng: number, label: string) => {
  act(() => setManualViewerLocation({ lat, lng }, label));
  await settle();
};
const post = (id: string) => ({
  id,
  user_id: id,
  author_name: `Player ${id}`,
  author_sport_levels: {},
  sports: ["Tennis"],
  skill_level: "All Levels",
  looking_for: [],
  time_slots: [],
  recurring_days: [],
  city: null,
  lat: null,
  lng: null,
  travel_radius_km: 40,
  created_at: "2026-12-01T00:00:00Z",
});
const BROOKLYN = { lat: 40.6782, lng: -73.9442 };
const filtersOn = () => Number(screen.getByTestId("filters-on").textContent);
const page = () => document.body.textContent!;

beforeEach(() => {
  world.city = "";
  world.near.mockReset().mockResolvedValue([post("1")]);
  world.newest.mockReset().mockResolvedValue([post("1"), post("2")]);
  world.askDevice.mockReset();
  window.localStorage.clear();
  window.sessionStorage.clear();
  __resetViewerLocationForTests();
  window.scrollTo = () => {};
  vi.stubGlobal(
    "IntersectionObserver",
    vi.fn(function () {
      return { observe() {}, disconnect() {} };
    }),
  );
  vi.stubGlobal("navigator", {
    language: "en-US",
    userAgent: "test",
    geolocation: { getCurrentPosition: world.askDevice },
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Find players", () => {
  it("searches from the city on the profile, says so, and lists nobody from elsewhere", async () => {
    world.city = "Brooklyn, New York";
    await open("/players");
    expect(world.near).toHaveBeenCalled();
    expect(world.near.mock.calls[0][0]).toMatchObject({ ...BROOKLYN, radiusMi: 25 });
    expect(world.newest).not.toHaveBeenCalled();
    expect(line()).toBe("Brooklyn · 1 player · Change");
    expect(screen.getByText("Within 25 mi, unless you choose")).toBeTruthy();
    await tap("Change location");
    expect(screen.getByText("The dialog")).toBeTruthy();
  });

  it("without a place it lists the newest posts, calls them that, and searches once a place is set", async () => {
    await open("/players");
    expect(line()).toBe("Newest posts · 2 players · Set location");
    expect(world.near).not.toHaveBeenCalled();
    expect(screen.queryByText("Within 25 mi, unless you choose")).toBeNull();
    expect(screen.queryByRole("button", { name: "Show players everywhere" })).toBeNull();
    await setPlace(40.7282, -73.7949, "Queens");
    expect(world.near.mock.calls.at(-1)![0]).toMatchObject({ lat: 40.7282, lng: -73.7949 });
    expect(line()).toBe("Queens · 1 player · Change");
  });

  it("nobody near: says where, and everyone is one tap away until another place is set", async () => {
    world.city = "Brooklyn";
    world.near.mockResolvedValue([]);
    await open("/players");
    expect(screen.getByText("No one else near Brooklyn yet")).toBeTruthy();
    // The search leaves out the member's own posts: they may have just written the first one.
    expect(page()).not.toContain("Be the first");
    await tap("Show players everywhere");
    expect(line()).toBe("Newest posts · 2 players · Change");
    expect(screen.queryByRole("button", { name: "Show players everywhere" })).toBeNull();
    world.near.mockResolvedValue([post("1")]);
    await setPlace(40.7282, -73.7949, "Queens");
    expect(line()).toBe("Queens · 1 player · Change");
  });

  it("calls near what the search does: 25 miles, or the distance that was chosen", async () => {
    world.city = "Brooklyn";
    await open("/players");
    expect(page()).toContain("Near you is 25 mi here");
    cleanup();
    await open("/players?dist=5");
    expect(page()).toContain("Near you is 5 mi here");
  });

  it("does not take a failed read for an empty list, and tries the search near the place again", async () => {
    world.city = "Brooklyn";
    world.near.mockRejectedValue(new Error("offline"));
    world.newest.mockRejectedValue(new Error("offline"));
    await open("/players");
    expect(screen.getByRole("alert").textContent).toContain("Couldn't load players");
    expect(line()).toBe("Newest posts · Change");
    expect(page()).not.toMatch(/No one|No matches|Be the first/);
    // The panel of players near them would say there are none.
    expect(page()).not.toContain("Near you is");
    world.near.mockReset().mockResolvedValue([post("1")]);
    await tap("Try again");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(page()).toContain("Near you is");
    expect(line()).toBe("Brooklyn · 1 player · Change");
  });

  it("says so in place of the map as well", async () => {
    world.newest.mockRejectedValue(new Error("offline"));
    await open("/players?view=map");
    expect(screen.getByRole("alert").textContent).toContain("Couldn't load players");
  });

  // The search goes by these itself, and then answers with nobody at all.
  it.each([
    ["one sport", "?sport=Tennis"],
    ["a day", "?when=today"],
    ["what they are available as", "?as=guest"],
    ["a distance", "?dist=5"],
  ])("does not say that nobody is near when %s was asked for", async (_what, filter) => {
    world.city = "Brooklyn";
    world.near.mockResolvedValue([]);
    await open(`/players${filter}`);
    expect(screen.getByText("No matches near Brooklyn")).toBeTruthy();
    expect(screen.getByText("Try another sport, day or distance.")).toBeTruthy();
    expect(page()).not.toMatch(/No one|Be the first/);
    expect(screen.getByRole("button", { name: "Post availability" })).toBeTruthy();
  });

  it("two sports are not part of the search: nobody found is nobody near", async () => {
    world.city = "Brooklyn";
    world.near.mockResolvedValue([]);
    await open("/players?sport=Tennis,Soccer");
    expect(world.near.mock.calls[0][0]).toMatchObject({ sport: null });
    expect(screen.getByText("No one else near Brooklyn yet")).toBeTruthy();
  });

  it("the newest posts, too, are asked for by sport", async () => {
    world.newest.mockResolvedValue([]);
    await open("/players?sport=Tennis");
    expect(screen.getByText("No matches")).toBeTruthy();
    expect(page()).not.toContain("Be the first");
    cleanup();
    window.localStorage.clear();
    await open("/players");
    expect(screen.getByText("No one's posted yet")).toBeTruthy();
    expect(page()).toContain("Be the first");
  });
});

describe("Find players, page by page", () => {
  const many = (id: string) => Array.from({ length: 30 }, (_, i) => post(`${id}${i}`));
  const button = (name: string) => buttons(name)[0]!;

  it("a page that comes after another place was set adds nobody to that place's list", async () => {
    world.city = "Brooklyn";
    world.near.mockResolvedValue(many("a"));
    await open("/players");
    let answer = (_rows: unknown[]) => {};
    world.near.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    await tap("Load more players");
    expect(button("Loading…").disabled).toBe(true);
    world.near.mockResolvedValue(many("q"));
    await setPlace(40.7282, -73.7949, "Queens");
    // The next page of this list is not the one that is still on its way.
    expect(button("Load more players").disabled).toBe(false);
    let second = (_rows: unknown[]) => {};
    world.near.mockReturnValueOnce(new Promise((resolve) => (second = resolve)));
    await tap("Load more players");
    await act(async () => answer([post("late")]));
    expect(line()).toBe("Queens · 30 players · Change");
    expect(button("Loading…").disabled).toBe(true);
    await act(async () => second([post("q30")]));
    expect(line()).toBe("Queens · 31 players · Change");
    expect(button("Show players everywhere")).toBeTruthy();
  });

  it("one that fails by then says nothing about the list on screen", async () => {
    const said = vi.spyOn(toast, "error");
    world.city = "Brooklyn";
    world.near.mockResolvedValue(many("a"));
    await open("/players");
    let fail = (_e: Error) => {};
    world.near.mockReturnValueOnce(new Promise((_resolve, reject) => (fail = reject)));
    await tap("Load more players");
    world.near.mockResolvedValue([post("q")]);
    await setPlace(40.7282, -73.7949, "Queens");
    await act(async () => fail(new Error("offline")));
    expect(said).not.toHaveBeenCalled();
    expect(line()).toBe("Queens · 1 player · Change");
  });

  it("nor does it speak up on the page the member has gone on to", async () => {
    const said = vi.spyOn(toast, "error");
    world.city = "Brooklyn";
    world.near.mockResolvedValue(many("a"));
    await open("/players");
    let fail = (_e: Error) => {};
    world.near.mockReturnValueOnce(new Promise((_resolve, reject) => (fail = reject)));
    await tap("Load more players");
    cleanup();
    await act(async () => fail(new Error("offline")));
    expect(said).not.toHaveBeenCalled();
  });
});

describe("Find players, everywhere", () => {
  // Every card leads to its player's page, and Back opens this one anew.
  it("is still everywhere after a look at a player's page, until a place is set, be it the same", async () => {
    world.city = "Brooklyn";
    await open("/players?dist=10");
    await tap("Show players everywhere");
    cleanup();
    world.near.mockClear();
    await open("/players?dist=10");
    expect(line()).toBe("Newest posts · 2 players · Change");
    expect(world.near).not.toHaveBeenCalled();
    await setPlace(BROOKLYN.lat, BROOKLYN.lng, "Brooklyn");
    expect(line()).toBe("Brooklyn · 1 player · Change");
    cleanup();
    await open("/players?dist=10");
    expect(line()).toBe("Brooklyn · 1 player · Change");
  });

  it("choosing a distance ends it for the next visit too", async () => {
    world.city = "Brooklyn";
    await open("/players");
    await tap("Show players everywhere");
    await tap("Slide to 10");
    cleanup();
    await open("/players");
    expect(line()).toBe("Brooklyn · 1 player · Change");
  });

  it("the next member's list is near them again", async () => {
    world.city = "Brooklyn";
    await open("/players");
    await tap("Show players everywhere");
    cleanup();
    act(() => forgetLoadedData());
    await open("/players");
    expect(line()).toBe("Brooklyn · 1 player · Change");
  });

  // A quick post says 25 mi: comparing the filter with that hid nearly everyone "everywhere" had to show.
  it("lists players whatever distance was chosen, and says that none is on", async () => {
    world.city = "Brooklyn";
    await open("/players?dist=10");
    expect(world.near.mock.calls[0][0]).toMatchObject({ radiusMi: 10 });
    expect(filtersOn()).toBe(1);
    await tap("Show players everywhere");
    expect(line()).toBe("Newest posts · 2 players · Change");
    expect(filtersOn()).toBe(0);
    expect(page()).toContain("Any distance");
    expect(page()).not.toContain("Within 10 mi");
  });

  it("choosing a distance searches from the place again; clearing the filters does not", async () => {
    world.city = "Brooklyn";
    await open("/players?dist=5");
    await tap("Show players everywhere");
    world.near.mockClear();
    await tap("Clear all");
    expect(line()).toBe("Newest posts · 2 players · Change");
    expect(world.near).not.toHaveBeenCalled();
    await tap("Slide to 10");
    expect(world.near.mock.calls.at(-1)![0]).toMatchObject({ ...BROOKLYN, radiusMi: 40 });
    expect(line()).toBe("Brooklyn · 1 player · Change");
    expect(filtersOn()).toBe(1);
  });

  it("without a place a distance neither hides anyone nor counts, and says when it will", async () => {
    await open("/players?dist=10");
    expect(line()).toBe("Newest posts · 2 players · Set location");
    expect(filtersOn()).toBe(0);
    expect(page()).toContain("Within 10 mi");
    expect(page()).toContain("Applies once we know where you are.");
    await setPlace(40.7282, -73.7949, "Queens");
    expect(world.near.mock.calls.at(-1)![0]).toMatchObject({ radiusMi: 10 });
    expect(filtersOn()).toBe(1);
    expect(page()).not.toContain("Applies once");
  });

  it("a search that failed is tried again from the next place, not given up for the visit", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    world.city = "Brooklyn";
    world.near.mockRejectedValueOnce(new Error("offline"));
    await open("/players");
    expect(line()).toBe("Newest posts · 2 players · Change");
    expect(world.near).toHaveBeenCalledTimes(1);
    await setPlace(40.7282, -73.7949, "Queens");
    expect(world.near).toHaveBeenCalledTimes(2);
    expect(line()).toBe("Queens · 1 player · Change");
  });

  it("nor for the next visit", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    world.city = "Brooklyn";
    world.near.mockRejectedValueOnce(new Error("offline"));
    await open("/players");
    expect(line()).toBe("Newest posts · 2 players · Change");
    cleanup();
    await open("/players");
    expect(line()).toBe("Brooklyn · 1 player · Change");
  });

  it("the map offers the next page and then everyone, as the list does", async () => {
    world.city = "Brooklyn";
    world.near.mockResolvedValue(Array.from({ length: 30 }, (_, i) => post(`a${i}`)));
    await open("/players?view=map");
    expect(screen.getByText("30 on the map")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Show players everywhere" })).toBeNull();
    world.near.mockResolvedValue([post("b1")]);
    await tap("Load more players");
    expect(world.near.mock.calls.at(-1)![0]).toMatchObject({ offset: 30 });
    expect(screen.getByText("31 on the map")).toBeTruthy();
    await tap("Show players everywhere");
    expect(screen.getByText("2 on the map")).toBeTruthy();
  });

  it("a page whose players are all filtered out still leads to the next", async () => {
    world.city = "Brooklyn";
    world.near.mockResolvedValue(Array.from({ length: 30 }, (_, i) => post(`a${i}`)));
    await open("/players?as=tryout");
    expect(screen.getByText("No matches")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Load more players" })).toBeTruthy();
  });
});

describe.each(["/teams", "/trainers"])("%s", (path) => {
  it("names the place the nearest are measured from, or offers to set one", async () => {
    world.city = "Brooklyn";
    await open(`${path}?sort=nearest`);
    expect(line()).toBe("Nearest to Brooklyn · 0 results · Change");
    cleanup();
    __resetViewerLocationForTests();
    world.city = "";
    await open(`${path}?sort=nearest`);
    expect(line()).toBe("0 results · Set location");
  });

  // The cards show distances in every order.
  it("does so in another order too, and the button stays where it is once there is a place", async () => {
    await open(`${path}?sort=followers`);
    expect(line()).toBe("0 results · Set location");
    const button = screen.getByRole("button", { name: "Set location" });
    await setPlace(BROOKLYN.lat, BROOKLYN.lng, "Brooklyn");
    expect(line()).toBe("Distances from Brooklyn · 0 results · Change");
    // The focus returns to it when the dialog closes (PlaceButton).
    expect(button.isConnected).toBe(true);
  });
});

describe("the distance filter on Trainers", () => {
  it("measures from the city and leaves the device alone", async () => {
    world.city = "Brooklyn";
    await open("/trainers");
    await tap("Slide to 10");
    expect(screen.getByText("Within 10 mi of Brooklyn")).toBeTruthy();
    expect(world.askDevice).not.toHaveBeenCalled();
    expect(screen.queryByText(/to filter by distance/)).toBeNull();
  });

  it("asks the device only when there is nothing else to measure from", async () => {
    await open("/trainers");
    await tap("Slide to 10");
    expect(world.askDevice).toHaveBeenCalled();
    expect(screen.getByText("Share your location to filter by distance.")).toBeTruthy();
    // It filters nothing yet, so it is not counted, and can still be cleared.
    expect(filtersOn()).toBe(0);
    await tap("Clear all");
    expect(screen.queryByText("Share your location to filter by distance.")).toBeNull();
    expect((screen.getByRole("button", { name: "Clear all" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
  });
});
