import { describe, expect, it, vi } from "vitest";
import {
  JOIN_DIALOG_TITLE,
  JOIN_GAME_TITLE,
  TICK_THE_BOX,
  canConfirmJoin,
  isFreeInstantJoin,
  joinActionLabel,
  joinOutcome,
  joinTapRoute,
  recordAckThenJoin,
  type JoinOutcome,
} from "./join-dialog";
import { joinTapStep, type JoinPreflightInput } from "./join-preflight";

describe("joinOutcome", () => {
  const instant = { asksParent: false, asksHost: false, isPaid: false };

  it("is a join only when the player gets the place at once", () => {
    expect(joinOutcome(instant)).toBe("join");
    expect(joinOutcome({ ...instant, isPaid: true })).toBe("pay");
    expect(joinOutcome({ ...instant, asksHost: true })).toBe("request");
    expect(joinOutcome({ ...instant, asksParent: true })).toBe("parent");
  });

  it("names the first yes the player needs: the parent, then the host, then the fee", () => {
    expect(joinOutcome({ asksParent: true, asksHost: true, isPaid: true })).toBe("parent");
    expect(joinOutcome({ asksParent: false, asksHost: true, isPaid: true })).toBe("request");
  });

  it("agrees with isFreeInstantJoin, which picks the dialog", () => {
    for (const asksParent of [true, false]) {
      for (const asksHost of [true, false]) {
        for (const isPaid of [true, false]) {
          const input = { asksParent, asksHost, isPaid };
          expect(joinOutcome(input) === "join").toBe(isFreeInstantJoin(input));
        }
      }
    }
  });
});

describe("join dialog copy", () => {
  const outcomes: JoinOutcome[] = ["join", "request", "parent", "pay"];

  it("names the button after what the tap does", () => {
    expect(outcomes.map((o) => joinActionLabel(o, true))).toEqual([
      "Agree & join",
      "Agree & request spot",
      "Agree & ask parent",
      "Agree & continue",
    ]);
    expect(outcomes.map((o) => joinActionLabel(o, false))).toEqual([
      "Join game",
      "Request spot",
      "Ask parent",
      "Continue",
    ]);
  });

  it("asks for the tick in the same words", () => {
    expect(outcomes.map((o) => TICK_THE_BOX[o])).toEqual([
      "Tick the box to join",
      "Tick the box to request a spot",
      "Tick the box to ask your parent",
      "Tick the box to continue",
    ]);
  });

  it("says game, not run, and promises a place only to someone who gets one", () => {
    expect(JOIN_GAME_TITLE).toBe("Join this game?");
    expect(JOIN_DIALOG_TITLE.join).toBe(JOIN_GAME_TITLE);
    for (const o of outcomes) {
      const words = `${JOIN_DIALOG_TITLE[o]} ${joinActionLabel(o, true)} ${joinActionLabel(o, false)} ${TICK_THE_BOX[o]}`;
      expect(words).not.toMatch(/\brun\b/i);
    }
    for (const o of ["request", "parent"] as const) {
      const words = `${JOIN_DIALOG_TITLE[o]} ${joinActionLabel(o, true)} ${joinActionLabel(o, false)} ${TICK_THE_BOX[o]}`;
      expect(words).not.toMatch(/\bjoin\b/i);
    }
  });
});

describe("canConfirmJoin", () => {
  it("does not go through until the acknowledgment is ticked", () => {
    expect(canConfirmJoin({ needsAck: true, checked: false, submitting: false })).toBe(false);
    expect(canConfirmJoin({ needsAck: true, checked: true, submitting: false })).toBe(true);
  });

  it("needs no tick when the current version is already on file", () => {
    expect(canConfirmJoin({ needsAck: false, checked: false, submitting: false })).toBe(true);
  });

  it("does not go through while submitting, ticked or not", () => {
    expect(canConfirmJoin({ needsAck: true, checked: true, submitting: true })).toBe(false);
    expect(canConfirmJoin({ needsAck: false, checked: false, submitting: true })).toBe(false);
  });
});

describe("isFreeInstantJoin", () => {
  it("is only a join with no parent, no host approval and no fee", () => {
    expect(isFreeInstantJoin({ asksParent: false, asksHost: false, isPaid: false })).toBe(true);
    expect(isFreeInstantJoin({ asksParent: true, asksHost: false, isPaid: false })).toBe(false);
    expect(isFreeInstantJoin({ asksParent: false, asksHost: true, isPaid: false })).toBe(false);
    expect(isFreeInstantJoin({ asksParent: false, asksHost: false, isPaid: true })).toBe(false);
  });
});

describe("joinTapRoute", () => {
  const open: JoinPreflightInput = {
    inviteExpired: false,
    locked: false,
    lockedReason: "Signup closed",
    spotsLeft: 3,
    asksParent: false,
    goesToPayment: false,
    asksHost: false,
    requestHostId: "host-1",
    isInvite: false,
    inviteFrom: null,
  };
  const free = { freeInstantJoin: true, confirm: true };

  it("free game, acknowledgment due: one dialog with the acknowledgment", () => {
    const step = joinTapStep({ ...open, needsRiskAck: true });
    expect(joinTapRoute(step, free)).toEqual({ route: "join-dialog", needsAck: true });
    // "Join as {position}" (no confirm) gets the same merged dialog.
    expect(joinTapRoute(step, { freeInstantJoin: true, confirm: false })).toEqual({
      route: "join-dialog",
      needsAck: true,
    });
  });

  it("free game, current version on file: the dialog without the checkbox", () => {
    const step = joinTapStep({ ...open, needsRiskAck: false });
    expect(joinTapRoute(step, free)).toEqual({ route: "join-dialog", needsAck: false });
    // "Join as {position}" still joins straight away, as before.
    expect(joinTapRoute(step, { freeInstantJoin: true, confirm: false })).toEqual({
      route: "join",
    });
  });

  it("requests, parent asks and paid joins keep the standalone Before you join", () => {
    const step = joinTapStep({ ...open, asksHost: true, needsRiskAck: true });
    expect(joinTapRoute(step, { freeInstantJoin: false, confirm: false })).toEqual({
      route: "risk-dialog",
    });
    expect(joinTapRoute(step, { freeInstantJoin: false, confirm: true })).toEqual({
      route: "risk-dialog",
    });
    const noAck = joinTapStep({ ...open, asksHost: true, needsRiskAck: false });
    expect(joinTapRoute(noAck, { freeInstantJoin: false, confirm: false })).toEqual({
      route: "join",
    });
  });

  it("a refusal wins over any dialog, so nothing is acknowledged for a refused join", () => {
    for (const input of [
      { ...open, spotsLeft: 0 },
      { ...open, locked: true },
      { ...open, inviteExpired: true },
    ]) {
      const step = joinTapStep({ ...input, needsRiskAck: true });
      expect(joinTapRoute(step, free).route).toBe("refuse");
    }
  });

  it("never skips a due acknowledgment", () => {
    const step = joinTapStep({ ...open, needsRiskAck: true });
    for (const freeInstantJoin of [true, false]) {
      for (const confirm of [true, false]) {
        const r = joinTapRoute(step, { freeInstantJoin, confirm });
        expect(r.route === "risk-dialog" || (r.route === "join-dialog" && r.needsAck)).toBe(true);
      }
    }
  });
});

describe("recordAckThenJoin (free game, acknowledgment due)", () => {
  it("records the acknowledgment first and joins only after the write has succeeded", async () => {
    const order: string[] = [];
    let release!: () => void;
    const recordAck = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          order.push("ack:start");
          release = () => {
            order.push("ack:done");
            resolve();
          };
        }),
    );
    const join = vi.fn(async () => {
      order.push("join");
    });
    const pending = recordAckThenJoin({ recordAck, join });
    await Promise.resolve();
    expect(join).not.toHaveBeenCalled();
    release();
    await expect(pending).resolves.toEqual({ ok: true });
    expect(order).toEqual(["ack:start", "ack:done", "join"]);
  });

  it("a failed acknowledgment write joins nothing and reports the ack stage", async () => {
    const error = new Error("500");
    const join = vi.fn(async () => {});
    const result = await recordAckThenJoin({ recordAck: () => Promise.reject(error), join });
    expect(result).toEqual({ ok: false, stage: "ack", error });
    expect(join).not.toHaveBeenCalled();
  });

  it("a failed join after the acknowledgment reports the join stage", async () => {
    const error = new Error("full");
    const result = await recordAckThenJoin({
      recordAck: async () => {},
      join: () => Promise.reject(error),
    });
    expect(result).toEqual({ ok: false, stage: "join", error });
  });
});
