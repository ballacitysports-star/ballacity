import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * The game page answers "when, where, am I in?" straight under its title, repeats it in the join dialogs, and says the
 * viewer's own place in the bar at the bottom. What it says is tested in game-summary.test.ts and GameSummary.test.tsx;
 * these read the route source, as the other game-page tests do (the page is too large to render here), and pin where
 * the page puts it and what the bar's button may still do.
 */
const page = readFileSync("src/routes/games.$gameId.index.tsx", "utf8");
const flat = page.replace(/\s+/g, " ");

const between = (from: string, to: string) => {
  const i = page.indexOf(from);
  const j = page.indexOf(to, i + from.length);
  expect(i, from).toBeGreaterThan(-1);
  expect(j, to).toBeGreaterThan(i);
  return page.slice(i, j);
};

describe("game page: the summary block", () => {
  it("comes straight under the title, before the series, the tabs and everything else", () => {
    const title = page.indexOf('<h1 className="page-title drop-shadow-lg">{game.title}</h1>');
    const block = page.indexOf("<GameSummary\n");
    expect(title).toBeGreaterThan(-1);
    expect(block).toBeGreaterThan(title);
    expect(page.indexOf("<GameSummary\n", block + 1)).toBe(-1);
    for (const later of [
      "{/* Multi-day series: switch between sessions */}",
      "<GameApprovalBanner",
      "<GamePolicySummary",
      "<HostTrustPanel",
    ])
      expect(page.indexOf(later), later).toBeGreaterThan(block);
  });

  it("is not drawn on a condition: every viewer and every state has one", () => {
    expect(flat).toContain('</div> <div className="page-shell mt-4"> <GameSummary ');
  });

  it("measures a distance only to a place, and leaves no empty row where there are no tools", () => {
    expect(flat).toContain(
      '{facts.place && !resolved.terminal && ( <> {" · "} <GameDistance game={game} /> </> )}',
    );
    expect(flat).toContain("tools={ (calendarInBlock || messageInBlock) && (");
  });

  it("is built from the same rules as the main button", () => {
    expect(flat).toContain(
      "const ownSpot = viewerSpot({ isHost, waitingOnParent: !!myWait?.onParent && !myWait.onHost, isPaid, joined, isConfirmed, isPending,",
    );
    // A parent who plays reads neither their own spot nor how to get it, and no "Before you join" over the policies.
    expect(flat).toContain("const spot = isParentMode ? null : ownSpot;");
    expect(flat).toContain("spot: ownSpot, isParentMode,");
    expect(flat).toContain('heading={ownSpot ? "Game policies" : undefined}');
    expect(flat).toContain("closedToNewcomers: viewerGate.locked ||");
  });

  it("asks for no payment that is already with the host", () => {
    expect(flat).toContain('const paymentSent = latestSub?.status === "pending";');
    expect(flat).toContain(
      "toPay: !isHost && !paymentCleared && !paymentSent && !resolved.terminal,",
    );
    expect(flat).toContain("removed: removedByHost, parentAnswers, paymentSent, } : null;");
    expect(flat).toContain("joining: joining && joiningWords(joining),");
  });

  it("and the policy card tells the same way in as the block", () => {
    const card = between("<GamePolicySummary", "/>");
    expect(card).toContain("joining={joiningInPolicy(joining, hostRequiresApproval)}");
  });

  it("and the roster strip lists the viewer by its answer", () => {
    expect(flat).toContain(
      'const listsViewer = spot ? spot !== "approved_off_roster" && spot !== "paid_off_roster" : viewerCountsAsJoined && !myWait?.onParent;',
    );
    expect(flat).toContain("viewerHoldsPlace: listsViewer,");
    expect(flat).toContain("const players: RosterEntry[] = [ ...(listsViewer ? [");
  });

  it("shows the reminder choices only for a place the server has confirmed", () => {
    expect(flat).toContain(
      'const remindersReady = view.spot === "in" && !processing && (flowOnRoster === true || (!!user && !!rosterAnswerIds?.has(user.id)));',
    );
    expect(flat).toContain("reminders={remindersReady && <GameReminderSettings ");
    // Nowhere else, and not in the join dialog.
    expect(page.match(/<GameReminder/g)).toHaveLength(1);
  });

  it("does not hold the block's reminders back behind the read of a join that was refused", () => {
    const join = between("const executeJoinAction = async", "const handleJoin = async");
    // Started with the join, waited for at its end: until then the page counts as busy (processing).
    const started = join.indexOf("const remindersSaved = startMyGameReminders(game);");
    expect(started).toBeGreaterThan(-1);
    expect(join.indexOf("await remindersSaved;")).toBeGreaterThan(started);
    // A request to the host does not wait for them.
    expect(join).toContain("void startMyGameReminders(game);");
  });
});

describe("game page: the join dialogs", () => {
  it("both repeat the facts, name what their button sends and hand the focus back", () => {
    for (const [from, to] of [
      ["<RiskAcknowledgmentDialog", "</RiskAcknowledgmentDialog>"],
      ["<JoinGameDialog", "</JoinGameDialog>"],
    ] as const) {
      const dialog = between(from, to);
      expect(dialog).toContain("outcome={outcome}");
      expect(dialog).toContain("summary={<GameSummaryLines facts={facts} />}");
      expect(dialog).toContain("onCloseAutoFocus={returnFocus}");
    }
  });

  it("name the button in the order the join path asks", () => {
    expect(flat).toContain(
      "const outcome = joinOutcome({ asksParent: !!parentAsk, asksHost: requiresApproval && !isApproved, isPaid, });",
    );
  });

  it("a place that came while the dialog was open closes it: the join path would take the tap for a leave", () => {
    const free = between("const confirmFreeJoin = async () => {", "const confirmRiskAck = async");
    const risk = between("const confirmRiskAck = async () => {", "recordSafetyAck");
    for (const body of [free, risk]) expect(body).toMatch(/if \(spot\) \{\n/);
  });
});

describe("game page: the bar at the bottom", () => {
  const bar = between(
    '<div className="flex min-w-0 flex-1" aria-live="polite">',
    "isHost && editOpen",
  );

  it("a player who is in reads a state, not a button", () => {
    const line = bar.slice(bar.indexOf("if (spot) {"), bar.indexOf("<motion.button"));
    expect(line).toContain('data-testid="viewer-spot"');
    expect(line).toContain("{SPOT_LABEL[spot]}");
    expect(line).not.toMatch(/<button|<Link|onClick|role=/);
  });

  it("is the one region read aloud: the button inside it has none of its own", () => {
    const button = bar.slice(
      bar.indexOf("<motion.button"),
      bar.indexOf("className=", bar.indexOf("<motion.button")),
    );
    expect(button).not.toContain("aria-live");
    expect(bar.match(/aria-live=/g)).toHaveLength(1);
  });

  it("a player on the roster whose request is still open is asked first, and never sent to the join path", () => {
    // The button reads "Request pending · Tap to cancel", and taking that back leaves the game too.
    const tap = bar.slice(
      bar.indexOf("onClick={() => {"),
      bar.indexOf("disabled={buttonDisabled}"),
    );
    const asked = tap.indexOf("if (joined && !isPaid) {");
    expect(asked).toBeGreaterThan(-1);
    expect(tap.slice(asked)).toMatch(/^[^}]*setConfirmAction\("leave"\);\s*return;/);
    expect(asked).toBeLessThan(tap.indexOf("void handleJoin("));
  });
});

describe("game page: leaving", () => {
  it("is offered in the block to everyone with a place, whatever state the game is in, and asks first", () => {
    expect(flat).toContain('onLeave={spot ? () => setConfirmAction("leave") : null}');
    const dialog = between("<LeaveGameDialog", "/>");
    expect(dialog).toContain('open={confirmAction === "leave"}');
    expect(dialog).toContain("onClose={() => setConfirmAction(null)}");
    expect(dialog).toContain("spot={spot}");
    expect(dialog).toContain("onCloseAutoFocus={returnFocus}");
    expect(dialog.replace(/\s+/g, " ")).toContain(
      "approved={isApproved} late={leaveIsLate({ late: isLateCancel(game.date, game.cancelCutoffMin), spot, approved: isApproved, over: resolved.terminal, })}",
    );
  });
});

describe("game page: Message host", () => {
  it("goes one way from both places, and only for an account that may send messages", () => {
    expect(page.match(/const messageHost = async/g)).toHaveLength(1);
    expect(page.match(/onClick=\{\(\) => void messageHost\(\)\}/g)).toHaveLength(2);
    expect(page.match(/getOrCreateDirectConversation\(hostUid, game\.id\)/g)).toHaveLength(1);
    const body = between("const messageHost = async () => {", "const addToCalendar = (");
    // Refused before anything is read or opened.
    expect(body.indexOf("if (!messagingDecision.allowed) {")).toBeGreaterThan(-1);
    expect(body.indexOf("if (!messagingDecision.allowed) {")).toBeLessThan(
      body.indexOf("getOrCreateDirectConversation("),
    );
    // The block does not offer it to an account that may not; the bar's button is disabled for them.
    expect(flat).toContain("const messageInBlock = !!view.spot && messagingDecision.allowed;");
    expect(flat).toContain("{messageInBlock && ( <button");
    expect(flat).toContain(
      'disabled={messaging || !messagingDecision.allowed} aria-label="Message the host"',
    );
  });
});
