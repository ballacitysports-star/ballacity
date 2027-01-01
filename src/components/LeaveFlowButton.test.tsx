// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

const h = vi.hoisted(() => ({
  status: "requested" as string,
  /** Null here: as the status has it, "confirmed" on the roster and the others not. */
  onRoster: null as boolean | null,
  approved: false,
  /** The game's row, as the dialog reads it. */
  game: null as Record<string, unknown> | null,
  cancel: vi.fn(async (_id: string) => undefined),
  withdraw: vi.fn(async (_id: string) => undefined),
  clearSubs: vi.fn(async (_id: string) => undefined),
  // leaveGame: its promise is the roster row delete's outcome.
  leave: vi.fn(async (_id: string): Promise<void> => undefined),
  notify: vi.fn(async (_id: string, _title: string) => undefined),
  toast: { success: vi.fn(), error: vi.fn() },
}));

vi.mock("@tanstack/react-router", () => ({ useNavigate: () => vi.fn() }));
vi.mock("sonner", () => ({ toast: h.toast }));
vi.mock("@/lib/game-flow-status", () => ({
  useMyFlowStatus: () => ({
    status: h.status,
    // "confirmed" is said only of someone on the roster, or approved.
    onRoster: h.onRoster ?? h.status === "confirmed",
    approved: h.approved,
  }),
  isGameId: () => true,
}));
vi.mock("@/lib/payments", () => ({
  cancelMyJoinRequest: h.cancel,
  withdrawMyApprovedJoinRequest: h.withdraw,
}));
vi.mock("@/lib/games-store", () => ({ leaveGame: h.leave }));
vi.mock("@/lib/leave-game", () => ({
  clearPendingSubmissions: h.clearSubs,
  notifyHostOfLeave: h.notify,
}));
vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    from: () => ({
      select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: h.game }) }) }),
    }),
  },
}));

import { LeaveFlowButton } from "./LeaveFlowButton";

beforeEach(() => {
  h.status = "requested";
  h.onRoster = null;
  h.approved = false;
  h.game = null;
  h.cancel.mockClear();
  h.withdraw.mockClear();
  h.clearSubs.mockClear();
  h.withdraw.mockReset();
  h.withdraw.mockImplementation(async (_id: string) => undefined);
  h.leave.mockReset();
  h.leave.mockImplementation(async (_id: string) => undefined);
  h.notify.mockClear();
  h.toast.success.mockClear();
  h.toast.error.mockClear();
});
afterEach(cleanup);

describe("LeaveFlowButton on a request that is waiting for the host", () => {
  it("offers a clear Cancel request button and takes the request back after confirming", async () => {
    const done = vi.fn();
    render(<LeaveFlowButton gameId="g1" gameTitle="Paid run" variant="danger" onDone={done} />);
    fireEvent.click(screen.getByRole("button", { name: /cancel request/i }));
    expect(screen.getByText("Cancel your request?")).toBeTruthy();
    expect(h.cancel).not.toHaveBeenCalled();
    fireEvent.click(screen.getAllByRole("button", { name: /cancel request/i }).at(-1)!);
    await waitFor(() => expect(h.cancel).toHaveBeenCalledWith("g1"));
    expect(h.withdraw).not.toHaveBeenCalled();
    await waitFor(() => expect(done).toHaveBeenCalled());
  });

  it("offers to keep the request, not a spot: someone who only asked holds none", () => {
    // A minor's request may still be waiting for a parent. "Keep my spot" would tell them they are in.
    render(<LeaveFlowButton gameId="g1" gameTitle="Paid run" variant="danger" />);
    fireEvent.click(screen.getByRole("button", { name: /cancel request/i }));
    expect(screen.getByRole("button", { name: "Keep my request" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Keep my spot" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Keep my request" }));
    expect(h.cancel).not.toHaveBeenCalled();
  });

  it("still offers to keep the spot to someone who holds one", () => {
    // A place on the roster, or the host's approval with a payment on its way.
    for (const status of [
      "payment_submitted",
      "payment_rejected",
      "confirmed",
      "payment_verified",
    ]) {
      h.status = status;
      h.onRoster = status === "confirmed" || status === "payment_verified";
      h.approved = !h.onRoster;
      const view = render(<LeaveFlowButton gameId="g1" gameTitle="Paid run" variant="danger" />);
      fireEvent.click(screen.getByRole("button", { name: /withdraw from game|leave game/i }));
      expect(screen.getByRole("button", { name: "Keep my spot" }), status).toBeTruthy();
      expect(screen.queryByRole("button", { name: "Keep my request" }), status).toBeNull();
      expect(screen.getByRole("alertdialog").textContent).toContain("Your spot will be released");
      view.unmount();
    }
  });

  // Paid on an open game; or approved, and even paid, when the roster was full already.
  it.each([
    ["payment_submitted", false, /If you already paid, contact the host about refunds\.$/],
    ["payment_rejected", false, /If you already paid, contact the host about refunds\.$/],
    [
      "payment_verified",
      false,
      /You're not on the roster\. Message the host about your payment\.$/,
    ],
    ["payment_verified", true, /gives up your approval, and the host's refund policy then applies/],
    ["confirmed", true, /You're not on the roster\. Leaving gives up the host's approval\.$/],
  ])(
    "speaks of no spot to someone who is not on the roster (%s, approved: %s)",
    async (status, approved, says) => {
      Object.assign(h, { status, approved, onRoster: false });
      h.leave.mockRejectedValue({ message: "canceling statement", code: "57014" });
      render(<LeaveFlowButton gameId="g1" gameTitle="Paid run" variant="danger" />);
      fireEvent.click(screen.getByRole("button", { name: /withdraw from game|leave game/i }));
      expect(screen.getByRole("button", { name: "Go back" })).toBeTruthy();
      const dialog = screen.getByRole("alertdialog");
      expect(dialog.textContent).not.toMatch(/spot/i);
      expect(dialog.querySelector("p")!.textContent).toMatch(says);
      fireEvent.click(screen.getByRole("button", { name: /^(withdraw|leave game)$/i }));
      await waitFor(() => expect(h.toast.error).toHaveBeenCalled());
      expect(h.toast.error.mock.calls[0][0]).not.toMatch(/spot/i);
    },
  );

  it("shows nothing when the player has no request or spot", () => {
    h.status = "none";
    const { container } = render(
      <LeaveFlowButton gameId="g1" gameTitle="Paid run" variant="danger" />,
    );
    expect(container.innerHTML).toBe("");
  });
});

// The database records a late cancellation when a place on the roster or an approved request is deleted, on a game that
// is neither cancelled nor finished. The warning says that one will be recorded, so it is there exactly then.
describe("LeaveFlowButton close to the start", () => {
  const HOUR = 60 * 60_000;
  const soon = () => ({ date: new Date(Date.now() + HOUR).toISOString(), cancel_cutoff_min: 120 });
  const warning = async () => {
    render(<LeaveFlowButton gameId="g1" gameTitle="Run" variant="danger" />);
    fireEvent.click(screen.getByRole("button", { name: /leave|withdraw|cancel/i }));
    await act(async () => {});
    return screen.queryByRole("alert");
  };

  it.each([
    ["confirmed", { onRoster: true }],
    ["payment_verified", { onRoster: true }],
    ["payment_submitted", { approved: true }],
    ["payment_verified", { approved: true }],
  ])("warns whoever gives up a place or an approval (%s, %o)", async (status, place) => {
    Object.assign(h, { status, game: soon() }, place);
    const says = await warning();
    expect(says?.textContent).toMatch(/^It's less than 2 hours before start.*It's recorded/);
    // It decides whether they leave: no smaller than 13 px.
    expect(says?.className).toContain("text-[13px]");
  });

  it.each(["payment_submitted", "payment_rejected", "payment_verified"])(
    "warns nobody who has only paid (%s): nothing is recorded",
    async (status) => {
      Object.assign(h, { status, game: soon() });
      expect(await warning()).toBeNull();
    },
  );

  it.each(["cancelled_at", "completed_at"])("warns nobody once the game has %s", async (over) => {
    Object.assign(h, { status: "confirmed", onRoster: true });
    h.game = { ...soon(), [over]: new Date().toISOString() };
    expect(await warning()).toBeNull();
  });

  it("warns nobody who takes back a request, or leaves in time", async () => {
    Object.assign(h, { status: "requested", game: soon() });
    expect(await warning()).toBeNull();
    cleanup();
    const later = new Date(Date.now() + 5 * HOUR).toISOString();
    Object.assign(h, { status: "confirmed", onRoster: true, game: { ...soon(), date: later } });
    expect(await warning()).toBeNull();
  });
});

// Task #71 review: on a paid open game a guarded minor's request to their parent stays pending after they pay. The
// flow status now reads "payment_submitted" there, so the way out withdraws the payment, not only the request.
describe("LeaveFlowButton once a payment is sent", () => {
  it("withdraws: clears the pending payment and the request to the parent", async () => {
    h.status = "payment_submitted";
    render(<LeaveFlowButton gameId="g1" gameTitle="Paid run" variant="danger" />);
    fireEvent.click(screen.getByRole("button", { name: /withdraw from game/i }));
    fireEvent.click(screen.getAllByRole("button", { name: /withdraw/i }).at(-1)!);
    await waitFor(() => expect(h.clearSubs).toHaveBeenCalledWith("g1"));
    expect(h.withdraw).toHaveBeenCalledWith("g1");
    expect(h.cancel).toHaveBeenCalledWith("g1");
  });

  it("leaving a spot also drops a request to the parent, so rejoining asks again", async () => {
    h.status = "payment_verified";
    render(<LeaveFlowButton gameId="g1" gameTitle="Paid run" variant="danger" />);
    fireEvent.click(screen.getByRole("button", { name: /leave game/i }));
    fireEvent.click(screen.getAllByRole("button", { name: /leave game/i }).at(-1)!);
    await waitFor(() => expect(h.cancel).toHaveBeenCalledWith("g1"));
    expect(h.clearSubs).not.toHaveBeenCalled();
  });
});

// Leave used to swallow a failed release of the approved request and still say "You left the game.", which left an
// approved request with no roster row: on an approval game the next visit seats the player again, and on a paid game
// it holds a place. The release now has to succeed before the roster row goes.
describe("LeaveFlowButton when the approved request cannot be released", () => {
  it("keeps the spot, says so and does not report the leave as done", async () => {
    h.status = "confirmed";
    h.withdraw.mockRejectedValue({ message: "timeout", code: "57014" });
    const done = vi.fn();
    render(<LeaveFlowButton gameId="g1" gameTitle="Run" variant="danger" onDone={done} />);
    fireEvent.click(screen.getByRole("button", { name: /leave game/i }));
    fireEvent.click(screen.getAllByRole("button", { name: /leave game/i }).at(-1)!);
    await waitFor(() => expect(h.toast.error).toHaveBeenCalled());
    expect(h.toast.error).toHaveBeenCalledWith(
      "Couldn't leave the game. You still have your spot. Please try again.",
    );
    expect(h.leave).not.toHaveBeenCalled();
    expect(h.notify).not.toHaveBeenCalled();
    expect(h.toast.success).not.toHaveBeenCalled();
    expect(done).not.toHaveBeenCalled();
    // The dialog stays open so the player can try again.
    expect(screen.getByText("Leave this game?")).toBeTruthy();
  });

  it("leaves once the release works", async () => {
    h.status = "confirmed";
    render(<LeaveFlowButton gameId="g1" gameTitle="Run" variant="danger" />);
    fireEvent.click(screen.getByRole("button", { name: /leave game/i }));
    fireEvent.click(screen.getAllByRole("button", { name: /leave game/i }).at(-1)!);
    await waitFor(() => expect(h.toast.success).toHaveBeenCalledWith("You left the game."));
    expect(h.withdraw).toHaveBeenCalledWith("g1");
    expect(h.leave).toHaveBeenCalledWith("g1");
    expect(h.withdraw.mock.invocationCallOrder[0]).toBeLessThan(
      h.leave.mock.invocationCallOrder[0]!,
    );
  });
});

/** A promise the test settles by hand. */
function deferred() {
  let resolve!: () => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

// leaveGame's delete used to run in the background: the dialog said "You left the game." and told the host "Their spot
// is open again." before the roster row's delete had answered, and also when it was refused. Both now wait for it.
describe("LeaveFlowButton waits for the roster row's delete", () => {
  it.each([
    [
      "confirmed",
      /leave game/i,
      /leave game/i,
      "Couldn't leave the game. You still have your spot. Please try again.",
    ],
    ["payment_submitted", /withdraw from game/i, /withdraw/i, "Could not withdraw."],
  ] as const)(
    "%s: a refused delete shows the error, no success and no host notice",
    async (status, open, confirm, error) => {
      h.status = status;
      h.leave.mockRejectedValue({ message: "timeout", code: "57014" });
      const done = vi.fn();
      render(<LeaveFlowButton gameId="g1" gameTitle="Run" variant="danger" onDone={done} />);
      fireEvent.click(screen.getByRole("button", { name: open }));
      fireEvent.click(screen.getAllByRole("button", { name: confirm }).at(-1)!);
      await waitFor(() => expect(h.toast.error).toHaveBeenCalledWith(error));
      expect(h.leave).toHaveBeenCalledWith("g1");
      expect(h.toast.success).not.toHaveBeenCalled();
      expect(h.notify).not.toHaveBeenCalled();
      expect(done).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["confirmed", /leave game/i, /leave game/i, "You left the game."],
    ["payment_submitted", /withdraw from game/i, /withdraw/i, "You withdrew from the game."],
  ] as const)(
    "%s: says it is done and tells the host only once the delete has answered",
    async (status, open, confirm, success) => {
      h.status = status;
      const del = deferred();
      h.leave.mockImplementation(() => del.promise);
      const done = vi.fn();
      render(<LeaveFlowButton gameId="g1" gameTitle="Run" variant="danger" onDone={done} />);
      fireEvent.click(screen.getByRole("button", { name: open }));
      fireEvent.click(screen.getAllByRole("button", { name: confirm }).at(-1)!);
      await waitFor(() => expect(h.leave).toHaveBeenCalledWith("g1"));
      await new Promise((r) => setTimeout(r, 0));
      expect(h.toast.success).not.toHaveBeenCalled();
      expect(h.notify).not.toHaveBeenCalled();
      del.resolve();
      await waitFor(() => expect(h.toast.success).toHaveBeenCalledWith(success));
      expect(h.notify).toHaveBeenCalledTimes(1);
      expect(h.notify).toHaveBeenCalledWith("g1", "Run");
      expect(h.toast.error).not.toHaveBeenCalled();
      expect(done).toHaveBeenCalled();
    },
  );
});

// A delete with no answer (a throw, or a failure that never reached the database) may have gone through, so the
// message no longer says the spot is kept; the game page says the same then. A refused delete keeps its words.
describe("LeaveFlowButton when the roster row's delete fails after the release", () => {
  const KEPT = "Couldn't leave the game. You still have your spot. Please try again.";
  const UNKNOWN = "Couldn't leave this game. Please try again.";

  it.each([
    ["refused by the database: the spot is kept", { message: "refused", code: "P0001" }, KEPT],
    ["thrown, with no answer: the spot is not said to be kept", new Error("boom"), UNKNOWN],
    [
      "aborted before any answer: the spot is not said to be kept",
      { message: "AbortError: The operation was aborted.", details: "", hint: "", code: "" },
      UNKNOWN,
    ],
  ] as const)("the delete %s", async (_case, failure, message) => {
    h.status = "confirmed";
    h.leave.mockRejectedValue(failure);
    const done = vi.fn();
    render(<LeaveFlowButton gameId="g1" gameTitle="Run" variant="danger" onDone={done} />);
    fireEvent.click(screen.getByRole("button", { name: /leave game/i }));
    fireEvent.click(screen.getAllByRole("button", { name: /leave game/i }).at(-1)!);
    await waitFor(() => expect(h.toast.error).toHaveBeenCalled());
    expect(h.toast.error).toHaveBeenCalledWith(message);
    expect(h.toast.error).toHaveBeenCalledTimes(1);
    expect(h.withdraw).toHaveBeenCalledWith("g1");
    expect(h.leave).toHaveBeenCalledWith("g1");
    expect(h.toast.success).not.toHaveBeenCalled();
    expect(h.notify).not.toHaveBeenCalled();
    expect(done).not.toHaveBeenCalled();
  });

  it("still says the spot is kept when the release itself throws: no delete was sent", async () => {
    h.status = "confirmed";
    h.withdraw.mockRejectedValue(new Error("boom"));
    render(<LeaveFlowButton gameId="g1" gameTitle="Run" variant="danger" />);
    fireEvent.click(screen.getByRole("button", { name: /leave game/i }));
    fireEvent.click(screen.getAllByRole("button", { name: /leave game/i }).at(-1)!);
    await waitFor(() => expect(h.toast.error).toHaveBeenCalledWith(KEPT));
    expect(h.leave).not.toHaveBeenCalled();
  });

  it("keeps the withdraw words when that delete throws", async () => {
    h.status = "payment_submitted";
    h.leave.mockRejectedValue(new Error("boom"));
    render(<LeaveFlowButton gameId="g1" gameTitle="Run" variant="danger" />);
    fireEvent.click(screen.getByRole("button", { name: /withdraw from game/i }));
    fireEvent.click(screen.getAllByRole("button", { name: /withdraw/i }).at(-1)!);
    await waitFor(() => expect(h.toast.error).toHaveBeenCalledWith("Could not withdraw."));
  });
});
