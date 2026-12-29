import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Who writes the feed preferences copy, pinned from source, since rendering onboarding and profile edit pulls in the
 * router, Supabase and the profile forms. The copy's owner decides whether an account with no saved row adopts it
 * (src/hooks/use-feed-prefs-sync.ts): the feed's sync claims a copy never synced for the signed-in account when that
 * account's first read is sent, and marks another account's copy as one whose owner cannot be read. A screen that
 * writes the copy without the sync must claim it for its signed-in account before it writes, as a statement that runs
 * whenever the write does, or another account with no saved row on this device adopts what was set there. Its save
 * awaits the network first, so it must also check, right before the claim, that the browser client still holds that
 * account, or a save that resumes after an account switch writes into the next account's copy while that account's
 * first read is out. Both screens do this through setFeedPrefsWhileClientHolds in src/lib/user-prefs-store.ts.
 * src/hooks/use-feed-prefs-sync.test.tsx tests what a claimed copy does and what that step writes.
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
/** The feed, which runs the sync, and the sheet it renders. They change the copy only through `useShownFeedPrefs`. */
const FEED = ["src/routes/_tabs.feed.tsx", "src/components/feed/FeedPreferencesSheet.tsx"];
/** `useShownFeedPrefs`, and the feed's default sports, applied after the sync's answer. */
const FEED_WRITES = "src/lib/default-sports.ts";
/** The screens that write the copy without the sync. */
const OUTSIDE_FEED = ["src/routes/onboarding.welcome.tsx", "src/routes/profile.edit.tsx"];

/** The variable each screen outside the feed holds its signed-in account in. */
const SIGNED_IN: Record<string, string> = {
  "src/routes/onboarding.welcome.tsx": "user",
  "src/routes/profile.edit.tsx": "profileUser",
};
/**
 * The step a screen outside the feed writes the copy with, awaited, for an account: it checks, claims and writes. The
 * screen may keep its answer, whether the copy was written.
 */
const HELD_WRITE = /^\s*(?:const \w+ = )?await setFeedPrefsWhileClientHolds\((\w+)\.id, /;
/** A claim: a statement on its own line, for an account. */
const CLAIM = /^(\s*)claimFeedPrefsCopy\((\w+)\);$/;
/** The check of the account the browser client holds, awaited. */
const GET_SESSION = /\bawait supabase\.auth\.getSession\(\)/;

const files = sources("src");
const writers = files.filter(
  (file) =>
    !STORE_AND_SYNC.includes(file) && /\bsetFeedPrefs(For|WhileClientHolds)?\b/.test(read(file)),
);

/** The source of an exported function of the store, from its signature to its closing brace. */
function storeFunction(name: string): string[] {
  const lines = read("src/lib/user-prefs-store.ts").split("\n");
  const start = lines.findIndex((line) => line.startsWith(`export async function ${name}(`));
  expect(start, name).toBeGreaterThanOrEqual(0);
  const end = lines.findIndex((line, at) => at > start && line === "}");
  return lines.slice(start, end + 1);
}

describe("the screens that write the feed preferences copy", () => {
  it("are the feed and the screens listed as outside it", () => {
    expect([...writers].sort()).toEqual([FEED_WRITES, ...OUTSIDE_FEED].sort());
    const feedWriters = files.filter(
      (file) => file !== FEED_WRITES && /\buseShownFeedPrefs\(/.test(read(file)),
    );
    expect(feedWriters).toEqual([FEED[0]]);
  });

  it("run the sync on the feed, and the sheet is rendered only by the feed", () => {
    expect(read("src/routes/_tabs.feed.tsx")).toMatch(/\buseFeedPrefsSync\(\);/);
    const sheetImporters = files.filter((file) =>
      /from\s+["'][^"']*\/FeedPreferencesSheet["']/.test(read(file)),
    );
    expect(sheetImporters).toEqual(["src/routes/_tabs.feed.tsx"]);
  });

  it("apply the profile's sports only on the feed, and only once the sync's read has answered", () => {
    const users = files.filter(
      (file) => file !== FEED_WRITES && /\buseFeedSportDefault\(/.test(read(file)),
    );
    expect(users).toEqual(["src/routes/_tabs.feed.tsx"]);
    const feed = read("src/routes/_tabs.feed.tsx");
    const answered = /const (\w+) = useFeedPrefsSync\(\);/.exec(feed)?.[1];
    expect(answered).toBeDefined();
    expect(feed.match(/\buseFeedSportDefault\((\w+)\)/)?.[1]).toBe(answered);
  });

  it("say the sports were picked in every write of the feed and its sheet that sets them", () => {
    for (const file of FEED) {
      const src = read(file);
      // Each object literal passed to a setter that names the sports list.
      const writes = [...src.matchAll(/\b(?:changePrefs|change|patch)\(\{([^;]*?)\}\);/g)]
        .map((m) => m[1])
        .filter((body) => /\bpreferredSports:/.test(body));
      expect(writes.length, file).toBeGreaterThan(0);
      for (const body of writes) expect(body, file).toMatch(/\bsportsPicked: true\b/);
    }
  });

  it("write the copy outside the feed only through the step that checks the account, for the signed-in account", () => {
    for (const file of OUTSIDE_FEED) {
      const lines = read(file).split("\n");
      // No write or claim of their own: either would skip the check of the account the browser client holds.
      for (const [at, line] of lines.entries()) {
        expect(line, `${file}:${at + 1}`).not.toMatch(
          /\b(setFeedPrefs|setFeedPrefsFor|claimFeedPrefsCopy)\(/,
        );
      }
      const steps = lines.filter((line) => /\bsetFeedPrefsWhileClientHolds\(/.test(line));
      expect(steps.length, file).toBeGreaterThan(0);
      for (const step of steps) {
        // Awaited, as a statement, for the account the screen's save was made for.
        expect(step, file).toMatch(HELD_WRITE);
        expect(HELD_WRITE.exec(step)![1], `${file}: ${step}`).toBe(SIGNED_IN[file]);
      }
    }
  });

  it("check that the browser client still holds the account right before the claim, then claim and write", () => {
    const body = storeFunction("setFeedPrefsWhileClientHolds");
    // The account the step is for: its first parameter.
    const account = /^export async function setFeedPrefsWhileClientHolds\(\s*(\w+): string,/.exec(
      body.join("\n"),
    )?.[1];
    expect(account, body.slice(0, 2).join("\n")).toBe("userId");
    const claims = body.flatMap((line, at) => (CLAIM.test(line) ? [at] : []));
    expect(claims, "one claim").toHaveLength(1);
    const claim = claims[0]!;
    const [, indent, claimed] = CLAIM.exec(body[claim]!)!;
    expect(claimed).toBe(account);
    // Back from the claim to the awaited check, with nothing else awaited in between. On the way, a different account
    // or none makes the step return before the claim.
    let at = claim - 1;
    let returnsUnlessHeld = false;
    while (at >= 0 && !GET_SESSION.test(body[at]!)) {
      expect(body[at], `line ${at + 1}`).not.toMatch(/\bawait\b/);
      if (new RegExp(`\\.session\\?\\.user\\?\\.id !== ${account}\\) return\\b`).test(body[at]!)) {
        returnsUnlessHeld = true;
      }
      at--;
    }
    expect(at, "an awaited getSession before the claim").toBeGreaterThanOrEqual(0);
    expect(returnsUnlessHeld, "returns before the claim unless the client holds the account").toBe(
      true,
    );
    // The write is the line right after the claim, at its indentation, and sets a value worked out from `next` after
    // the check and before the claim, given the copy as it is then (not one read before the check): nothing runs or is
    // awaited between the claim and the write, and a `next` that throws leaves the copy unclaimed.
    const write = body.findIndex((line, i) => i > claim && /\bsetFeedPrefs\(/.test(line));
    expect(write, "the write right after the claim").toBe(claim + 1);
    const value = new RegExp(`^${indent}setFeedPrefs\\((\\w+)\\);$`).exec(body[write]!)?.[1];
    expect(value, body[write]).toBeDefined();
    const workedOut = new RegExp(`^\\s*${value} = next\\(getFeedPrefsSnapshot\\(\\)\\);$`);
    expect(
      body.slice(at + 1, claim).some((line) => workedOut.test(line)),
      `${value} = next(getFeedPrefsSnapshot()); between the check and the claim`,
    ).toBe(true);
  });
});
