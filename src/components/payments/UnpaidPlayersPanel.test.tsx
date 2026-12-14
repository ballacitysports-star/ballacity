// @vitest-environment jsdom
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

/**
 * The host's Unpaid tab. Every read used to drop its error and the whole run ended in `setRows([])`, so any failed read
 * said "Everyone's paid up". Worse, a failed payments read left every player without a status, so players the host had
 * already verified were listed as "Unpaid", and "Remind all" told them their fee was still unpaid. The panel now shows
 * players, "Everyone's paid up" and the Remind buttons only from a full answer, and offers Try again on a failure.
 */
type Answer = { data: unknown; error: { message: string } | null };

const env = vi.hoisted(() => ({
  user: null as null | (() => Promise<unknown>),
  answers: {} as Record<string, () => unknown>,
  reads: [] as string[],
  notices: [] as { user_id: string; type: string; body?: string | null }[],
  // Players whose reminder the server refuses.
  failFor: new Set<string>(),
}));

vi.mock("@/integrations/supabase/client", () => {
  const query = (table: string) => {
    const q: Record<string, unknown> = {};
    for (const m of ["select", "eq", "gt", "is", "gte", "order", "in"]) q[m] = () => q;
    q.then = (resolve: (a: unknown) => unknown, reject: (e: unknown) => unknown) =>
      Promise.resolve((env.answers[table] ?? (() => ({ data: [], error: null })))()).then(
        resolve,
        reject,
      );
    return q;
  };
  return {
    supabase: {
      auth: { getUser: () => env.user!() },
      from: (table: string) => {
        env.reads.push(table);
        return query(table);
      },
      rpc: async () => ({ data: [], error: null }),
    },
  };
});
vi.mock("@/lib/notifications.functions", () => ({
  createNotificationForUser: vi.fn(
    async ({ data }: { data: { user_id: string; type: string; body?: string | null } }) => {
      env.notices.push(data);
      if (env.failFor.has(data.user_id)) throw new Error("boom: insert into notifications failed");
      return { ok: true };
    },
  ),
}));
vi.mock("@/components/UserAvatar", () => ({ UserAvatar: () => null }));
vi.mock("@/lib/format", () => ({ formatGameWhen: () => "Sat" }));
vi.mock("@tanstack/react-router", () => ({
  Link: ({ children }: { children: ReactNode }) => <a href="#">{children}</a>,
}));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn(), warning: vi.fn() } }));

const { UnpaidPlayersPanel } = await import("./UnpaidPlayersPanel");
const { toast } = await import("sonner");
const { createNotificationForUser } = await import("@/lib/notifications.functions");

const PAID_UP = "Everyone's paid up";
const FAILED: Answer = { data: null, error: { message: "boom: relation does not exist" } };
const ok =
  (data: unknown): (() => Answer) =>
  () => ({ data, error: null });

const flush = () =>
  act(async () => {
    for (let i = 0; i < 5; i += 1) await new Promise((r) => setTimeout(r, 0));
  });

/** One paid game with two players: p-paid (verified) and p-owes (no claim). */
function fullAnswer() {
  env.user = async () => ({ data: { user: { id: "host-1" } }, error: null });
  env.answers = {
    hosted_games: ok([
      { id: "g1", title: "Sunday run", date: "2026-12-20", price: 10, cancelled_at: null },
    ]),
    game_participants: ok([
      { game_id: "g1", user_id: "p-paid" },
      { game_id: "g1", user_id: "p-owes" },
    ]),
    payment_submissions: ok([
      {
        game_id: "g1",
        player_id: "p-paid",
        status: "verified",
        submitted_at: "2026-12-01T00:00:00Z",
      },
    ]),
    join_requests: ok([]),
    profiles: ok([
      { id: "p-owes", display_name: "Owes Olly", username: null, avatar_url: null },
      { id: "p-paid", display_name: "Paid Pat", username: null, avatar_url: null },
    ]),
  };
}

beforeEach(() => {
  fullAnswer();
  env.reads.length = 0;
  env.notices.length = 0;
  env.failFor.clear();
  for (const fn of [toast.error, toast.success, toast.warning]) vi.mocked(fn).mockClear();
  vi.mocked(createNotificationForUser).mockClear();
});
afterEach(() => cleanup());

describe("UnpaidPlayersPanel: only a full answer says who owes", () => {
  it("lists the player who owes, not the one the host verified, and reminds only them", async () => {
    render(<UnpaidPlayersPanel />);
    await flush();
    expect(screen.getByText("Owes Olly")).toBeTruthy();
    expect(screen.queryByText("Paid Pat")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Remind all" }));
    await flush();
    expect(env.notices.map((n) => n.user_id)).toEqual(["p-owes"]);
    expect(toast.success).toHaveBeenCalledWith("Reminder sent to 1 player.");
  });

  it("says everyone has paid only when every read answered", async () => {
    env.answers.game_participants = ok([{ game_id: "g1", user_id: "p-paid" }]);
    render(<UnpaidPlayersPanel />);
    await flush();
    expect(screen.getByText(PAID_UP)).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("says it is loading, with nothing to remind, while a read has not answered", async () => {
    env.answers.payment_submissions = () => new Promise(() => {});
    render(<UnpaidPlayersPanel />);
    await flush();
    expect(screen.getByText("Loading…")).toBeTruthy();
    expect(screen.queryByText(PAID_UP)).toBeNull();
    expect(screen.queryByRole("button", { name: /Remind/ })).toBeNull();
  });

  it.each([
    "hosted_games",
    "game_participants",
    "payment_submissions",
    "join_requests",
    "profiles",
  ])(
    "a failed %s read offers Try again, never 'Everyone's paid up' or a Remind button",
    async (table) => {
      env.answers[table] = () => FAILED;
      const view = render(<UnpaidPlayersPanel />);
      await flush();
      expect(screen.getByRole("alert").textContent).toContain("Couldn't load unpaid players.");
      expect(screen.queryByText(PAID_UP)).toBeNull();
      expect(screen.queryByText("Unpaid")).toBeNull();
      expect(screen.queryByRole("button", { name: /Remind/ })).toBeNull();
      expect(view.container.textContent).not.toContain("boom");
    },
  );

  it("a failed or empty session read offers Try again, never 'Everyone's paid up'", async () => {
    env.user = async () => ({ data: { user: null }, error: { message: "Auth session missing!" } });
    render(<UnpaidPlayersPanel />);
    await flush();
    expect(screen.getByRole("alert").textContent).toContain("Couldn't load unpaid players.");
    expect(screen.queryByText(PAID_UP)).toBeNull();
    expect(env.reads).toEqual([]);

    cleanup();
    env.user = async () => ({ data: { user: null }, error: null });
    render(<UnpaidPlayersPanel />);
    await flush();
    expect(screen.getByRole("alert")).toBeTruthy();
    expect(screen.queryByText(PAID_UP)).toBeNull();
  });

  it("Try again reads again and shows the answer", async () => {
    env.answers.payment_submissions = () => FAILED;
    render(<UnpaidPlayersPanel />);
    await flush();
    expect(screen.getByRole("alert")).toBeTruthy();

    fullAnswer();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await flush();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByText("Owes Olly")).toBeTruthy();
    expect(screen.queryByText("Paid Pat")).toBeNull();
  });
});

/**
 * What the host is told after Remind or Remind all. The reminders went through createNotification, which logs a failed
 * insert and returns, so "Reminder sent to N players." showed even when none went. The toast now counts what the
 * server took: the same sentence when every reminder went, how many of how many when some did, and an error when none.
 */
describe("UnpaidPlayersPanel: the reminder toast says how many went", () => {
  /** One paid game with three players who owe. */
  function threeOwe() {
    env.answers.game_participants = ok([
      { game_id: "g1", user_id: "p-a" },
      { game_id: "g1", user_id: "p-b" },
      { game_id: "g1", user_id: "p-c" },
    ]);
    env.answers.payment_submissions = ok([]);
    env.answers.profiles = ok([
      { id: "p-a", display_name: "Ana", username: null, avatar_url: null },
      { id: "p-b", display_name: "Ben", username: null, avatar_url: null },
      { id: "p-c", display_name: "Cy", username: null, avatar_url: null },
    ]);
  }
  const toastFns = () => [toast.error, toast.success, toast.warning].map((f) => vi.mocked(f));
  const allToasts = () => JSON.stringify(toastFns().map((f) => f.mock.calls));
  /** Waits for the one toast a reminder ends with, however long the sends take. */
  const toastShown = () =>
    waitFor(() => expect(toastFns().some((f) => f.mock.calls.length > 0)).toBe(true));
  async function remindAll() {
    threeOwe();
    render(<UnpaidPlayersPanel />);
    await flush();
    fireEvent.click(screen.getByRole("button", { name: "Remind all" }));
    await toastShown();
    expect(env.notices.map((n) => n.user_id)).toEqual(["p-a", "p-b", "p-c"]);
  }

  it("every reminder went: the same sentence as before", async () => {
    await remindAll();
    expect(toast.success).toHaveBeenCalledTimes(1);
    expect(toast.success).toHaveBeenCalledWith("Reminder sent to 3 players.");
    expect(toast.warning).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("some went: says how many of how many, never that all went", async () => {
    env.failFor.add("p-b");
    await remindAll();
    expect(toast.warning).toHaveBeenCalledTimes(1);
    expect(toast.warning).toHaveBeenCalledWith("Reminder sent to 2 of 3 players.");
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
    expect(allToasts()).not.toContain("boom");
  });

  it("none went: an error, never a success", async () => {
    for (const id of ["p-a", "p-b", "p-c"]) env.failFor.add(id);
    await remindAll();
    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(toast.error).toHaveBeenCalledWith("Couldn't send reminders.");
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.warning).not.toHaveBeenCalled();
    expect(allToasts()).not.toContain("boom");
  });

  /**
   * The reminder itself: the same call, word for word, as the old createNotification wrapper made for the panel
   * (`createNotificationForUser({ data: input })`, src/lib/notifications.ts), one per player.
   */
  const reminderFor = (userId: string) => ({
    data: {
      user_id: userId,
      type: "payment_reminder",
      title: "Payment reminder · Sunday run",
      body: "Your $10 fee for this game is still unpaid. Tap to pay the host.",
      link: "/games/g1/pay",
    },
  });

  it("Remind sends the player the same reminder the old wrapper sent", async () => {
    render(<UnpaidPlayersPanel />);
    await flush();
    fireEvent.click(screen.getByRole("button", { name: "Remind" }));
    await toastShown();
    expect(vi.mocked(createNotificationForUser).mock.calls).toEqual([[reminderFor("p-owes")]]);
  });

  it("Remind all sends each player that reminder, once", async () => {
    await remindAll();
    expect(vi.mocked(createNotificationForUser).mock.calls).toEqual([
      [reminderFor("p-a")],
      [reminderFor("p-b")],
      [reminderFor("p-c")],
    ]);
  });

  it("one player's reminder that did not go: an error for that one, never a success", async () => {
    env.failFor.add("p-owes");
    render(<UnpaidPlayersPanel />);
    await flush();
    fireEvent.click(screen.getByRole("button", { name: "Remind" }));
    await toastShown();
    expect(env.notices.map((n) => n.user_id)).toEqual(["p-owes"]);
    expect(toast.error).toHaveBeenCalledWith("Couldn't send reminder.");
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.warning).not.toHaveBeenCalled();
  });
});
