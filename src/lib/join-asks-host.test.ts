import { describe, expect, it } from "vitest";
import { viewerSpot } from "./game-summary";
import { joinButtonAsksHost } from "./join-asks-host";

type Input = Parameters<typeof joinButtonAsksHost>[0];

/** A signed-in player looking at an open game whose host approves requests: the button reads "Request Spot". */
const ASKING: Input = {
  isParentMode: false,
  isHost: false,
  joined: false,
  isPending: false,
  isConfirmed: false,
  requiresApproval: true,
  isApproved: false,
  parentAsk: false,
  waitingOnParent: false,
  spotsLeft: 3,
  locked: false,
  consentBlocked: false,
  checking: false,
};

describe("joinButtonAsksHost", () => {
  it("is true for a player about to ask the host for a spot", () => {
    expect(joinButtonAsksHost(ASKING)).toBe(true);
    expect(joinButtonAsksHost({ ...ASKING, spotsLeft: 1 })).toBe(true);
  });

  it.each<[string, Partial<Input>]>([
    ["a guardian acting for a child (no button)", { isParentMode: true }],
    ["the host", { isHost: true }],
    ["a player waiting for their parent", { waitingOnParent: true }],
    ["a confirmed player (You're in)", { isConfirmed: true }],
    ["a request already pending (Tap to cancel)", { isPending: true }],
    ["a player on the roster (You're in)", { joined: true }],
    ["an account that needs a parent's approval first", { consentBlocked: true }],
    ["a game closed to new joins", { locked: true }],
    ["a full game (Join Waitlist)", { spotsLeft: 0 }],
    ["a count below zero", { spotsLeft: -1 }],
    ["while the join policy is being read (Checking…)", { checking: true }],
    ["a younger member who asks a parent instead", { parentAsk: true }],
    ["a game anyone can join at once (Join Game)", { requiresApproval: false }],
    ["a player the host already approved (Join Game, or Pay Host)", { isApproved: true }],
  ])("is false for %s", (_what, change) => {
    expect(joinButtonAsksHost({ ...ASKING, ...change })).toBe(false);
  });
});

/**
 * The game page's main button, case by case, as the page writes it (src/routes/games.$gameId.index.tsx; the order is
 * pinned in src/routes/game-page-host-sees-name.test.ts, so a change there fails that test and brings its author
 * here). Every combination of what the page knows is tried against it.
 */
type Page = {
  isParentMode: boolean;
  isHost: boolean;
  joined: boolean;
  isPending: boolean;
  isConfirmed: boolean;
  requiresApproval: boolean;
  isApproved: boolean;
  parentAsk: boolean;
  waitingOnParent: boolean;
  spotsLeft: number;
  gateLocked: boolean;
  /** gameTakesNoPayment(gate.joinState, joined). */
  takesNoPayment: boolean;
  /** unpaidOnGameTakingNoPayment(...). */
  unpaidOnGameTakingNoPayment: boolean;
  /** participationDecision.allowed. */
  allowed: boolean;
  joinPolicyPending: boolean;
  checkingRiskAck: boolean;
  isPaid: boolean;
  /** Everything payHostLinkShown asks besides the approval. */
  payLinkOtherwise: boolean;
};

function buttonLabel(p: Page): string {
  if (p.isParentMode || p.isHost) return "(no button)";
  const lockedForNewJoin =
    (p.gateLocked &&
      !p.joined &&
      !p.isPending &&
      !p.isConfirmed &&
      (!p.isApproved || p.takesNoPayment)) ||
    p.unpaidOnGameTakingNoPayment;
  const alreadyInFlow = p.joined || p.isPending || p.isConfirmed;
  const consentBlocksNewJoin = !alreadyInFlow && !p.allowed;
  const policyPendingForNewJoin =
    p.joinPolicyPending &&
    !lockedForNewJoin &&
    !consentBlocksNewJoin &&
    (p.spotsLeft > 0 || p.joined);
  // The pay link needs the approval cleared (viewerJoinFlags: approvalCleared = !hostDecides || isApproved).
  const approvalCleared = !p.requiresApproval || p.isApproved;
  const paymentAction =
    p.payLinkOtherwise && approvalCleared && !lockedForNewJoin && !consentBlocksNewJoin;
  if (p.waitingOnParent) return "Waiting for your parent";
  if (paymentAction) return "Pay Host (link)";
  // The page's own answer to "am I in?"; what the roster says of an approved player changes only its words.
  if (viewerSpot({ ...p, onRoster: null })) return "(a spot, no button)";
  if (p.isPending) return "pending · Tap to cancel";
  if (consentBlocksNewJoin) return "Parent approval needed";
  if (lockedForNewJoin) return "(locked)";
  if (p.spotsLeft <= 0 && !policyPendingForNewJoin) return "Join Waitlist";
  if (p.checkingRiskAck || policyPendingForNewJoin) return "Checking…";
  if (p.parentAsk) return "Ask a parent";
  if (p.requiresApproval && !p.isApproved) return "Request Spot";
  if (p.isPaid) return "Pay Host";
  return "Join Game";
}

/** What the page hands the helper. */
const asPassed = (p: Page): Input => ({
  isParentMode: p.isParentMode,
  isHost: p.isHost,
  joined: p.joined,
  isPending: p.isPending,
  isConfirmed: p.isConfirmed,
  requiresApproval: p.requiresApproval,
  isApproved: p.isApproved,
  parentAsk: p.parentAsk,
  waitingOnParent: p.waitingOnParent,
  spotsLeft: p.spotsLeft,
  locked: p.gateLocked || p.unpaidOnGameTakingNoPayment,
  consentBlocked: !p.allowed,
  checking: p.checkingRiskAck || p.joinPolicyPending,
});

const FLAGS = [
  "isParentMode",
  "isHost",
  "joined",
  "isPending",
  "isConfirmed",
  "requiresApproval",
  "isApproved",
  "parentAsk",
  "waitingOnParent",
  "gateLocked",
  "takesNoPayment",
  "unpaidOnGameTakingNoPayment",
  "allowed",
  "joinPolicyPending",
  "checkingRiskAck",
  "isPaid",
  "payLinkOtherwise",
] as const;

function* everyPage(): Generator<Page> {
  for (let bits = 0; bits < 1 << FLAGS.length; bits++) {
    const flags = Object.fromEntries(FLAGS.map((name, i) => [name, !!(bits & (1 << i))])) as Record<
      (typeof FLAGS)[number],
      boolean
    >;
    for (const spotsLeft of [0, 2]) yield { ...flags, spotsLeft };
  }
}

describe("joinButtonAsksHost against the game page's button", () => {
  it("is true only where the button reads Request Spot", () => {
    let asked = 0;
    for (const page of everyPage()) {
      if (!joinButtonAsksHost(asPassed(page))) continue;
      asked += 1;
      expect(buttonLabel(page), JSON.stringify(page)).toBe("Request Spot");
    }
    // The check above ran on real cases.
    expect(asked).toBeGreaterThan(0);
  });

  it("is true wherever a viewer who is not on the roster sees Request Spot", () => {
    let seen = 0;
    for (const page of everyPage()) {
      if (page.joined || buttonLabel(page) !== "Request Spot") continue;
      seen += 1;
      expect(joinButtonAsksHost(asPassed(page)), JSON.stringify(page)).toBe(true);
    }
    expect(seen).toBeGreaterThan(0);
  });
});
