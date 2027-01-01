// @vitest-environment jsdom
import { act } from "react";
import { beforeEach, describe, expect, it } from "vitest";
import { cleanup, renderHook } from "@testing-library/react";
import { isPublicForViewer } from "./root-gate";
import {
  clearStayHidden,
  forgetVisibilityPick,
  isProfileHidden,
  nowVisibleMessage,
  readRememberedVisibility,
  readStayHidden,
  recordVisibilityChoice,
  rememberStayHidden,
  rememberVisibility,
  showProfileLabel,
  useStayHidden,
  visibilityAfterShow,
  whatShowingOpens,
} from "./profile-visibility";

/** The key Hide wrote before Show was changed. Its values must never decide what Show sets. */
const OLD_KEY = (id: string) => `ballacity.visibility-before-hide.${id}`;
const KEY = (id: string) => `ballacity.picked-shown-to.${id}`;
const STAY_KEY = (id: string) => `ballacity.stay-hidden.${id}`;

beforeEach(() => {
  cleanup();
  window.localStorage.clear();
});

describe("isProfileHidden", () => {
  it("is hidden only when visibility is Only me", () => {
    expect(isProfileHidden("private")).toBe(true);
    expect(isProfileHidden("members")).toBe(false);
    expect(isProfileHidden("public")).toBe(false);
  });
});

describe("visibilityAfterShow", () => {
  it("shows to signed-in members when nothing was remembered: Show never makes a profile public unasked", () => {
    expect(visibilityAfterShow(null)).toBe("members");
    expect(visibilityAfterShow(undefined)).toBe("members");
    expect(visibilityAfterShow("")).toBe("members");
    expect(visibilityAfterShow("nonsense")).toBe("members");
  });

  it("restores signed-in members", () => {
    expect(visibilityAfterShow("members")).toBe("members");
  });

  it("goes back to Everyone only for a member whose own pick of Everyone was written down", () => {
    expect(visibilityAfterShow("public")).toBe("public");
  });

  it("never restores to Only me", () => {
    expect(visibilityAfterShow("private")).toBe("members");
  });
});

describe("showProfileLabel", () => {
  it("says who the profile will be shown to", () => {
    expect(showProfileLabel("members")).toBe("Show to signed-in members");
    expect(showProfileLabel("public")).toBe("Show to everyone");
  });
});

describe("nowVisibleMessage", () => {
  it("names signed-in members, and their view of upcoming games only while games are shared", () => {
    expect(nowVisibleMessage("members", true)).toBe(
      "Signed-in members can now see your name and profile, including your upcoming games.",
    );
    expect(nowVisibleMessage("members", false)).toBe(
      "Signed-in members can now see your name and profile.",
    );
  });

  // The player card of a profile shown to everyone needs no account (/player-card) and lists the member's upcoming
  // games that are public themselves. So the sentence must not say those stay with signed-in members.
  it("for Everyone, says an account is not needed, for the upcoming public games as well", () => {
    expect(nowVisibleMessage("public", true)).toBe(
      "Anyone can now see your name and profile, even without an account, including your upcoming public games.",
    );
    expect(nowVisibleMessage("public", false)).toBe(
      "Anyone can now see your name and profile, even without an account.",
    );
    expect(nowVisibleMessage("public", true)).not.toMatch(/signed-in members/i);
  });

  // What that sentence rests on is tested where it is decided. The card opens without an account: below. Only a
  // profile shown to everyone has a card, and it lists the member's upcoming public games while games are shared:
  // "the public player card" and "what a member hid, on the public player card" in minor-privacy-floor.test.ts,
  // and public-game-privacy.test.ts for which games count as public.
  it("the player card of a profile shown to everyone opens without an account", () => {
    expect(isPublicForViewer("/player-card/u1", false)).toBe(true);
  });
});

describe("whatShowingOpens", () => {
  it("says the name others will read and what the profile carries", () => {
    expect(whatShowingOpens("Dana Lee", true)).toBe(
      "If you show it, signed-in members see \u201cDana Lee\u201d and can open your profile: your age, teams and upcoming games included.",
    );
  });

  it("leaves upcoming games out while games are not shared", () => {
    expect(whatShowingOpens("Dana Lee", false)).toBe(
      "If you show it, signed-in members see \u201cDana Lee\u201d and can open your profile: your age and teams included.",
    );
  });

  it("says your name when the name is not known", () => {
    for (const none of [null, undefined, "", "   "]) {
      expect(whatShowingOpens(none, false)).toBe(
        "If you show it, signed-in members see your name and can open your profile: your age and teams included.",
      );
    }
  });

  it("trims the name", () => {
    expect(whatShowingOpens("  Dana  ", false)).toContain("see \u201cDana\u201d and");
  });
});

describe("remembered visibility", () => {
  it("round-trips per user", () => {
    rememberVisibility("u1", "members");
    expect(readRememberedVisibility("u1")).toBe("members");
    expect(readRememberedVisibility("u2")).toBe(null);
  });

  it("does not remember a hidden profile as the thing to restore", () => {
    rememberVisibility("u1", "private");
    expect(readRememberedVisibility("u1")).toBe(null);
  });

  it("a later pick replaces an earlier one", () => {
    rememberVisibility("u1", "public");
    rememberVisibility("u1", "members");
    expect(readRememberedVisibility("u1")).toBe("members");
  });

  it("never reads the key the old Show wrote: a public stored there was not the member's choice", () => {
    window.localStorage.setItem(OLD_KEY("u1"), "public");
    expect(readRememberedVisibility("u1")).toBe(null);
    expect(visibilityAfterShow(readRememberedVisibility("u1"))).toBe("members");
  });

  // For a pick of signed-in members that cannot be written down as a choice (its save may not have been stored, or
  // the member is not known to be an adult): an earlier Everyone must not outlive it.
  it("a pick can be taken back: Show then offers signed-in members", () => {
    rememberVisibility("u1", "public");
    rememberVisibility("u2", "public");
    forgetVisibilityPick("u1");
    expect(readRememberedVisibility("u1")).toBeNull();
    expect(visibilityAfterShow(readRememberedVisibility("u1"))).toBe("members");
    // That account only, and nothing else about it.
    expect(readRememberedVisibility("u2")).toBe("public");
    rememberStayHidden("u1");
    forgetVisibilityPick("u1");
    expect(readStayHidden("u1")).toBe(true);
    // With nothing written down it is a no-op.
    forgetVisibilityPick("u3");
    expect(readRememberedVisibility("u3")).toBeNull();
  });

  it("writes under its own key, and takes the old key away", () => {
    window.localStorage.setItem(OLD_KEY("u1"), "public");
    rememberVisibility("u1", "members");
    expect(window.localStorage.getItem(KEY("u1"))).toBe("members");
    expect(window.localStorage.getItem(OLD_KEY("u1"))).toBe(null);
  });
});

describe("stay hidden", () => {
  it("is off until chosen, and kept per account", () => {
    expect(readStayHidden("u1")).toBe(false);
    rememberStayHidden("u1");
    expect(readStayHidden("u1")).toBe(true);
    expect(readStayHidden("u2")).toBe(false);
    expect(window.localStorage.getItem(STAY_KEY("u1"))).toBe("1");
  });

  it("clears", () => {
    rememberStayHidden("u1");
    clearStayHidden("u1");
    expect(readStayHidden("u1")).toBe(false);
    expect(window.localStorage.getItem(STAY_KEY("u1"))).toBe(null);
  });

  it("only its own mark counts", () => {
    window.localStorage.setItem(STAY_KEY("u1"), "true");
    expect(readStayHidden("u1")).toBe(false);
  });

  it("the hook follows the choice as it is made and cleared, for that account only", () => {
    const mine = renderHook(() => useStayHidden("u1"));
    const theirs = renderHook(() => useStayHidden("u2"));
    const nobody = renderHook(() => useStayHidden(null));
    expect(mine.result.current).toBe(false);
    act(() => rememberStayHidden("u1"));
    expect(mine.result.current).toBe(true);
    expect(theirs.result.current).toBe(false);
    expect(nobody.result.current).toBe(false);
    act(() => clearStayHidden("u1"));
    expect(mine.result.current).toBe(false);
  });

  it("the hook follows a choice made in another tab", () => {
    const { result } = renderHook(() => useStayHidden("u1"));
    act(() => {
      window.localStorage.setItem(STAY_KEY("u1"), "1");
      window.dispatchEvent(new StorageEvent("storage", { key: STAY_KEY("u1") }));
    });
    expect(result.current).toBe(true);
  });
});

describe("recordVisibilityChoice", () => {
  const showLabel = (id: string) =>
    showProfileLabel(visibilityAfterShow(readRememberedVisibility(id)));

  // The old Show made profiles public unasked, and an account with no saved setting counts as public. A member who
  // was visible to everyone for either reason never chose it, so hiding must not write "everyone" down for them.
  it("hiding writes nothing down about who the profile was shown to: being on Everyone is not choosing it", () => {
    recordVisibilityChoice("u1", "private");
    expect(readRememberedVisibility("u1")).toBe(null);
    expect(readStayHidden("u1")).toBe(true);
    expect(showLabel("u1")).toBe("Show to signed-in members");
  });

  it("a pick of Everyone is written down, kept through a Hide, and is what Show then offers", () => {
    recordVisibilityChoice("u1", "public");
    expect(readRememberedVisibility("u1")).toBe("public");
    recordVisibilityChoice("u1", "private");
    expect(readRememberedVisibility("u1")).toBe("public");
    expect(readStayHidden("u1")).toBe(true);
    expect(showLabel("u1")).toBe("Show to everyone");
    // Shown to everyone again, by that button: still their pick.
    recordVisibilityChoice("u1", "public");
    recordVisibilityChoice("u1", "private");
    expect(showLabel("u1")).toBe("Show to everyone");
  });

  it("a later pick of signed-in members replaces Everyone: Show goes back to the latest pick", () => {
    recordVisibilityChoice("u1", "public");
    recordVisibilityChoice("u1", "private");
    recordVisibilityChoice("u1", "members");
    expect(readRememberedVisibility("u1")).toBe("members");
    recordVisibilityChoice("u1", "private");
    expect(showLabel("u1")).toBe("Show to signed-in members");
  });

  it("a pick of who to be shown to ends Stay hidden, and takes the old key away", () => {
    window.localStorage.setItem(OLD_KEY("u1"), "public");
    recordVisibilityChoice("u1", "private");
    expect(readStayHidden("u1")).toBe(true);
    // Hiding alone leaves the old key where it is; it is never read.
    expect(readRememberedVisibility("u1")).toBe(null);
    recordVisibilityChoice("u1", "members");
    expect(readStayHidden("u1")).toBe(false);
    expect(window.localStorage.getItem(OLD_KEY("u1"))).toBe(null);
  });

  it("touches only that account", () => {
    recordVisibilityChoice("u2", "public");
    recordVisibilityChoice("u2", "private");
    recordVisibilityChoice("u1", "members");
    expect(readRememberedVisibility("u2")).toBe("public");
    expect(readStayHidden("u2")).toBe(true);
  });
});
