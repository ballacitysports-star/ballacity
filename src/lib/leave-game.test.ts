import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * withdrawFromGame (the profile page's Withdraw) used to start leaveGame's roster delete in the background and tell the
 * host "Their spot is open again." straight away, also when that delete was then refused. It now waits for the delete:
 * a refused or unanswered delete rejects (the caller shows its error) and the host is told nothing.
 */
const h = vi.hoisted(() => ({
  clearSubs: [] as string[],
  withdraw: vi.fn(async (_id: string) => undefined),
  leave: vi.fn(async (_id: string): Promise<void> => undefined),
  notify: vi.fn(async (_n: unknown) => undefined),
  getUser: vi.fn(async () => ({ data: { user: { id: "u1" } } })),
}));

vi.mock("@/lib/current-user-id", () => ({ getCurrentUserId: async () => "u1" }));
vi.mock("@/lib/payments", () => ({ withdrawMyApprovedJoinRequest: h.withdraw }));
vi.mock("@/lib/games-store", () => ({ leaveGame: h.leave }));
vi.mock("@/lib/notifications", () => ({ createNotification: h.notify }));
vi.mock("@/integrations/supabase/client", () => {
  const rows: Record<string, unknown> = {
    hosted_games: {
      id: "11111111-1111-4111-8111-111111111111",
      host_id: "host-1",
      title: "Run",
      // Well outside any cancellation cutoff, so the notice is the app's own and not the late-cancel one.
      date: "2099-01-01T18:00:00Z",
      cancel_cutoff_min: 0,
    },
    profiles: { display_name: "Pat" },
  };
  const chain = (table: string): Record<string, unknown> => {
    const c: Record<string, unknown> = {};
    c.select = () => c;
    c.delete = () => {
      h.clearSubs.push(table);
      return c;
    };
    c.eq = () => c;
    c.maybeSingle = async () => ({ data: rows[table] ?? null, error: null });
    c.then = (ok: (v: unknown) => unknown) => Promise.resolve({ error: null }).then(ok);
    return c;
  };
  return { supabase: { auth: { getUser: h.getUser }, from: (t: string) => chain(t) } };
});

import { withdrawFromGame } from "./leave-game";

const GAME = "11111111-1111-4111-8111-111111111111";
const tick = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => {
  h.clearSubs = [];
  h.withdraw.mockClear();
  h.leave.mockReset();
  h.leave.mockImplementation(async (_id: string) => undefined);
  h.notify.mockClear();
  h.getUser.mockClear();
});

describe("withdrawFromGame", () => {
  it.each([
    ["refused", { message: "timeout", code: "57014" }],
    ["never answered", new TypeError("Failed to fetch")],
  ])("rejects and tells the host nothing when the roster delete is %s", async (_l, error) => {
    h.leave.mockRejectedValue(error);
    await expect(withdrawFromGame(GAME, "Run")).rejects.toBe(error);
    await tick();
    expect(h.withdraw).toHaveBeenCalledWith(GAME);
    expect(h.leave).toHaveBeenCalledWith(GAME);
    expect(h.getUser).not.toHaveBeenCalled();
    expect(h.notify).not.toHaveBeenCalled();
  });

  it("tells the host once, and only after the roster delete has answered", async () => {
    let release!: () => void;
    h.leave.mockImplementation(() => new Promise<void>((r) => (release = r)));
    const done = withdrawFromGame(GAME, "Run");
    await tick();
    expect(h.leave).toHaveBeenCalledWith(GAME);
    expect(h.getUser).not.toHaveBeenCalled();
    expect(h.notify).not.toHaveBeenCalled();
    release();
    await done;
    await vi.waitFor(() => expect(h.notify).toHaveBeenCalledTimes(1));
    expect(h.notify).toHaveBeenCalledWith({
      user_id: "host-1",
      type: "participant_left",
      title: "Pat left Run",
      body: "Their spot is open again.",
      link: `/games/${GAME}`,
    });
    // The pending payment proof is cleared first, and the approval released before the roster row goes.
    expect(h.clearSubs).toEqual(["payment_submissions"]);
    expect(h.withdraw.mock.invocationCallOrder[0]).toBeLessThan(
      h.leave.mock.invocationCallOrder[0]!,
    );
  });
});
