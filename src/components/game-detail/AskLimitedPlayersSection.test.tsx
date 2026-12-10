// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

/**
 * The host's "At the ask limit" list (host_ask_limited_players): players at the cap with no request row, by display
 * name, each with a "Let them ask again" button that calls host_allow_ask_again for that game and player. A player
 * whose name the host cannot read is still listed, as "Player" (this list is their only way back), and a name already
 * shown is kept when a later name read fails; nothing shows when there are none. After a reset the list is read
 * again and the player drops out. A removed player is not reset (ok false: the host is told to invite them instead),
 * and a refusal is worded through userErrorMessage (the real catalog).
 */
type Row = { player_id: string; asks: number; last_ask_at: string | null };
const env = vi.hoisted(() => ({
  hostListAskLimited: vi.fn(async (_gameId: string): Promise<Row[]> => []),
  hostAllowAskAgain: vi.fn(async (_gameId: string, _playerId: string) => ({
    ok: true,
    reset: true,
  })),
  toast: { success: vi.fn(), error: vi.fn() },
  // The names the host can read: p1 is Ana, p2 is Ben, p3 did not come back.
  names: { p1: "Ana", p2: "Ben" } as Record<string, string>,
}));

vi.mock("sonner", () => ({ toast: env.toast }));
vi.mock("@/integrations/supabase/client", () => ({ supabase: {} }));
vi.mock("@/lib/managed-profile-names", () => ({
  fetchProfileNameBits: async (_client: unknown, id: string) =>
    id in env.names
      ? { display_name: env.names[id], username: null, avatar_initials: null, avatar_url: null }
      : null,
}));
vi.mock("@/lib/payments", () => ({
  hostListAskLimited: env.hostListAskLimited,
  hostAllowAskAgain: env.hostAllowAskAgain,
}));

import { AskLimitedPlayersSection } from "./AskLimitedPlayersSection";

const row = (id: string, at: string | null = "2026-12-06T18:00:00Z"): Row => ({
  player_id: id,
  asks: 3,
  last_ask_at: at,
});

function renderIt(requestsKey?: string) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const ui = (key?: string) => (
    <QueryClientProvider client={qc}>
      <AskLimitedPlayersSection gameId="g1" requestsKey={key} />
    </QueryClientProvider>
  );
  const view = render(ui(requestsKey));
  return { ...view, setRequestsKey: (key: string) => view.rerender(ui(key)) };
}

const askAgain = (name: string) => screen.queryByRole("button", { name: `Let ${name} ask again` });

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  env.hostListAskLimited.mockReset();
  env.hostListAskLimited.mockResolvedValue([]);
  env.hostAllowAskAgain.mockReset();
  env.hostAllowAskAgain.mockResolvedValue({ ok: true, reset: true });
  env.names = { p1: "Ana", p2: "Ben" };
});

describe("AskLimitedPlayersSection", () => {
  it("renders nothing when no player is at the limit", async () => {
    env.hostListAskLimited.mockResolvedValue([]);
    const { container } = renderIt();
    await waitFor(() => expect(env.hostListAskLimited).toHaveBeenCalledWith("g1"));
    await new Promise((r) => setTimeout(r, 20));
    expect(container.innerHTML).toBe("");
  });

  it("renders nothing when the read failed", async () => {
    env.hostListAskLimited.mockRejectedValue({ code: "500", message: "down" });
    const { container } = renderIt();
    await waitFor(() => expect(env.hostListAskLimited).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 20));
    expect(container.innerHTML).toBe("");
  });

  it("lists the players by name under its title and explanation", async () => {
    env.hostListAskLimited.mockResolvedValue([row("p1"), row("p2", null)]);
    renderIt();
    expect(await screen.findByText("Ana")).toBeTruthy();
    expect(screen.getByText("Ben")).toBeTruthy();
    expect(screen.getByText("At the ask limit")).toBeTruthy();
    expect(
      screen.getByText(
        "These players used all 3 requests for this game and can't ask again unless you let them.",
      ),
    ).toBeTruthy();
    expect(askAgain("Ana")).not.toBeNull();
    expect(askAgain("Ben")).not.toBeNull();
  });

  it("lists a player whose name the host cannot read as Player, and can let them ask again", async () => {
    env.hostListAskLimited.mockResolvedValue([row("p1"), row("p3")]);
    renderIt();
    await screen.findByText("Ana");
    expect(screen.getAllByRole("listitem")).toHaveLength(2);
    expect(screen.getByText("Player")).toBeTruthy();
    fireEvent.click(askAgain("Player")!);
    await waitFor(() => expect(env.hostAllowAskAgain).toHaveBeenCalledWith("g1", "p3"));
  });

  it("shows the list when no name can be read", async () => {
    env.hostListAskLimited.mockResolvedValue([row("p3")]);
    renderIt();
    expect(await screen.findByText("Player")).toBeTruthy();
    expect(screen.getByText("At the ask limit")).toBeTruthy();
  });

  it("gives each button its own name when rows are alike (unreadable names, no ask time)", async () => {
    env.hostListAskLimited.mockResolvedValue([row("p3", null), row("p4", null), row("p1")]);
    renderIt();
    await screen.findByText("Ana");
    expect(screen.getByRole("button", { name: "Let Player ask again (1 of 2)" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Let Player ask again (2 of 2)" })).toBeTruthy();
    expect(askAgain("Ana")).not.toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Let Player ask again (2 of 2)" }));
    await waitFor(() => expect(env.hostAllowAskAgain).toHaveBeenCalledWith("g1", "p4"));
  });

  it("keeps a name it already showed when a later name read fails", async () => {
    env.hostListAskLimited.mockResolvedValue([row("p1")]);
    const { setRequestsKey } = renderIt("a");
    await screen.findByText("Ana");
    env.names = {};
    setRequestsKey("b");
    await waitFor(() => expect(env.hostListAskLimited).toHaveBeenCalledTimes(2));
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.getByText("Ana")).toBeTruthy();
    expect(screen.queryByText("Player")).toBeNull();
  });

  it("lets the player ask again for this game, and the row goes once the list is read again", async () => {
    env.hostListAskLimited
      .mockResolvedValueOnce([row("p1"), row("p2")])
      .mockResolvedValue([row("p2")]);
    renderIt();
    await screen.findByText("Ana");
    fireEvent.click(askAgain("Ana")!);
    await waitFor(() => expect(env.hostAllowAskAgain).toHaveBeenCalledWith("g1", "p1"));
    expect(env.hostAllowAskAgain).toHaveBeenCalledTimes(1);
    await waitFor(() =>
      expect(env.toast.success).toHaveBeenCalledWith("Ana can ask again", expect.anything()),
    );
    await waitFor(() => expect(screen.queryByText("Ana")).toBeNull());
    expect(screen.getByText("Ben")).toBeTruthy();
    expect(env.hostListAskLimited).toHaveBeenCalledTimes(2);
  });

  it("tells the host to invite a removed player instead (ok false)", async () => {
    env.hostListAskLimited.mockResolvedValue([row("p1")]);
    env.hostAllowAskAgain.mockResolvedValueOnce({ ok: false, reset: false });
    renderIt();
    await screen.findByText("Ana");
    fireEvent.click(askAgain("Ana")!);
    await waitFor(() =>
      expect(env.toast.error).toHaveBeenCalledWith(
        "Ana was removed from this game",
        expect.objectContaining({ description: "To let them back, invite them." }),
      ),
    );
    expect(env.toast.success).not.toHaveBeenCalled();
  });

  it("words a refusal through the catalog and keeps the button", async () => {
    env.hostListAskLimited.mockResolvedValue([row("p1")]);
    env.hostAllowAskAgain.mockRejectedValueOnce({ code: "42501", message: "NOT_GAME_HOST" });
    renderIt();
    await screen.findByText("Ana");
    fireEvent.click(askAgain("Ana")!);
    await waitFor(() =>
      expect(env.toast.error).toHaveBeenCalledWith("Only the game's host can do that."),
    );
    expect(env.toast.success).not.toHaveBeenCalled();
    await waitFor(() => expect((askAgain("Ana") as HTMLButtonElement).disabled).toBe(false));
    expect(env.hostListAskLimited).toHaveBeenCalledTimes(1);
  });

  it("reads the list again when the host's request list changes (a cancelled third ask)", async () => {
    env.hostListAskLimited.mockResolvedValueOnce([]).mockResolvedValue([row("p1")]);
    const { setRequestsKey } = renderIt("r1:pending");
    await waitFor(() => expect(env.hostListAskLimited).toHaveBeenCalledTimes(1));
    expect(screen.queryByText("Ana")).toBeNull();
    setRequestsKey("");
    expect(await screen.findByText("Ana")).toBeTruthy();
    expect(env.hostListAskLimited).toHaveBeenCalledTimes(2);
  });
});
