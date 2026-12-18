import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * The game page's Leave used to take the roster row first and then release the approved request, swallowing a failed
 * release and still saying "You left the game." An approved request left with no roster row seats the player again on
 * the next visit (the page's approved-player auto-join) and holds a place on a paid game. The release now runs first,
 * its error is not swallowed, and nothing is taken down until it has worked. These read the route source, as
 * game-page-read-order.test.ts does: the page is too large to render here.
 */
const page = readFileSync("src/routes/games.$gameId.index.tsx", "utf8");

/**
 * The leave itself: leaveThisGame, which the "Leave game" confirm runs (runLeave) and the join path runs when it
 * decides on a leave (src/lib/leave-branch.test.ts checks both callers).
 */
function leaveBranch(): string {
  const start = page.indexOf("const leaveThisGame = async () => {");
  const end = page.indexOf("const executeJoinAction = async", start);
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  return page.slice(start, end);
}

describe("game page leave", () => {
  it("does not swallow a failed release of the approved request", () => {
    const body = leaveBranch();
    expect(body).toContain("await withdrawMyApprovedJoinRequest(game.id);");
    expect(body).not.toMatch(/withdrawMyApprovedJoinRequest\(game\.id\)\.catch/);
  });

  it("releases the approved request inside the try, before the roster and payments are taken down", () => {
    const body = leaveBranch();
    const release = body.indexOf("await withdrawMyApprovedJoinRequest(game.id);");
    expect(body.indexOf("try {")).toBeLessThan(release);
    expect(release).toBeLessThan(body.indexOf("leaveGame(game.id);"));
    expect(release).toBeLessThan(body.indexOf("removeRosterLocal(user.id)"));
    expect(release).toBeLessThan(body.indexOf("deleteMyPendingSubmission("));
    expect(release).toBeLessThan(body.indexOf("await rowDelete;"));
    expect(release).toBeLessThan(body.indexOf('toast("You left the game.");'));
  });

  it("puts the player back on the roster only when the leave got as far as taking them off, and never once the row is confirmed gone", () => {
    const body = leaveBranch();
    const catchBlock = body.slice(body.indexOf("} catch (e: any) {"), body.indexOf("} finally {"));
    // Nor when the delete never went because nobody was signed in (game-page-leave-confirmed.test.ts runs this).
    expect(catchBlock).toContain('const noDeleteSent = errorCode(e) === "AUTH_REQUIRED";');
    expect(catchBlock).toContain("if (tornDown && wasJoined && !rowGone && !noDeleteSent) {");
    expect(catchBlock).not.toMatch(/if \(wasJoined\) void joinGame\(/);
    expect(catchBlock).not.toMatch(/if \(tornDown && wasJoined\) void joinGame\(/);
  });

  it("marks the teardown as started only after the release, and says the spot is kept when the release failed", () => {
    const body = leaveBranch();
    const release = body.indexOf("await withdrawMyApprovedJoinRequest(game.id);");
    const started = body.indexOf("tornDown = true;");
    expect(release).toBeGreaterThan(-1);
    expect(release).toBeLessThan(started);
    expect(started).toBeLessThan(body.indexOf("leaveGame(game.id);"));
    const catchBlock = body.slice(body.indexOf("} catch (e: any) {"), body.indexOf("} finally {"));
    expect(catchBlock).toContain("You still have your spot.");
  });

  it("does not say 'You left the game.' or tell the host until leaveGame's roster delete has answered without an error", () => {
    // The delete's answer used to be dropped (`.then(() => undefined, () => undefined)`): a refused or offline delete
    // still said "You left the game." and told the host "Their spot is open again." while the row stayed. Then the page
    // sent a second delete of its own after leaveGame's, and a failure of only that second one re-seated a player whose
    // row was gone. It now waits for leaveGame's one delete (game-page-leave-confirmed.test.ts runs this).
    const body = leaveBranch();
    expect(body).not.toMatch(/\.then\(\s*\(\) => undefined,\s*\(\) => undefined,?\s*\)/);
    expect(body).not.toContain('.from("game_participants")');
    const started = body.indexOf("const rowDelete = leaveGame(game.id);");
    const awaited = body.indexOf("await rowDelete;");
    const gone = body.indexOf("rowGone = true;");
    expect(started).toBeGreaterThan(body.indexOf("tornDown = true;"));
    expect(awaited).toBeGreaterThan(started);
    expect(gone).toBeGreaterThan(awaited);
    expect(body.slice(awaited, gone).trim()).toBe("await rowDelete;");
    expect(awaited).toBeLessThan(body.indexOf('toast("You left the game.");'));
    expect(awaited).toBeLessThan(body.indexOf('type: "participant_left"'));
    // The rejection lands in the catch, which puts the page back (rollback) and shows its error.
    const catchBlock = body.slice(body.indexOf("} catch (e: any) {"), body.indexOf("} finally {"));
    expect(gone).toBeLessThan(body.indexOf("} catch (e: any) {"));
    expect(catchBlock).toContain("setMyReq(prevReq);");
    expect(catchBlock).toContain('"Couldn\'t leave this game. Please try again."');
  });

  it("deletes only pending payment claims, never a verified payment the database settles into a refund", () => {
    const body = leaveBranch();
    expect(body).toContain('prevSubs.filter((s) => s.status === "pending")');
    expect(body).not.toContain('s.status !== "rejected"');
  });
});
