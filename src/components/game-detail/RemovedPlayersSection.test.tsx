// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

/**
 * The host's way to invite back a player they removed from this game: the game's removal records, by display name,
 * except the host, players back on the roster, players the host has blocked and players whose profile the host cannot
 * read (a block either way, a suspension or a private profile: listed as "Player" with the removal time, the row would
 * tell the host the profile became hidden from him). A pending invitation shows as invited
 * and a decline in the last 7 days as declined this week; the others have an Invite button that sends one invitation
 * with no availability post, once the game's invitations and the host's blocks have been read. Nothing shows when there
 * are none; a refusal reads as the catalog's sentence (the real gameInviteErrorMessage), never the raw code.
 */
const env = vi.hoisted(() => ({
  removals: [] as { user_id: string; removed_at: string }[],
  invite: vi.fn(),
  listRemovals: vi.fn(),
  toast: { success: vi.fn(), error: vi.fn() },
  blocked: [] as string[],
  blocksFail: false,
  blocksFor: vi.fn(),
  namesFail: false,
}));

vi.mock("sonner", () => ({ toast: env.toast }));
vi.mock("@/integrations/supabase/client", () => ({ supabase: {} }));
vi.mock("@/lib/game-invites", async (importActual) => {
  const actual = await importActual<typeof import("@/lib/game-invites")>();
  return {
    ...actual,
    listGameRemovals: (gameId: string) => {
      env.listRemovals(gameId);
      return Promise.resolve(env.removals);
    },
    // The profiles the host can read: u7's display name is "Player"; u3 and u4 did not come back.
    readableProfileNames: async (ids: string[]) => {
      if (env.namesFail) throw new Error("profiles read failed");
      const readable: Record<string, string> = {
        u1: "Ana",
        u2: "Ben",
        u5: "Sam",
        u6: "Sam",
        u7: "Player",
      };
      return Object.fromEntries(ids.filter((id) => id in readable).map((id) => [id, readable[id]]));
    },
    inviteToGame: env.invite,
  };
});

vi.mock("@/lib/moderation", () => ({
  fetchBlockedUsers: async (viewerId: string) => {
    env.blocksFor(viewerId);
    if (env.blocksFail) throw new Error("blocks read failed");
    return env.blocked.map((id) => ({
      id,
      displayName: "Blocked account",
      username: null,
      avatarUrl: null,
      initials: null,
      blockedAt: "2026-11-28T18:05:00Z",
    }));
  },
}));

import { RemovedPlayersSection } from "./RemovedPlayersSection";
import type { GameInvite } from "@/lib/game-invites";

const removal = (user: string, at = "2026-11-28T18:00:00Z") => ({ user_id: user, removed_at: at });
const inv = (invitee: string, status: GameInvite["status"]): GameInvite => ({
  id: `inv-${invitee}`,
  game_id: "g1",
  host_id: "host",
  invitee_id: invitee,
  availability_id: null,
  message: null,
  status,
  join_request_id: null,
  created_at: "",
  responded_at: null,
});

function show(
  opts: { rosterIds?: string[]; invites?: GameInvite[] | null; onInvited?: () => void } = {},
) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return {
    qc,
    ...render(
      <QueryClientProvider client={qc}>
        <RemovedPlayersSection
          gameId="g1"
          hostId="host"
          rosterIds={opts.rosterIds ?? []}
          invites={opts.invites === undefined ? [] : opts.invites}
          onInvited={opts.onInvited ?? (() => {})}
        />
      </QueryClientProvider>,
    ),
  };
}

beforeEach(() => {
  env.removals = [];
  env.invite.mockReset();
  env.listRemovals.mockReset();
  env.toast.success.mockClear();
  env.toast.error.mockClear();
  env.blocked = [];
  env.blocksFail = false;
  env.blocksFor.mockReset();
  env.namesFail = false;
});
afterEach(() => cleanup());

describe("RemovedPlayersSection", () => {
  it("shows nothing when the host removed no one from this game", async () => {
    const { container, qc } = show();
    await waitFor(() => expect(env.listRemovals).toHaveBeenCalledWith("g1"));
    // The read has answered (empty), not merely started.
    await waitFor(() => expect(qc.isFetching()).toBe(0));
    expect(qc.getQueryState(["game-removals", "g1", ""])?.status).toBe("success");
    expect(container.innerHTML).toBe("");
  });

  it("lists the removed players by name, each with an Invite button", async () => {
    env.removals = [removal("u1"), removal("u2")];
    show();
    const list = await screen.findByRole("list", { name: "Removed from this game" });
    expect(screen.getByRole("heading", { name: "Removed from this game" })).toBeTruthy();
    expect(within(list).getByText("Ana")).toBeTruthy();
    expect(within(list).getByText("Ben")).toBeTruthy();
    expect(within(list).getByRole("button", { name: "Invite Ana back" })).toBeTruthy();
    expect(within(list).getByRole("button", { name: "Invite Ben back" })).toBeTruthy();
  });

  it("Invite sends one invitation with no post, then refreshes the invited list", async () => {
    env.removals = [removal("u1")];
    env.invite.mockResolvedValue("inv-1");
    const onInvited = vi.fn();
    show({ onInvited });
    fireEvent.click(await screen.findByRole("button", { name: "Invite Ana back" }));
    await waitFor(() => expect(env.invite).toHaveBeenCalledTimes(1));
    // The game and the player only: no availability post, no note.
    expect(env.invite.mock.calls[0]).toEqual(["g1", "u1"]);
    await waitFor(() => expect(onInvited).toHaveBeenCalledTimes(1));
    expect(env.toast.success).toHaveBeenCalledWith("Invited Ana back.");
  });

  it("a refusal shows the mapped sentence, not the raw code", async () => {
    env.removals = [removal("u1")];
    env.invite.mockRejectedValue(
      new Error("INVITE_NOT_AVAILABLE: this player can't be invited to this game."),
    );
    const onInvited = vi.fn();
    show({ onInvited });
    fireEvent.click(await screen.findByRole("button", { name: "Invite Ana back" }));
    await waitFor(() => expect(env.toast.error).toHaveBeenCalledTimes(1));
    expect(env.toast.error).toHaveBeenCalledWith("This player can't be invited to this game.");
    expect(onInvited).not.toHaveBeenCalled();
    expect(env.toast.success).not.toHaveBeenCalled();
  });

  it("maps a messaging rule and the decline cool-down through the same catalog", async () => {
    env.removals = [removal("u1")];
    env.invite.mockRejectedValueOnce(new Error("MINOR_MESSAGING_BLOCKED:messaging_off:self"));
    env.invite.mockRejectedValueOnce(
      new Error("INVITE_DECLINED_RECENTLY: this player declined an invitation to this game."),
    );
    show();
    const btn = await screen.findByRole("button", { name: "Invite Ana back" });
    fireEvent.click(btn);
    await waitFor(() => expect(env.toast.error).toHaveBeenCalledTimes(1));
    await waitFor(() => expect((btn as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(btn);
    await waitFor(() => expect(env.toast.error).toHaveBeenCalledTimes(2));
    expect(env.toast.error.mock.calls.map((c) => c[0])).toEqual([
      "This player can't be invited to this game.",
      "This player turned down an invite to this game in the last week.",
    ]);
  });

  it("a player already invited or back on the roster has no button", async () => {
    env.removals = [removal("u1"), removal("u2"), removal("u5")];
    show({ invites: [inv("u1", "pending")], rosterIds: ["u5"] });
    const list = await screen.findByRole("list", { name: "Removed from this game" });
    const ana = within(list).getByText("Ana").closest("li")!;
    expect(within(ana).getByText("Invited")).toBeTruthy();
    expect(within(ana).queryByRole("button")).toBeNull();
    expect(within(list).getByRole("button", { name: "Invite Ben back" })).toBeTruthy();
    // On the roster again: not removed any more, so not listed.
    expect(within(list).queryAllByRole("listitem")).toHaveLength(2);
  });

  it("a player who came in by an accepted invitation and was then removed can be invited back", async () => {
    // Removal leaves the earlier invitation accepted; the server accepts the removal record for that case.
    env.removals = [removal("u1")];
    env.invite.mockResolvedValue("inv-2");
    show({ invites: [inv("u1", "accepted")] });
    const list = await screen.findByRole("list", { name: "Removed from this game" });
    expect(within(list).queryByText("Accepted")).toBeNull();
    fireEvent.click(within(list).getByRole("button", { name: "Invite Ana back" }));
    await waitFor(() => expect(env.invite).toHaveBeenCalledWith("g1", "u1"));
  });

  // Placed by an accepted invitation, removed, invited back, and she said no: the server refuses another invitation for
  // 7 days (INVITE_DECLINED_RECENTLY) whatever older accepted rows exist, so the row shows the decline and no button.
  const daysAgo = (d: number) => new Date(Date.now() - d * 24 * 60 * 60 * 1000).toISOString();
  const answered = (n: number, status: GameInvite["status"], respondedAt: string | null) => ({
    ...inv("u1", status),
    id: `inv-u1-${n}`,
    responded_at: respondedAt,
  });

  it("an accepted invitation does not hide a decline from the last 7 days", async () => {
    env.removals = [removal("u1")];
    show({ invites: [answered(1, "accepted", daysAgo(5)), answered(2, "declined", daysAgo(1))] });
    const list = await screen.findByRole("list", { name: "Removed from this game" });
    const ana = within(list).getByText("Ana").closest("li")!;
    expect(within(ana).getByText("Declined this week")).toBeTruthy();
    expect(within(ana).queryByRole("button")).toBeNull();
  });

  it("an accepted invitation and a pending one show as invited, with no button", async () => {
    env.removals = [removal("u1")];
    show({ invites: [answered(1, "accepted", daysAgo(5)), answered(2, "pending", null)] });
    const list = await screen.findByRole("list", { name: "Removed from this game" });
    const ana = within(list).getByText("Ana").closest("li")!;
    expect(within(ana).getByText("Invited")).toBeTruthy();
    expect(within(ana).queryByRole("button")).toBeNull();
  });

  it("a decline older than 7 days leaves the Invite button", async () => {
    env.removals = [removal("u1")];
    show({ invites: [answered(1, "accepted", daysAgo(20)), answered(2, "declined", daysAgo(8))] });
    const list = await screen.findByRole("list", { name: "Removed from this game" });
    expect(within(list).getByRole("button", { name: "Invite Ana back" })).toBeTruthy();
    expect(within(list).queryByText("Declined this week")).toBeNull();
  });

  it("shows the rows without a button until the game's invitations have been read", async () => {
    // null: the invitations are still loading or could not be read, so a pending one or a recent decline is unknown.
    env.removals = [removal("u1"), removal("u2")];
    show({ invites: null });
    const list = await screen.findByRole("list", { name: "Removed from this game" });
    expect(within(list).getByText("Ana")).toBeTruthy();
    expect(within(list).getByText("Ben")).toBeTruthy();
    expect(within(list).queryAllByRole("button")).toHaveLength(0);
  });

  it("leaves out the players the host has blocked", async () => {
    env.removals = [removal("u1"), removal("u2")];
    env.blocked = ["u2"];
    show();
    const list = await screen.findByRole("list", { name: "Removed from this game" });
    expect(within(list).getByRole("button", { name: "Invite Ana back" })).toBeTruthy();
    expect(within(list).queryByText("Ben")).toBeNull();
    expect(within(list).queryAllByRole("listitem")).toHaveLength(1);
    expect(env.blocksFor).toHaveBeenCalledWith("host");
  });

  it("shows nothing when every removed player is blocked", async () => {
    env.removals = [removal("u2")];
    env.blocked = ["u2"];
    const { container, qc } = show();
    await waitFor(() => expect(env.blocksFor).toHaveBeenCalled());
    await waitFor(() => expect(qc.isFetching()).toBe(0));
    expect(container.innerHTML).toBe("");
  });

  it("a block made after the list loaded drops the row on the next read", async () => {
    env.removals = [removal("u1"), removal("u2")];
    const { qc } = show();
    const list = await screen.findByRole("list", { name: "Removed from this game" });
    expect(within(list).getByText("Ben")).toBeTruthy();
    // Remove and block on the roster row refreshes this prefix once the block has been tried (RosterPlayerRow).
    env.blocked = ["u2"];
    await qc.invalidateQueries({ queryKey: ["game-removals", "g1"] });
    await waitFor(() => expect(screen.queryByText("Ben")).toBeNull());
    expect(screen.getByText("Ana")).toBeTruthy();
  });

  it("when the host's blocks cannot be read, lists the rows without a button", async () => {
    env.removals = [removal("u1"), removal("u2")];
    env.blocksFail = true;
    show();
    const list = await screen.findByRole("list", { name: "Removed from this game" });
    expect(within(list).getByText("Ana")).toBeTruthy();
    expect(within(list).queryAllByRole("button")).toHaveLength(0);
  });

  it("rows that share a name are told apart by when they were removed", async () => {
    // u5 and u6: two readable players who are both called Sam.
    const early = "2026-11-28T18:00:00Z";
    const late = "2026-11-29T20:30:00Z";
    env.removals = [removal("u6", late), removal("u5", early), removal("u1", early)];
    show();
    const list = await screen.findByRole("list", { name: "Removed from this game" });
    const when = (iso: string) =>
      new Date(iso).toLocaleString("en-US", {
        month: "short",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
      });
    const buttons = within(list).getAllByRole("button");
    const labels = buttons.map((b) => b.getAttribute("aria-label"));
    expect(labels).toEqual([
      `Invite Sam back, removed ${when(late)}`,
      `Invite Sam back, removed ${when(early)}`,
      // A name only one row has keeps the short label.
      "Invite Ana back",
    ]);
    expect(new Set(labels).size).toBe(3);
    // The time is on screen too, for every row.
    expect(within(list).getByText(`Removed ${when(late)}`)).toBeTruthy();
    expect(within(list).getAllByText(`Removed ${when(early)}`)).toHaveLength(2);
  });

  it("leaves out a player whose profile the host cannot read", async () => {
    // A block either way, a suspension or a private profile: the row would read "Player" with the removal time.
    env.removals = [removal("u3"), removal("u1"), removal("u4")];
    show();
    const list = await screen.findByRole("list", { name: "Removed from this game" });
    expect(within(list).queryAllByRole("listitem")).toHaveLength(1);
    expect(within(list).getByRole("button", { name: "Invite Ana back" })).toBeTruthy();
    expect(within(list).queryByText("Player")).toBeNull();
  });

  it("shows nothing when no removed player's profile can be read", async () => {
    env.removals = [removal("u3"), removal("u4")];
    const { container, qc } = show();
    await waitFor(() => expect(env.listRemovals).toHaveBeenCalledWith("g1"));
    await waitFor(() => expect(qc.isFetching()).toBe(0));
    expect(qc.getQueryState(["game-removals", "g1", ""])?.status).toBe("success");
    expect(container.innerHTML).toBe("");
  });

  it("lists a readable player whose display name is Player", async () => {
    env.removals = [removal("u7"), removal("u3")];
    show();
    const list = await screen.findByRole("list", { name: "Removed from this game" });
    expect(within(list).queryAllByRole("listitem")).toHaveLength(1);
    expect(within(list).getByText("Player")).toBeTruthy();
    expect(within(list).getByRole("button", { name: "Invite Player back" })).toBeTruthy();
  });

  it("shows nothing when the names cannot be read", async () => {
    // Which profiles are hidden is unknown, so no row is listed rather than every row.
    env.removals = [removal("u1"), removal("u3")];
    env.namesFail = true;
    const { container, qc } = show();
    await waitFor(() => expect(env.listRemovals).toHaveBeenCalledWith("g1"));
    await waitFor(() => expect(qc.isFetching()).toBe(0));
    expect(container.innerHTML).toBe("");
  });
});
