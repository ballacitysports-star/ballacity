import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Who writes the feed preferences copy, pinned from source, since rendering onboarding and profile edit pulls in the
 * router, Supabase and the profile forms. The copy's owner decides whether an account with no saved row adopts it
 * (src/hooks/use-feed-prefs-sync.ts): the feed's sync claims a copy never synced for the signed-in account when that
 * account's first read is sent, and marks another account's copy as one whose owner cannot be read. A screen that
 * writes the copy without the sync must claim it for the signed-in account before it writes, as a statement that runs
 * whenever the write does, or another account with no saved row on this device adopts what was set there.
 * src/hooks/use-feed-prefs-sync.test.tsx tests what a claimed copy does.
 */

// Source assertions must not be satisfied by a commented-out line.
const stripComments = (src: string) =>
  src.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/(^|\s)\/\/[^\n]*/g, "$1");
const read = (file: string) => stripComments(readFileSync(file, "utf8"));

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sources(path);
    return /\.(ts|tsx)$/.test(name) && !/\.test\./.test(name) ? [path] : [];
  });
}

/** The store, which defines the setters, and the sync, which sets the copy as an account's when its read answers. */
const STORE_AND_SYNC = ["src/lib/user-prefs-store.ts", "src/hooks/use-feed-prefs-sync.ts"];
/** The feed, which runs the sync, and the sheet it renders. */
const FEED = ["src/routes/_tabs.feed.tsx", "src/components/feed/FeedPreferencesSheet.tsx"];
/** The screens that write the copy without the sync. */
const OUTSIDE_FEED = ["src/routes/onboarding.welcome.tsx", "src/routes/profile.edit.tsx"];

/** The claim as onboarding and profile edit make it: a statement on its own line, for the signed-in account. */
const CLAIM = /^(\s*)claimFeedPrefsCopy\((user|profileUser)\.id\);$/m;
/** The variable each screen outside the feed holds its signed-in account in. */
const SIGNED_IN: Record<string, string> = {
  "src/routes/onboarding.welcome.tsx": "user",
  "src/routes/profile.edit.tsx": "profileUser",
};

const files = sources("src");
const writers = files.filter(
  (file) => !STORE_AND_SYNC.includes(file) && /\bsetFeedPrefs(For)?\b/.test(read(file)),
);

describe("the screens that write the feed preferences copy", () => {
  it("are the feed and the screens listed as outside it", () => {
    expect([...writers].sort()).toEqual([...FEED, ...OUTSIDE_FEED].sort());
  });

  it("run the sync on the feed, and the sheet is rendered only by the feed", () => {
    expect(read("src/routes/_tabs.feed.tsx")).toMatch(/\buseFeedPrefsSync\(\);/);
    const sheetImporters = files.filter((file) =>
      /from\s+["'][^"']*\/FeedPreferencesSheet["']/.test(read(file)),
    );
    expect(sheetImporters).toEqual(["src/routes/_tabs.feed.tsx"]);
  });

  it("claim the copy for the signed-in account just before each write outside the feed", () => {
    for (const file of OUTSIDE_FEED) {
      const lines = read(file).split("\n");
      const writes = lines.flatMap((line, at) => (/\bsetFeedPrefs(For)?\(/.test(line) ? [at] : []));
      expect(writes.length, file).toBeGreaterThan(0);
      for (const write of writes) {
        const indent = /^\s*/.exec(lines[write]!)![0];
        // Back from the write, over statements at its own indentation and nothing awaited, to the claim: a statement of
        // its own for the screen's signed-in account, at the write's indentation, so it runs whenever the write does.
        let at = write - 1;
        while (at >= 0 && !CLAIM.test(lines[at]!)) {
          const line = lines[at]!;
          if (line.trim()) {
            expect(/^\s*/.exec(line)![0], `${file}:${at + 1} ${line}`).toBe(indent);
            expect(line, `${file}:${at + 1}`).not.toMatch(/\bawait\b/);
          }
          at--;
        }
        expect(at, file).toBeGreaterThanOrEqual(0);
        const [, claimIndent, account] = CLAIM.exec(lines[at]!)!;
        expect(claimIndent, `${file}:${at + 1}`).toBe(indent);
        expect(account, `${file}:${at + 1}`).toBe(SIGNED_IN[file]);
      }
    }
  });
});
