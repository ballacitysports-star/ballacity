// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

/** Task #71: a guarded minor on an open game sees where they stand with their parent, not a host queue. */

vi.mock("@/components/LeaveFlowButton", () => ({ LeaveFlowButton: () => null }));
vi.mock("@/components/game-detail/GameDetailBits", () => ({ formatCooldownLabel: () => "" }));
vi.mock("@/lib/payments", () => ({
  JOIN_RESUBMIT_MAX_ATTEMPTS: 3,
  joinResubmitCooldownRemainingMs: () => 0,
}));

const { GameApprovalBanner } = await import("./GameApprovalBanner");
const { guardedOpenCopy } = await import("@/lib/guarded-open-join");
const { joinWait } = await import("@/lib/join-guardian-status");

afterEach(cleanup);

const base = {
  capReached: false,
  fee: 0,
  game: { id: "g1", title: "Run" } as never,
  isHost: false,
  isPaid: false,
  myFlowStatus: "none" as never,
  myHoldLabel: null,
  myReq: null,
  myWait: null,
  refreshStatus: async () => {},
  requiresApproval: false,
};

describe("GameApprovalBanner on an open game", () => {
  it("asks a guarded minor to ask their parent", () => {
    render(
      <GameApprovalBanner
        {...base}
        guardedOpen={guardedOpenCopy("ask_parent", { isPaid: false })}
      />,
    );
    expect(screen.getByTestId("guarded-open-join").textContent).toMatch(/Ask your parent first/);
  });

  it("shows the parent-only wait without mentioning a host answer", () => {
    const myWait = joinWait({
      hostStatus: "pending",
      needsGuardian: true,
      guardianApproved: false,
      hostAnswers: false,
    });
    render(
      <GameApprovalBanner
        {...base}
        myWait={myWait}
        myReq={{ status: "pending" } as never}
        guardedOpen={guardedOpenCopy("ask_parent", { isPaid: false })}
      />,
    );
    const banner = screen.getByTestId("waiting-on-parent");
    expect(banner.textContent).toMatch(/Waiting for your parent/);
    expect(banner.textContent).not.toMatch(/and the host|host said yes/i);
    // The wait banner wins; the ask banner is not shown on top of it.
    expect(screen.queryByTestId("guarded-open-join")).toBeNull();
  });

  it("shows nothing extra to a host, or to anyone without the guarded path", () => {
    const { container } = render(
      <GameApprovalBanner
        {...base}
        isHost
        guardedOpen={guardedOpenCopy("ask_parent", { isPaid: false })}
      />,
    );
    expect(container.textContent).toBe("");
    render(<GameApprovalBanner {...base} />);
    expect(screen.queryByTestId("guarded-open-join")).toBeNull();
  });
});

// The server can verify a payment and still not place the player (game full, ended or closed, a host's block). The
// banner says "You're in" only when the flow status's answer found the player on the roster.
describe("GameApprovalBanner on a paid approval game with a verified payment", () => {
  const paidVerified = {
    ...base,
    fee: 10,
    isPaid: true,
    requiresApproval: true,
    myReq: { status: "approved" } as never,
    myFlowStatus: "payment_verified" as never,
  };

  it("a player on the roster: You're in, see you at the game", () => {
    render(<GameApprovalBanner {...paidVerified} onRoster />);
    const banner = screen.getByRole("status");
    expect(banner.textContent).toContain("You're in! Payment confirmed");
    expect(banner.textContent).toContain("You're all set. See you at the game!");
  });

  it("a player not on the roster: Payment confirmed, not on the roster, never You're in", () => {
    render(<GameApprovalBanner {...paidVerified} onRoster={false} />);
    const banner = screen.getByRole("status");
    const title = banner.querySelector(".font-display")!.textContent!;
    expect(title).toMatch(/^Payment confirmed/);
    expect(title).toBe("Payment confirmed · Not on the roster");
    expect(banner.textContent).toContain("You don't have a spot on the roster.");
    expect(banner.textContent).not.toMatch(/you're in|all set|see you/i);
  });

  it.each([undefined, null])(
    "a place not known (%s): Payment confirmed, claiming neither",
    (onRoster) => {
      render(<GameApprovalBanner {...paidVerified} onRoster={onRoster} />);
      const banner = screen.getByRole("status");
      expect(banner.querySelector(".font-display")!.textContent).toBe("Payment confirmed");
      expect(banner.textContent).not.toMatch(/you're in|all set|see you|roster/i);
    },
  );
});

// The host's approval places nobody: the page joins the player on their next visit, and the server can refuse.
describe("GameApprovalBanner on a free approval game with an approved request", () => {
  const approved = {
    ...base,
    requiresApproval: true,
    myReq: { status: "approved" } as never,
    myFlowStatus: "confirmed" as never,
  };

  it("a player who is in: nothing, the block at the top says so", () => {
    const { container } = render(<GameApprovalBanner {...approved} onRoster isIn />);
    expect(container.textContent).toBe("");
  });

  it("a player not on the roster reads that, and not that they are", () => {
    render(<GameApprovalBanner {...approved} onRoster={false} />);
    const banner = screen.getByRole("status");
    expect(banner.querySelector(".font-display")!.textContent).toBe("Approved · Not on the roster");
    expect(banner.textContent).toContain(
      "The host approved your request, but you don't have a spot on the roster.",
    );
  });

  it.each([undefined, null])("a place not known (%s) claims neither", (onRoster) => {
    render(<GameApprovalBanner {...approved} onRoster={onRoster} />);
    const banner = screen.getByRole("status");
    expect(banner.textContent).toBe("You're approvedThe host approved your request.");
  });

  it("a request still waiting, or declined, keeps its banner", () => {
    render(<GameApprovalBanner {...approved} myReq={{ status: "pending" } as never} isIn />);
    expect(screen.getByRole("status").textContent).toContain("Waiting for host approval");
    cleanup();
    render(<GameApprovalBanner {...approved} myReq={{ status: "rejected" } as never} />);
    expect(screen.getByRole("status").textContent).toContain("Request declined");
  });
});
