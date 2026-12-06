import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * The game page and the host's editor (EditGameModal). The editor's Save sends every payment setting back, so it opens
 * its form only once the page has read this game's settings (`settingsLoaded`; rendered in EditGameModal.test.tsx).
 * The page's status read swallowed a failure and left `settings` null, which read as "no settings row": the editor
 * opened on the defaults and a Save wiped the saved methods, deadline, refund terms and instructions, and switched
 * approval. These read the route source, as game-page-read-order.test.ts does: the page is too large to render here.
 * They pin the wiring only. The editor's own read (its retries, read numbers and key) is run in
 * src/hooks/use-editor-settings-read.test.tsx.
 */
const page = readFileSync("src/routes/games.$gameId.index.tsx", "utf8");

/** The body of refreshStatus, from its arrow to the closing brace at its indent. */
function refreshStatusBody(): string {
  const m = page.match(/const refreshStatus = async \(\) => \{\n([\s\S]*?)\n {2}\};/);
  expect(m).not.toBeNull();
  return m![1];
}

/** The read of the settings while the editor waits for them (useEditorSettingsRead). */
function editorRead(): string {
  const m = page.match(
    /const editorAwaitsSettings = ([^;]*);\n {2}const settingsRetrying = useEditorSettingsRead\(\{\n([\s\S]*?)\n {2}\}\);/,
  );
  expect(m).not.toBeNull();
  return `${m![1]}\n${m![2]}`;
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
    // Set in these four places only, in this order: marked read by the status read's settings, the editor's own read
    // and a save that handed back its row; marked unread by a save whose row could not be read back.
    expect(page.match(/setSettingsReadFor\([^)]*\)/g)).toEqual([
      "setSettingsReadFor(settingsReadKeyNow)",
      "setSettingsReadFor(readKey)",
      "setSettingsReadFor(settingsReadKey)",
      "setSettingsReadFor(null)",
    ]);
  });

  it("reads them while the editor is open without them, numbered with the status reads, and marks what lands", () => {
    const read = editorRead();
    expect(read).toMatch(/^isHost && editOpen && !settingsKnown\n/);
    expect(read).toContain("gameId: editorAwaitsSettings && game ? game.id : null,");
    expect(read).toContain("readKey: editorAwaitsSettings ? settingsReadKey : null,");
    expect(read).toContain("reads: settingsReads,");
    expect(read).toMatch(
      /onLanded: \(row, readKey\) => \{\s*setSettings\(row\);\s*setSettingsReadFor\(readKey\);\s*\}/,
    );
  });

  it("keeps the editor mounted when the settings arrive, so the host's typing is not thrown away", () => {
    // A key that changes with `settings` remounted the editor from the game when a read landed.
    expect(editorProps()).toContain("key={game.id}");
    expect(editorProps()).not.toMatch(/key=\{[^}]*settings/);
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

  it("marks them unread when a save's row could not be read back, so the editor next opens on a fresh read", () => {
    // The save may have changed them, and the page's copy is from before it. A read sent before the save must not land
    // after and mark that copy read again, so the page first claims a read number, as a save that handed back its row
    // does.
    expect(editorProps()).toMatch(
      /onSettingsUnknown=\{\(\) => \{[^}]*?claimLocalWrite\(settingsReads\);\s*setSettingsReadFor\(null\);/,
    );
  });

  it("reads them again when a save's row could not be read back, even if the editor has closed", () => {
    // The claim drops a read already out, which may carry the newer row, and the editor's own read runs only while it
    // is open. So the page sends a fresh read after the claim; refreshStatus numbers it when it is sent, so it lands.
    expect(editorProps()).toMatch(
      /onSettingsUnknown=\{\(\) => \{[^}]*?claimLocalWrite\(settingsReads\);\s*setSettingsReadFor\(null\);(?:\s*\/\/[^\n]*)*\s*void refreshStatus\(\);\s*\}\}/,
    );
    expect(refreshStatusBody()).toMatch(
      /^\s*if \(!game\) return;\s*if \(leavingRef\.current\) return;[\s\S]*?const settingsReadNo = \+\+settingsReads\.sent;/,
    );
  });
});
