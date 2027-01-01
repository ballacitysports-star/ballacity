import { describe, expect, it } from "vitest";
import {
  SPOT_LABEL,
  hasPlace,
  joiningInPolicy,
  joiningWords,
  leaveIsLate,
  leaveWords,
  placeInFull,
  playingWords,
  priceWords,
  summaryView,
  viewerSpot,
} from "./game-summary";
import { gamePolicyLines, gamePolicyTeaser, normalizeGamePolicy } from "./game-policy";
import { resolveGameStatus, type GameStatusInput } from "./game-status";
import { viewerJoinFlags } from "./host-removal";

describe("viewerSpot", () => {
  const nobody = {
    isHost: false,
    waitingOnParent: false,
    isPaid: false,
    joined: false,
    isConfirmed: false,
    isPending: false,
    onRoster: null,
  };

  it("a free game the viewer joined: in, from the moment they join", () => {
    expect(viewerSpot({ ...nobody, joined: true })).toBe("in");
    expect(viewerSpot({ ...nobody, joined: true, onRoster: false })).toBe("in");
    expect(viewerSpot(nobody)).toBeNull();
  });

  it("a free game the host approved them for: in only with a roster row", () => {
    const approved = { ...nobody, isConfirmed: true };
    expect(viewerSpot({ ...approved, joined: true })).toBe("in");
    expect(viewerSpot({ ...approved, onRoster: true })).toBe("in");
    // The join that follows an approval can be refused (the game filled up).
    expect(viewerSpot({ ...approved, onRoster: false })).toBe("approved_off_roster");
    expect(viewerSpot(approved)).toBe("approved");
  });

  it("a paid game: in only when the answer that saw the payment found their row", () => {
    const paid = { ...nobody, isPaid: true, isConfirmed: true };
    expect(viewerSpot({ ...paid, onRoster: true })).toBe("in");
    expect(viewerSpot({ ...paid, onRoster: false })).toBe("paid_off_roster");
    expect(viewerSpot(paid)).toBe("paid");
    // The page's own copy of the roster is no evidence here: it can be older than the payment's answer.
    expect(viewerSpot({ ...paid, joined: true, onRoster: false })).toBe("paid_off_roster");
    expect(viewerSpot({ ...paid, joined: true })).toBe("paid");
  });

  it("on the roster of a paid game without a verified payment: no spot yet, the button asks for the fee", () => {
    expect(viewerSpot({ ...nobody, isPaid: true, joined: true, onRoster: true })).toBeNull();
    expect(
      viewerSpot({ ...nobody, isPaid: true, joined: true, isPending: true, onRoster: true }),
    ).toBeNull();
  });

  it("a request still open beside a free roster row: the button reads pending, so nothing is claimed", () => {
    expect(viewerSpot({ ...nobody, joined: true, isPending: true })).toBeNull();
  });

  it("while a parent has to answer, and for the host: never", () => {
    const placed = { ...nobody, joined: true, isConfirmed: true, onRoster: true };
    expect(viewerSpot(placed)).toBe("in");
    expect(viewerSpot({ ...placed, waitingOnParent: true })).toBeNull();
    expect(viewerSpot({ ...placed, isHost: true })).toBeNull();
  });

  it("follows the page's own flags for a child whose host said yes and whose parent has not", () => {
    const flags = viewerJoinFlags({
      requiresApproval: true,
      removed: false,
      isPaid: false,
      requestStatus: "approved",
      guardianOnly: false,
      latestPaymentStatus: undefined,
      waitingOnParent: true,
    });
    expect(viewerSpot({ ...nobody, ...flags, waitingOnParent: true })).toBeNull();
    // Even with a row already there: the page's banner says they are not in until the parent answers.
    expect(viewerSpot({ ...nobody, ...flags, joined: true, waitingOnParent: true })).toBeNull();
  });

  it("a removed player has no spot, whatever they paid", () => {
    const flags = viewerJoinFlags({
      requiresApproval: false,
      removed: true,
      isPaid: true,
      requestStatus: null,
      guardianOnly: false,
      latestPaymentStatus: "verified",
      waitingOnParent: false,
    });
    expect(viewerSpot({ ...nobody, ...flags, isPaid: true, onRoster: false })).toBeNull();
  });

  it("only a roster row reads as being in", () => {
    for (const [spot, label] of Object.entries(SPOT_LABEL)) {
      expect(/you're in/i.test(label), spot).toBe(spot === "in");
      if (spot.endsWith("off_roster")) expect(label).toContain("Not on the roster");
    }
  });
});

describe("summaryView", () => {
  const NOW = Date.parse("2027-01-10T12:00:00Z");
  const inHours = (h: number) => new Date(NOW + h * 3_600_000).toISOString();
  const status = (over: Partial<GameStatusInput> = {}) =>
    resolveGameStatus({ date: inHours(26), duration: "90 min", ...over }, { now: NOW });
  const open = status();
  const closed = status({ joinsClosed: true });
  const playing = status({ date: inHours(-0.5) });
  const ended = status({ date: inHours(-5) });
  const cancelled = status({ status: "cancelled" });
  const visitor = { spot: null, isParentMode: false, underWay: false, closedToNewcomers: false };
  const locked = { ...visitor, closedToNewcomers: true };
  const inIt = { ...visitor, spot: "in" as const, underWay: true };

  it("an open game: how to get a spot, and how many are left", () => {
    expect(summaryView({ ...visitor, status: open })).toEqual({
      state: null,
      spot: null,
      joining: true,
      spots: true,
    });
  });

  it("starting soon and a full roster need no word of their own: the time and the count say it", () => {
    expect(summaryView({ ...visitor, status: status({ date: inHours(0.5) }) }).state).toBeNull();
    // A full roster is closed to a newcomer, whose way in no longer matters.
    expect(summaryView({ ...locked, status: open })).toMatchObject({ state: null, joining: false });
  });

  it("a closed signup is named to a newcomer, with no way in and no spots", () => {
    expect(summaryView({ ...locked, status: closed })).toEqual({
      state: closed,
      spot: null,
      joining: false,
      spots: false,
    });
  });

  it("and not to a player it is not closed to: approved, asking or paying", () => {
    const view = summaryView({ ...locked, underWay: true, status: closed });
    expect(view.state).toBeNull();
    expect(view.joining).toBe(true);
  });

  it("a player with a spot reads that, and no longer how to get one", () => {
    expect(summaryView({ ...inIt, status: open })).toEqual({
      state: null,
      spot: "in",
      joining: false,
      spots: true,
    });
    expect(summaryView({ ...inIt, status: closed })).toMatchObject({ state: null, spot: "in" });
  });

  it("in parent mode a spot of the parent's own is not named, nor how to get the one they have", () => {
    expect(summaryView({ ...inIt, isParentMode: true, status: open })).toEqual({
      state: null,
      spot: null,
      joining: false,
      spots: true,
    });
    // Without one, the page still says how the game is joined.
    expect(summaryView({ ...visitor, isParentMode: true, status: open }).joining).toBe(true);
  });

  it("a game under way is named beside the player's spot, and nobody is told how to join", () => {
    expect(summaryView({ ...inIt, status: playing })).toMatchObject({ state: playing, spot: "in" });
    for (const v of [visitor, { ...visitor, underWay: true }]) {
      expect(summaryView({ ...v, status: playing })).toMatchObject({
        state: playing,
        joining: false,
        spots: false,
      });
    }
  });

  it("a game that is cancelled or over names only that, whoever is looking", () => {
    for (const over of [ended, cancelled]) {
      for (const v of [visitor, locked, inIt, { ...visitor, underWay: true }]) {
        expect(summaryView({ ...v, status: over })).toEqual({
          state: over,
          spot: null,
          joining: false,
          spots: false,
        });
      }
    }
  });
});

describe("joiningWords", () => {
  const open = {
    isHost: false,
    isPaid: false,
    policyPending: false,
    requiresApproval: false,
    isApproved: false,
    removed: false,
    parentAnswers: false,
    paymentSent: false,
  };

  it.each([
    ["free, open", {}, "Joins instantly"],
    ["free, approval", { requiresApproval: true }, "Host approves first"],
    ["free, approved", { requiresApproval: true, isApproved: true }, "Joins instantly"],
    ["paid, open", { isPaid: true }, "Pay to get your spot"],
    ["paid, approval", { isPaid: true, requiresApproval: true }, "Host approves, then you pay"],
    [
      "paid, approved",
      { isPaid: true, requiresApproval: true, isApproved: true },
      "Pay to get your spot",
    ],
    [
      "paid, open, the payment is with the host",
      { isPaid: true, paymentSent: true },
      "You get your spot when the host confirms your payment",
    ],
    [
      "paid, approved, the payment is with the host",
      { isPaid: true, requiresApproval: true, isApproved: true, paymentSent: true },
      "You get your spot when the host confirms your payment",
    ],
    [
      "paid, approval turned on after the payment was sent",
      { isPaid: true, requiresApproval: true, paymentSent: true },
      "Host approves first",
    ],
    [
      "child, paid, the payment is with the host",
      { parentAnswers: true, isPaid: true, paymentSent: true },
      "Your parent approves first",
    ],
    [
      "removed, with a payment still with the host",
      { removed: true, requiresApproval: true, isPaid: true, paymentSent: true },
      "The host has to let you back in",
    ],
    ["child, free, open", { parentAnswers: true }, "Your parent approves first"],
    [
      "child, free, approval",
      { parentAnswers: true, requiresApproval: true },
      "The host and your parent approve first",
    ],
    [
      "child, host said yes",
      { parentAnswers: true, requiresApproval: true, isApproved: true },
      "Your parent approves first",
    ],
    [
      "child, paid, open",
      { parentAnswers: true, isPaid: true },
      "Your parent approves, then you pay",
    ],
    [
      "child, paid, approval",
      { parentAnswers: true, isPaid: true, requiresApproval: true },
      "The host and your parent approve, then you pay",
    ],
    [
      "removed, on an open game too",
      { removed: true, requiresApproval: true },
      "The host has to let you back in",
    ],
    [
      "removed, paid",
      { removed: true, requiresApproval: true, isPaid: true },
      "The host has to let you back in",
    ],
    [
      "not known yet",
      { policyPending: true, requiresApproval: true },
      "Checking how joining works…",
    ],
    ["host, open", { isHost: true }, "Players join instantly"],
    ["host, approval", { isHost: true, requiresApproval: true }, "You approve each player"],
    [
      "host, paid, approval",
      { isHost: true, requiresApproval: true, isPaid: true },
      "You approve each player",
    ],
    [
      "host, paid, open",
      { isHost: true, isPaid: true },
      "Players get a spot when you confirm their payment",
    ],
  ])("%s", (_name, over, words) => {
    expect(joiningWords({ ...open, ...over })).toBe(words);
  });

  it("promises an instant spot only on a free game with nobody left to answer", () => {
    const flags = [true, false];
    for (const isPaid of flags)
      for (const requiresApproval of flags)
        for (const isApproved of flags)
          for (const removed of flags)
            for (const parentAnswers of flags)
              for (const policyPending of flags) {
                const v = {
                  isPaid,
                  requiresApproval,
                  isApproved,
                  removed,
                  parentAnswers,
                  paymentSent: isPaid,
                };
                const instant =
                  !isPaid &&
                  !(requiresApproval && !isApproved) &&
                  !removed &&
                  !parentAnswers &&
                  !policyPending;
                expect(
                  /instantly/.test(joiningWords({ ...open, ...v, policyPending })),
                  JSON.stringify({ ...v, policyPending }),
                ).toBe(instant);
              }
  });
});

describe("leaveWords", () => {
  it("speaks of a spot to give up only to a player who has one", () => {
    expect(leaveWords("in", true)).toEqual({
      gives: "Your spot will open up for someone else. You can rejoin if there's still space.",
      stay: "Keep my spot",
    });
    for (const spot of ["approved_off_roster", "paid_off_roster"] as const) {
      for (const approved of [true, false]) {
        const words = leaveWords(spot, approved);
        expect(words.gives, spot).toMatch(/^You're not on the roster\./);
        expect(Object.values(words).join(" "), spot).not.toMatch(/your spot|my spot/i);
      }
    }
  });

  // settle_on_player_leave runs for a place on the roster or an approved request, and this player has no place.
  it("tells a player who has paid for no place that leaving settles the payment only if it does", () => {
    expect(leaveWords("paid_off_roster", true).gives).toBe(
      "You're not on the roster. Leaving gives up your approval, and the host's refund policy then applies to your payment.",
    );
    const { gives } = leaveWords("paid_off_roster", false);
    expect(gives).toBe("You're not on the roster. Message the host about your payment.");
    expect(gives).not.toMatch(/will hear|refund/i);
  });
});

describe("leaveIsLate", () => {
  // As track_late_game_cancel records it.
  it("warns of a late cancellation exactly when there is something to cancel late", () => {
    const late = { late: true, approved: true, over: false };
    for (const spot of ["in", "approved", "approved_off_roster", "paid"] as const) {
      expect(leaveIsLate({ ...late, spot, approved: false }), spot).toBe(true);
      expect(leaveIsLate({ ...late, spot, late: false }), spot).toBe(false);
    }
    expect(leaveIsLate({ ...late, spot: "paid_off_roster" })).toBe(true);
    expect(leaveIsLate({ ...late, spot: "paid_off_roster", approved: false })).toBe(false);
    expect(leaveIsLate({ ...late, spot: "paid_off_roster", late: false })).toBe(false);
  });

  it("does not blame a player for leaving a game that is off", () => {
    for (const spot of ["in", "approved_off_roster", "paid_off_roster"] as const)
      expect(leaveIsLate({ late: true, approved: true, over: true, spot }), spot).toBe(false);
  });
});

describe("joiningInPolicy", () => {
  const open = {
    isHost: false,
    isPaid: false,
    policyPending: false,
    requiresApproval: false,
    isApproved: false,
    removed: false,
    parentAnswers: false,
    paymentSent: false,
  };
  const card = (own: Partial<typeof open> | null, asksHost: boolean) => {
    const words = joiningInPolicy(own && { ...open, ...own }, asksHost);
    const policy = normalizeGamePolicy({
      entryFee: own?.isPaid ? 12 : 0,
      requiresApproval: asksHost,
    });
    return {
      short: gamePolicyTeaser(policy, words?.short).split(" · ").slice(0, -1).join(" · "),
      line: gamePolicyLines(policy, null, words?.line).find((l) => l.id === "approval")!,
    };
  };

  it("leaves the card its own words where the game's rule is this viewer's way in", () => {
    expect(joiningInPolicy(open, false)).toBeNull();
    expect(joiningInPolicy({ ...open, requiresApproval: true }, true)).toBeNull();
    expect(joiningInPolicy({ ...open, requiresApproval: true, isPaid: true }, true)).toBeNull();
    expect(card({}, false)).toMatchObject({
      short: "Free · Instant join",
      line: { value: "Spots are first come, first served — no approval needed." },
    });
  });

  it.each([
    ["a child", { parentAnswers: true }, false, "Your parent approves first"],
    [
      "a child, where the host approves too",
      { parentAnswers: true, requiresApproval: true },
      true,
      "The host and your parent approve first",
    ],
    ["a player outside the age range", { requiresApproval: true }, false, "Host approves first"],
    [
      "a player the host removed",
      { removed: true, requiresApproval: true },
      false,
      "The host has to let you back in",
    ],
    ["everyone, on a paid game", { isPaid: true }, false, "Pay to get your spot"],
    [
      "an approved player who has still to pay",
      { isPaid: true, requiresApproval: true, isApproved: true },
      true,
      "Pay to get your spot",
    ],
  ])("tells %s the block's way in", (_who, own, asksHost, words) => {
    const { short, line } = card(own, asksHost);
    expect(joiningWords({ ...open, ...own })).toBe(words);
    expect(short).toBe(`${"isPaid" in own ? "$12 entry" : "Free"} · ${words}`);
    expect(line.value).toBe(
      asksHost ? `${words}.` : `${words}. Spots are first come, first served.`,
    );
    // It is one of the lines that are never folded away.
    expect(line.critical).toBe(true);
  });

  it("does not guess while the host's setting is being read", () => {
    const { short, line } = card({ policyPending: true, requiresApproval: true }, true);
    expect(short).toBe("Free · Checking how joining works…");
    expect(line.value).toBe("Checking how joining works…");
  });

  it("offers no way in to a viewer who is in or cannot join, and still states the rule", () => {
    expect(card(null, false)).toMatchObject({
      short: "Free",
      line: { value: "Spots are first come, first served." },
    });
    expect(card(null, true)).toMatchObject({
      short: "Free",
      line: { value: "The host approves each request before a spot is confirmed." },
    });
  });

  it("never says instant or no approval to a viewer whom the block tells otherwise", () => {
    const flags = [true, false];
    for (const isPaid of flags)
      for (const requiresApproval of flags)
        for (const isApproved of flags)
          for (const removed of flags)
            for (const parentAnswers of flags)
              for (const policyPending of flags)
                for (const asksHost of flags) {
                  const own = {
                    ...open,
                    ...{ isPaid, requiresApproval, isApproved, removed, parentAnswers },
                    policyPending,
                  };
                  const { short, line } = card(own, asksHost);
                  if (/instantly/.test(joiningWords(own))) continue;
                  expect(
                    `${short} ${line.value}`,
                    JSON.stringify({ ...own, asksHost }),
                  ).not.toMatch(/instant|no approval/i);
                }
  });
});

describe("priceWords", () => {
  it("says who a fee goes to while it is still to pay", () => {
    expect(priceWords(0, { toPay: true })).toBe("Free");
    expect(priceWords(NaN, { toPay: true })).toBe("Free");
    expect(priceWords(12, { toPay: true })).toBe("$12 to the host");
    expect(priceWords(7.5, { toPay: true })).toBe("$7.50 to the host");
    expect(priceWords(12, { toPay: false })).toBe("$12 per player");
  });
});

describe("playingWords", () => {
  const count = { joined: 4, maxPlayers: 10, spotsLeft: 6, showSpots: true };
  it("counts players and the spots left", () => {
    expect(playingWords(count)).toBe("4 of 10 playing · 6 spots left");
    expect(playingWords({ ...count, joined: 9, spotsLeft: 1 })).toBe(
      "9 of 10 playing · 1 spot left",
    );
    expect(playingWords({ ...count, joined: 10, spotsLeft: 0 })).toBe("10 of 10 playing · Full");
  });
  it("leaves the spots out when nobody can take one", () => {
    expect(playingWords({ ...count, showSpots: false })).toBe("4 of 10 playing");
  });
  it("claims nobody is playing a game that was called off, or is over", () => {
    expect(playingWords({ ...count, over: true })).toBe("4 of 10 on the roster");
  });
});

describe("hasPlace", () => {
  it("a stored placeholder is no place", () => {
    for (const none of ["TBD", "tba", " TBD ", "N/A", "", "  ", null, undefined])
      expect(hasPlace(none)).toBe(false);
    expect(hasPlace("Tompkins Square Courts")).toBe(true);
    expect(hasPlace("TBD Gym")).toBe(true);
  });

  it("shows the place in full, its neighborhood once", () => {
    const place = "Tompkins Square Courts, 500 E 9th St";
    expect(placeInFull({ location: place, neighborhood: "East Village" })).toBe(
      `${place}, East Village`,
    );
    expect(placeInFull({ location: ` ${place} `, neighborhood: "" })).toBe(place);
    expect(
      placeInFull({ location: "Pier 2, Brooklyn Heights", neighborhood: "brooklyn heights" }),
    ).toBe("Pier 2, Brooklyn Heights");
    expect(placeInFull({ location: "TBD", neighborhood: "East Village" })).toBe("East Village");
    expect(placeInFull({ location: "TBD", neighborhood: " " })).toBeNull();
    expect(placeInFull({})).toBeNull();
  });
});
