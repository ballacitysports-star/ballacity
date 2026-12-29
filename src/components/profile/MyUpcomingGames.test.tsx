// @vitest-environment jsdom
/**
 * Me's "Upcoming" list: one list of the member's games ahead, each with its label. Rendered with the real list
 * builder and the real request wording (playerRequestLine); the cards, the leave button and the two load states
 * are stubbed.
 */
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";

const env = vi.hoisted(() => ({
  roster: "ready" as "loading" | "ready" | "error",
  games: "ready" as "loading" | "ready" | "error",
  /** Pages of the games sent after the first, as the store counts them. */
  gamePages: 0,
  retryRoster: vi.fn(),
  retryGames: vi.fn(),
}));

vi.mock("@tanstack/react-router", () => ({
  Link: ({ children, to }: { children: ReactNode; to?: string }) => <a href={to}>{children}</a>,
}));
vi.mock("@/lib/games-store", () => ({
  useRosterLoadState: () => env.roster,
  retryRosterLoad: env.retryRoster,
}));
vi.mock("@/lib/hosted-games-store", () => ({
  useHostedGamesStatus: () => env.games,
  useHostedGamesPagesSent: () => env.gamePages,
  retryHostedGames: env.retryGames,
  HOSTED_GAMES_READ_DEADLINE_MS: 10_000,
}));
vi.mock("@/components/GameCard", () => ({
  GameCard: ({
    game,
    onWaitlist,
  }: {
    game: { id: string; title: string };
    onWaitlist?: boolean;
  }) => (
    <a href={`/games/${game.id}`} data-card="game" data-on-waitlist={onWaitlist ? "yes" : "no"}>
      {game.title}
    </a>
  ),
}));
vi.mock("@/components/GameCardSkeleton", () => ({
  GameCardSkeleton: () => <div data-testid="skeleton" />,
}));
vi.mock("@/components/RequestGameCard", async () => {
  const { playerRequestLine } = await import("@/lib/guarded-open-join");
  return {
    RequestGameCard: ({
      game,
      request,
      removedByHost,
      onCancel,
      onWithdraw,
    }: {
      game: { id: string; title: string };
      request: Parameters<typeof playerRequestLine>[0];
      removedByHost?: boolean;
      onCancel?: () => void;
      onWithdraw?: () => void;
    }) => (
      <a href={`/games/${game.id}`} data-card="request">
        {game.title}
        <span data-line>{playerRequestLine(request, { removedByHost })}</span>
        {onCancel || onWithdraw ? <span>inline action</span> : null}
      </a>
    ),
  };
});
vi.mock("@/components/LeaveFlowButton", () => ({
  LeaveFlowButton: ({ gameId, onDone }: { gameId: string; onDone?: () => void }) => (
    <button type="button" data-leave={gameId} onClick={onDone}>
      leave or cancel
    </button>
  ),
}));

import { MyUpcomingGames, type MyUpcomingItem } from "./MyUpcomingGames";
import { buildMyUpcoming } from "@/lib/my-upcoming-games";
import { guardianOnlyRequestKey } from "@/lib/guarded-open-join";
import type { Game } from "@/lib/sample-data";
import type { JoinRequest } from "@/lib/payments";
import type { WaitlistEntry } from "@/lib/waitlist-store";

const ME = "me";
const SOON = Date.now() + 24 * 60 * 60 * 1000;
const at = (days: number) => new Date(SOON + days * 24 * 60 * 60 * 1000).toISOString();

function game(id: string, days: number, more: Partial<Game> = {}): Game {
  return {
    id,
    sport: "Basketball",
    title: `Game ${id}`,
    host: { name: "H", username: "@h", avatar: "H", rating: 5 },
    date: at(days),
    duration: "90 min",
    location: "Park",
    neighborhood: "",
    distanceMi: 1,
    lat: 50,
    lng: 50,
    maxPlayers: 10,
    joined: 0,
    skill: "All Levels",
    price: 0,
    indoor: false,
    isPrivate: false,
    image: "",
    description: "",
    equipment: [],
    hostUserId: "someone-else",
    ...more,
  };
}
const request = (game_id: string, more: Partial<JoinRequest> = {}): JoinRequest =>
  ({
    id: `r-${game_id}`,
    game_id,
    player_id: ME,
    host_id: "someone-else",
    status: "pending",
    created_at: at(-3),
    ...more,
  }) as JoinRequest;
const waiting = (gameId: string, position: string, status: WaitlistEntry["status"] = "waiting") =>
  ({
    id: `w-${gameId}-${position}`,
    gameId,
    position,
    userId: ME,
    createdAt: at(-3),
    status,
    reviewedAt: null,
  }) satisfies WaitlistEntry;

function entriesFor(over: {
  pool: Game[];
  joined?: string[];
  requests?: JoinRequest[];
  waitlist?: WaitlistEntry[];
}): MyUpcomingItem[] {
  return buildMyUpcoming({
    pool: over.pool,
    joinedIds: over.joined ?? [],
    userId: ME,
    requests: over.requests ?? [],
    waitlist: over.waitlist ?? [],
  });
}

function show(
  entries: MyUpcomingItem[],
  more: {
    loading?: boolean;
    failed?: boolean;
    removed?: string[];
    onChanged?: () => void;
    onRetry?: () => void;
  } = {},
) {
  return render(
    <MyUpcomingGames
      entries={entries}
      loading={more.loading ?? false}
      failed={more.failed}
      removedGameIds={new Set(more.removed ?? [])}
      onChanged={more.onChanged}
      onRetry={more.onRetry}
    />,
  );
}

/** The list's entries as [label, game title], in the order shown. */
function shown(container: HTMLElement): string[] {
  return Array.from(container.querySelectorAll("[data-upcoming-state]")).map((el) => {
    const label = el.firstElementChild?.firstElementChild?.textContent?.trim();
    const title = el.querySelector("[data-card]")?.firstChild?.textContent?.trim();
    return `${label}: ${title}`;
  });
}
const entryFor = (container: HTMLElement, state: string) =>
  container.querySelector<HTMLElement>(`[data-upcoming-state="${state}"]`)!;

beforeEach(() => {
  env.roster = "ready";
  env.games = "ready";
  env.gamePages = 0;
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("MyUpcomingGames", () => {
  it("is one list by date, each game with its label", () => {
    const { container } = show(
      entriesFor({
        pool: [
          game("wait", 5),
          game("host", 4, { hostUserId: ME }),
          game("req", 3),
          game("in", 2),
          game("ok", 1),
        ],
        joined: ["in"],
        requests: [request("req"), request("ok", { status: "approved" })],
        waitlist: [waiting("wait", "Guard")],
      }),
    );
    expect(screen.getByRole("heading", { level: 2, name: "Upcoming" })).toBeTruthy();
    expect(shown(container)).toEqual([
      "Approved: Game ok",
      "Joined: Game in",
      "Requested: Game req",
      "Hosting: Game host",
      "Waitlisted: Game wait",
    ]);
    // The count beside the heading is of games, one per entry.
    expect(screen.getByText("5")).toBeTruthy();
  });

  it("writes every label in a colour that stays readable on any part of the page", () => {
    // A label's own colour as text on a tint of itself measured about 4:1 under the page's glow, and light text on
    // solid lime 3.7:1 for a device in light mode: both under the 4.5:1 this size needs. The hue is on the border,
    // the tint and the icon; the words are the page's text colour, or its dark colour on solid lime.
    const { container } = show(
      entriesFor({
        pool: [
          game("mine", 1, { hostUserId: ME }),
          game("in", 2),
          game("ok", 3),
          game("asked", 4),
          game("wait", 5),
        ],
        joined: ["in"],
        requests: [request("ok", { status: "approved" }), request("asked")],
        waitlist: [waiting("wait", "Guard")],
      }),
    );
    const labels = Array.from(container.querySelectorAll("[data-upcoming-state]")).map((el) => {
      const label = el.firstElementChild!.firstElementChild!;
      return [el.getAttribute("data-upcoming-state"), label.className] as const;
    });
    expect(labels.map(([state]) => state).sort()).toEqual([
      "approved",
      "hosting",
      "joined",
      "requested",
      "waitlisted",
    ]);
    for (const [state, className] of labels) {
      const words = className.split(/\s+/).filter((c) => c.startsWith("text-") && c !== "text-xs");
      expect(words, String(state)).toEqual([
        state === "joined" ? "text-background" : "text-foreground",
      ]);
    }
  });

  it("never tells a member with an approved request that they are in, and offers no Leave game", () => {
    const { container } = show(
      entriesFor({ pool: [game("ok", 1)], requests: [request("ok", { status: "approved" })] }),
    );
    const entry = entryFor(container, "approved");
    // The request card, whose line claims no place; not the game card, whose pill would say "You're In!".
    expect(entry.querySelector('[data-card="request"]')).toBeTruthy();
    expect(entry.querySelector('[data-card="game"]')).toBeNull();
    expect(entry.querySelector("[data-line]")?.textContent).toBe("Approved by the host.");
    expect(within(entry).getByText("Open the game for your next step.")).toBeTruthy();
    expect(entry.textContent).not.toMatch(/Joined|You're In/);
    expect(entry.querySelector("[data-leave]")).toBeNull();
    expect(entry.textContent).not.toContain("inline action");
  });

  it("keeps a minor's request wording: it waits for the parent, and for the host too after a removal", () => {
    const guardianOnly = (id: string, more: Partial<JoinRequest> = {}) =>
      request(id, {
        idempotency_key: guardianOnlyRequestKey(id),
        ...more,
      } as Partial<JoinRequest>);
    const { container } = show(
      entriesFor({
        pool: [game("a", 1), game("b", 2), game("c", 3)],
        requests: [
          guardianOnly("a"),
          guardianOnly("b"),
          guardianOnly("c", { guardian_approved_at: at(-1) } as Partial<JoinRequest>),
        ],
      }),
      { removed: ["b"] },
    );
    const lines = Array.from(container.querySelectorAll("[data-line]")).map((el) => el.textContent);
    expect(lines).toEqual([
      "Waiting for your parent",
      "Waiting for your parent and the host",
      "Your parent said yes. Open the game to join.",
    ]);
    expect(container.textContent).not.toContain("Waiting for host approval");
    expect(shown(container).map((s) => s.split(":")[0])).toEqual([
      "Requested",
      "Requested",
      "Requested",
    ]);
  });

  it("lets them leave a game they are in or cancel a request, and nothing else", () => {
    const onChanged = vi.fn();
    const { container } = show(
      entriesFor({
        pool: [
          game("host", 1, { hostUserId: ME }),
          game("in", 2),
          game("req", 3),
          game("ok", 4),
          game("wait", 5),
        ],
        joined: ["in"],
        requests: [request("req"), request("ok", { status: "approved" })],
        waitlist: [waiting("wait", "Guard")],
      }),
      { onChanged },
    );
    const withControl = Array.from(container.querySelectorAll("[data-leave]")).map((el) =>
      el.getAttribute("data-leave"),
    );
    expect(withControl).toEqual(["in", "req"]);
    // The page reads its requests again afterwards.
    fireEvent.click(container.querySelector('[data-leave="req"]')!);
    expect(onChanged).toHaveBeenCalledTimes(1);
  });

  it("says which positions a waitlisted member waits on and where each stands", () => {
    const { container } = show(
      entriesFor({
        pool: [game("wait", 1)],
        waitlist: [waiting("wait", "Guard"), waiting("wait", "Wing", "approved")],
      }),
    );
    const entry = entryFor(container, "waitlisted");
    expect(entry.textContent).toContain(
      "Guard: waiting for the host · Wing: spot offered. Open the game to claim it.",
    );
    expect(entry.querySelector('[data-card="game"]')).toBeTruthy();
  });

  it("tells the card a waitlisted member is on the waitlist, so it does not ask them to join it", () => {
    const { container } = show(
      entriesFor({
        pool: [game("wait", 1), game("in", 2)],
        joined: ["in"],
        waitlist: [waiting("wait", "Guard")],
      }),
    );
    const card = (state: string) => entryFor(container, state).querySelector('[data-card="game"]');
    expect(card("waitlisted")?.getAttribute("data-on-waitlist")).toBe("yes");
    expect(card("joined")?.getAttribute("data-on-waitlist")).toBe("no");
  });

  it("says nothing is coming up, with a way to find a game, once everything has loaded", () => {
    show([]);
    expect(screen.getByText("Nothing coming up")).toBeTruthy();
    const link = screen.getByRole("link", { name: /Find a game/ });
    expect(link.getAttribute("href")).toBe("/feed");
    expect(screen.queryByTestId("skeleton")).toBeNull();
  });

  it("waits, with placeholders, while the requests, the roster or the games are still being read", () => {
    for (const still of ["page", "roster", "games"] as const) {
      env.roster = still === "roster" ? "loading" : "ready";
      env.games = still === "games" ? "loading" : "ready";
      const view = show([], { loading: still === "page" });
      expect(screen.queryByText("Nothing coming up"), still).toBeNull();
      expect(screen.getAllByTestId("skeleton").length, still).toBeGreaterThan(0);
      // The placeholders have no words of their own: the block is named, on a role that may carry a name.
      const block = screen.getByRole("status", { name: "Loading your games" });
      expect(block.getAttribute("aria-busy"), still).toBe("true");
      view.unmount();
    }
  });

  it("shows what it already has while the rest loads", () => {
    env.roster = "loading";
    const { container } = show(entriesFor({ pool: [game("in", 1)], joined: ["in"] }));
    expect(shown(container)).toEqual(["Joined: Game in"]);
    expect(screen.queryByTestId("skeleton")).toBeNull();
  });

  it("says a read failed, with a way to try again, and never that nothing is coming up", () => {
    // "page" is one of the reads the page makes for the list: the member's requests, their waitlist, or the hidden
    // games they are linked to. Failing, any of them can be the read that held the member's only game.
    for (const failed of ["roster", "games", "page"] as const) {
      env.roster = failed === "roster" ? "error" : "ready";
      env.games = failed === "games" ? "error" : "ready";
      const onChanged = vi.fn();
      const onRetry = vi.fn();
      const view = show([], { failed: failed === "page", onChanged, onRetry });
      expect(screen.getByRole("status").textContent, failed).toContain(
        "Couldn't load all of your games.",
      );
      expect(screen.queryByText("Nothing coming up"), failed).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "Try again" }));
      // Everything the list is built from is read again, whichever read it was.
      expect(env.retryRoster, failed).toHaveBeenCalledTimes(1);
      expect(env.retryGames, failed).toHaveBeenCalledTimes(1);
      expect(onRetry, failed).toHaveBeenCalledTimes(1);
      expect(onChanged, failed).not.toHaveBeenCalled();
      view.unmount();
      vi.clearAllMocks();
    }
  });

  it("shows placeholders, not the failure, while a failed read is being tried again", () => {
    // The page clears `failed` and sets `loading` when Try again starts its reads.
    show([], { loading: true, failed: false });
    expect(screen.queryByText("Couldn't load all of your games.")).toBeNull();
    expect(screen.getAllByTestId("skeleton").length).toBeGreaterThan(0);
    expect(screen.queryByText("Nothing coming up")).toBeNull();
  });

  it("keeps listing the games it has when a read failed", () => {
    env.games = "error";
    const { container } = show(entriesFor({ pool: [game("in", 1)], joined: ["in"] }));
    expect(shown(container)).toEqual(["Joined: Game in"]);
    expect(screen.getByRole("status").textContent).toContain("Couldn't load all of your games.");
  });

  it("says so beside the games it has when one of the page's own reads failed", () => {
    const { container } = show(entriesFor({ pool: [game("in", 1)], joined: ["in"] }), {
      failed: true,
    });
    expect(shown(container)).toEqual(["Joined: Game in"]);
    expect(screen.getByRole("status").textContent).toContain("Couldn't load all of your games.");
  });

  describe("when a read never answers", () => {
    const LIMIT = 10_000;
    const wait = (ms: number) =>
      act(() => {
        vi.advanceTimersByTime(ms);
      });
    beforeEach(() => {
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it("stops showing placeholders after the wait the games get, and says so with a way to try again", () => {
      // Most of what the list rests on is read with no time limit of its own: the member's requests, their
      // waitlist, their places.
      for (const still of ["page", "roster"] as const) {
        env.roster = still === "roster" ? "loading" : "ready";
        const view = show([], { loading: still === "page" });
        wait(LIMIT - 1);
        expect(screen.getAllByTestId("skeleton").length, still).toBeGreaterThan(0);
        expect(screen.queryByText("Couldn't load all of your games."), still).toBeNull();
        wait(1);
        expect(screen.queryByTestId("skeleton"), still).toBeNull();
        expect(screen.getByRole("status").textContent, still).toContain(
          "Couldn't load all of your games.",
        );
        expect(screen.getByRole("button", { name: "Try again" }), still).toBeTruthy();
        // Never "nothing coming up": that is not known.
        expect(screen.queryByText("Nothing coming up"), still).toBeNull();
        view.unmount();
      }
    });

    it("reads everything again on Try again and waits once more, with placeholders", () => {
      env.roster = "loading";
      const onRetry = vi.fn();
      show([], { onRetry });
      wait(LIMIT);
      fireEvent.click(screen.getByRole("button", { name: "Try again" }));
      expect(env.retryRoster).toHaveBeenCalledTimes(1);
      expect(env.retryGames).toHaveBeenCalledTimes(1);
      expect(onRetry).toHaveBeenCalledTimes(1);
      // The wait starts over: placeholders, not the words, until it runs out again.
      expect(screen.queryByText("Couldn't load all of your games.")).toBeNull();
      expect(screen.getAllByTestId("skeleton").length).toBeGreaterThan(0);
      wait(LIMIT - 1);
      expect(screen.queryByText("Couldn't load all of your games.")).toBeNull();
      wait(1);
      expect(screen.getByRole("status").textContent).toContain("Couldn't load all of your games.");
    });

    it("gives each page of a long list of games the whole wait: one that arrives in time has not failed", () => {
      // More than 1,000 games come page by page, each page with the games' whole limit to itself
      // (hosted-games-store.pages.test.tsx). The store counts the pages it sends after the first.
      env.games = "loading";
      const view = show([]);
      const nextPage = () => {
        env.gamePages += 1;
        view.rerender(
          <MyUpcomingGames entries={[]} loading={false} removedGameIds={new Set<string>()} />,
        );
      };
      wait(LIMIT - 1);
      nextPage();
      wait(LIMIT - 1);
      nextPage();
      wait(LIMIT - 1);
      // Almost three limits in all, and no page was late.
      expect(screen.queryByText("Couldn't load all of your games.")).toBeNull();
      expect(screen.getAllByTestId("skeleton").length).toBeGreaterThan(0);
      // A page that does not come within its limit is late.
      wait(1);
      expect(screen.getByRole("status").textContent).toContain("Couldn't load all of your games.");
      expect(screen.queryByTestId("skeleton")).toBeNull();
    });

    it("does not ask for the games again while they are still arriving", () => {
      // Another read failed meanwhile. The games are inside their limit: asking again would start them over from
      // the first page, beside the read on its way.
      env.games = "loading";
      const onRetry = vi.fn();
      show([], { failed: true, onRetry });
      fireEvent.click(screen.getByRole("button", { name: "Try again" }));
      expect(env.retryGames).not.toHaveBeenCalled();
      expect(env.retryRoster).toHaveBeenCalledTimes(1);
      expect(onRetry).toHaveBeenCalledTimes(1);
    });

    it("says nothing of the kind when the read answers in time", () => {
      env.roster = "loading";
      const view = show([]);
      wait(LIMIT - 1);
      env.roster = "ready";
      view.rerender(
        <MyUpcomingGames entries={[]} loading={false} removedGameIds={new Set<string>()} />,
      );
      wait(LIMIT);
      expect(screen.queryByText("Couldn't load all of your games.")).toBeNull();
      expect(screen.getByText("Nothing coming up")).toBeTruthy();
    });

    it("says the list may be missing games when it already shows some", () => {
      env.roster = "loading";
      const { container } = show(entriesFor({ pool: [game("in", 1)], joined: ["in"] }));
      expect(screen.queryByText("Couldn't load all of your games.")).toBeNull();
      wait(LIMIT);
      expect(shown(container)).toEqual(["Joined: Game in"]);
      expect(screen.getByRole("status").textContent).toContain("Couldn't load all of your games.");
    });
  });
});
