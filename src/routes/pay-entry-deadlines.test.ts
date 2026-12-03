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

describe("pay page: the entry reads keep an answer that comes after their deadline", () => {
  // From the entry fetch's effect to the end of the viewer lookups' effect.
  const start = pay.indexOf("void loadPayEntry({");
  const end = pay.indexOf(
    "}, [hasGame, gameId, userId, fetchAttempt, viewerAttempt, markLookup]);",
  );
  const reads = pay.slice(start, end);

  it("gives no read up: nothing on the page races a read against a timer any more", () => {
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    expect(pay).not.toContain("withTimeout");
    expect(pay).not.toContain("Promise.race");
    expect(pay).not.toContain("Promise.allSettled");
  });

  it("settings, policy and methods: past the deadline the Retry shows, and a late answer takes it away", () => {
    expect(reads).toMatch(
      /onStalled: \(read\) => \{\s*console\.warn\([\s\S]*?\);\s*setFetchTimedOut\(true\);\s*setFetching\(false\);\s*\},/,
    );
    expect(reads).toMatch(
      /onLoaded: \(loaded\) => \{\s*setSettings\(loaded\.settings\);\s*setSetup\(loaded\.setup\);\s*setMethodsHeld\(loaded\.held\);\s*setMethods\(loaded\.methods\);[^}]*setFetchTimedOut\(false\);\s*setFetching\(false\);\s*\},/,
    );
    expect(reads).toMatch(
      /onFailed: \(e\) => \{\s*const msg = [^;]*;\s*console\.warn\(`\[pay\] fetch failed: \$\{msg\}`\);\s*setFetchTimedOut\(true\);\s*setFetching\(false\);/,
    );
    // A Retry, another game or the page going away drops the answers still out.
    expect(reads).toContain("signal: controller.signal,");
    expect(pay).toMatch(
      /return \(\) => controller\.abort\(\);\s*\}, \[hasGame, gameId, gameHostId, userId, fetchAttempt\]\);/,
    );
  });

  it("the viewer's payments and request: past the deadline the lookup fails, and a late answer makes it ready", () => {
    expect(reads).toMatch(
      /readPastDeadline\(listMySubmissionsForGame\(gameId\), \{\s*signal,\s*onAnswer: \(subs\) => \{\s*if \(claimNewestRead\(subsReadOrder\.current, subsReadNo\)\) \{\s*setMySubs\(subs\);\s*markLookup\(key, "subs", true\);/,
    );
    expect(reads).toMatch(
      /onFailure: \(why\) => \{\s*console\.warn\([\s\S]*?\);\s*markLookup\(key, "subs", false\);\s*\},/,
    );
    expect(reads).toMatch(
      /readPastDeadline\(getMyJoinRequest\(gameId\), \{\s*signal,\s*onAnswer: \(req\) => \{\s*reqAnsweredForRef\.current = key;\s*if \(claimNewestRead\(reqReadOrder\.current, reqReadNo\)\) \{\s*setMyReq\(req\);\s*markLookup\(key, "req", true\);/,
    );
    expect(reads).toMatch(
      /onFailure: \(why\) => \{\s*reqAnsweredForRef\.current = key;\s*console\.warn\([\s\S]*?\);\s*markLookup\(key, "req", false\);\s*\},/,
    );
  });

  it("the removal: a late answer is used, and an unanswered read changes nothing", () => {
    expect(reads).toMatch(
      /readPastDeadline\(getMyGameRemoval\(gameId\), \{\s*signal,\s*onAnswer: setMyRemoved,\s*onFailure: \(\) => \{\},\s*\}\);\s*return \(\) => controller\.abort\(\);/,
    );
  });

  it("the viewer's own writes read their payments with a send number, so an older read cannot undo them", () => {
    expect(pay).toMatch(
      /const readSubsAfterWrite = useCallback\(\s*async \(forGame: string, forViewer: string\) => \{\s*if \(viewerKeyRef\.current !== forViewer\) return;\s*const readNo = \+\+subsReadOrder\.current\.sent;\s*const subs = await listMySubmissionsForGame\(forGame\);\s*if \(viewerKeyRef\.current !== forViewer\) return;\s*if \(claimNewestRead\(subsReadOrder\.current, readNo\)\) setMySubs\(subs\);\s*\},/,
    );
    expect(pay).toContain("onChanged={() => readSubsAfterWrite(gameId, viewerKey)}");
    expect(pay).toContain(
      "await Promise.all([readSubsAfterWrite(gameId, viewerKey), reloadRoster()]);",
    );
    expect(pay).toMatch(
      /await readSubsAfterWrite\(gameId, key\);\s*if \(viewerKeyRef\.current !== key\) return;\s*setPicked\(null\);/,
    );
    // The list's only other writes: the reset for a new viewer, and the answers of the lookup on load and of
    // refreshSubs, each behind claimNewestRead.
    expect(pay.match(/setMySubs\(/g) ?? []).toHaveLength(4);
    expect(pay).not.toMatch(/setMySubs\(await /);
  });

  it("the payment-service card's Retry still asks again", () => {
    expect(pay).toMatch(
      /Couldn't reach the payment service\.<\/div>\s*<button\s*type="button"\s*onClick=\{\(\) => setFetchAttempt\(\(n\) => n \+ 1\)\}/,
    );
  });
});
