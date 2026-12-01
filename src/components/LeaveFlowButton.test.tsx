// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

const h = vi.hoisted(() => ({
  status: "requested" as string,
  cancel: vi.fn(async (_id: string) => undefined),
  withdraw: vi.fn(async (_id: string) => undefined),
  clearSubs: vi.fn(async (_id: string) => undefined),
  leave: vi.fn((_id: string) => undefined),
  notify: vi.fn(async (_id: string, _title: string) => undefined),
  toast: { success: vi.fn(), error: vi.fn() },
}));

vi.mock("@tanstack/react-router", () => ({ useNavigate: () => vi.fn() }));
vi.mock("sonner", () => ({ toast: h.toast }));
vi.mock("@/lib/game-flow-status", () => ({
  useMyFlowStatus: () => ({ status: h.status }),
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
    from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: null }) }) }) }),
  },
}));

import { LeaveFlowButton } from "./LeaveFlowButton";

beforeEach(() => {
  h.status = "requested";
  h.cancel.mockClear();
  h.withdraw.mockClear();
  h.clearSubs.mockClear();
  h.withdraw.mockReset();
  h.withdraw.mockImplementation(async (_id: string) => undefined);
  h.leave.mockClear();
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

  it("shows nothing when the player has no request or spot", () => {
    h.status = "none";
    const { container } = render(
      <LeaveFlowButton gameId="g1" gameTitle="Paid run" variant="danger" />,
    );
    expect(container.innerHTML).toBe("");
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
