// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

/**
 * The host's payment chip on a roster row, read again on every change and on every SUBSCRIBED of the game's payment
 * channel (open items: payment channel catch-up). Several reads can be out at once and answer in any order: the
 * newest sent wins, a failed read changes nothing, the host's own review is newer than every read already out, and
 * "sent payment proof" is for a claim that comes in while the host looks, not one the row finds on its first load.
 */

type Answer = { data: unknown; error: unknown };
type Read = { resolve: (a: Answer) => void };

const env = vi.hoisted(() => ({
  reads: [] as Read[],
  listener: null as null | (() => void),
  // When set, the player's name (and so the row's read on mount, which follows it) waits for it.
  nameGate: null as null | Promise<void>,
  reviewPaymentAction: vi.fn(),
  createNotification: vi.fn(async () => undefined),
  ping: vi.fn(),
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() },
}));

vi.mock("sonner", () => ({ toast: env.toast }));
vi.mock("@tanstack/react-router", () => ({
  Link: ({ children }: { children: React.ReactNode }) => <a href="#">{children}</a>,
  useNavigate: () => () => undefined,
}));
vi.mock("@/lib/reviews-db", () => ({ useReviewsFor: () => [] }));
vi.mock("@/lib/attention-ping", () => ({ playAttentionPing: env.ping }));
vi.mock("@/lib/game-payment-channel", () => ({
  subscribeGamePaymentChanges: (_game: string, _player: string, listener: () => void) => {
    env.listener = listener;
    return () => {
      if (env.listener === listener) env.listener = null;
    };
  },
}));
vi.mock("@/lib/managed-profile-names", () => ({
  fetchProfileNameBits: async () => {
    if (env.nameGate) await env.nameGate;
    return { display_name: "Pat", avatar_initials: "PA", avatar_url: null };
  },
  withManagedProfileNames: async (rows: unknown) => rows,
}));
vi.mock("@/components/UserAvatar", () => ({ UserAvatar: () => <span /> }));
vi.mock("@/lib/payments", () => ({
  hostRemovePlayer: vi.fn(),
  reviewJoinRequest: vi.fn(),
  getSignedProofUrl: async () => null,
}));
vi.mock("@/lib/payments.functions", () => ({ reviewPaymentAction: env.reviewPaymentAction }));
vi.mock("@/lib/notifications", () => ({ createNotification: env.createNotification }));
vi.mock("@/components/game-detail/game-player-actions", () => ({ blockPlayer: vi.fn() }));
vi.mock("@/lib/messages", () => ({ getOrCreateDirectConversation: vi.fn() }));
vi.mock("@/integrations/supabase/client", () => {
  // Each read of the player's payment waits until the test answers it, in whatever order the test chooses.
  const builder = () => {
    const b: Record<string, unknown> = {};
    for (const m of ["select", "eq", "order", "limit", "in"]) b[m] = () => b;
    b.maybeSingle = () =>
      new Promise<Answer>((resolve) => {
        env.reads.push({ resolve });
      });
    return b;
  };
  return { supabase: { from: builder, rpc: vi.fn() } };
});

import { RosterPlayerRow } from "./RosterPlayerRow";
import { PAID_NOT_PLACED_MESSAGE } from "@/lib/payments-policy";

const req = {
  id: "r1",
  game_id: "g1",
  player_id: "p1",
  host_id: "h1",
  status: "approved",
  message: null,
  reviewer_notes: null,
  created_at: "2026-11-20T10:00:00Z",
  reviewed_at: "2026-11-20T11:00:00Z",
} as never;

const sub = (status: string) => ({
  data: { id: `s-${status}`, status, screenshot_path: "proof.png" },
  error: null,
});
const NONE: Answer = { data: null, error: null };
const FAILED: Answer = { data: null, error: { message: "upstream request timeout" } };

const CHIP = {
  none: "Approved · Awaiting Payment",
  pending: "Proof sent · Awaiting host confirmation",
  verified: "Spot Confirmed (Paid)",
  rejected: "Payment declined by host · Resubmit proof or message host",
  cancelled: "Claim cancelled. The player can send their payment again.",
};

function renderRow() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <RosterPlayerRow
        req={req}
        gameTitle="Sunday Run"
        feeRequired
        fee={10}
        holdMinutes={null}
        gameStartsAt="2026-12-30T18:00:00Z"
        onOptimistic={vi.fn(() => vi.fn())}
      />
    </QueryClientProvider>,
  );
}

/** The row's read on mount, sent once the name is in. */
async function mountRead(): Promise<Read> {
  await screen.findByText("Pat");
  await waitFor(() => expect(env.reads).toHaveLength(1));
  return env.reads[0];
}

/** A change or a SUBSCRIBED on the game's channel: the row sends a read and the test gets it to answer. */
function channelRead(): Read {
  const before = env.reads.length;
  act(() => {
    env.listener!();
  });
  expect(env.reads).toHaveLength(before + 1);
  return env.reads[before];
}

/** Let every answer given so far run through the row. */
const settle = () => new Promise((r) => setTimeout(r, 0));

async function answer(read: Read, a: Answer) {
  await act(async () => {
    read.resolve(a);
    await settle();
  });
}

let warn: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  env.reads.length = 0;
  env.listener = null;
  env.nameGate = null;
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.restoreAllMocks();
});

describe("RosterPlayerRow: reads of the player's payment", () => {
  it("an answer from a read sent earlier never replaces one sent later", async () => {
    renderRow();
    const first = await mountRead();
    const second = channelRead();
    await answer(second, sub("verified"));
    expect(screen.getByText(CHIP.verified)).toBeTruthy();
    await answer(first, sub("pending"));
    expect(screen.getByText(CHIP.verified)).toBeTruthy();
    expect(screen.queryByText(CHIP.pending)).toBeNull();
  });

  it("a failed read keeps the chip as it was, never 'awaiting payment' for a player who paid", async () => {
    renderRow();
    await answer(await mountRead(), sub("verified"));
    expect(screen.getByText(CHIP.verified)).toBeTruthy();
    await answer(channelRead(), FAILED);
    expect(screen.getByText(CHIP.verified)).toBeTruthy();
    expect(screen.queryByText(CHIP.none)).toBeNull();
    expect(warn).toHaveBeenCalledWith("[roster] reading a player's payment failed", FAILED.error);
    // The next read still lands.
    await answer(channelRead(), sub("cancelled"));
    expect(screen.getByText(CHIP.cancelled)).toBeTruthy();
  });

  it("a failed read does not hold back an answer from a read sent before it", async () => {
    renderRow();
    const first = await mountRead();
    await answer(channelRead(), FAILED);
    await answer(first, sub("verified"));
    expect(screen.getByText(CHIP.verified)).toBeTruthy();
  });
});

describe("RosterPlayerRow: 'sent payment proof' after a catch-up", () => {
  it("the first SUBSCRIBED's read finding a claim already there does not alert, whichever read lands first", async () => {
    renderRow();
    const onMount = await mountRead();
    // The channel's first SUBSCRIBED: its read lands before the one on mount.
    const catchUp = channelRead();
    await answer(catchUp, sub("pending"));
    expect(screen.getByText(CHIP.pending)).toBeTruthy();
    await answer(onMount, sub("pending"));
    expect(env.ping).not.toHaveBeenCalled();
    expect(env.toast.info).not.toHaveBeenCalled();
  });

  it("two reads landing before React renders do not alert about a claim already there", async () => {
    renderRow();
    const onMount = await mountRead();
    const catchUp = channelRead();
    await act(async () => {
      onMount.resolve(sub("pending"));
      catchUp.resolve(sub("pending"));
      await settle();
    });
    expect(screen.getByText(CHIP.pending)).toBeTruthy();
    expect(env.ping).not.toHaveBeenCalled();
    expect(env.toast.info).not.toHaveBeenCalled();
  });

  it("the read on mount never alerts, even when the first SUBSCRIBED's read showed no claim before it", async () => {
    let openGate!: () => void;
    env.nameGate = new Promise<void>((r) => {
      openGate = r;
    });
    renderRow();
    await waitFor(() => expect(env.listener).not.toBeNull());
    // The channel's first SUBSCRIBED comes before the name, so its read goes out first.
    await answer(channelRead(), NONE);
    expect(screen.getByText(CHIP.none)).toBeTruthy();
    await act(async () => {
      openGate();
      await settle();
    });
    await waitFor(() => expect(env.reads).toHaveLength(2));
    await answer(env.reads[1], sub("pending"));
    expect(screen.getByText(CHIP.pending)).toBeTruthy();
    expect(env.ping).not.toHaveBeenCalled();
    expect(env.toast.info).not.toHaveBeenCalled();
  });

  it("a claim sent while the channel was down alerts once, on the read after the rejoin", async () => {
    renderRow();
    await answer(await mountRead(), NONE);
    expect(screen.getByText(CHIP.none)).toBeTruthy();
    await answer(channelRead(), sub("pending"));
    expect(screen.getByText(CHIP.pending)).toBeTruthy();
    expect(env.ping).toHaveBeenCalledTimes(1);
    expect(env.toast.info).toHaveBeenCalledWith("Pat sent payment proof", {
      description: "Sunday Run · tap View proof to confirm.",
    });
    // The same claim found again by the next read is no news.
    await answer(channelRead(), sub("pending"));
    expect(env.ping).toHaveBeenCalledTimes(1);
  });
});

/** A review the test answers when it chooses. */
function heldReview() {
  const held = {} as { answer: (v: unknown) => void; refuse: (e: unknown) => void };
  env.reviewPaymentAction.mockReturnValueOnce(
    new Promise((resolve, reject) => {
      held.answer = resolve;
      held.refuse = reject;
    }),
  );
  return held;
}

const reviewed = (status: string, id = "s-1") => ({
  changed: true,
  placed: true,
  submission: { id, status, screenshot_path: "proof.png" },
});

async function settleReview(fn: () => void) {
  await act(async () => {
    fn();
    await settle();
  });
}

describe("RosterPlayerRow: the host's own review against reads already out", () => {
  it("a read that answers while the host's Verify is out changes nothing and alerts no one", async () => {
    const review = heldReview();
    renderRow();
    await answer(await mountRead(), sub("pending"));
    fireEvent.click(screen.getByRole("button", { name: /verify payment/i }));
    expect(screen.getByText(CHIP.verified)).toBeTruthy();
    // A SUBSCRIBED (or a change this row cannot be told apart from) reads the row before the review commits.
    await answer(channelRead(), sub("pending"));
    expect(screen.getByText(CHIP.verified)).toBeTruthy();
    expect(env.ping).not.toHaveBeenCalled();
    await settleReview(() => review.answer(reviewed("verified")));
    expect(screen.getByText(CHIP.verified)).toBeTruthy();
    expect(env.toast.success).toHaveBeenCalledWith("Payment verified.");
    expect(env.ping).not.toHaveBeenCalled();
  });

  it("Mark unpaid: the old status and the write's own change, both read while it is out, alert no one", async () => {
    const review = heldReview();
    renderRow();
    await answer(await mountRead(), sub("verified"));
    fireEvent.click(screen.getByRole("button", { name: /mark unpaid/i }));
    await answer(channelRead(), sub("verified"));
    await answer(channelRead(), sub("pending"));
    await settleReview(() => review.answer(reviewed("pending")));
    expect(screen.getByText(CHIP.pending)).toBeTruthy();
    expect(env.toast.success).toHaveBeenCalledWith("Marked unpaid.");
    expect(env.ping).not.toHaveBeenCalled();
    expect(env.toast.info).not.toHaveBeenCalled();
  });

  it("the server's answer drops a read sent while the review was out that answers after it", async () => {
    const review = heldReview();
    renderRow();
    await answer(await mountRead(), sub("pending"));
    fireEvent.click(screen.getByRole("button", { name: /verify payment/i }));
    const during = channelRead();
    await settleReview(() => review.answer(reviewed("verified")));
    expect(env.toast.success).toHaveBeenCalledWith("Payment verified.");
    await answer(during, sub("pending"));
    expect(screen.getByText(CHIP.verified)).toBeTruthy();
    expect(env.ping).not.toHaveBeenCalled();
    // A read sent after the answer lands as usual.
    await answer(channelRead(), sub("cancelled"));
    expect(screen.getByText(CHIP.cancelled)).toBeTruthy();
  });

  it("once the server has answered, reads land again, even while the player is still being told", async () => {
    const review = heldReview();
    let told!: () => void;
    env.createNotification.mockReturnValueOnce(
      new Promise<undefined>((r) => {
        told = () => r(undefined);
      }),
    );
    renderRow();
    await answer(await mountRead(), sub("pending"));
    fireEvent.click(screen.getByRole("button", { name: /verify payment/i }));
    await settleReview(() => review.answer(reviewed("verified")));
    expect(env.createNotification).toHaveBeenCalledTimes(1);
    // The host's "Mark unpaid" from another tab, read while the player's notice is still on its way.
    await answer(channelRead(), sub("pending"));
    expect(screen.getByText(CHIP.pending)).toBeTruthy();
    await settleReview(() => told());
    expect(env.toast.success).toHaveBeenCalledWith("Payment verified.");
    expect(screen.getByText(CHIP.pending)).toBeTruthy();
  });

  it("a read sent before the host verified cannot put the claim back to pending", async () => {
    env.reviewPaymentAction.mockResolvedValueOnce(reviewed("verified"));
    renderRow();
    await answer(await mountRead(), sub("pending"));
    const stale = channelRead();
    fireEvent.click(screen.getByRole("button", { name: /verify payment/i }));
    await waitFor(() => expect(env.toast.success).toHaveBeenCalledWith("Payment verified."));
    expect(screen.getByText(CHIP.verified)).toBeTruthy();
    await answer(stale, sub("pending"));
    expect(screen.getByText(CHIP.verified)).toBeTruthy();
    expect(env.ping).not.toHaveBeenCalled();
  });

  it("Mark as paid: the server's answer drops a read sent before it", async () => {
    env.reviewPaymentAction.mockResolvedValueOnce(reviewed("verified"));
    renderRow();
    await answer(await mountRead(), NONE);
    const stale = channelRead();
    fireEvent.click(screen.getByRole("button", { name: /mark as paid/i }));
    await waitFor(() => expect(env.toast.success).toHaveBeenCalledWith("Marked as paid."));
    expect(screen.getByText(CHIP.verified)).toBeTruthy();
    await answer(stale, NONE);
    expect(screen.getByText(CHIP.verified)).toBeTruthy();
  });

  it("Mark as paid before the row's first read: the answer is what the row knows, so a new claim alerts", async () => {
    env.reviewPaymentAction.mockResolvedValueOnce(reviewed("verified"));
    renderRow();
    const onMount = await mountRead();
    // "Mark as paid" shows from the start (no claim yet as far as the row knows).
    fireEvent.click(screen.getByRole("button", { name: /mark as paid/i }));
    await waitFor(() => expect(env.toast.success).toHaveBeenCalledWith("Marked as paid."));
    await answer(onMount, NONE);
    expect(screen.getByText(CHIP.verified)).toBeTruthy();
    await answer(channelRead(), sub("pending"));
    expect(env.ping).toHaveBeenCalledTimes(1);
  });

  it("a refused review reads the payment again, so the change behind the refusal shows", async () => {
    const review = heldReview();
    renderRow();
    await answer(await mountRead(), sub("pending"));
    fireEvent.click(screen.getByRole("button", { name: /verify payment/i }));
    // The player cancels their claim meanwhile; that change's read answers while the review is out.
    await answer(channelRead(), sub("cancelled"));
    const sent = env.reads.length;
    await settleReview(() =>
      review.refuse(new Error("Payment status changed since you loaded the page")),
    );
    expect(env.toast.error).toHaveBeenCalledWith(
      "This payment changed since you loaded the page. Refresh and try again.",
    );
    // What the row showed comes back at once, and a fresh read goes out.
    expect(screen.getByText(CHIP.pending)).toBeTruthy();
    expect(env.reads).toHaveLength(sent + 1);
    await answer(env.reads[sent], sub("cancelled"));
    expect(screen.getByText(CHIP.cancelled)).toBeTruthy();
    // The row knows the claim was cancelled, so the player's next claim alerts.
    await answer(channelRead(), sub("pending"));
    expect(env.ping).toHaveBeenCalledTimes(1);
  });

  it("a refused review's fresh read finding the same claim is no news", async () => {
    env.reviewPaymentAction.mockRejectedValueOnce(new Error("something broke"));
    renderRow();
    await answer(await mountRead(), sub("pending"));
    fireEvent.click(screen.getByRole("button", { name: /verify payment/i }));
    await waitFor(() => expect(env.toast.error).toHaveBeenCalled());
    expect(screen.getByText(CHIP.pending)).toBeTruthy();
    expect(env.reads).toHaveLength(2);
    await answer(env.reads[1], sub("pending"));
    expect(screen.getByText(CHIP.pending)).toBeTruthy();
    expect(env.ping).not.toHaveBeenCalled();
    expect(env.toast.info).not.toHaveBeenCalled();
  });

  it("Mark unpaid that went through but lost its answer: the fresh read finding pending alerts no one", async () => {
    // For Mark unpaid nothing runs after the server's write, so the call fails after it only when the answer is lost.
    env.reviewPaymentAction.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    renderRow();
    await answer(await mountRead(), sub("verified"));
    fireEvent.click(screen.getByRole("button", { name: /mark unpaid/i }));
    await waitFor(() => expect(env.toast.error).toHaveBeenCalled());
    expect(screen.getByText(CHIP.verified)).toBeTruthy();
    expect(env.reads).toHaveLength(2);
    await answer(env.reads[1], sub("pending"));
    expect(screen.getByText(CHIP.pending)).toBeTruthy();
    expect(env.ping).not.toHaveBeenCalled();
    expect(env.toast.info).not.toHaveBeenCalled();
  });

  it("...and when that fresh read fails too, the read after the rejoin finding pending alerts no one", async () => {
    env.reviewPaymentAction.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    renderRow();
    await answer(await mountRead(), sub("verified"));
    fireEvent.click(screen.getByRole("button", { name: /mark unpaid/i }));
    await waitFor(() => expect(env.toast.error).toHaveBeenCalled());
    await answer(env.reads[1], FAILED);
    expect(screen.getByText(CHIP.verified)).toBeTruthy();
    await answer(channelRead(), sub("pending"));
    expect(screen.getByText(CHIP.pending)).toBeTruthy();
    expect(env.ping).not.toHaveBeenCalled();
    expect(env.toast.info).not.toHaveBeenCalled();
    // From here the row knows the status again: a claim after a cancel alerts as usual.
    await answer(channelRead(), sub("cancelled"));
    await answer(channelRead(), sub("pending"));
    expect(env.ping).toHaveBeenCalledTimes(1);
  });

  it("a read sent before a Mark unpaid that lost its answer lands too late, so the fresh read alerts no one", async () => {
    env.reviewPaymentAction.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    renderRow();
    await answer(await mountRead(), sub("verified"));
    // A catch-up (or change) read that reads the row before the write commits.
    const before = channelRead();
    fireEvent.click(screen.getByRole("button", { name: /mark unpaid/i }));
    await waitFor(() => expect(env.toast.error).toHaveBeenCalled());
    expect(env.reads).toHaveLength(3);
    await answer(before, sub("verified"));
    await answer(env.reads[2], sub("pending"));
    expect(screen.getByText(CHIP.pending)).toBeTruthy();
    expect(env.ping).not.toHaveBeenCalled();
    expect(env.toast.info).not.toHaveBeenCalled();
  });

  it("a read sent while Mark unpaid was out that answers after its lost answer lands too late", async () => {
    const review = heldReview();
    renderRow();
    await answer(await mountRead(), sub("verified"));
    fireEvent.click(screen.getByRole("button", { name: /mark unpaid/i }));
    const during = channelRead();
    await settleReview(() => review.refuse(new TypeError("Failed to fetch")));
    expect(env.reads).toHaveLength(3);
    await answer(during, sub("verified"));
    await answer(env.reads[2], sub("pending"));
    expect(screen.getByText(CHIP.pending)).toBeTruthy();
    expect(env.ping).not.toHaveBeenCalled();
    expect(env.toast.info).not.toHaveBeenCalled();
  });

  it("...and with the fresh read failed too, the older read still lands too late for the next read to alert", async () => {
    env.reviewPaymentAction.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    renderRow();
    await answer(await mountRead(), sub("verified"));
    const before = channelRead();
    fireEvent.click(screen.getByRole("button", { name: /mark unpaid/i }));
    await waitFor(() => expect(env.toast.error).toHaveBeenCalled());
    await answer(env.reads[2], FAILED);
    await answer(before, sub("verified"));
    await answer(channelRead(), sub("pending"));
    expect(screen.getByText(CHIP.pending)).toBeTruthy();
    expect(env.ping).not.toHaveBeenCalled();
    expect(env.toast.info).not.toHaveBeenCalled();
  });

  it("Reject holds reads while it is out, and proof the player sends again after it alerts once", async () => {
    const review = heldReview();
    renderRow();
    await answer(await mountRead(), sub("pending"));
    fireEvent.click(screen.getByRole("button", { name: /^reject$/i }));
    expect(screen.getByText(CHIP.rejected)).toBeTruthy();
    await answer(channelRead(), sub("pending"));
    expect(screen.getByText(CHIP.rejected)).toBeTruthy();
    expect(env.ping).not.toHaveBeenCalled();
    await settleReview(() => review.answer(reviewed("rejected")));
    expect(env.toast.success).toHaveBeenCalledWith("Payment rejected.");
    // The reject notice asks the player to send their payment again.
    await answer(channelRead(), sub("pending"));
    expect(screen.getByText(CHIP.pending)).toBeTruthy();
    expect(env.ping).toHaveBeenCalledTimes(1);
    expect(env.toast.info).toHaveBeenCalledWith("Pat sent payment proof", {
      description: "Sunday Run · tap View proof to confirm.",
    });
  });

  it("marking a claim unpaid is the host's own action, not a new claim to alert about", async () => {
    env.reviewPaymentAction.mockResolvedValueOnce(reviewed("pending"));
    renderRow();
    await answer(await mountRead(), sub("verified"));
    fireEvent.click(screen.getByRole("button", { name: /mark unpaid/i }));
    await waitFor(() => expect(env.toast.success).toHaveBeenCalledWith("Marked unpaid."));
    // The write's own change comes back on the channel.
    await answer(channelRead(), sub("pending"));
    expect(screen.getByText(CHIP.pending)).toBeTruthy();
    expect(env.ping).not.toHaveBeenCalled();
    expect(env.toast.info).not.toHaveBeenCalled();
  });
});

describe("RosterPlayerRow: what the player is told when the host verifies", () => {
  /** The host verifies a pending claim and the server answers with this `placed` ("missing": no `placed` at all). */
  async function verifyWith(placed: boolean | null | "missing") {
    const { placed: _placed, ...withoutPlaced } = reviewed("verified");
    env.reviewPaymentAction.mockResolvedValueOnce(
      placed === "missing" ? withoutPlaced : { ...withoutPlaced, placed },
    );
    renderRow();
    await answer(await mountRead(), sub("pending"));
    fireEvent.click(screen.getByRole("button", { name: /verify payment/i }));
  }
  const notice = (body: string) => ({
    user_id: "p1",
    type: "payment_verified",
    title: "Payment verified for Sunday Run",
    body,
    link: "/games/g1",
  });

  it("'You're all set.' only when the server says the player holds the place", async () => {
    await verifyWith(true);
    await waitFor(() => expect(env.toast.success).toHaveBeenCalledWith("Payment verified."));
    expect(env.createNotification).toHaveBeenCalledTimes(1);
    expect(env.createNotification).toHaveBeenCalledWith(
      notice("The host confirmed your payment. You're all set."),
    );
  });

  it("a place the server could not confirm (a check before placing failed) is never 'all set'", async () => {
    await verifyWith(null);
    await waitFor(() => expect(env.toast.success).toHaveBeenCalledWith("Payment verified."));
    expect(env.createNotification).toHaveBeenCalledTimes(1);
    expect(env.createNotification).toHaveBeenCalledWith(
      notice("The host confirmed your payment. Check the game page for your spot on the roster."),
    );
    expect(JSON.stringify(env.createNotification.mock.calls)).not.toContain("all set");
  });

  it("an answer that says nothing of the place (no `placed`) is never 'all set' either", async () => {
    // ReviewPaymentResult.placed is optional: an answer without it does not say the player holds the place.
    await verifyWith("missing");
    await waitFor(() => expect(env.toast.success).toHaveBeenCalledWith("Payment verified."));
    await expect(env.reviewPaymentAction.mock.results[0]!.value).resolves.not.toHaveProperty(
      "placed",
    );
    expect(env.createNotification).toHaveBeenCalledTimes(1);
    expect(env.createNotification).toHaveBeenCalledWith(
      notice("The host confirmed your payment. Check the game page for your spot on the roster."),
    );
    expect(JSON.stringify(env.createNotification.mock.calls)).not.toContain("all set");
  });

  it("a place that could not be given: the server's notices only, and the host's warning", async () => {
    await verifyWith(false);
    await waitFor(() => expect(env.toast.warning).toHaveBeenCalledWith(PAID_NOT_PLACED_MESSAGE));
    expect(env.createNotification).not.toHaveBeenCalled();
    expect(env.toast.success).not.toHaveBeenCalled();
  });
});
