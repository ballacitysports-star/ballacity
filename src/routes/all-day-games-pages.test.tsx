// @vitest-environment jsdom
import type { ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Game } from "@/lib/sample-data";

/** The sport page, the cities index and the invitation dialog on Players: an all-day game shows no clock time. */
const env = vi.hoisted(() => ({
  search: {} as Record<string, unknown>,
  loaderData: {} as unknown,
  hosted: [] as unknown[],
}));

vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (options: Record<string, unknown>) => ({
    options,
    useSearch: () => env.search,
    useLoaderData: () => env.loaderData,
  }),
  Link: ({ children }: { children: ReactNode }) => <a href="#x">{children}</a>,
  notFound: vi.fn(),
  redirect: vi.fn(),
  useNavigate: () => vi.fn(),
  useLocation: () => ({ pathname: "/", searchStr: "" }),
  useRouterState: () => "/",
}));
vi.mock("@/integrations/supabase/client", () => {
  const nothing = Promise.resolve({ data: [], error: null });
  const query: unknown = new Proxy(() => query, {
    get: (_t, name) => (name === "then" ? nothing.then.bind(nothing) : () => query),
  });
  return {
    supabase: {
      from: () => query,
      rpc: () => nothing,
      channel: () => query,
      removeChannel: vi.fn(),
      auth: {
        getUser: async () => ({ data: { user: null }, error: null }),
        getSession: async () => ({ data: { session: null }, error: null }),
        onAuthStateChange: () => ({ data: { subscription: { unsubscribe: vi.fn() } } }),
      },
    },
  };
});
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ user: { id: "me" }, loading: false }) }));
vi.mock("@/hooks/use-parent-mode", () => ({ useParentMode: () => ({ isParentMode: false }) }));
vi.mock("@/hooks/use-persisted-search", () => ({
  usePersistedSearch: () => ({ hydrated: true, updateSearch: vi.fn() }),
}));
vi.mock("@/lib/auth-return", () => ({ useAuthSearchHere: () => ({}) }));
vi.mock("@/lib/analytics", () => ({ trackEvent: vi.fn() }));
vi.mock("@/lib/city-pages.functions", () => ({
  getCityListings: vi.fn(),
  getSportHubListings: vi.fn(),
}));
vi.mock("@/components/layout/BackHeader", () => ({ BackHeader: () => null }));
vi.mock("@/components/public/SampleImage", () => ({ SampleImage: () => null }));

vi.mock("@/lib/hosted-games-store", () => ({ useHostedGames: () => env.hosted }));
vi.mock("@/lib/availability", async (original) => ({
  ...(await original<object>()),
  getAvailabilityById: async () => ({ id: "a1", user_id: "p1", author_name: "Kim" }),
  listOpenAvailabilities: async () => [],
}));
vi.mock("@/components/players/AvailabilityDetailDialog", () => ({
  AvailabilityDetailDialog: ({ onContact }: { onContact: () => void }) => (
    <button onClick={onContact}>Invite Kim</button>
  ),
}));
vi.mock("@/lib/game-invites", async (original) => ({
  ...(await original<object>()),
  findGameInvite: async () => null,
}));
vi.mock("@/lib/availability-gate", () => ({
  useAvailabilityGate: () => ({ canPost: true, reason: null, loading: false }),
  availabilityGateMessage: () => "",
}));
vi.mock("@/lib/default-sports", () => ({
  markSportChoice: vi.fn(),
  useDefaultSports: () => ({ sports: [], loaded: true }),
  useProfileSportDefault: () => undefined,
}));
vi.mock("@/lib/notifications", async (original) => ({
  ...(await original<object>()),
  useUnreadNotificationCount: () => 0,
}));
vi.mock("@/lib/geo", async (original) => ({
  ...(await original<object>()),
  useUserLocation: () => ({ coords: null }),
}));
vi.mock("@/components/UserAvatar", () => ({ MyAvatar: () => null, UserAvatar: () => null }));
vi.mock("@/components/NearbyPlayersPanel", () => ({ NearbyPlayersPanel: () => null }));
vi.mock("@/components/PlayersMapView", () => ({ PlayersMapView: () => null }));
vi.mock("@/components/RequestStatusPanel", () => ({ RequestStatusPanel: () => null }));

const page = async (route: Promise<{ Route: unknown }>) =>
  ((await route).Route as { options: { component: () => ReactNode } }).options.component;
const show = (Page: () => ReactNode) =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <Page />
    </QueryClientProvider>,
  );

const CLOCK = /\d{1,2}:\d{2}|\b\d{1,2}\s?[AP]M\b/;
/** Saturday, December 19: all day, or from 6 to 7 PM. */
const listing = (allDay: boolean) => ({
  id: "g1",
  title: "Open run",
  sport: "Basketball",
  date: allDay ? "2026-12-19T05:00:00.000Z" : "2026-12-19T23:00:00.000Z",
  all_day: allDay,
  location: "Main gym",
  neighborhood: "",
  price: 0,
});
const listings = (allDay: boolean) => ({
  games: [listing(allDay)],
  teams: [],
  trainers: [],
  gyms: [],
});
const hostedGame = (id: string, allDay: boolean) =>
  ({
    ...listing(allDay),
    id,
    allDay,
    duration: allDay ? "1440 min" : "60 min",
    hostUserId: "me",
  }) as unknown as Game;

const PLACES: Record<string, (allDay: boolean) => Promise<void>> = {
  "the sport page": async (allDay) => {
    env.loaderData = { slug: "basketball", listings: listings(allDay) };
    show(await page(import("./$sport")));
  },
  "the cities index": async (allDay) => {
    env.loaderData = { citySlug: "new-york-ny", listings: listings(allDay) };
    show(await page(import("./cities.index")));
  },
  "the invitation dialog for one game": async (allDay) => {
    env.hosted = [hostedGame("g1", allDay)];
    show(await page(import("./_tabs.players")));
    fireEvent.click(await screen.findByText("Invite Kim"));
  },
  "the invitation dialog for several games": async (allDay) => {
    env.hosted = [hostedGame("g1", allDay), hostedGame("g2", allDay)];
    show(await page(import("./_tabs.players")));
    fireEvent.click(await screen.findByText("Invite Kim"));
  },
};

const tz = process.env.TZ;
beforeEach(() => {
  process.env.TZ = "America/New_York";
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-16T17:00:00Z"));
  env.search = { q: "", sport: "", skill: "", dist: 0, view: "list", post: "a1" };
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  if (tz === undefined) delete process.env.TZ;
  else process.env.TZ = tz;
});

describe.each(Object.keys(PLACES))("%s", (name) => {
  it("gives an all-day game its day and no clock time", async () => {
    await PLACES[name]!(true);
    await waitFor(() => expect(document.body.textContent).toMatch(/Sat, Dec 19 · All day/));
    expect(document.body.textContent).not.toMatch(CLOCK);
  });

  it("gives a timed game its clock time", async () => {
    await PLACES[name]!(false);
    await waitFor(() => expect(document.body.textContent).toMatch(/6:00\sPM/));
    expect(document.body.textContent).not.toMatch(/All day/);
  });
});

it("offers an all-day game to invite to on its day", async () => {
  vi.setSystemTime(new Date("2026-12-19T15:00:00Z"));
  await PLACES["the invitation dialog for one game"]!(true);
  await waitFor(() => expect(document.body.textContent).toMatch(/Today · All day/));
  expect(screen.getByRole("button", { name: "Send invite" })).toBeTruthy();
});
