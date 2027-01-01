// @vitest-environment jsdom
/**
 * The lists on your own profile when they can't be loaded. Each request list stands for itself: one that fails says so
 * with Try again and never hides the other, and "no requests" shows only once every list has answered. The same goes
 * for the Hosting, Upcoming and Archive games and the highlight reels. The real page, with its reads answered by hand.
 */
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import {
  QueryClient,
  QueryClientProvider,
  defaultScheduler,
  notifyManager,
  onlineManager,
} from "@tanstack/react-query";

type Held = { answer: (rows: unknown[]) => void; fail: () => void };
type Load = "loading" | "ready" | "error";
const env = vi.hoisted(() => ({
  req: "",
  user: { id: "me", user_metadata: {} },
  mine: [] as Held[],
  host: [] as Held[],
  reels: [] as Held[],
  attachable: [] as Held[],
  hidden: async (): Promise<unknown[]> => [],
  games: [] as unknown[],
  gamesLoad: "ready" as string,
  rosterLoad: "ready" as string,
  retryGames: vi.fn(),
  retryRoster: vi.fn(),
  /** How the read of the member's waitlist stands. */
  waitlist: { entries: [] as never[], loading: false, failed: false },
  /** Whose waitlist the page asked for, one entry for each time it was drawn. */
  waitlistFor: [] as (string | undefined)[],
  reloadWaitlist: vi.fn(),
  live: new Map<string, (payload: unknown) => void>(),
}));
const hold = (list: Held[]) =>
  new Promise<unknown[]>((resolve, reject) =>
    list.push({ answer: resolve, fail: () => reject(new Error("fetch xyz")) }),
  );

vi.mock("@tanstack/react-router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tanstack/react-router")>()),
  createFileRoute: () => (opts: Record<string, unknown>) => ({
    options: opts,
    useSearch: () => ({ req: env.req }),
  }),
  Link: ({ children }: { children: ReactNode }) => <a href="#">{children}</a>,
  useNavigate: () => vi.fn(),
}));
vi.mock("@/hooks/use-auth", () => ({
  useAuth: () => ({ user: env.user, loading: false }),
  getCurrentUser: async () => env.user,
}));
vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    from: () => {
      const b: Record<string, unknown> = {};
      for (const m of ["select", "eq", "order"]) b[m] = () => b;
      b.then = (ok: (v: unknown) => unknown) =>
        hold(env.reels)
          .then(
            (data) => ({ data, error: null }),
            (error: Error) => ({ data: null, error }),
          )
          .then(ok);
      return b;
    },
    removeChannel: () => {},
  },
}));
vi.mock("@/lib/realtime-channel", () => ({
  onLive: (cb: () => void) => cb,
  liveChannel: (topic: string) => {
    const channel = {
      on: (_: string, change: { filter: string }, cb: (payload: unknown) => void) => {
        env.live.set(`${topic} ${change.filter}`, cb);
        return channel;
      },
      subscribe: () => channel,
    };
    return channel;
  },
}));
vi.mock("@/lib/payments", () => ({
  listMyJoinRequests: () => hold(env.mine),
  listHostJoinRequests: () => hold(env.host),
  listMyGameRemovals: async () => new Set(),
}));
vi.mock("@/lib/hosted-games-store", () => ({
  useHostedGames: () => env.games,
  useHostedGamesStatus: () => env.gamesLoad,
  useHostedGamesPagesSent: () => 0,
  retryHostedGames: env.retryGames,
  fetchMyHiddenGames: () => env.hidden(),
  HOSTED_GAMES_READ_DEADLINE_MS: 10_000,
}));
vi.mock("@/lib/games-store", () => ({
  useJoinedGameIds: () => [],
  useRosterLoadState: () => env.rosterLoad,
  retryRosterLoad: env.retryRoster,
}));
vi.mock("@/lib/waitlist-store", () => ({
  useMyWaitlist: (userId?: string) => {
    env.waitlistFor.push(userId);
    return { ...env.waitlist, reload: env.reloadWaitlist };
  },
}));
vi.mock("@/lib/reels.functions", () => ({
  listAttachableGames: () => hold(env.attachable),
  attachReelToGame: vi.fn(),
  deleteReels: vi.fn(),
}));
vi.mock("@/lib/user-prefs-store", () => {
  const me = {
    name: "Ana",
    username: "@ana",
    avatar: "A",
    sports: [],
    badges: [],
    stats: { played: 0, reliability: 100, sportsmanship: 5, friends: 0 },
  };
  return { readOverrides: () => ({}), useMyProfile: () => me };
});
vi.mock("@/lib/account-profiles", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/account-profiles")>()),
  useMyProfiles: () => ({ active: { id: "me", kind: "player", name: "Ana" }, loading: false }),
}));
vi.mock("@/lib/auth-return", () => ({ useAuthSearchHere: () => ({}) }));
vi.mock("@/hooks/use-parent-mode", () => ({ useParentMode: () => ({ isParentMode: false }) }));
vi.mock("@/lib/child-safety", () => ({
  useMyChildStatus: () => ({ isSuccess: true, can: () => ({ allowed: true }) }),
}));
vi.mock("@/lib/follows", () => ({ useFollow: () => ({ followers: 0, following: 0 }) }));
vi.mock("@/lib/reviews-db", () => ({ useReviewsFor: () => [] }));
vi.mock("@/lib/review-subject", () => ({ useReviewSubjectIsAdult: () => false }));
vi.mock("@/components/public/PreviewGate", () => ({
  PreviewGate: ({ children }: { children: ReactNode }) => <>{children}</>,
}));
vi.mock("@/components/profile/ProfileGuardianGate", () => ({
  ProfileGuardianGate: ({ children }: { children: ReactNode }) => <>{children}</>,
}));
vi.mock("@/components/profile/ActiveProfileView", () => ({ ActiveProfileView: () => null }));
vi.mock("@/components/ProfileSwitcher", () => ({ ProfileSwitcher: () => null }));
vi.mock("@/components/child/FamilyCard", () => ({ FamilyCard: () => null }));
vi.mock("@/components/profile/ProfileVisibilityRow", () => ({ ProfileVisibilityRow: () => null }));
vi.mock("@/components/profile/MySignups", () => ({ MySignups: () => null }));
// The waitlist card itself is the real one: the page hands it what it read.
vi.mock("@/components/WaitlistManager", () => ({ WaitlistStatusPill: () => null }));
vi.mock("@/components/LeaveFlowButton", () => ({ LeaveFlowButton: () => null }));
vi.mock("@/components/SkillRatingCard", () => ({ SkillRatingCard: () => null }));
vi.mock("@/components/ReviewsSection", () => ({ ReviewsSection: () => null }));
vi.mock("@/components/FollowSheet", () => ({ FollowSheet: () => null }));
vi.mock("@/components/InlineVideoPlayer", () => ({ InlineVideoPlayer: () => null }));
vi.mock("@/components/GameRecapPanel", () => ({
  GameRecapPanel: () => null,
  ReelManageRow: () => null,
}));
vi.mock("@/components/RequestGameCard", () => ({
  RequestGameCard: ({ game }: { game: { title: string } }) => <p>Request: {game.title}</p>,
}));
vi.mock("@/components/GameCard", () => ({
  GameCard: ({ game }: { game: { title: string } }) => <p>Game: {game.title}</p>,
}));

import { Route } from "@/routes/_tabs.profile";

const Page = (Route as unknown as { options: { component: () => ReactNode } }).options.component;

const BOTH_FAILED = "Couldn't load your requests.";
const MINE_FAILED = "Couldn't load the requests you sent.";
const HOST_FAILED = "Couldn't load requests to join your games.";
const GAMES_FAILED = "Couldn't load the games for your requests.";
const UPCOMING_FAILED = "Couldn't load all of your games.";
const REELS_FAILED = "Couldn't load your highlight reels.";
const WAITLIST_FAILED = "Couldn't load your waitlist spots.";
const NO_REQUESTS = "No pending requests";

const game = (id: string, title: string, hostUserId: string) => ({
  id,
  title,
  hostUserId,
  date: new Date(Date.now() + 864e5).toISOString(),
});
const SENT = { id: "r1", game_id: "g1", player_id: "me", host_id: "h", status: "pending" };
const RECEIVED = { id: "r2", game_id: "g2", player_id: "p", host_id: "me", status: "pending" };
const REEL = {
  id: "v1",
  title: "Best dunks",
  status: "completed",
  created_at: "2026-11-19T10:00:00Z",
};

let qc: QueryClient;
const tree = () => (
  <QueryClientProvider client={qc}>
    <Page />
  </QueryClientProvider>
);
const settle = () => act(async () => void (await new Promise((r) => setTimeout(r, 0))));
const answer = async (read: Held, rows: unknown[]) => {
  read.answer(rows);
  await settle();
};
const fail = async (read: Held) => {
  read.fail();
  await settle();
};
/** A section of the page, found by its heading: every tab is in the page, the others hidden. */
const section = (heading: string) =>
  within(screen.getByRole("heading", { name: heading }).closest("section") as HTMLElement);
const requests = () => section("Pending approvals");
const tryAgain = async (where: { getByRole: typeof screen.getByRole }) => {
  fireEvent.click(where.getByRole("button", { name: "Try again" }));
  await settle();
};
/** Something changed on the server: both lists are read again. */
const liveChange = async () => {
  const [, cb] = [...env.live].find(([k]) => k.includes(`player_id=eq.${env.user.id}`))!;
  act(() => cb({ eventType: "DELETE", old: { id: "none" }, new: null }));
  await settle();
};

beforeEach(() => {
  env.req = "";
  env.user = { id: "me", user_metadata: {} };
  env.mine = [];
  env.host = [];
  env.reels = [];
  env.attachable = [];
  env.hidden = async () => [];
  env.games = [game("g1", "Sent game", "h"), game("g2", "My game", "me")];
  env.gamesLoad = "ready" satisfies Load;
  env.rosterLoad = "ready" satisfies Load;
  env.waitlist = { entries: [], loading: false, failed: false };
  env.waitlistFor = [];
  env.live.clear();
  notifyManager.setScheduler((cb) => queueMicrotask(cb));
  // The hidden games are asked for twice before they count as failed: without the pause in between.
  qc = new QueryClient({ defaultOptions: { queries: { retry: false, retryDelay: 0 } } });
});
afterEach(() => {
  cleanup();
  onlineManager.setOnline(true);
  qc.clear();
  notifyManager.setScheduler(defaultScheduler);
  vi.clearAllMocks();
});

describe("/profile requests", () => {
  it("says a failed load failed, never that there are none, and Try again loads them", async () => {
    render(tree());
    await settle();
    expect(requests().queryByText(NO_REQUESTS)).toBeNull();
    await fail(env.mine[0]!);
    await fail(env.host[0]!);
    expect(requests().getByRole("alert").textContent).toContain(BOTH_FAILED);
    expect(document.body.textContent).not.toContain("xyz");
    expect(requests().queryByText(NO_REQUESTS)).toBeNull();

    await tryAgain(requests());
    // Loading once more: neither the error nor "none".
    expect(requests().queryByRole("alert")).toBeNull();
    expect(requests().queryByText(NO_REQUESTS)).toBeNull();
    await answer(env.mine[1]!, [SENT]);
    await answer(env.host[1]!, [RECEIVED]);
    expect(requests().queryByRole("alert")).toBeNull();
    expect(requests().getByText("Request: Sent game")).toBeTruthy();
    expect(requests().getByText("Request: My game")).toBeTruthy();
    expect(screen.getByRole("tab", { name: /^Requests ?2$/ })).toBeTruthy();
  });

  it("one list that fails or is slow does not hide the other", async () => {
    render(tree());
    await settle();
    await answer(env.host[0]!, [RECEIVED]);
    expect(requests().getByText("Request: My game")).toBeTruthy();
    expect(screen.getByRole("tab", { name: /^Requests ?1$/ })).toBeTruthy();
    await fail(env.mine[0]!);
    expect(requests().getByText("Request: My game")).toBeTruthy();
    expect(requests().getByRole("alert").textContent).toContain(MINE_FAILED);
  });

  it("says there are none only when every list answered with none", async () => {
    render(tree());
    await settle();
    await answer(env.mine[0]!, []);
    expect(requests().queryByText(NO_REQUESTS)).toBeNull();
    await answer(env.host[0]!, []);
    expect(requests().getByText(NO_REQUESTS)).toBeTruthy();
    expect(requests().queryByRole("alert")).toBeNull();
  });

  it("one empty list and one failed list is not 'none'", async () => {
    render(tree());
    await settle();
    await answer(env.mine[0]!, []);
    await fail(env.host[0]!);
    expect(requests().queryByText(NO_REQUESTS)).toBeNull();
    expect(requests().getByRole("alert").textContent).toContain(HOST_FAILED);
  });

  it("a filter speaks only for its own list", async () => {
    env.req = "player";
    render(tree());
    await settle();
    await fail(env.host[0]!);
    await answer(env.mine[0]!, []);
    expect(requests().getByText("No sent requests")).toBeTruthy();
    expect(requests().queryByRole("alert")).toBeNull();
  });

  it("a filter does not wait for the other list either", async () => {
    env.req = "player";
    render(tree());
    await settle();
    await answer(env.mine[0]!, []);
    expect(requests().getByText("No sent requests")).toBeTruthy();
  });

  it("keeps what was there when a later read fails, and an older failure changes nothing", async () => {
    render(tree());
    await settle();
    await answer(env.mine[0]!, [SENT]);
    await answer(env.host[0]!, [RECEIVED]);
    await liveChange();
    await liveChange();
    await answer(env.host[2]!, [RECEIVED]);
    await fail(env.host[1]!);
    expect(requests().queryByRole("alert")).toBeNull();
    await fail(env.mine[2]!);
    expect(requests().getByRole("alert").textContent).toContain(MINE_FAILED);
    expect(requests().getByText("Request: Sent game")).toBeTruthy();
    expect(requests().getByText("Request: My game")).toBeTruthy();
  });

  it("requests whose games could not be loaded are not 'none'", async () => {
    env.games = [];
    env.gamesLoad = "error";
    render(tree());
    await settle();
    await answer(env.mine[0]!, [SENT]);
    await answer(env.host[0]!, []);
    expect(requests().queryByText(NO_REQUESTS)).toBeNull();
    expect(requests().getByRole("alert").textContent).toContain(GAMES_FAILED);
    await tryAgain(requests());
    expect(env.retryGames).toHaveBeenCalledTimes(1);
  });

  it("another account sees none of the last one's requests or reels, also when its reads fail", async () => {
    const view = render(tree());
    await settle();
    await answer(env.mine[0]!, [SENT]);
    await answer(env.reels[0]!, [REEL]);
    env.user = { id: "other", user_metadata: {} };
    view.rerender(tree());
    await settle();
    // The last account's other list answers now.
    await answer(env.host[0]!, [RECEIVED]);
    await fail(env.mine[1]!);
    await fail(env.host[1]!);
    await fail(env.reels[1]!);
    expect(screen.queryByText(/^Request: /)).toBeNull();
    expect(screen.queryByText("Best dunks")).toBeNull();
    expect(requests().getByRole("alert").textContent).toContain(BOTH_FAILED);
  });
});

describe("/profile games", () => {
  const EMPTY = ["No hosted games", "Nothing coming up", "No completed games yet"];
  const nothingSaid = () => EMPTY.filter((words) => screen.queryByText(words) !== null);

  it("says games that could not be loaded failed, never that there are none", async () => {
    env.games = [];
    env.gamesLoad = "error";
    render(tree());
    await settle();
    expect(nothingSaid()).toEqual([]);
    // Nor "0 games" in the header.
    expect(screen.queryByText(/^0 games/)).toBeNull();
    expect(section("Hosting").getByRole("alert").textContent).toContain("hosted games");
    expect(section("Upcoming").getByText(UPCOMING_FAILED)).toBeTruthy();
    await tryAgain(section("Hosting"));
    expect(env.retryGames).toHaveBeenCalledTimes(1);
    expect(env.retryRoster).not.toHaveBeenCalled();
  });

  it("does not say there are none while they are loading", async () => {
    env.games = [];
    env.gamesLoad = "loading";
    render(tree());
    await settle();
    // The member's requests have answered, so the games are all that Upcoming still waits for.
    await answer(env.mine[0]!, []);
    expect(nothingSaid()).toEqual([]);
    expect(section("Hosting").queryByRole("alert")).toBeNull();
  });

  it("says there are none once every read has answered", async () => {
    env.games = [];
    render(tree());
    await settle();
    // The Upcoming list rests on the requests the member sent too.
    expect(nothingSaid()).toEqual(["No hosted games", "No completed games yet"]);
    await answer(env.mine[0]!, []);
    expect(nothingSaid()).toEqual(EMPTY);
  });

  it("keeps the games that are there, and a failed roster is not 'nothing coming up'", async () => {
    env.rosterLoad = "error";
    render(tree());
    await settle();
    expect(section("Hosting").getByText("Game: My game")).toBeTruthy();
    expect(section("Hosting").queryByRole("alert")).toBeNull();
    expect(nothingSaid()).toEqual([]);
    await tryAgain(section("Upcoming"));
    expect(env.retryRoster).toHaveBeenCalledTimes(1);
  });

  it("a failed roster is not 'nothing coming up' for a member with no game on the list either", async () => {
    // Nothing of theirs among the games, and every other read has answered: only their places are missing.
    env.games = [game("g1", "Sent game", "h")];
    env.rosterLoad = "error";
    render(tree());
    await settle();
    await answer(env.mine[0]!, []);
    expect(section("Upcoming").queryByText("Nothing coming up")).toBeNull();
    expect(section("Upcoming").getByText(UPCOMING_FAILED)).toBeTruthy();
    // Hosting does not rest on their places: it knows there is none.
    expect(nothingSaid()).toEqual(["No hosted games"]);
  });

  it("Upcoming says the requests the member sent could not be read, beside the games it has", async () => {
    render(tree());
    await settle();
    await fail(env.host[0]!);
    // It does not show the requests to their games, so it says nothing of them.
    expect(section("Upcoming").queryByText(UPCOMING_FAILED)).toBeNull();
    await fail(env.mine[0]!);
    expect(section("Upcoming").getByText(UPCOMING_FAILED)).toBeTruthy();
    expect(section("Upcoming").getByText("Game: My game")).toBeTruthy();
    await tryAgain(section("Upcoming"));
    await answer(env.mine[1]!, [SENT]);
    expect(section("Upcoming").queryByText(UPCOMING_FAILED)).toBeNull();
    expect(section("Upcoming").getByText("Request: Sent game")).toBeTruthy();
  });

  it("says so without a connection too, when only the hidden games are missing", async () => {
    onlineManager.setOnline(false);
    env.games = [];
    env.hidden = async () => {
      throw new Error("offline xyz");
    };
    render(tree());
    await settle();
    expect(section("Hosting").getByRole("alert").textContent).toContain("hosted games");
    expect(section("Upcoming").getByText(UPCOMING_FAILED)).toBeTruthy();
    env.hidden = async () => [game("g3", "Hidden game", "me")];
    onlineManager.setOnline(true);
    await settle();
    expect(section("Hosting").getByText("Game: Hidden game")).toBeTruthy();
    expect(section("Hosting").queryByRole("alert")).toBeNull();
  });

  it("a failed read of the hidden games says so beside the ones that loaded", async () => {
    env.hidden = async () => {
      throw new Error("timeout xyz");
    };
    render(tree());
    await waitFor(() => expect(section("Hosting").getByRole("alert")).toBeTruthy());
    expect(section("Hosting").getByText("Game: My game")).toBeTruthy();
    env.hidden = async () => [game("g3", "Hidden game", "me")];
    await tryAgain(section("Hosting"));
    expect(section("Hosting").getByText("Game: Hidden game")).toBeTruthy();
    expect(section("Hosting").queryByRole("alert")).toBeNull();
  });
});

describe("/profile waitlist", () => {
  const card = () =>
    within(screen.getByText(WAITLIST_FAILED).closest('[role="alert"]') as HTMLElement);

  it("a failed read says so on the card and in Upcoming, never 'nothing coming up', and each Try again reads it again", async () => {
    env.games = [];
    env.waitlist = { entries: [], loading: false, failed: true };
    render(tree());
    await settle();
    await answer(env.mine[0]!, []);
    // Upcoming lists the waitlisted games, so it may be missing some; the card has its own spots to show.
    expect(section("Upcoming").getByText(UPCOMING_FAILED)).toBeTruthy();
    expect(section("Upcoming").queryByText("Nothing coming up")).toBeNull();
    await tryAgain(card());
    expect(env.reloadWaitlist).toHaveBeenCalledTimes(1);
    await tryAgain(section("Upcoming"));
    expect(env.reloadWaitlist).toHaveBeenCalledTimes(2);
  });

  it("says nothing when the read answered, and waits with Upcoming while it is out", async () => {
    env.games = [];
    env.waitlist = { entries: [], loading: true, failed: false };
    const view = render(tree());
    await settle();
    await answer(env.mine[0]!, []);
    expect(screen.queryByText(WAITLIST_FAILED)).toBeNull();
    expect(section("Upcoming").queryByText("Nothing coming up")).toBeNull();
    env.waitlist = { entries: [], loading: false, failed: false };
    view.rerender(tree());
    await settle();
    expect(screen.queryByText(WAITLIST_FAILED)).toBeNull();
    expect(section("Upcoming").getByText("Nothing coming up")).toBeTruthy();
  });

  it("is read for the member the page shows: another account's is asked for under its own id", async () => {
    const view = render(tree());
    await settle();
    expect(new Set(env.waitlistFor)).toEqual(new Set(["me"]));
    env.waitlistFor = [];
    env.user = { id: "other", user_metadata: {} };
    view.rerender(tree());
    await settle();
    expect(new Set(env.waitlistFor)).toEqual(new Set(["other"]));
  });
});

describe("/profile highlight reels", () => {
  it("says a failed load failed, and keeps the reels when a later one fails", async () => {
    render(tree());
    await settle();
    await fail(env.reels[0]!);
    const line = screen.getByText(REELS_FAILED).closest("[role=alert]") as HTMLElement;
    await tryAgain(within(line));
    expect(screen.queryByText(REELS_FAILED)).toBeNull();
    await answer(env.reels[1]!, [REEL]);
    expect(screen.getByText("Best dunks")).toBeTruthy();

    act(() => env.live.get("recaps-me user_id=eq.me")!({ new: null, old: null }));
    await fail(env.reels[2]!);
    expect(screen.getByText(REELS_FAILED)).toBeTruthy();
    expect(screen.getByText("Best dunks")).toBeTruthy();
  });

  it("Attach to game says the games could not be loaded, never 'No games yet'", async () => {
    render(tree());
    await settle();
    await answer(env.reels[0]!, [REEL]);
    fireEvent.click(screen.getByRole("button", { name: "Attach to game" }));
    await settle();
    await fail(env.attachable[0]!);
    const dialog = within(screen.getByRole("dialog"));
    expect(dialog.queryByText(/No games yet/)).toBeNull();
    expect(dialog.getByRole("alert").textContent).toContain("Couldn't load your games.");
    await tryAgain(dialog);
    await answer(env.attachable[1]!, []);
    expect(dialog.getByText(/No games yet/)).toBeTruthy();
    expect(dialog.queryByRole("alert")).toBeNull();
  });
});
