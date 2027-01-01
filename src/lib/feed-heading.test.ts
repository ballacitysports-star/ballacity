import { describe, expect, it } from "vitest";
import { feedHeading, nearYouMi } from "@/lib/feed-heading";

describe("feedHeading", () => {
  it('says "near you" only of games that are', () => {
    expect(feedHeading("all", true)).toBe("Games near you");
    expect(feedHeading("all", false)).toBe("Upcoming games");
  });
  it("names the member's own list as theirs, near or not", () => {
    expect(feedHeading("joined", true)).toBe("Games you joined");
    expect(feedHeading("hosting", false)).toBe("Games you host");
  });
});

describe("nearYouMi", () => {
  it("is the distance filter, else how far they travel, else 25 miles", () => {
    expect(nearYouMi(10, 30)).toBe(10);
    expect(nearYouMi(null, 30)).toBe(30);
    expect(nearYouMi(null, undefined)).toBe(25);
    // What setup used to save for everybody who did not touch its slider.
    expect(nearYouMi(null, 9)).toBe(25);
  });
  it("is never more than 50 miles", () => {
    expect(nearYouMi(200, 10)).toBe(50);
    expect(nearYouMi(null, 200)).toBe(50);
  });
  it('takes the far end of the slider, "anywhere", for no distance at all', () => {
    expect(nearYouMi(12_500, 10)).toBe(10);
    expect(nearYouMi(null, 12_500)).toBe(25);
  });
});
