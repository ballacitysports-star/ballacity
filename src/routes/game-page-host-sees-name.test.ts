import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * A hidden member who is about to ask a host for a spot is told "The host will see your name on this request". The
 * rule for when is joinButtonAsksHost (src/lib/join-asks-host.ts), tested there against a copy of the main button's
 * order of labels. These read the route source, as the other game-page tests do (the page is too large to render
 * here), and pin three things: that order, what the page hands the rule, and where the line is shown.
 */
const page = readFileSync("src/routes/games.$gameId.index.tsx", "utf8");
const flat = (s: string) => s.replace(/\s+/g, " ");

/** The bar's own condition for its main button. */
const MAIN_BUTTON = "{!isParentMode && !isHost && (";

/** Where the main button starts: it is drawn by a function called in place, inside the bar at the foot of the page. */
function mainButtonStart(): number {
  const start = flatIndexOf(MAIN_BUTTON);
  expect(start).toBeGreaterThan(-1);
  return start;
}

/** The index in the page of text written with any spacing. */
function flatIndexOf(text: string): number {
  const pattern = text
    .split(/\s+/)
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join("\\s+");
  const found = new RegExp(pattern).exec(page);
  return found ? found.index : -1;
}

/** The main button: from the two early answers to the end of its label. */
function mainButton(): string {
  const start = page.indexOf("if (myWait?.onParent && !myWait.onHost) {", mainButtonStart());
  const end = page.indexOf("Join Game · <LiveSpots />", start);
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  return page.slice(start, end);
}

describe("game page: the main button's order of labels", () => {
  // The same order as buttonLabel() in src/lib/join-asks-host.test.ts. If this fails because the button changed,
  // change that copy and joinButtonAsksHost with it.
  it("is the order joinButtonAsksHost was written against", () => {
    const button = mainButton();
    const order = [
      "if (myWait?.onParent && !myWait.onHost) {",
      "if (paymentAction) {",
      "if (spot) {",
      "{isPending ? (",
      ") : consentBlocksNewJoin ? (",
      ") : lockedForNewJoin ? (",
      ") : spotsLeft <= 0 && !policyPendingForNewJoin ? (",
      ") : checkingRiskAck || policyPendingForNewJoin ? (",
      ") : parentAsk ? (",
      ") : requiresApproval && !isApproved ? (",
      "removedByHost ? (",
      "Request Spot · <LiveSpots />",
      ") : isPaid ? (",
    ];
    let from = 0;
    for (const step of order) {
      const at = button.indexOf(step, from);
      expect(at, step).toBeGreaterThan(-1);
      from = at + step.length;
    }
  });

  it("is only drawn for a viewer who is neither the host nor a guardian acting for a child", () => {
    // Once: the place the copy describes is the only one.
    expect(flat(page).split(MAIN_BUTTON)).toHaveLength(2);
    // Under that condition comes the one region that is read aloud, and in it the function that draws the button.
    expect(flat(page)).toMatch(
      /\{!isParentMode && !isHost && \( (?:\/\/[^<]*)?<div className="flex min-w-0 flex-1" aria-live="polite"> \{\(\(\) => \{/,
    );
  });

  it("derives its locks the way the copy does", () => {
    const body = flat(page);
    expect(body).toContain(
      "const lockedForNewJoin = (gate.locked && !joined && !isPending && !isConfirmed && (!isApproved || gameTakesNoPayment(gate.joinState, joined))) || unpaidOnGameTakingNoPayment({ joinState: gate.joinState, holdsPlace: joined, isPaid, paymentCleared, pending: isPending, });",
    );
    expect(body).toContain("const alreadyInFlow = joined || isPending || isConfirmed;");
    expect(body).toContain(
      "const consentBlocksNewJoin = !alreadyInFlow && !participationDecision.allowed;",
    );
    expect(body).toContain(
      "const policyPendingForNewJoin = joinPolicyPending && !lockedForNewJoin && !consentBlocksNewJoin && (spotsLeft > 0 || joined);",
    );
  });
});

describe("game page: telling a hidden member the host will see their name", () => {
  it("asks the rule with what the button itself is built from", () => {
    expect(flat(page)).toContain(
      "const asksHostForSpot = joinButtonAsksHost({ isParentMode, isHost, joined, isPending, isConfirmed, requiresApproval, isApproved, parentAsk: !!parentAsk, waitingOnParent: !!myWait?.onParent && !myWait.onHost, spotsLeft, locked: gate.locked || unpaidOnGameTakingNoPayment({ joinState: gate.joinState, holdsPlace: joined, isPaid, paymentCleared, pending: isPending, }), consentBlocked: !participationDecision.allowed, checking: checkingRiskAck || joinPolicyPending, });",
    );
  });

  it("says it above the button row, only when the rule holds", () => {
    const line = '{asksHostForSpot && <HostSeesNameNotice className="mb-2" />}';
    const at = page.indexOf(line);
    expect(at).toBeGreaterThan(-1);
    expect(page.indexOf(line, at + 1)).toBe(-1);
    // Inside the bar that holds the button, after the reasons it already gives, and before the row of buttons.
    const bar = page.lastIndexOf('<div className="mx-auto w-[min(100%,28rem)]">', at);
    const row = page.indexOf('<div className="flex items-center gap-2">', at);
    expect(bar).toBeGreaterThan(-1);
    expect(row).toBeGreaterThan(at);
    expect(page.slice(bar, at)).toContain("ageNotice");
    expect(page.slice(at, row)).not.toContain("<button");
    expect(row).toBeLessThan(mainButtonStart());
    // The bar is still open where the button is drawn: the line and the button are in the same bar.
    const upToButton = page.slice(bar, mainButtonStart());
    const opened = (upToButton.match(/<div\b/g) ?? []).length;
    const closed = (upToButton.match(/<\/div>/g) ?? []).length;
    expect(opened).toBeGreaterThan(closed);
  });

  // "Join this game?" too: it turns into a request while it is open, when the player turns out to have been removed.
  it.each([
    ["RiskAcknowledgmentDialog", "open={riskAckOpen}"],
    ["JoinGameDialog", "open={joinDialog !== null}"],
  ])("says it again inside the %s, where the request is confirmed", (name, opened) => {
    const open = page.indexOf(`<${name}`);
    const close = page.indexOf(`</${name}>`, open);
    expect(open).toBeGreaterThan(-1);
    expect(close).toBeGreaterThan(open);
    // The page has one such dialog.
    expect(page.indexOf(`<${name}`, open + 1)).toBe(-1);
    const dialog = flat(page.slice(open, close));
    expect(dialog).toContain(opened);
    expect(dialog.endsWith("> {asksHostForSpot && <HostSeesNameNotice />} ")).toBe(true);
  });

  it("never shows the line on its own condition: all three places use the one flag", () => {
    const uses = page.match(/<HostSeesNameNotice\b/g) ?? [];
    expect(uses).toHaveLength(3);
    expect(page.match(/asksHostForSpot && <HostSeesNameNotice\b/g) ?? []).toHaveLength(3);
  });
});
