// @vitest-environment jsdom
import { StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";

/**
 * WP 4.3: the Payments tab's realtime re-subscribe error. supabase-js hands back the existing channel when one with the
 * same topic is still in its list, and a removed channel stays in that list until the server acknowledges the leave.
 * Reopening the tab (or React's dev double mount) used the same topic, got the old subscribed channel back, and
 * `.on("postgres_changes", ...)` threw. The fake client below keeps those two realtime-js rules, so the tests fail on
 * the old code.
 */

type StatusHandler = (status: string, err?: Error) => void;

type FakeChannel = {
  topic: string;
  subscribed: boolean;
  removed: boolean;
  handlers: number;
  // The options the channel was opened with, and the status handler passed to subscribe.
  options?: unknown;
  status?: StatusHandler;
  on: (...args: unknown[]) => FakeChannel;
  subscribe: (cb?: StatusHandler) => FakeChannel;
};

const rt = vi.hoisted(() => ({
  channels: [] as FakeChannel[],
  created: [] as FakeChannel[],
  removed: [] as FakeChannel[],
  uid: Promise.resolve("me" as string | null),
  // Each table the panel reads, in order.
  reads: [] as string[],
  // listMySubmissionsForGame calls, numbered from 1, and, when set, what each one answers and when.
  mySubsReads: 0,
  mySubsAnswer: null as null | ((n: number) => Promise<unknown[]>),
  // When set, what each table read answers (a value, or a promise of one); otherwise no rows.
  tableAnswer: null as null | ((table: string) => unknown),
}));

vi.mock("@/integrations/supabase/client", () => {
  const query = () => {
    const q: Record<string, unknown> = {};
    for (const m of ["select", "eq", "in", "order"]) q[m] = () => q;
    return q;
  };
  return {
    supabase: {
      from: (table: string) => {
        rt.reads.push(table);
        const q = query();
        q.then = (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) =>
          rt.tableAnswer
            ? Promise.resolve(rt.tableAnswer(table)).then(resolve, reject)
            : resolve({ data: [], error: null });
        return q;
      },
      channel: (name: string, options?: unknown) => {
        const topic = `realtime:${name}`;
        // realtime-js: an existing channel with this topic is returned instead of a new one.
        const existing = rt.channels.find((c) => c.topic === topic);
        if (existing) return existing;
        const ch: FakeChannel = {
          topic,
          subscribed: false,
          removed: false,
          handlers: 0,
          options,
          on() {
            if (ch.subscribed) {
              throw new Error(
                `cannot add \`postgres_changes\` callbacks for ${topic} after \`subscribe()\`.`,
              );
            }
            ch.handlers += 1;
            return ch;
          },
          subscribe(cb?: StatusHandler) {
            if (ch.subscribed) throw new Error("tried to subscribe multiple times");
            ch.subscribed = true;
            ch.status = cb;
            return ch;
          },
        };
        rt.channels.push(ch);
        rt.created.push(ch);
        return ch;
      },
      // realtime-js: the channel leaves the list only once the server acks the leave, which never happens here.
      removeChannel: async (ch: FakeChannel) => {
        ch.removed = true;
        rt.removed.push(ch);
        return "ok";
      },
    },
  };
});
vi.mock("@/lib/current-user-id", () => ({ getCurrentUserId: () => rt.uid }));
vi.mock("@/lib/payments", () => ({
  listMySubmissionsForGame: async () => {
    rt.mySubsReads += 1;
    return rt.mySubsAnswer ? rt.mySubsAnswer(rt.mySubsReads) : [];
  },
  getSignedProofUrl: async () => null,
  listPaymentMethodsForHost: async () => [],
  paymentTypeMeta: () => ({ label: "", icon: null }),
  markRefundSent: vi.fn(),
  hostCancelPaymentSubmission: vi.fn(),
}));
vi.mock("@/lib/payments.functions", () => ({ reviewPaymentAction: vi.fn() }));
vi.mock("@/lib/notifications", () => ({ createNotification: vi.fn(async () => {}) }));
vi.mock("@/lib/child-safety", () => ({
  useMyChildStatus: () => ({ can: () => ({ allowed: true, reason: null }) }),
}));
// The Payments tab's manual-claim guardian check (react-query, under the app's root provider) is not what this file
// tests; answer it as "allowed" so the panel renders its usual content.
vi.mock("@/hooks/use-game-payment-guardian-ready", () => ({
  useGameManualClaimGuardianReady: () => ({ data: true }),
}));
// The panel reads the signed-in user for that check; the channel itself is keyed by getCurrentUserId (rt.uid above).
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ user: { id: "me" }, loading: false }) }));
vi.mock("@/components/UserAvatar", () => ({ UserAvatar: () => null }));
vi.mock("@tanstack/react-router", () => ({
  Link: ({ children }: { children: React.ReactNode }) => <a>{children}</a>,
}));
vi.mock("sonner", () => ({
  toast: { error: vi.fn(), success: vi.fn(), info: vi.fn(), warning: vi.fn() },
}));

import { HostPaymentsPanel, PlayerPaymentsPanel } from "./GamePaymentsPanel";
import { reviewPaymentAction } from "@/lib/payments.functions";
import { createNotification } from "@/lib/notifications";
import { PAID_NOT_PLACED_MESSAGE } from "@/lib/payments-policy";
import { toast } from "sonner";

const flush = () => act(async () => {});
const live = () => rt.created.filter((c) => !c.removed);

beforeEach(() => {
  rt.channels = [];
  rt.created = [];
  rt.removed = [];
  rt.uid = Promise.resolve("me");
  rt.reads = [];
  rt.mySubsReads = 0;
  rt.mySubsAnswer = null;
  rt.tableAnswer = null;
  vi.mocked(reviewPaymentAction).mockReset();
  vi.mocked(toast.error).mockClear();
  vi.mocked(toast.success).mockClear();
  vi.mocked(toast.info).mockClear();
});
afterEach(() => cleanup());

describe("HostPaymentsPanel realtime (WP 4.3)", () => {
  it("reopening the Payments tab subscribes a fresh channel instead of throwing on the old one", async () => {
    const first = render(<HostPaymentsPanel gameId="g1" gameTitle="Game" settings={null} />);
    await flush();
    expect(live()).toHaveLength(1);
    first.unmount();
    expect(live()).toHaveLength(0);

    // The old channel is still in the client's list (its leave is not acknowledged yet).
    expect(() =>
      render(<HostPaymentsPanel gameId="g1" gameTitle="Game" settings={null} />),
    ).not.toThrow();
    await flush();
    const [now] = live();
    expect(now).toBeDefined();
    expect(now!.topic).toMatch(/^realtime:host_payments:g1:/);
    expect(now!.handlers).toBe(1);
    expect(now!.subscribed).toBe(true);
    expect(new Set(rt.created.map((c) => c.topic)).size).toBe(rt.created.length);
  });

  it("survives React's StrictMode double mount with exactly one live channel", async () => {
    expect(() =>
      render(
        <StrictMode>
          <HostPaymentsPanel gameId="g2" gameTitle="Game" settings={null} />
        </StrictMode>,
      ),
    ).not.toThrow();
    await flush();
    expect(live()).toHaveLength(1);
  });
});

describe("PlayerPaymentsPanel realtime (WP 4.3)", () => {
  it("reopening the tab subscribes a fresh channel and removes it on close", async () => {
    const first = render(<PlayerPaymentsPanel gameId="g3" settings={null} />);
    await flush();
    expect(live()).toHaveLength(1);
    expect(live()[0]!.topic).toMatch(/^realtime:my_payments:g3:me:/);
    first.unmount();
    expect(live()).toHaveLength(0);

    const second = render(<PlayerPaymentsPanel gameId="g3" settings={null} />);
    await flush();
    expect(live()).toHaveLength(1);
    expect(live()[0]!.handlers).toBe(1);
    second.unmount();
    expect(live()).toHaveLength(0);
  });

  it("closing the tab before the user id arrives opens no channel at all", async () => {
    let resolveUid: (v: string | null) => void = () => {};
    rt.uid = new Promise((r) => {
      resolveUid = r;
    });
    const view = render(<PlayerPaymentsPanel gameId="g4" settings={null} />);
    view.unmount();
    await act(async () => resolveUid("me"));
    expect(rt.created).toHaveLength(0);
  });

  it("opens no channel when nobody is signed in", async () => {
    rt.uid = Promise.resolve(null);
    render(<PlayerPaymentsPanel gameId="g5" settings={null} />);
    await flush();
    expect(rt.created).toHaveLength(0);
  });
});

describe("payments panels catch up once changes are live", () => {
  const WAIT = { config: { postgres_changes_options: { wait: true } } };
  const submissionReads = () => rt.reads.filter((t) => t === "payment_submissions").length;

  it("the host panel opens its channel with wait and reloads on every SUBSCRIBED only", async () => {
    render(<HostPaymentsPanel gameId="g6" gameTitle="Game" settings={null} />);
    await flush();
    const [ch] = live();
    // payment_submissions is in the supabase_realtime publication, so a join that waits is accepted.
    expect(ch!.options).toStrictEqual(WAIT);
    expect(submissionReads()).toBe(1);

    // The load on mount may have been answered before changes were live.
    await act(async () => ch!.status!("SUBSCRIBED"));
    expect(submissionReads()).toBe(2);
    await act(async () => ch!.status!("CHANNEL_ERROR"));
    expect(submissionReads()).toBe(2);
    // A rejoin after a drop: changes made while it was down are not replayed.
    await act(async () => ch!.status!("SUBSCRIBED"));
    expect(submissionReads()).toBe(3);
  });

  it("the player panel opens its channel with wait and reloads on every SUBSCRIBED only", async () => {
    render(<PlayerPaymentsPanel gameId="g7" settings={null} />);
    await flush();
    const [ch] = live();
    expect(ch!.options).toStrictEqual(WAIT);
    expect(rt.mySubsReads).toBe(1);

    await act(async () => ch!.status!("SUBSCRIBED"));
    expect(rt.mySubsReads).toBe(2);
    await act(async () => ch!.status!("TIMED_OUT"));
    expect(rt.mySubsReads).toBe(2);
    await act(async () => ch!.status!("SUBSCRIBED"));
    expect(rt.mySubsReads).toBe(3);
  });

  it("in the player panel an older load answering last does not replace a newer one", async () => {
    let releaseFirst: () => void = () => {};
    const firstHeld = new Promise<void>((r) => {
      releaseFirst = r;
    });
    const verified = {
      id: "s1",
      game_id: "g8",
      player_id: "me",
      status: "verified",
      submitted_at: "2026-11-27T00:00:00Z",
      paid_amount: 10,
    };
    // The load on mount saw no submission yet, but answers only after the catch-up saw the host's verification.
    rt.mySubsAnswer = async (n) => {
      if (n === 1) {
        await firstHeld;
        return [];
      }
      return [verified];
    };
    render(<PlayerPaymentsPanel gameId="g8" settings={null} />);
    await flush();
    await act(async () => live()[0]!.status!("SUBSCRIBED"));
    expect(screen.getByText(/Payment confirmed/)).toBeTruthy();

    await act(async () => {
      releaseFirst();
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(screen.getByText(/Payment confirmed/)).toBeTruthy();
    expect(screen.queryByText("Not submitted yet")).toBeNull();
  });
});

/**
 * A failed read is not an answer. The host's panel used to say "No pending submissions. You're all caught up." with
 * 0 / 0 / 0 when its read failed (and while it had not answered), and the player's said "Not submitted yet" with "Send
 * payment proof", even to a player whose payment the host had verified. Each now shows its list, counts and empty
 * sentence only from an answer, offers Try again on a failure, and keeps the list it has when a later refresh fails.
 */
describe("payments panels: a failed read is never an empty answer", () => {
  const CAUGHT_UP = "No pending submissions. You're all caught up.";
  const claim = (id: string, amount: number, status = "pending") => ({
    id,
    game_id: "g9",
    player_id: "p1",
    status,
    submitted_at: "2026-12-01T00:00:00Z",
    paid_amount: amount,
    payment_type: null,
    notes: null,
    screenshot_path: null,
  });
  const FAILED = { data: null, error: { message: "boom: relation payment_submissions" } };
  const submissionReads = () => rt.reads.filter((t) => t === "payment_submissions").length;
  const pendingTab = () => screen.getByRole("button", { name: /^pending/ }).textContent ?? "";
  const host = () => render(<HostPaymentsPanel gameId="g9" gameTitle="Game" settings={null} />);

  it("the host panel says it is loading, with no counts, until the first read answers", async () => {
    rt.tableAnswer = () => new Promise(() => {});
    host();
    await flush();
    expect(screen.getByText("Loading payments…")).toBeTruthy();
    expect(screen.queryByText(CAUGHT_UP)).toBeNull();
    expect(screen.getAllByText("–")).toHaveLength(3);
    expect(pendingTab()).not.toContain("·");
  });

  it("a failed first read offers Try again, never 'all caught up' or 0 counts", async () => {
    rt.tableAnswer = (table) =>
      table === "payment_submissions" ? FAILED : { data: [], error: null };
    const view = host();
    await flush();
    expect(screen.getByRole("alert").textContent).toContain("Couldn't load payments.");
    expect(screen.queryByText(CAUGHT_UP)).toBeNull();
    expect(screen.queryByText("0")).toBeNull();
    expect(view.container.textContent).not.toContain("boom");

    rt.tableAnswer = null;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await flush();
    expect(submissionReads()).toBe(2);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByText(CAUGHT_UP)).toBeTruthy();
    expect(pendingTab()).toContain("· 0");
  });

  it("a failed names read fails the load too", async () => {
    rt.tableAnswer = (table) =>
      table === "profiles" ? FAILED : { data: [claim("s1", 10)], error: null };
    host();
    await flush();
    expect(screen.getByRole("alert").textContent).toContain("Couldn't load payments.");
    expect(screen.queryByText("Confirm received")).toBeNull();
  });

  it("keeps the host's list when a later refresh fails", async () => {
    rt.tableAnswer = (table) =>
      table === "payment_submissions"
        ? { data: [claim("s1", 10)], error: null }
        : { data: [], error: null };
    host();
    await flush();
    expect(screen.getByText("Confirm received")).toBeTruthy();
    rt.tableAnswer = () => FAILED;
    await act(async () => live()[0]!.status!("SUBSCRIBED"));
    expect(submissionReads()).toBe(2);
    expect(screen.getByText("Confirm received")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(pendingTab()).toContain("· 1");
  });

  it("applies the claim and status the server answered with, not the one asked for", async () => {
    // Whatever claim the server answers for, that claim takes the status it holds and the tapped one goes back. (The
    // server now refuses a review whose claim is not the newest; the test below sends the tapped claim's id.)
    rt.tableAnswer = (table) =>
      table === "payment_submissions"
        ? { data: [claim("s-new", 20), claim("s-old", 10)], error: null }
        : { data: [], error: null };
    vi.mocked(reviewPaymentAction).mockResolvedValue({
      ok: true,
      changed: true,
      placed: true,
      submission: { ...claim("s-new", 20), status: "verified", host_id: "h1" },
    } as never);
    host();
    await flush();
    fireEvent.click(screen.getAllByText("Confirm received")[1]!);
    await flush();
    expect(pendingTab()).toContain("· 1");
    expect(screen.getByRole("button", { name: /^verified/ }).textContent).toContain("· 1");
    // The tapped claim is pending again; the reviewed one left the pending list.
    expect(screen.getByText("$10")).toBeTruthy();
    expect(screen.queryByText("$20")).toBeNull();
  });

  it("sends the claim on the tapped row, so the server reviews only that claim", async () => {
    rt.tableAnswer = (table) =>
      table === "payment_submissions"
        ? { data: [claim("s-new", 20), claim("s-old", 10)], error: null }
        : { data: [], error: null };
    vi.mocked(reviewPaymentAction).mockRejectedValue(
      new Error("Payment status changed since you loaded the page. Please refresh."),
    );
    host();
    await flush();
    rt.tableAnswer = () => new Promise(() => {});
    fireEvent.click(screen.getAllByText("Confirm received")[1]!);
    await flush();
    expect(reviewPaymentAction).toHaveBeenCalledWith({
      data: {
        gameId: "g9",
        playerId: "p1",
        next: "verified",
        expectedFrom: "pending",
        expectedId: "s-old",
      },
    });
    expect(toast.error).toHaveBeenCalledWith(
      "This payment changed since you loaded the page. Refresh and try again.",
    );
    expect(toast.success).not.toHaveBeenCalled();
    expect(pendingTab()).toContain("· 2");
  });

  it("shows the status the server holds when it answers 'no change' with another status", async () => {
    rt.tableAnswer = (table) =>
      table === "payment_submissions"
        ? { data: [claim("s1", 10)], error: null }
        : { data: [], error: null };
    vi.mocked(reviewPaymentAction).mockResolvedValue({
      ok: true,
      changed: false,
      submission: { ...claim("s1", 10), status: "disputed", host_id: "h1" },
    } as never);
    host();
    await flush();
    fireEvent.click(screen.getByText("Confirm received"));
    await flush();
    expect(toast.info).toHaveBeenCalledWith("Already up to date.");
    expect(screen.getByRole("button", { name: /^disputed/ }).textContent).toContain("· 1");
    expect(screen.getByRole("button", { name: /^verified/ }).textContent).toContain("· 0");
    fireEvent.click(screen.getByRole("button", { name: "All" }));
    expect(screen.getByText("Disputed")).toBeTruthy();
    expect(screen.queryByText("Confirmed by host")).toBeNull();
  });

  it("puts the row back and reads the list again when the review is refused", async () => {
    rt.tableAnswer = (table) =>
      table === "payment_submissions"
        ? { data: [claim("s1", 10)], error: null }
        : { data: [], error: null };
    vi.mocked(reviewPaymentAction).mockRejectedValue(
      new Error("Payment status changed since you loaded the page. Please refresh."),
    );
    host();
    await flush();
    // The reload never answers, so the row on screen is the rollback's.
    rt.tableAnswer = () => new Promise(() => {});
    fireEvent.click(screen.getByText("Confirm received"));
    await flush();
    expect(toast.error).toHaveBeenCalledWith(
      "This payment changed since you loaded the page. Refresh and try again.",
    );
    expect(toast.success).not.toHaveBeenCalled();
    expect(submissionReads()).toBe(2);
    expect(screen.getByText("Awaiting host confirmation")).toBeTruthy();
    expect(pendingTab()).toContain("· 1");
  });

  it("the player panel says it is loading, never 'Not submitted yet', until the first read answers", async () => {
    rt.mySubsAnswer = () => new Promise(() => {});
    render(<PlayerPaymentsPanel gameId="g9" settings={null} />);
    await flush();
    expect(screen.getByText("Loading…")).toBeTruthy();
    expect(screen.queryByText("Not submitted yet")).toBeNull();
    expect(screen.queryByText("Send payment proof")).toBeNull();
  });

  it("a failed first read of the player's payment offers Try again, never 'Not submitted yet'", async () => {
    rt.mySubsAnswer = async () => {
      throw new Error("boom");
    };
    const view = render(<PlayerPaymentsPanel gameId="g9" settings={null} />);
    await flush();
    expect(screen.getByRole("alert").textContent).toContain("Couldn't load your payment.");
    expect(screen.queryByText("Not submitted yet")).toBeNull();
    expect(screen.queryByText("Send payment proof")).toBeNull();
    expect(view.container.textContent).not.toContain("boom");

    rt.mySubsAnswer = async () => [];
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await flush();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByText("Not submitted yet")).toBeTruthy();
  });

  it("keeps the player's payment on screen when a later refresh fails", async () => {
    rt.mySubsAnswer = async (n) => {
      if (n === 1) return [{ ...claim("s1", 10, "verified"), player_id: "me" }];
      throw new Error("boom");
    };
    render(<PlayerPaymentsPanel gameId="g9" settings={null} />);
    await flush();
    expect(screen.getByText(/Payment confirmed/)).toBeTruthy();
    await act(async () => live()[0]!.status!("SUBSCRIBED"));
    expect(rt.mySubsReads).toBe(2);
    expect(screen.getByText(/Payment confirmed/)).toBeTruthy();
    expect(screen.queryByText("Not submitted yet")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("in the host panel a load that fails once a newer one is out is not the panel's failure", async () => {
    let failFirst: () => void = () => {};
    let answerSecond: () => void = () => {};
    let sent = 0;
    rt.tableAnswer = (table) => {
      if (table !== "payment_submissions") return { data: [], error: null };
      sent += 1;
      return sent === 1
        ? new Promise((r) => {
            failFirst = () => r(FAILED);
          })
        : new Promise((r) => {
            answerSecond = () => r({ data: [claim("s1", 10)], error: null });
          });
    };
    host();
    await flush();
    await act(async () => live()[0]!.status!("SUBSCRIBED"));
    expect(submissionReads()).toBe(2);

    // The load on mount fails while the catch-up load is still out.
    await act(async () => failFirst());
    await flush();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(toast.error).not.toHaveBeenCalled();
    expect(screen.getByText("Loading payments…")).toBeTruthy();

    await act(async () => answerSecond());
    await flush();
    expect(screen.getByText("Confirm received")).toBeTruthy();
    expect(pendingTab()).toContain("· 1");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("in the player panel a load that fails once a newer one is out is not the card's failure", async () => {
    let failFirst: () => void = () => {};
    let answerSecond: () => void = () => {};
    rt.mySubsAnswer = (n) =>
      new Promise((resolve, reject) => {
        if (n === 1) failFirst = () => reject(new Error("boom"));
        else answerSecond = () => resolve([{ ...claim("s1", 10, "verified"), player_id: "me" }]);
      });
    render(<PlayerPaymentsPanel gameId="g9" settings={null} />);
    await flush();
    await act(async () => live()[0]!.status!("SUBSCRIBED"));
    expect(rt.mySubsReads).toBe(2);

    // The load on mount fails while the catch-up load is still out.
    await act(async () => failFirst());
    await flush();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(toast.error).not.toHaveBeenCalled();
    expect(screen.getByText("Loading…")).toBeTruthy();

    await act(async () => answerSecond());
    await flush();
    expect(screen.getByText(/Payment confirmed/)).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

/**
 * The player's notice when the host taps Confirm received. "You're all set." is said only when the server answers that
 * the player holds the roster place (placed: true). When it could not tell (placed: null, for example a check before
 * placing failed), the notice says the payment is confirmed and points to the game page, never "all set". When the
 * place could not be given (placed: false), the server has already told the player, so this panel sends nothing.
 */
describe("payments panels: what the player is told when the host verifies", () => {
  const pending = {
    id: "s1",
    game_id: "g9",
    player_id: "p1",
    status: "pending",
    submitted_at: "2026-12-01T00:00:00Z",
    paid_amount: 10,
    payment_type: null,
    notes: null,
    screenshot_path: null,
  };
  /** The host verifies the pending claim and the server answers with this `placed`, or with no `placed` key. */
  async function verifyWith(placed: boolean | null | "missing") {
    rt.tableAnswer = (table) =>
      table === "payment_submissions"
        ? { data: [pending], error: null }
        : { data: [], error: null };
    const answer: Record<string, unknown> = {
      ok: true,
      changed: true,
      placed,
      submission: { ...pending, status: "verified", host_id: "h1" },
    };
    if (placed === "missing") delete answer.placed;
    vi.mocked(reviewPaymentAction).mockResolvedValue(answer as never);
    render(<HostPaymentsPanel gameId="g9" gameTitle="Sunday Run" settings={null} />);
    await flush();
    fireEvent.click(screen.getByText("Confirm received"));
    await flush();
  }
  const notice = (body: string) => ({
    user_id: "p1",
    type: "payment_verified",
    title: "Payment verified for Sunday Run",
    body,
    link: "/games/g9",
  });

  beforeEach(() => {
    vi.mocked(createNotification).mockClear();
    vi.mocked(toast.warning).mockClear();
  });

  it("says 'You're all set.' only when the server says the player holds the place", async () => {
    await verifyWith(true);
    expect(toast.success).toHaveBeenCalledWith("Payment verified.");
    expect(createNotification).toHaveBeenCalledTimes(1);
    expect(createNotification).toHaveBeenCalledWith(
      notice("The host confirmed your payment. You're all set."),
    );
  });

  it("a place the server could not confirm is never 'all set'", async () => {
    await verifyWith(null);
    expect(toast.success).toHaveBeenCalledWith("Payment verified.");
    expect(createNotification).toHaveBeenCalledTimes(1);
    expect(createNotification).toHaveBeenCalledWith(
      notice("The host confirmed your payment. Check the game page for your spot on the roster."),
    );
    expect(JSON.stringify(vi.mocked(createNotification).mock.calls)).not.toContain("all set");
  });

  it("an answer that does not say whether the player was placed is never 'all set'", async () => {
    await verifyWith("missing");
    await expect(vi.mocked(reviewPaymentAction).mock.results[0]!.value).resolves.not.toHaveProperty(
      "placed",
    );
    expect(toast.success).toHaveBeenCalledWith("Payment verified.");
    expect(createNotification).toHaveBeenCalledTimes(1);
    expect(createNotification).toHaveBeenCalledWith(
      notice("The host confirmed your payment. Check the game page for your spot on the roster."),
    );
    expect(JSON.stringify(vi.mocked(createNotification).mock.calls)).not.toContain("all set");
  });

  it("a place that could not be given: no notice from this panel, and the host's warning", async () => {
    await verifyWith(false);
    expect(toast.warning).toHaveBeenCalledWith(PAID_NOT_PLACED_MESSAGE);
    expect(toast.success).not.toHaveBeenCalled();
    expect(createNotification).not.toHaveBeenCalled();
  });
});

/**
 * The player's Payments tab for a verified payment. The server can verify a payment and still not place the player
 * (game full, ended or closed, a host's block), so "you're locked in" and "See you at the game." are said only when the
 * game page passes onRoster true (the flow status's answer saw the verified payment and found the player on the
 * roster). Left out or null, the card claims neither.
 */
describe("PlayerPaymentsPanel: a verified payment and the roster place", () => {
  const verified = {
    id: "s1",
    game_id: "g10",
    player_id: "me",
    status: "verified",
    submitted_at: "2026-12-01T00:00:00Z",
    paid_amount: 12,
    payment_type: null,
    notes: null,
    screenshot_path: null,
  };
  async function show(onRoster?: boolean | null) {
    rt.mySubsAnswer = async () => [verified];
    const props = onRoster === undefined ? {} : { onRoster };
    const view = render(<PlayerPaymentsPanel gameId="g10" settings={null} {...props} />);
    await flush();
    return view.container.textContent ?? "";
  }

  it("on the roster: locked in, see you at the game", async () => {
    const text = await show(true);
    expect(screen.getByText("Payment confirmed — you're locked in.")).toBeTruthy();
    expect(screen.getByText("The host confirmed $12. See you at the game.")).toBeTruthy();
    expect(text).toMatch(/See you at the game/);
  });

  it("not on the roster: confirmed, not on the roster, never locked in or see you", async () => {
    const text = await show(false);
    expect(screen.getByText("Payment confirmed — you're not on the roster.")).toBeTruthy();
    expect(screen.getByText("The host confirmed $12.")).toBeTruthy();
    expect(text).not.toMatch(/locked in|see you/i);
  });

  it.each([undefined, null])(
    "a place not known (%s): Payment confirmed, claiming neither",
    async (onRoster) => {
      const text = await show(onRoster);
      expect(screen.getByText("Payment confirmed.")).toBeTruthy();
      expect(screen.getByText("The host confirmed $12.")).toBeTruthy();
      expect(text).not.toMatch(/locked in|see you|roster/i);
    },
  );
});
