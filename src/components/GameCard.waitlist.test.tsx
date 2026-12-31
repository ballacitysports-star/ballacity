// @vitest-environment jsdom
/**
 * The game card for someone who is already on the game's waitlist (Me's "Upcoming" list passes `onWaitlist`): a full
 * game must not ask them to join a waitlist they are on. Rendered with the real card and the real reason line; the
 * stores, the avatars and the pills are stubbed.
 */
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";

const env = vi.hoisted(() => ({
  joined: false,
  parentMode: false,
  flow: "none",
  gate: {
    liveStatus: "upcoming",
    joinState: "roster_full",
    label: "Full",
    reason: "This game is full.",
    locked: true,
    waitlistOpen: true,
  },
}));

vi.mock("@tanstack/react-router", () => ({
  Link: ({ children }: { children: ReactNode }) => <a href="/games/g1">{children}</a>,
  useNavigate: () => vi.fn(),
}));
vi.mock("sonner", () => ({ toast: { error: vi.fn() } }));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ user: { id: "me" } }) }));
vi.mock("@/hooks/use-parent-mode", () => ({
  useParentMode: () => ({ isParentMode: env.parentMode }),
}));
vi.mock("@/lib/games-store", () => ({ useIsJoined: () => env.joined }));
vi.mock("@/lib/game-participants-store", () => ({ useLiveParticipantCount: () => undefined }));
vi.mock("@/lib/live-status", () => ({
  useLiveStatus: () => "upcoming",
  useJoinGate: () => env.gate,
}));
vi.mock("@/lib/game-flow-status", () => ({
  useMyFlowStatus: () => ({ status: env.flow, onRoster: false }),
  isGameId: () => true,
}));
vi.mock("@/lib/game-host-team", () => ({ useGameHost: () => null, hostTeamLink: () => ({}) }));
vi.mock("@/lib/skill-db", () => ({ useMySkillRange: () => null }));
vi.mock("@/lib/messages", () => ({ getOrCreateDirectConversation: vi.fn() }));
vi.mock("@/components/UserAvatar", () => ({ UserAvatar: () => null, UserAvatarById: () => null }));
vi.mock("@/components/venue/VenueBadge", () => ({ VenueBadge: () => null }));
vi.mock("@/components/SpotsPill", () => ({ SpotsPill: () => null }));
vi.mock("@/components/PlayerFlowPill", () => ({ PlayerFlowPill: () => null }));
vi.mock("@/components/GameDistance", () => ({ GamePlaceDistance: () => null }));
vi.mock("@/components/ResponsiveImage", () => ({ ResponsiveImage: () => null }));

import { GameCard } from "./GameCard";
import type { Game } from "@/lib/sample-data";

const game: Game = {
  id: "g1",
  sport: "Basketball",
  title: "Friday Night Run",
  host: { name: "Host", username: "@host", avatar: "H", rating: 5 },
  date: new Date(Date.now() + 2 * 24 * 60 * 60 * 1000).toISOString(),
  duration: "90 min",
  location: "Park",
  neighborhood: "",
  distanceMi: 1,
  lat: 50,
  lng: 50,
  maxPlayers: 10,
  joined: 10,
  skill: "All Levels",
  price: 0,
  indoor: false,
  isPrivate: false,
  image: "",
  description: "",
  equipment: [],
};

const WAITLIST_HINT = /Join the waitlist and your spot shows under/;

beforeEach(() => {
  env.joined = false;
  env.parentMode = false;
  env.flow = "none";
});
afterEach(() => cleanup());

describe("GameCard on a full game with a waitlist", () => {
  it("offers the waitlist to someone who is not on it", () => {
    render(<GameCard game={game} />);
    expect(screen.getByRole("button", { name: /Join Waitlist/ })).toBeTruthy();
    expect(screen.getByRole("status").textContent).toContain("This game is full.");
    expect(screen.getByRole("status").textContent).toMatch(WAITLIST_HINT);
  });

  it("does not ask someone who is already on the waitlist to join it", () => {
    render(<GameCard game={game} onWaitlist />);
    expect(screen.queryByRole("button", { name: /Join Waitlist/ })).toBeNull();
    // Why they cannot simply join is still said; the invitation to join the waitlist is not.
    expect(screen.getByRole("status").textContent).toContain("This game is full.");
    expect(screen.getByRole("status").textContent).not.toMatch(WAITLIST_HINT);
  });

  it("keeps the offer off for someone with a request or a spot, as before", () => {
    env.flow = "requested";
    const view = render(<GameCard game={game} />);
    expect(screen.queryByRole("button", { name: /Join Waitlist/ })).toBeNull();
    view.unmount();
    env.flow = "none";
    env.joined = true;
    render(<GameCard game={game} />);
    expect(screen.queryByRole("button", { name: /Join Waitlist/ })).toBeNull();
    expect(screen.queryByRole("status")).toBeNull();
  });
});

describe("the card in a long list", () => {
  it("is in sight soon, however far down it stands", () => {
    const { container } = render(<GameCard game={game} index={40} />);
    const card = container.querySelector<HTMLElement>(".enter-up")!;
    expect(parseInt(card.style.getPropertyValue("--enter-delay"))).toBeLessThanOrEqual(250);
    // Home finds its place again by it (use-scroll-restore.ts).
    expect(card.dataset.listItem).toBe("g1");
  });
});
