import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * The pay page's guardian checks and roster count have a bounded wait (GUARDIAN_CHECK_DEADLINE_MS in
 * src/hooks/use-game-payment-guardian-ready.ts, ROSTER_COUNT_DEADLINE_MS in src/lib/pay-entry-gate.ts through
 * src/hooks/use-pay-roster-count.ts): past it the page shows its "We couldn't check…" card, whose Retry asks again.
 * These read the route source, as pay-terms-wiring.test.ts does: the page is too large to render here. The decisions
 * are tested in use-game-payment-guardian-ready.test.tsx, use-pay-roster-count.test.tsx, use-wait-deadline.test.tsx,
 * pay-entry-gate.deadlines.test.ts and hosted-games-store.retry.test.tsx.
 */
const pay = readFileSync("src/routes/games.$gameId.pay.tsx", "utf8");

describe("pay page: the roster count's deadline", () => {
  it("takes the count from usePayRosterCount, needed once the page has the game and the viewer", () => {
    expect(pay).toContain(
      "const rosterRead = usePayRosterCount({ gameId, liveCount, needed: hasGame && !!userId });",
    );
    expect(pay).toContain("const rosterCount: CheckState<number> = rosterRead.count;");
    // payEntryView gets that count (with max_players), and nothing else decides it.
    expect(pay).toContain("roster: rosterCheck,");
    expect(pay).toMatch(
      /const rosterCheck: CheckState<\{ count: number; maxPlayers: number \}> =\s*rosterCount\.state === "ready"\s*\? \{ state: "ready", value: \{ count: rosterCount\.value, maxPlayers \} \}\s*: rosterCount;/,
    );
    expect(pay).not.toContain("useHostedGamesStatus");
  });

  it("Retry asks for the count again and starts a new wait (usePayRosterCount's retry)", () => {
    expect(pay).toContain('if (rosterCount.state === "error") rosterRead.retry();');
    expect(pay).not.toContain("retryHostedGames");
  });
});

describe("pay page: the guardian checks' deadline", () => {
  it("passes each check's result, deadline included, to the decisions", () => {
    expect(pay).toContain(
      "guardian: checkStateOf({ data: guardianQuery.data, isError: guardianQuery.isError }),",
    );
    expect(pay).toContain(
      "manualClaim: checkStateOf({ data: manualClaimQuery.data, isError: manualClaimQuery.isError }),",
    );
    // The hooks' own default deadline: the page does not pass a longer one.
    expect(pay).toMatch(
      /useGamePaymentGuardianReady\(\s*hasGame \? gameId : undefined,\s*userId,\s*guardianRequestKey,\s*\);/,
    );
    expect(pay).toMatch(
      /useGameManualClaimGuardianReady\(\s*hasGame \? gameId : undefined,\s*userId,\s*guardianRequestKey,\s*\);/,
    );
  });

  it("Retry asks each failed or timed-out check again", () => {
    expect(pay).toContain("if (guardianQuery.isError) guardianQuery.refetch();");
    expect(pay).toContain("if (manualClaimQuery.isError) manualClaimQuery.refetch();");
  });

  it("the entry card and the manual-methods card both use that Retry", () => {
    const retries = pay.match(/onClick=\{retryEntryChecks\}/g) ?? [];
    expect(retries).toHaveLength(2);
    expect(pay).toContain('data-testid="pay-entry-check-failed"');
    expect(pay).toContain('data-testid="pay-manual-check-failed"');
  });
});
