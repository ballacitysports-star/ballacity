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
  Link,
  Outlet,
  RouterProvider,
  useLocation,
} from "@tanstack/react-router";

/**
 * Players, Teams and Trainers keep their filters in the address and on the device, and default their sports to the
 * profile's. A link that asks for a sport ("Find players" on the tennis guide) used to be replaced by those as soon as
 * the profile had loaded, and to replace the filters the person had left there. The feed's side of this is in
 * feed-sport-links.test.tsx.
 */

const world = vi.hoisted(() => ({
  profile: { sports: ["Soccer"], loaded: true },
  profileChanged: new Set<() => void>(),
}));

vi.mock("@/hooks/use-auth", () => {
  const user = { id: "A" };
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
vi.mock("@/lib/user-prefs-store", async (importOriginal) => {
  const { useSyncExternalStore } = await import("react");
  const subscribe = (changed: () => void) => {
    world.profileChanged.add(changed);
    return () => world.profileChanged.delete(changed);
  };
  const mine = { city: "Austin", sports: [] };
  return {
    ...(await importOriginal<typeof import("@/lib/user-prefs-store")>()),
    useMyProfileState: () => {
      const { sports, loaded } = useSyncExternalStore(subscribe, () => world.profile);
      return { profile: { sports: sports.map((name) => ({ name })) }, loaded };
    },
    useMyProfile: () => mine,
  };
});
vi.mock("@/lib/trainer-orgs.functions", () => ({
  listTrainerIdsForOrg: async () => [],
  listTrainerOrgs: async () => [],
}));
vi.mock("@/lib/trainer-directory-data", () => ({
  useTrainerDirectoryData: () => ({ orgs: [], settled: true, trainers: [] }),
}));
vi.mock("@/components/NearbyPlayersPanel", () => ({ NearbyPlayersPanel: () => null }));
vi.mock("@/components/UserAvatar", () => ({ MyAvatar: () => null, UserAvatar: () => null }));
vi.mock("@/components/DistanceSlider", () => ({ DistanceSlider: () => null }));
vi.mock("@/components/ui/slider", () => ({ Slider: () => null }));
vi.mock("@/components/FilterBar", () => ({
  FilterBar: ({ sheet, onReset }: { sheet: ReactNode; onReset: () => void }) => (
    <>
      <button onClick={onReset}>Reset</button>
      {sheet}
    </>
  ),
}));

const root = createRootRoute({
  component: function Root() {
    const { pathname } = useLocation();
    return (
      <>
        <Link to={pathname as never}>This tab</Link>
        <Link to={"/player" as never}>A player</Link>
        <Outlet />
      </>
    );
  },
});
const routes = [createRoute({ getParentRoute: () => root, path: "/player" })] as AnyRoute[];
for (const { path, Route } of [
  { path: "/players", ...(await import("@/routes/_tabs.players")) },
  { path: "/teams", ...(await import("@/routes/_tabs.teams")) },
  { path: "/trainers", ...(await import("@/routes/_tabs.trainers")) },
]) {
  routes.push(
    (Route as AnyRoute).update({ id: path, path, getParentRoute: () => root } as never) as never,
  );
}

type History = ReturnType<typeof createMemoryHistory>;
const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 40)));
/** The page loaded at this address, or loaded again: a reload keeps the browser's history. */
async function load(at: string | History) {
  cleanup();
  const history = typeof at === "string" ? createMemoryHistory({ initialEntries: [at] }) : at;
  render(
    <QueryClientProvider client={new QueryClient()}>
      <RouterProvider
        router={createRouter({ routeTree: root.addChildren(routes), history }) as never}
      />
    </QueryClientProvider>,
  );
  await settle();
  return history;
}
const tap = async (name: string) => {
  fireEvent.click(screen.getAllByText(name)[0]!);
  await settle();
};
const back = async (history: History) => {
  act(() => history.back());
  await settle();
};
const setProfile = async (sports: string[], loaded = true) => {
  act(() => {
    world.profile = { sports, loaded };
    world.profileChanged.forEach((changed) => changed());
  });
  await settle();
};

beforeEach(() => {
  world.profile = { sports: ["Soccer"], loaded: true };
  window.localStorage.clear();
  window.scrollTo = () => {};
  vi.stubGlobal(
    "IntersectionObserver",
    vi.fn(function () {
      return { observe() {}, disconnect() {} };
    }),
  );
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe.each([
  { path: "/players", param: "skill", filter: "1.5" },
  { path: "/teams", param: "avail", filter: "Recruiting" },
  { path: "/trainers", param: "specialty", filter: "Singles" },
])("$path", ({ path, param, filter }) => {
  /** The filters the list shows: its sports, its order, and the one that `filter` sets. */
  const shown = (history: History) => {
    const address = new URLSearchParams(history.location.search);
    return ["sport", "sort", param].map((key) => address.get(key));
  };
  const sport = (history: History) => shown(history)[0];

  describe("opened by a link that asks for tennis", () => {
    it("keeps tennis when the profile loads after it, after a reload and on the way back", async () => {
      world.profile.loaded = false;
      const history = await load(`${path}?sport=Tennis`);
      await setProfile(["Soccer"]);
      expect(sport(history)).toBe("Tennis");
      expect(screen.getAllByRole("button", { name: /Tennis/, pressed: true })).not.toHaveLength(0);
      await load(history);
      expect(sport(history)).toBe("Tennis");
      await tap("A player");
      await back(history);
      expect(sport(history)).toBe("Tennis");
    });

    it("has the profile's sports on the next plain visit", async () => {
      await load(`${path}?sport=Tennis`);
      expect(sport(await load(path))).toBe("Soccer");
    });

    it("leaves the filters the person had there as they were, whatever they change on that visit", async () => {
      const history = await load(path);
      await tap("Volleyball");
      await tap("Name A–Z");
      const own = shown(history);
      expect(own.slice(0, 2)).toEqual(["Soccer,Volleyball", "name"]);
      const visit = await load(`${path}?sport=Tennis`);
      const before = shown(visit);
      await tap(filter);
      expect(shown(visit)).not.toEqual(before);
      expect(shown(await load(path))).toEqual(own);
    });

    it("saves a sport tapped there as the pick, with the other filters on screen", async () => {
      const history = await load(`${path}?sport=Tennis`);
      await tap("Name A–Z");
      await tap("Volleyball");
      const picked = shown(history);
      expect(picked.slice(0, 2)).toEqual(["Tennis,Volleyball", "name"]);
      await load(history);
      expect(shown(history)).toEqual(picked);
      const next = await load(path);
      expect(shown(next)).toEqual(picked);
      // Tennis alone is the person's own pick then.
      await tap("Volleyball");
      expect(sport(await load(path))).toBe("Tennis");
    });

    it.each(["Reset", "This tab"])("shows all sports after one tap on %s", async (name) => {
      const history = await load(`${path}?sport=Tennis`);
      await tap(name);
      await settle();
      expect(sport(history)).toBe("");
    });

    it("keeps tennis when this browser refuses to store anything", async () => {
      const refuse = () => {
        throw new Error("refused");
      };
      vi.spyOn(Storage.prototype, "getItem").mockImplementation(refuse);
      vi.spyOn(Storage.prototype, "setItem").mockImplementation(refuse);
      expect(sport(await load(`${path}?sport=Tennis`))).toBe("Tennis");
    });
  });

  describe("with its own sports in the address: a reload, or the way back", () => {
    it("goes on following the profile", async () => {
      const history = await load(path);
      expect(sport(history)).toBe("Soccer");
      world.profile = { sports: ["Soccer", "Tennis"], loaded: true };
      await load(history);
      expect(sport(history)).toBe("Soccer,Tennis");
      await tap("A player");
      world.profile = { sports: ["Volleyball"], loaded: true };
      await back(history);
      expect(sport(history)).toBe("Volleyball");
    });

    it("does so when its saved filters had put them there", async () => {
      await load(path);
      const history = await load(path);
      expect(sport(history)).toBe("Soccer");
      await tap("Name A–Z");
      world.profile = { sports: ["Volleyball"], loaded: true };
      await load(history);
      expect(shown(history).slice(0, 2)).toEqual(["Volleyball", "name"]);
    });

    it("keeps the sports the person picked", async () => {
      const history = await load(path);
      await tap("Volleyball");
      await load(history);
      expect(sport(history)).toBe("Soccer,Volleyball");
    });
  });
});

it("Back from a pick on Players to the link's sport does not save that one", async () => {
  const history = await load("/players?sport=Tennis");
  await tap("Volleyball");
  await back(history);
  expect(history.location.search).toContain("sport=Tennis&");
  expect((await load("/players")).location.search).toContain("sport=Tennis%2CVolleyball&");
});

it("an old link to the coaches on Teams keeps its sport on Trainers", async () => {
  const history = await load("/teams?kind=coach&sport=Tennis");
  await settle();
  expect(history.location.pathname).toBe("/trainers");
  expect(history.location.search).toContain("sport=Tennis&");
});
