import { describe, expect, it } from "vitest";
import {
  computePlayerFlowStatus,
  FLOW_META,
  flowChangeConcernsGame,
  flowMeta,
  isGameId,
  verifiedBannerCopy,
  verifiedStatusLine,
  type PlayerFlowStatus,
} from "./game-flow-status";

describe("isGameId", () => {
  it("accepts the ids games are actually stored with", () => {
    expect(isGameId("host-mvli8nwx-l71w")).toBe(true);
    expect(isGameId("host-muoo8rqa-qskp")).toBe(true);
    expect(isGameId("6f1c2d3e-0000-4000-8000-123456789abc")).toBe(true);
  });

  it("refuses ids that name no stored game", () => {
    for (const id of [
      "",
      "g1",
      "sample-1",
      "host-",
      "host-a",
      "host-a-b-c",
      "../x",
      undefined,
      null,
    ]) {
      expect(isGameId(id as string | null | undefined)).toBe(false);
    }
  });
});

describe("computePlayerFlowStatus on a paid game that needs approval", () => {
  const settings = { entry_fee: 10, requires_approval: true } as never;
  const pending = { status: "pending" } as never;

  it("reports a waiting request as requested, so it can be cancelled", () => {
    expect(
      computePlayerFlowStatus({ joinRequest: pending, submissions: [], settings, isJoined: false }),
    ).toBe("requested");
  });

  it("still reports it as requested when the player cannot read the payment settings yet", () => {
    expect(
      computePlayerFlowStatus({
        joinRequest: pending,
        submissions: [],
        settings: null,
        isJoined: false,
      }),
    ).toBe("requested");
  });
});

// A guarded minor's request to their parent on an open game: the host never answers it, so it stays "pending" (or
// becomes "rejected" on the parent's no) while the child pays and joins. Task #71 review.
describe("computePlayerFlowStatus on an open game with a request to the parent", () => {
  const paidOpen = { entry_fee: 10, requires_approval: false } as never;
  const freeOpen = { entry_fee: 0, requires_approval: false } as never;
  const pending = { status: "pending", guardian_approved_at: "2026-11-11T00:00:00Z" } as never;
  const waiting = { status: "pending", guardian_approved_at: null } as never;
  const declined = { status: "rejected", reviewer_notes: "Declined by guardian" } as never;
  const flow = (
    joinRequest: unknown,
    submissions: { status: string }[],
    settings: unknown,
    isJoined = false,
  ) =>
    computePlayerFlowStatus({
      joinRequest: joinRequest as never,
      submissions: submissions as never,
      settings: settings as never,
      isJoined,
    });

  it("is still a request (cancel takes it back) before any payment or place", () => {
    expect(flow(waiting, [], paidOpen)).toBe("requested");
    expect(flow(pending, [], paidOpen)).toBe("requested");
    expect(flow(pending, [], freeOpen)).toBe("requested");
    expect(flow(declined, [], paidOpen)).toBe("rejected");
  });

  it("follows the payment once one is sent, so the way out withdraws it", () => {
    expect(flow(pending, [{ status: "pending" }], paidOpen)).toBe("payment_submitted");
    expect(flow(pending, [{ status: "verified" }], paidOpen, true)).toBe("payment_verified");
    expect(flow(declined, [{ status: "pending" }], paidOpen)).toBe("payment_submitted");
  });

  it("follows the roster once the child is in", () => {
    expect(flow(pending, [], freeOpen, true)).toBe("confirmed");
  });

  it("a turned-down payment does not hide the request", () => {
    expect(flow(pending, [{ status: "rejected" }], paidOpen)).toBe("requested");
  });

  it("leaves games with a host queue, or with no settings, as they were", () => {
    const paidQueue = { entry_fee: 10, requires_approval: true } as never;
    expect(flow(pending, [{ status: "pending" }], paidQueue)).toBe("requested");
    expect(flow(pending, [{ status: "pending" }], null, true)).toBe("requested");
    expect(flow(declined, [{ status: "pending" }], paidQueue)).toBe("rejected");
  });
});

describe("flowChangeConcernsGame", () => {
  const GAME = "host-mvli8nwx-l71w";
  const known = new Set(["req-1", "sub-1", "part-1"]);

  it("follows an insert or update by its game", () => {
    expect(
      flowChangeConcernsGame({ eventType: "INSERT", new: { id: "x", game_id: GAME } }, GAME, known),
    ).toBe(true);
    expect(
      flowChangeConcernsGame(
        { eventType: "UPDATE", new: { id: "x", game_id: "other" } },
        GAME,
        known,
      ),
    ).toBe(false);
  });

  it("recognises a DELETE of one of the viewer's rows by id alone", () => {
    // What realtime delivers for a DELETE under row-level security: `new` is {}
    // and `old` has only the primary key. Reading `new ?? old` saw {} and
    // never reloaded, so a leave left "You're in! Payment confirmed" up.
    expect(
      flowChangeConcernsGame({ eventType: "DELETE", new: {}, old: { id: "sub-1" } }, GAME, known),
    ).toBe(true);
    expect(
      flowChangeConcernsGame({ eventType: "DELETE", new: {}, old: { id: "part-1" } }, GAME, known),
    ).toBe(true);
  });

  it("ignores a DELETE of a row it does not know", () => {
    expect(
      flowChangeConcernsGame(
        { eventType: "DELETE", new: {}, old: { id: "someone-else" } },
        GAME,
        known,
      ),
    ).toBe(false);
  });

  it("uses the deleted row's game when the event carries it", () => {
    expect(
      flowChangeConcernsGame(
        { eventType: "DELETE", new: {}, old: { id: "zzz", game_id: GAME } },
        GAME,
        known,
      ),
    ).toBe(true);
  });
});

// The server can verify a payment and still not place the player (game full, ended or closed, a host's block, a failed
// placement), and a host can remove a paid player without settling the payment. The status stays payment_verified
// either way; only the words say whether the player is on the roster.
describe("a verified payment and the roster place", () => {
  const paidQueue = { entry_fee: 10, requires_approval: true } as never;
  const paidOpen = { entry_fee: 10, requires_approval: false } as never;
  const freeOpen = { entry_fee: 0, requires_approval: false } as never;
  const approved = { status: "approved" } as never;
  const verified = [{ status: "verified" }] as never;
  const statuses = Object.keys(FLOW_META) as PlayerFlowStatus[];

  it("keeps the status payment_verified whether or not the player is on the roster", () => {
    for (const settings of [paidQueue, paidOpen]) {
      for (const isJoined of [true, false]) {
        expect(
          computePlayerFlowStatus({
            joinRequest: settings === paidQueue ? approved : null,
            submissions: verified,
            settings,
            isJoined,
          }),
        ).toBe("payment_verified");
      }
    }
  });

  it("leaves a free open game the player joined as confirmed", () => {
    expect(
      computePlayerFlowStatus({
        joinRequest: null,
        submissions: [],
        settings: freeOpen,
        isJoined: true,
      }),
    ).toBe("confirmed");
  });

  it("flowMeta keeps every other status's FLOW_META entry, whatever the place", () => {
    for (const status of statuses) {
      if (status === "payment_verified") continue;
      for (const onRoster of [true, false, null, undefined]) {
        expect(flowMeta(status, onRoster)).toBe(FLOW_META[status]);
      }
    }
  });

  it("flowMeta says You're In! for a verified payment only when the player is on the roster", () => {
    expect(flowMeta("payment_verified", true)).toBe(FLOW_META.payment_verified);
    expect(FLOW_META.payment_verified.label).toBe("You're In!");
    for (const onRoster of [false, null, undefined]) {
      const meta = flowMeta("payment_verified", onRoster);
      expect(`${meta.label} ${meta.description}`).not.toMatch(/you're in|spot is confirmed/i);
      expect(meta.short).toBe("Paid");
      expect(meta.tone).toBe(FLOW_META.payment_verified.tone);
    }
    expect(flowMeta("payment_verified", false)).toEqual({
      label: "Paid · Not on the roster",
      short: "Paid",
      tone: "success",
      description: "Payment verified. You're not on the roster.",
    });
    // Not known: it claims neither a place nor its absence.
    for (const onRoster of [null, undefined]) {
      const meta = flowMeta("payment_verified", onRoster);
      expect(meta).toEqual({
        label: "Paid",
        short: "Paid",
        tone: "success",
        description: "Payment verified.",
      });
      expect(`${meta.label} ${meta.description}`).not.toMatch(/roster/i);
    }
  });

  it("the not-placed words say where the player stands, not that a place is still coming", () => {
    // Often none comes: the game ended, was cancelled or closed, or the host removed the player.
    const meta = flowMeta("payment_verified", false);
    const banner = verifiedBannerCopy(false);
    for (const text of [
      meta.label,
      meta.description,
      verifiedStatusLine(false),
      banner.title,
      banner.body,
    ]) {
      expect(text).toMatch(/not on the roster|don't have a spot on the roster/i);
      expect(text).not.toMatch(/\byet\b/i);
    }
  });

  it("verifiedStatusLine says You're in only for a player on the roster", () => {
    expect(verifiedStatusLine(true)).toBe("You're in! Payment confirmed");
    expect(verifiedStatusLine(false)).toBe("Payment confirmed · Not on the roster");
    expect(verifiedStatusLine(false)).toMatch(/^Payment confirmed/);
    for (const onRoster of [null, undefined]) {
      expect(verifiedStatusLine(onRoster)).toBe("Payment confirmed");
      expect(verifiedStatusLine(onRoster)).not.toMatch(/you're in|all set|see you|roster/i);
    }
  });

  it("verifiedBannerCopy says You're in and See you at the game only for a player on the roster", () => {
    expect(verifiedBannerCopy(true)).toEqual({
      title: "You're in! Payment confirmed",
      body: "You're all set. See you at the game!",
    });
    const notPlaced = verifiedBannerCopy(false);
    expect(notPlaced.title).toMatch(/^Payment confirmed/);
    expect(notPlaced).toEqual({
      title: "Payment confirmed · Not on the roster",
      body: "You don't have a spot on the roster.",
    });
    expect(`${notPlaced.title} ${notPlaced.body}`).not.toMatch(/you're in|all set|see you/i);
    for (const onRoster of [null, undefined]) {
      const copy = verifiedBannerCopy(onRoster);
      expect(copy.title).toBe("Payment confirmed");
      expect(`${copy.title} ${copy.body}`).not.toMatch(/you're in|all set|see you|roster/i);
    }
  });
});
