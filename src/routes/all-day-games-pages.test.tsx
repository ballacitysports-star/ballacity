// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import type { ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildIcs } from "@/lib/datetime";
import { gameEndsAt } from "@/lib/game-time";
import { inviteLinkExpired } from "@/lib/join-preflight";
import { formatHoldRemaining, holdExpiresAt, holdsReleaseUntil } from "@/lib/payment-hold";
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
vi.mock("@/lib/availability-gate", async (original) => ({
  // Find players takes the tap on "post" from this module too (useQuickPostFlow): the rest of it stays real.
  ...(await original<object>()),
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

/**
 * The game page is too large to render here, so these read its source, as game-page-read-order.test.ts does: each rule
 * must be given the game, not only its stored start, which is midnight. Each test then says what the rule answers.
 */
describe("the game page of an all-day game on its day", () => {
  const source = readFileSync("src/routes/games.$gameId.index.tsx", "utf8");
  /** Saturday and Sunday, December 19 and 20, with no stored end. */
  const game = {
    ...hostedGame("g1", true),
    duration: "2880 min",
    timezone: "America/New_York",
  } as Game;
  const ny = (day: number, time: string) => Date.parse(`2026-12-${day}T${time}:00-05:00`);

  it("counts down an unpaid player's hold, for the player and in the host's roster", () => {
    expect(source).toMatch(
      /const myHoldExpiresAt = holdExpiresAt\(\{\n[^\n]+\n\s+holdMinutes,\n\s+gameStartsAt: holdsReleaseUntil\(game\),\n\s+\}\);/,
    );
    const rows = source.match(/<RosterPlayerRow\n[\s\S]*?\/>/g) ?? [];
    expect(rows).toHaveLength(2);
    for (const row of rows) expect(row).toContain("gameStartsAt={holdsReleaseUntil(game)}");

    vi.setSystemTime(ny(19, "09:20"));
    const hold = (gameStartsAt: string | number) =>
      holdExpiresAt({
        approvedAt: new Date(ny(19, "09:00")).toISOString(),
        holdMinutes: 60,
        gameStartsAt,
      });
    const left = hold(holdsReleaseUntil(game))!.getTime() - Date.now();
    expect(formatHoldRemaining(left)).toBe("40m left to pay");
    // Counted from the stored start there would be no countdown at all.
    expect(hold(game.date)).toBeNull();
  });

  it("takes an invitation link that names its midnight", () => {
    expect(source).toContain(
      "const inviteExpired = !!isInvite && inviteLinkExpired({ exp: inviteExp, expInvalid }, game);",
    );

    const link = { exp: Date.parse(game.date) };
    vi.setSystemTime(ny(20, "15:00"));
    expect(inviteLinkExpired(link, game)).toBe(false);
    // Without the game the link would read as expired.
    expect(inviteLinkExpired(link, undefined)).toBe(true);
    vi.setSystemTime(ny(21, "00:01"));
    expect(inviteLinkExpired(link, game)).toBe(true);
  });

  it("ends the calendar entry with its last day", () => {
    const [entry] = source.match(/<AddToCalendarButton\n\s+event=\{\{\n[\s\S]*?\n\s+\}\}/) ?? [];
    expect(entry).toContain("start: game.date,");
    expect(entry).toContain("end: new Date(gameEndsAt(game)).toISOString(),");
    expect(entry).toContain("allDay: !!game.allDay,");
    expect(entry).toContain("timezone: game.timezone ?? null,");

    const ics = (end: string | undefined) =>
      buildIcs({ title: game.title, start: game.date, end, allDay: true, timezone: game.timezone });
    const days = (text: string) => text.match(/DT(START|END);VALUE=DATE:\d+/g);
    expect(days(ics(new Date(gameEndsAt(game)).toISOString()))).toEqual([
      "DTSTART;VALUE=DATE:20261219",
      "DTEND;VALUE=DATE:20261221",
    ]);
    // With the stored end, which this game does not have, the entry would be a day short.
    expect(days(ics(game.endsAt ?? undefined))).toContain("DTEND;VALUE=DATE:20261220");
  });
});
