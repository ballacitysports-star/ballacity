import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { shouldTriggerLeaveBranch } from "./leave-branch";

describe("shouldTriggerLeaveBranch", () => {
  it("returns true when the viewer is fully confirmed", () => {
    expect(
      shouldTriggerLeaveBranch({
        isConfirmed: true,
        joined: true,
        requiresApproval: true,
        isPaid: true,
      }),
    ).toBe(true);
  });

  it("returns true on a free, no-approval game when joined locally", () => {
    expect(
      shouldTriggerLeaveBranch({
        isConfirmed: false,
        joined: true,
        requiresApproval: false,
        isPaid: false,
      }),
    ).toBe(true);
  });

  // Regression guard: after leaving an approval-required game, a stale
  // `joined=true` (from a race with realtime auto-join) must not re-route
  // a "Request to join" tap into the leave branch.
  it("returns false when joined is stale on an approval-required game", () => {
    expect(
      shouldTriggerLeaveBranch({
        isConfirmed: false,
        joined: true,
        requiresApproval: true,
        isPaid: false,
      }),
    ).toBe(false);
  });

  it("returns false when joined is stale on a paid game", () => {
    expect(
      shouldTriggerLeaveBranch({
        isConfirmed: false,
        joined: true,
        requiresApproval: false,
        isPaid: true,
      }),
    ).toBe(false);
  });

  it("returns false when nothing is set", () => {
    expect(
      shouldTriggerLeaveBranch({
        isConfirmed: false,
        joined: false,
        requiresApproval: false,
        isPaid: false,
      }),
    ).toBe(false);
  });

  it("returns false when only approval is required and viewer is not joined", () => {
    expect(
      shouldTriggerLeaveBranch({
        isConfirmed: false,
        joined: false,
        requiresApproval: true,
        isPaid: true,
      }),
    ).toBe(false);
  });
});

describe("a confirmed Leave game on the game page", () => {
  const src = readFileSync("src/routes/games.$gameId.index.tsx", "utf8");
  const between = (from: string, to: string) => {
    const i = src.indexOf(from);
    const j = src.indexOf(to, i + from.length);
    expect(i, `${from} not found`).toBeGreaterThanOrEqual(0);
    expect(j, `${to} not found after ${from}`).toBeGreaterThan(i);
    return src.slice(i, j);
  };

  it("runs the leave itself, not the join path (which re-derives a leave from the approval rule)", () => {
    // The dialog's action ("Leave game" / "Leave anyway") calls runLeave, never handleJoin.
    const dialogAction = between("const action = confirmAction;", "</AlertDialogAction>");
    expect(dialogAction).toMatch(/if \(action === "leave"\) void runLeave\(\);/);
    expect(dialogAction).not.toMatch(/handleJoin\(/);
    // runLeave runs leaveThisGame and nothing of the join path.
    const runLeave = between("const runLeave = async () => {", "\n  };");
    expect(runLeave).toMatch(/await leaveThisGame\(\);/);
    expect(runLeave).not.toMatch(/executeJoinAction|handleJoin|decideRiskAck|joinTapStep/);
  });

  it("asks no join question before leaving: no risk acknowledgment, preflight, expired-invite or approval check", () => {
    const leave = between("const leaveThisGame = async () => {", "const executeJoinAction = async");
    expect(leave).not.toMatch(
      /decideRiskAck|joinTapStep|joinPreflightRefusal|INVITE_EXPIRED_MESSAGE|createJoinRequest|requiresApproval/,
    );
  });

  it("is still what the join path runs when it decides on a leave", () => {
    const join = between(
      "const executeJoinAction = async",
      "// Pending → cancel request / withdraw submission",
    );
    expect(join).toMatch(
      /if \(shouldTriggerLeaveBranch\(\{ isConfirmed, joined, requiresApproval, isPaid \}\)\) \{\s*await leaveThisGame\(\);\s*return;/,
    );
  });
});
