import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildCaption,
  buildGameShare,
  isPublicReelPath,
  normalizeHashtags,
  platformShareUrl,
  publicReelPath,
  reelDownloadName,
} from "../social-share";

const c = {
  title: "T",
  text: "Big win today",
  url: "https://x.test/a?b=1",
  hashtags: ["#hoops", "Hoops", "bad tag!"],
};

describe("social-share", () => {
  afterEach(() => vi.useRealTimers());
  it("normalizes and dedupes hashtags", () => {
    expect(normalizeHashtags(["#a", "A", "b c", ""])).toEqual(["#a", "#bc"]);
  });
  it("builds a caption with BallaCity tag", () => {
    expect(buildCaption(c)).toBe("Big win today\n#BallaCity #hoops #badtag");
    expect(buildCaption(c, { withUrl: true }).endsWith(c.url)).toBe(true);
  });
  it("encodes platform URLs", () => {
    expect(platformShareUrl("x", c)).toContain("url=https%3A%2F%2Fx.test%2Fa%3Fb%3D1");
    expect(platformShareUrl("facebook", c)).toContain("u=https%3A%2F%2Fx.test");
    expect(platformShareUrl("whatsapp", c)).toMatch(/^https:\/\/wa\.me\/\?text=/);
  });
  it("builds game share content with the canonical link and no venue", () => {
    const content = buildGameShare(
      { id: "g1", title: "Sunday Run", sport: "Flag Football", date: "2026-10-25T13:00:00Z" },
      "https://ballacity.com",
    );
    expect(content.url).toBe("https://ballacity.com/games/g1");
    expect(buildCaption(content)).toBe(
      "Come play: Sunday Run · Sun, Oct 25 · 9:00 AM\n#BallaCity #FlagFootball",
    );
  });
  it("shares a game without a sport tag when none is known", () => {
    const content = buildGameShare(
      { id: "g2", title: "Open Gym", date: "2026-10-25T04:00:00Z", allDay: true },
      "https://x.test",
    );
    expect(buildCaption(content)).toBe("Come play: Open Gym · Sun, Oct 25 (all day)\n#BallaCity");
  });
  it("names the date of a game that is today or tomorrow, because it may be read on a later day", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-24T16:00:00Z")); // Saturday noon in New York
    const text = (date: string) =>
      buildGameShare({ id: "g1", title: "Run", date }, "https://x.test").text;
    expect(text("2026-10-24T22:00:00Z")).toBe("Come play: Run · Sat, Oct 24 · 6:00 PM");
    expect(text("2026-10-25T22:00:00Z")).toBe("Come play: Run · Sun, Oct 25 · 6:00 PM");
  });
  it("truncates long X text", () => {
    const long = { ...c, text: "a".repeat(500) };
    const text = decodeURIComponent(platformShareUrl("x", long).split("text=")[1].split("&url")[0]);
    expect(text.length).toBeLessThanOrEqual(220);
  });
  it("builds safe reel download names", () => {
    expect(reelDownloadName("Big Win! Café 3-pointer", "u/abc/clip.MOV")).toBe(
      "big-win-cafe-3-pointer.mov",
    );
    expect(reelDownloadName("🔥🔥", "u/abc/clip")).toBe("ballacity-reel.mp4");
    expect(reelDownloadName("a".repeat(100), "x.mp4")).toBe(`${"a".repeat(60)}.mp4`);
  });
  it("opens a shared reel page to signed-out visitors, but not the reels tab", () => {
    const id = "6f1c2a9e-1b2c-4d3e-8f90-123456789abc";
    expect(publicReelPath(id)).toBe(`/reels/${id}`);
    expect(isPublicReelPath(publicReelPath(id))).toBe(true);
    expect(isPublicReelPath(`/reels/${id}/`)).toBe(true);
    // The studio tab and anything deeper stay behind sign-in.
    expect(isPublicReelPath("/reels")).toBe(false);
    expect(isPublicReelPath("/reels/")).toBe(false);
    expect(isPublicReelPath(`/reels/${id}/edit`)).toBe(false);
    expect(isPublicReelPath(`/reelsx/${id}`)).toBe(false);
    expect(isPublicReelPath(`/x/reels/${id}`)).toBe(false);
  });
});
