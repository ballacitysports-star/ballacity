import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * The host's quick settings on the game page (Close joins / Reopen, Start game, the signup and cancellation cutoffs)
 * used to fire `updateHostedGame(...).catch(() => {})` and toast success at once, so a refused or offline write still
 * said "Joining closed." while players kept joining. Each now goes through saveHostSetting (host-game-controls.test.ts),
 * which says the same success words only once the write resolved, and its failure words otherwise, with the change put
 * back. They save one at a time (useHostSettingSave): the four and Edit are disabled while a save is out. The host's
 * request list says when the guardian check failed instead of showing no parent needed. These read the route source,
 * as game-page-leave-order.test.ts does: the page is too large to render here.
 */
const page = readFileSync("src/routes/games.$gameId.index.tsx", "utf8");

/** The source from `start` to the next `</select>` or `</button>` after it: one control. */
function control(start: string, end: "</select>" | "</button>"): string {
  const from = page.indexOf(start);
  expect(from, start).toBeGreaterThan(-1);
  const to = page.indexOf(end, from);
  expect(to).toBeGreaterThan(from);
  return page.slice(from, to);
}

describe("game page host settings", () => {
  it("never toasts success beside a write whose failure it swallows", () => {
    expect(page).not.toMatch(/updateHostedGame\([\s\S]{0,120}?\)\.catch\(\(\) => \{\}\)/);
  });

  it("closes and reopens joining through saveHostSetting, with the words it always had", () => {
    const body = control("const next = !game.joinsClosed;", "</button>");
    expect(body).toMatch(/hostSetting\.save\(\s*game\.id,\s*\{ joinsClosed: next \},/);
    expect(body).toContain('saved: next ? "Joining closed." : "Joining reopened.",');
    expect(body).toContain('failed: "Couldn\'t save that change. Try again.",');
    expect(body).not.toContain("toast.success(");
  });

  it("starts the game through saveHostSetting, with the words it always had", () => {
    expect(page).toMatch(
      /hostSetting\.save\(\s*game\.id,\s*\{ status: "in_progress", joinsClosed: true \},\s*\{\s*saved: "Game started\. Have fun!",\s*failed: "Couldn't save that change\. Try again\.",\s*\},\s*\);/,
    );
    expect(page).not.toContain('toast.success("Game started. Have fun!")');
  });

  it("saves the cancellation cutoff through saveHostSetting, with the words it always had", () => {
    const body = control('id="cancel-cutoff"', "</select>");
    expect(body).toMatch(/hostSetting\.save\(game\.id, \{ cancelCutoffMin: v \} as never, \{/);
    expect(body).toContain(
      "? `Cancellations within ${cutoffAmountLabel(v)} of start will count as late.`",
    );
    expect(body).toContain(': "Players can cancel any time without a late mark.",');
    expect(body).toContain('failed: "Couldn\'t save the cancellation cutoff. Try again.",');
    expect(body).not.toContain("toast.success(");
  });

  it("saves the signup cutoff the same way, with the words it always had", () => {
    const body = control('id="signup-cutoff"', "</select>");
    expect(body).toMatch(/hostSetting\.save\(game\.id, \{ signupCutoffMin: v \} as never, \{/);
    expect(body).toContain("? `Signups will close ${cutoffAmountLabel(v)} before start.`");
    expect(body).toContain(': "Signup cutoff turned off.",');
    expect(body).toContain('failed: "Couldn\'t save the signup cutoff. Try again.",');
  });

  it("saves one setting at a time: the four quick settings and Edit are disabled while a save is out", () => {
    expect(page).toContain("const hostSetting = useHostSettingSave();");
    expect(page).not.toContain("saveHostSetting(");
    expect(control('id="signup-cutoff"', "</select>")).toContain(
      'disabled={hostSetting.saving || gate.joinState === "completed"}',
    );
    expect(control('id="cancel-cutoff"', "</select>")).toContain(
      'disabled={hostSetting.saving || gate.joinState === "completed"}',
    );
    expect(control("onClick={() => setEditOpen(true)}", "</button>")).toContain(
      'disabled={hostSetting.saving || game.status === "completed"}',
    );
    expect(control('if (game.status === "in_progress") {', "</button>")).toContain(
      'disabled={hostSetting.saving || game.status === "completed"}',
    );
    expect(control("const next = !game.joinsClosed;", "</button>")).toMatch(
      /disabled=\{\s*hostSetting\.saving \|\| \(game\.status !== "scheduled" && game\.status !== undefined\)\s*\}/,
    );
  });

  it("still ends the game through the RPC, then the store, then says so", () => {
    expect(page).toMatch(
      /await completeGame\(game\.id\);\s*await updateHostedGame\(game\.id, \{[\s\S]*?\}\);\s*toast\.success\("Game marked as ended\. You can now mark attendance\."\);/,
    );
  });
});

describe("game page guardian needs for the host's requests", () => {
  it("shows a failed check above the requests, with Try again, never as no parent needed", () => {
    expect(page).toContain(
      "const guardianNeeds = useJoinGuardianNeeds(gameId, hostRequests, isHost);",
    );
    const from = page.indexOf("Pickup requests ·");
    const list = page.indexOf("{hostRequests.map((r) => (", from);
    const block = page.slice(from, list);
    expect(block).toMatch(
      /\{guardianNeeds\.failed \? \([\s\S]*<ErrorState[\s\S]*title="Couldn't load parent approvals\."[\s\S]*onRetry=\{guardianNeeds\.retry\}\s*retryBusy=\{guardianNeeds\.fetching\}/,
    );
    expect(page).toContain("guardian={guardianNeedByRequest.get(r.id)}");
  });
});
