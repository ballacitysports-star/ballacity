import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * The game page reads the host's request list, the settings and the removal record on mount, on
 * changes and on every SUBSCRIBED of its live channels (src/lib/game-realtime.ts), so the reads
 * overlap and can answer in either order. Each replaces its state wholesale, so only the newest
 * read sent may land (src/lib/read-order.ts). These read the route source, as
 * pay-live-channels.test.ts does: the page is too large to render here.
 */
const page = readFileSync("src/routes/games.$gameId.index.tsx", "utf8");

/** The body of applyOptimisticReview, from its arrow to the closing brace at its indent. */
function optimisticReviewBody(): string {
  const m = page.match(
    /const applyOptimisticReview = \(reqId: string, status: "approved" \| "rejected"\): \(\(\) => void\) => \{\n([\s\S]*?)\n {2}\};/,
  );
  expect(m).not.toBeNull();
  return m![1];
}

/** The body of handleRemoveParticipant, from its arrow to the closing brace at its indent. */
function removeParticipantBody(): string {
  const m = page.match(
    /const handleRemoveParticipant = async \(playerId: string, displayName: string\) => \{\n([\s\S]*?)\n {2}\};/,
  );
  expect(m).not.toBeNull();
  return m![1];
}

describe("game page read order", () => {
  it("lets only the newest host request read replace the list", () => {
    expect(page).toMatch(
      /const readNo = \+\+hostReqReads\.sent;\s*try \{\s*const all = await listHostJoinRequests\(\);\s*if \(!claimNewestRead\(hostReqReads, readNo\)\) return;\s*setHostRequests\(/,
    );
  });

  it("orders the early and the final settings by the same read number", () => {
    expect(page).toMatch(
      /if \(!leavingRef\.current && claimNewestRead\(settingsReads, settingsReadNo\)\) \{\s*setSettings\(early\);/,
    );
    expect(page).toContain("if (claimNewestRead(settingsReads, settingsReadNo)) setSettings(s);");
  });

  it("lets saved settings claim a number so an older settings read cannot undo the save", () => {
    expect(page).toMatch(
      /onSettingsSaved=\{\(s\) => \{[^}]*?claimLocalWrite\(settingsReads\);\s*setSettings\(s\);\s*\}\}/,
    );
  });

  it("claims a number for the optimistic review before it writes the list", () => {
    const body = optimisticReviewBody();
    expect(body).toMatch(/^\s*claimLocalWrite\(hostReqReads\);[\s\S]*setHostRequests\(\(prev\) =>/);
    // Claimed in the body, not inside the updater, which React may defer or run twice.
    expect(body.indexOf("claimLocalWrite(hostReqReads)")).toBeLessThan(
      body.indexOf("setHostRequests("),
    );
  });

  it("undoes only the tapped row and leaves the tap's claim in force", () => {
    const body = optimisticReviewBody();
    // Before the row is put back, the undo only takes back what the tap told the roster's messages (use-roster-news).
    expect(body).toMatch(
      /return \(\) => \{\s*if \(removes\) expectRosterChange\(playerId, "stay"\);\s*setHostRequests\(\(prev\) => undoReview\(prev, before, reviewedAt\)\);/,
    );
    expect(body).not.toMatch(/setHostRequests\(snapshot\)/);
    // One claim, by the tap: the undo takes no number of its own.
    expect(body.match(/claimLocalWrite\(/g)).toHaveLength(1);
  });

  it("reads the list again after the undo, to recover what a read dropped by the tap carried", () => {
    const body = optimisticReviewBody();
    // After the row is restored, inside the undo, and as a normal numbered read, not a local write.
    expect(body).toMatch(
      /undoReview\(prev, before, reviewedAt\)\);\s*void refreshHostRequests\(\);\s*\};/,
    );
    expect(body.match(/refreshHostRequests\(/g)).toHaveLength(1);
  });

  it("claims a number for the optimistic removal before it writes the list", () => {
    const body = removeParticipantBody();
    expect(body).toMatch(/claimLocalWrite\(hostReqReads\);[\s\S]*setHostRequests\(\(prev\) =>/);
    // Claimed in the body, not inside the updater, which React may defer or run twice.
    expect(body.indexOf("claimLocalWrite(hostReqReads)")).toBeLessThan(
      body.indexOf("setHostRequests("),
    );
    expect(body).toMatch(
      /setHostRequests\(\(prev\) => \{\s*const cut = removePlayerRows\(prev, playerId\);/,
    );
  });

  it("puts back only the removed rows when the removal fails, with no claim of its own", () => {
    const body = removeParticipantBody();
    expect(body).toMatch(
      /\} catch \(e: any\) \{[\s\S]*?setHostRequests\(\(prev\) => undoRemoval\(prev, removed\)\);/,
    );
    expect(body).not.toMatch(/prevHostReqs/);
    expect(body).not.toMatch(/setHostRequests\(\s*(?!\(prev\))/);
    // One claim, by the removal: the undo takes no number of its own.
    expect(body.match(/claimLocalWrite\(/g)).toHaveLength(1);
  });

  it("keeps the removal's one re-read of the list in its finally", () => {
    const body = removeParticipantBody();
    expect(body).toMatch(/\} finally \{[^}]*refreshHostRequests\(\);\s*\}$/);
    expect(body.match(/refreshHostRequests\(/g)).toHaveLength(1);
  });

  it("refreshes the removed list once the removal went through, and not after a failure", () => {
    // The optimistic roster cut changes the list's key before the removal commits, so the read it starts can answer
    // without the player; the refresh after the commit brings them in (RemovedPlayersSection).
    const body = removeParticipantBody();
    expect(page).toMatch(/const qc = useQueryClient\(\);/);
    const tried = body.match(/\n {4}try \{\n([\s\S]*?)\n {4}\} catch \(e: any\) \{\n([\s\S]*)$/);
    expect(tried).not.toBeNull();
    expect(tried![1]).toMatch(
      /^\s*await hostRemoveParticipant\(\{ gameId: game\.id, playerId \}\);(?:\s*\/\/[^\n]*)*\s*void invalidateGameRemovals\(qc, game\.id\);/,
    );
    // Only in the success path: neither the catch nor the finally refreshes it.
    expect(tried![2]).not.toMatch(/invalidateGameRemovals|game-removals/);
    expect(body.match(/invalidateGameRemovals\(/g)).toHaveLength(1);
  });

  it("refreshes the removed list when a join request on the host's game changes", () => {
    // A player's own accept of an invitation back on a paid game approves her request (no place yet) and lifts the
    // removal record; the roster does not change, so the list's key does not either.
    const cb = page.match(/onHostJoinRequestChange: \(\) => \{([\s\S]*?)\n {4}\},/);
    expect(cb).not.toBeNull();
    expect(cb![1]).toMatch(/refreshHostRequests\(\);/);
    expect(cb![1]).toMatch(/if \(game\?\.id\) void invalidateGameRemovals\(qc, game\.id\);/);
  });

  it("orders the removal record on its own", () => {
    expect(page).toContain(
      "if (claimNewestRead(removedReads, removedReadNo)) setRemovedRecorded(removed);",
    );
  });
});
