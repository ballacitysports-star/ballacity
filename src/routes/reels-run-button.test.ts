import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { REEL_MAX_ATTEMPTS, reelRunOffered } from "@/lib/recaps";

/**
 * "Try again" and "Resume processing" ask the server to run a reel again, and the server takes a reel only while it
 * has runs left. The card offers the button on the same rule, so it never offers one that does nothing. Whether it is
 * offered is reelRunOffered's call, tested here directly. The Reels tab is too large to render, so its source is read
 * as text, as reels-held-reel-menu.test.ts does.
 */
const read = (file: string) => readFileSync(file, "utf8");

describe("reelRunOffered", () => {
  it("offers a run while the reel has one left, and none after the last", () => {
    for (const status of ["failed", "processing"]) {
      expect(reelRunOffered({ status, attempts: REEL_MAX_ATTEMPTS - 1 })).toBe(true);
      expect(reelRunOffered({ status, attempts: REEL_MAX_ATTEMPTS })).toBe(false);
      expect(reelRunOffered({ status, attempts: 0 })).toBe(true);
      expect(reelRunOffered({ status })).toBe(true);
    }
  });

  it("offers none for a reel that is ready or held", () => {
    expect(reelRunOffered({ status: "completed", attempts: 1 })).toBe(false);
    expect(reelRunOffered({ status: "blocked", attempts: 1 })).toBe(false);
  });
});

describe("source: the server and the card keep the same limit", () => {
  it("the pipeline's limit is this one, and the member's run reads only reels below it", () => {
    expect(read("src/lib/reels-pipeline.server.ts")).toContain(
      "export const MAX_ATTEMPTS = REEL_MAX_ATTEMPTS;",
    );
    expect(read("src/lib/reels.functions.ts")).toMatch(
      /\.in\("status", \["processing", "failed"\]\)\s*\.lt\("attempts", MAX_ATTEMPTS\)/,
    );
  });

  it("the card writes the button once, under reelRunOffered alone", () => {
    const reels = read("src/routes/_tabs.reels.tsx");
    const guards = [
      ...reels.matchAll(
        /\n([^\n]*)\n\s*<button\n\s*onClick=\{async \(\) => \{\n\s*setRetrying\(true\);/g,
      ),
    ];
    expect(guards.map((m) => m[1].trim())).toEqual(["{reelRunOffered(reel) && ("]);
    expect(reels.match(/"Try again" : "Resume processing"/g)).toHaveLength(1);
    expect(reels.match(/\bawait onRetry\(/g)).toHaveLength(1);
  });

  it("the notice for a reel whose last run failed says what still helps", () => {
    expect(read("src/lib/reels-pipeline.server.ts")).toContain("Try uploading it again.`,");
  });
});
