// @vitest-environment jsdom
import { act } from "react";
import { beforeEach, describe, expect, it } from "vitest";
import { cleanup, renderHook } from "@testing-library/react";
import {
  clearRememberedVisibility,
  clearStayHidden,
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
const KEY = (id: string) => `ballacity.shown-to-before-hide.${id}`;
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

  it("restores Everyone only for a member who had chosen it before hiding", () => {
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

  it("for Everyone, says an account is not needed, and that upcoming games stay with signed-in members", () => {
    expect(nowVisibleMessage("public", true)).toBe(
      "Anyone can now see your name and profile, even without an account. Signed-in members also see your upcoming games.",
    );
    expect(nowVisibleMessage("public", false)).toBe(
      "Anyone can now see your name and profile, even without an account.",
    );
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

  it("clears", () => {
    rememberVisibility("u1", "public");
    clearRememberedVisibility("u1");
    expect(readRememberedVisibility("u1")).toBe(null);
  });

  it("never reads the key the old Show wrote: a public stored there was not the member's choice", () => {
    window.localStorage.setItem(OLD_KEY("u1"), "public");
    expect(readRememberedVisibility("u1")).toBe(null);
    expect(visibilityAfterShow(readRememberedVisibility("u1"))).toBe("members");
  });

  it("writes under its own key, and clearing removes the old key too", () => {
    window.localStorage.setItem(OLD_KEY("u1"), "public");
    rememberVisibility("u1", "public");
    expect(window.localStorage.getItem(KEY("u1"))).toBe("public");
    clearRememberedVisibility("u1");
    expect(window.localStorage.getItem(KEY("u1"))).toBe(null);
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
  it("hiding remembers what was in force and counts as choosing to stay hidden", () => {
    recordVisibilityChoice("u1", "public", "private");
    expect(readRememberedVisibility("u1")).toBe("public");
    expect(readStayHidden("u1")).toBe(true);
    // What Show would now set and say.
    expect(showProfileLabel(visibilityAfterShow(readRememberedVisibility("u1")))).toBe(
      "Show to everyone",
    );
  });

  it("hiding from signed-in members remembers that", () => {
    recordVisibilityChoice("u1", "members", "private");
    expect(readRememberedVisibility("u1")).toBe("members");
    expect(readStayHidden("u1")).toBe(true);
  });

  it("saving Only me over Only me keeps what was remembered, and still counts as staying hidden", () => {
    rememberVisibility("u1", "public");
    recordVisibilityChoice("u1", "private", "private");
    expect(readRememberedVisibility("u1")).toBe("public");
    expect(readStayHidden("u1")).toBe(true);
  });

  it("showing clears both memories, and the old key", () => {
    window.localStorage.setItem(OLD_KEY("u1"), "public");
    recordVisibilityChoice("u1", "public", "private");
    recordVisibilityChoice("u1", "private", "members");
    expect(readRememberedVisibility("u1")).toBe(null);
    expect(readStayHidden("u1")).toBe(false);
    expect(window.localStorage.getItem(OLD_KEY("u1"))).toBe(null);
  });

  it("moving between two shown settings clears them too", () => {
    recordVisibilityChoice("u1", "public", "private");
    recordVisibilityChoice("u1", "members", "public");
    expect(readRememberedVisibility("u1")).toBe(null);
    expect(readStayHidden("u1")).toBe(false);
  });

  it("touches only that account", () => {
    recordVisibilityChoice("u2", "public", "private");
    recordVisibilityChoice("u1", "private", "members");
    expect(readRememberedVisibility("u2")).toBe("public");
    expect(readStayHidden("u2")).toBe(true);
  });
});
