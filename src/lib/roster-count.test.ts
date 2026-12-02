import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { hostRosterView } from "./roster-count";

const req = (id: string, player_id: string, status = "approved") => ({ id, player_id, status });
const live = (userId: string) => ({ userId });

describe("hostRosterView", () => {
  it("shows placeholders only while the roster loads and no request names a player", () => {
    const v = hostRosterView({
      liveRoster: [],
      liveParticipantCount: 3,
      cachedJoined: 3,
      requests: [],
      isPaid: false,
    });
    expect(v.fallbackPlaceholderCount).toBe(3);
    expect(v.totalConfirmed).toBe(3);
    expect(v.approvedReqs).toEqual([]);
    expect(v.rosterFromLive).toEqual([]);
  });

  it("counts a player once when their approved request lands before the roster, and once it has loaded", () => {
    const requests = [req("r1", "p1")];
    // The requests have loaded, the roster has not: the request lists the player, so no placeholder stands for them.
    const early = hostRosterView({
      liveRoster: [],
      liveParticipantCount: 1,
      cachedJoined: 1,
      requests,
      isPaid: false,
    });
    expect(early.approvedReqs.map((r) => r.id)).toEqual(["r1"]);
    expect(early.fallbackPlaceholderCount).toBe(0);
    expect(early.totalConfirmed).toBe(1);

    // A second player joined straight in: one placeholder for them, beside the request.
    const two = hostRosterView({
      liveRoster: [],
      liveParticipantCount: 2,
      cachedJoined: 1,
      requests,
      isPaid: false,
    });
    expect(two.fallbackPlaceholderCount).toBe(1);
    expect(two.totalConfirmed).toBe(2);

    const loaded = hostRosterView({
      liveRoster: [live("p1")],
      liveParticipantCount: 1,
      cachedJoined: 1,
      requests,
      isPaid: false,
    });
    expect(loaded.approvedReqs.map((r) => r.id)).toEqual(["r1"]);
    expect(loaded.rosterFromLive).toEqual([]);
    expect(loaded.fallbackPlaceholderCount).toBe(0);
    expect(loaded.totalConfirmed).toBe(1);
  });

  it("lists the loaded roster, and drops the request of a player no longer on it", () => {
    const v = hostRosterView({
      liveRoster: [live("p1"), live("p2")],
      liveParticipantCount: 2,
      cachedJoined: 3,
      requests: [req("r1", "p1"), req("r3", "p3"), req("r4", "p4", "pending")],
      isPaid: false,
    });
    expect(v.approvedReqs.map((r) => r.id)).toEqual(["r1"]);
    expect(v.rosterFromLive.map((p) => p.userId)).toEqual(["p2"]);
    expect(v.fallbackPlaceholderCount).toBe(0);
    expect(v.totalConfirmed).toBe(2);
    expect(v.awaitingPaymentReqs).toEqual([]);
  });

  it("shows nobody once the host removed the only player, whose approved request is still on the page", () => {
    const v = hostRosterView({
      liveRoster: [],
      liveParticipantCount: 0,
      cachedJoined: 1,
      requests: [req("r1", "p1")],
      isPaid: false,
    });
    expect(v.approvedReqs).toEqual([]);
    expect(v.fallbackPlaceholderCount).toBe(0);
    expect(v.totalConfirmed).toBe(0);
  });

  it("uses the cached count for placeholders while the live count is unknown", () => {
    const v = hostRosterView({
      liveRoster: [],
      liveParticipantCount: undefined,
      cachedJoined: 2,
      requests: [],
      isPaid: false,
    });
    expect(v.fallbackPlaceholderCount).toBe(2);
    expect(v.totalConfirmed).toBe(2);
  });

  it("while the live count is unknown, counts the roster as loaded: approved requests wait, placeholders stand in", () => {
    // Pins the behaviour the route had before this module: an unknown live count reads as 0, so the empty roster
    // counts as loaded. A paid player then shows under Awaiting payment next to a placeholder until the roster
    // loads; the heading's count is still right.
    const paid = hostRosterView({
      liveRoster: [],
      liveParticipantCount: undefined,
      cachedJoined: 1,
      requests: [req("r1", "p1")],
      isPaid: true,
    });
    expect(paid.approvedReqs).toEqual([]);
    expect(paid.awaitingPaymentReqs.map((r) => r.id)).toEqual(["r1"]);
    expect(paid.fallbackPlaceholderCount).toBe(1);
    expect(paid.totalConfirmed).toBe(1);
    const free = hostRosterView({
      liveRoster: [],
      liveParticipantCount: undefined,
      cachedJoined: 1,
      requests: [req("r1", "p1")],
      isPaid: false,
    });
    expect(free.approvedReqs).toEqual([]);
    expect(free.awaitingPaymentReqs).toEqual([]);
    expect(free.totalConfirmed).toBe(1);
  });

  it("keeps a paid game's approved but unpaid player out of the count, in Awaiting payment", () => {
    const v = hostRosterView({
      liveRoster: [live("p1")],
      liveParticipantCount: 1,
      cachedJoined: 1,
      requests: [req("r1", "p1"), req("r2", "p2")],
      isPaid: true,
    });
    expect(v.approvedReqs.map((r) => r.id)).toEqual(["r1"]);
    expect(v.awaitingPaymentReqs.map((r) => r.id)).toEqual(["r2"]);
    expect(v.totalConfirmed).toBe(1);
  });

  it("on a paid game before the roster loads, still counts an unpaid approved player until it does (known)", () => {
    // Before the roster loads the page cannot tell a paid approved player from an unpaid one, so both requests are
    // listed and the heading reads 2 for a moment (it read 3 before the placeholders subtracted the requests).
    const v = hostRosterView({
      liveRoster: [],
      liveParticipantCount: 1,
      cachedJoined: 1,
      requests: [req("r1", "p1"), req("r2", "p2")],
      isPaid: true,
    });
    expect(v.awaitingPaymentReqs).toEqual([]);
    expect(v.fallbackPlaceholderCount).toBe(0);
    expect(v.totalConfirmed).toBe(2);
  });
});

describe("wiring", () => {
  it("the game page takes the host roster and its count from hostRosterView", () => {
    const src = readFileSync("src/routes/games.$gameId.index.tsx", "utf8");
    expect(src).toMatch(
      /hostRosterView\(\{[\s\S]*?liveRoster,[\s\S]*?liveParticipantCount,[\s\S]*?cachedJoined: game\.joined,[\s\S]*?requests: hostRequests,[\s\S]*?isPaid,/,
    );
    expect(src).toContain("Roster · {totalConfirmed} / {game.maxPlayers}");
    expect(src).not.toContain("approvedReqs.length + Math.max(");
  });
});
