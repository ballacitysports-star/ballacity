import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * The game page and the host's editor (EditGameModal). The editor's Save sends every payment setting back, so it opens
 * its form only once the page has read this game's settings (`settingsLoaded`; rendered in EditGameModal.test.tsx).
 * The page's status read swallowed a failure and left `settings` null, which read as "no settings row": the editor
 * opened on the defaults and a Save wiped the saved methods, deadline, refund terms and instructions, and switched
 * approval. These read the route source, as game-page-read-order.test.ts does: the page is too large to render here.
 */
const page = readFileSync("src/routes/games.$gameId.index.tsx", "utf8");

/** The body of refreshStatus, from its arrow to the closing brace at its indent. */
function refreshStatusBody(): string {
  const m = page.match(/const refreshStatus = async \(\) => \{\n([\s\S]*?)\n {2}\};/);
  expect(m).not.toBeNull();
  return m![1];
}

/** The effect that reads the settings again while the editor waits for them. */
function editorReadEffect(): string {
  const m = page.match(
    /const editorAwaitsSettings = ([^;]*);\n {2}useEffect\(\(\) => \{\n([\s\S]*?)\n {2}\}, \[([^\]]*)\]\);/,
  );
  expect(m).not.toBeNull();
  return `${m![1]}\n${m![2]}\n[${m![3]}]`;
}

/** The props the page passes to EditGameModal. */
function editorProps(): string {
  const m = page.match(/<EditGameModal\n([\s\S]*?)\n {8}\/>/);
  expect(m).not.toBeNull();
  return m![1];
}

describe("game page: the settings the host's editor starts from", () => {
  it("knows the settings only for the game and viewer a read answered for", () => {
    expect(page).toContain(
      "const settingsReadKey = game && user ? `${game.id}:${user.id}` : null;",
    );
    expect(page).toContain(
      "const settingsKnown = settingsReadKey !== null && settingsReadFor === settingsReadKey;",
    );
    // Nothing starts as read.
    expect(page).toContain(
      "const [settingsReadFor, setSettingsReadFor] = useState<string | null>(null);",
    );
  });

  it("marks them read when the status read's settings land, for the game and viewer it was sent for", () => {
    const body = refreshStatusBody();
    expect(body).toMatch(
      /const settingsReadNo = \+\+settingsReads\.sent;\s*const settingsReadKeyNow = settingsReadKey;/,
    );
    expect(body).toMatch(
      /if \(!leavingRef\.current && claimNewestRead\(settingsReads, settingsReadNo\)\) \{\s*setSettings\(early\);\s*setSettingsReadFor\(settingsReadKeyNow\);\s*\}/,
    );
  });

  it("never marks them read on a failed status read", () => {
    const body = refreshStatusBody();
    const catchAt = body.lastIndexOf("} catch");
    expect(catchAt).toBeGreaterThan(0);
    expect(body.slice(catchAt)).not.toContain("setSettingsReadFor");
    // Marked in three places only: the status read's settings, the editor's own read, and a save.
    expect(page.match(/setSettingsReadFor\(/g)).toHaveLength(3);
  });

  it("reads them until a read answers while the editor is open without them", () => {
    const effect = editorReadEffect();
    expect(effect).toMatch(/^isHost && editOpen && !settingsKnown\n/);
    expect(effect).toContain("if (!editorAwaitsSettings || !game || !settingsReadKey) return;");
    expect(effect).toContain("return readUntilAnswered(");
    // Each try takes its read number when it is sent, and its answer lands only if no newer read has.
    expect(effect).toMatch(
      /async \(\) => \{\s*const readNo = \+\+settingsReads\.sent;\s*return \{ readNo, row: await getGamePaymentSettings\(gameId\) \};\s*\}/,
    );
    expect(effect).toMatch(
      /\(\{ readNo, row \}\) => \{\s*if \(!claimNewestRead\(settingsReads, readNo\)\) return;\s*setSettings\(row\);\s*setSettingsReadFor\(readKey\);\s*\}/,
    );
    expect(effect).toContain("() => setSettingsRetrying(true),");
    expect(effect).toMatch(/\[editorAwaitsSettings, settingsReadKey\]$/);
  });

  it("tells the editor whether they are read, and whether a read is being tried again", () => {
    const props = editorProps();
    expect(props).toContain("settingsLoaded={settingsKnown}");
    expect(props).toContain("settingsRetrying={settingsRetrying}");
  });

  it("marks them read when a save hands back the saved row", () => {
    expect(editorProps()).toMatch(
      /onSettingsSaved=\{\(s\) => \{[^}]*?setSettingsReadFor\(settingsReadKey\);\s*claimLocalWrite\(settingsReads\);\s*setSettings\(s\);\s*\}\}/,
    );
  });
});
