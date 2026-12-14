import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { profileToggleOffered } from "@/lib/recaps";

/**
 * A reel held by the safety check stays off the profile, so its card does not offer
 * "Show on profile". Whether the toggle is offered is profileToggleOffered's call, tested
 * here directly. The Reels tab is too large to render, so its source is read as text, as
 * tabs-live-channels.test.ts does, and checked for this much: the one menu item that calls
 * toggleHidden is written under profileToggleOffered alone; toggleHidden is named twice (its
 * definition and that item); "Show on profile" is written once; setReelHidden is named twice
 * (its import and its call); and setReelsHidden is not named at all.
 */
const reels = readFileSync("src/routes/_tabs.reels.tsx", "utf8");
const profile = readFileSync("src/routes/_tabs.profile.tsx", "utf8");

const HIDDEN_AT = "2026-12-01T11:00:00Z";

describe("profileToggleOffered", () => {
  it("does not offer the toggle for a held reel that is hidden", () => {
    expect(profileToggleOffered({ status: "blocked", hidden_at: HIDDEN_AT })).toBe(false);
  });

  it("still offers Hide for a held reel that is on the profile", () => {
    expect(profileToggleOffered({ status: "blocked", hidden_at: null })).toBe(true);
    expect(profileToggleOffered({ status: "blocked" })).toBe(true);
  });

  it("offers Show for any other hidden reel", () => {
    for (const status of ["completed", "failed", "processing"]) {
      expect(profileToggleOffered({ status, hidden_at: HIDDEN_AT })).toBe(true);
    }
  });

  it("offers Hide for any other reel on the profile", () => {
    expect(profileToggleOffered({ status: "completed", hidden_at: null })).toBe(true);
  });

  it("offers nothing for a draft or a family post", () => {
    expect(profileToggleOffered({ status: "completed", hidden_at: null }, { draft: true })).toBe(
      false,
    );
    expect(
      profileToggleOffered({ status: "completed", hidden_at: HIDDEN_AT, subject_child_id: "c1" }),
    ).toBe(false);
  });
});

describe("Reels tab source: the card's Hide / Show on profile item", () => {
  /** The line each Hide / Show on profile menu item is rendered under. */
  const guards = () =>
    [
      ...reels.matchAll(
        /\n([^\n]*)\n\s*<DropdownMenuItem onSelect=\{\(\) => void toggleHidden\(\)\}>/g,
      ),
    ].map((m) => m[1].trim());

  it("is written once, under profileToggleOffered alone", () => {
    expect(guards()).toEqual(["{profileToggleOffered(reel, { draft: isDraft }) && ("]);
  });

  it("uses toggleHidden only in that item, writes Show on profile once, and never names setReelsHidden", () => {
    // The definition and the one guarded call.
    expect(reels.match(/\btoggleHidden\b/g)).toHaveLength(2);
    expect(reels.match(/Show on profile/g)).toHaveLength(1);
    // The import and the one call.
    expect(reels.match(/\bsetReelHidden\b/g)).toHaveLength(2);
    // The bulk call has no place on a single reel's card.
    expect(reels).not.toMatch(/\bsetReelsHidden\b/);
  });
});

describe("Profile tab: bulk show again", () => {
  it("keeps its failure words for anything that is not a held reel", () => {
    expect(profile).toContain(
      'toast.error(userErrorMessage(e, "Couldn\'t update the selected reels. Please try again."));',
    );
  });

  it("source: goes through setSelectedReelsHidden, which reloads the list after a failure", () => {
    expect(profile).toContain(
      'await setSelectedReelsHidden(reelIds, action === "hide", onChanged);',
    );
    expect(profile).not.toMatch(/\bsetReelsHidden\b/);
  });
});
