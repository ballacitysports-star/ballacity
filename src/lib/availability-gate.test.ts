import { describe, expect, it } from "vitest";
import {
  availabilityGateMessage,
  availabilityGateReason,
  canStartQuickPost,
  quickPostStep,
} from "./availability-gate";

/**
 * The posting rule and what follows from it. The rule: a signed-in member acting as their player (or trainer)
 * profile, with a name and at least one sport that has a level. Since change 4 the "I'm available" sheet asks for a
 * missing sport and level itself, so it may open for that one case; a missing name still needs Edit profile.
 */
const LEVEL = { system: "Level", tier: "Rec League" };
const named = (sports: { level?: { tier?: string } | null }[]) => ({ name: "Sam", sports });

describe("availabilityGateReason", () => {
  it("signed out comes first, whatever else is known", () => {
    expect(
      availabilityGateReason({ signedIn: false, activeKind: "team", profile: named([]) }),
    ).toEqual({ reason: "signed_out", missing: { name: false, sportLevel: false } });
  });

  it("a team, gym or guardian profile is the wrong profile; player and trainer are not", () => {
    for (const kind of ["team", "gym", "guardian"]) {
      expect(
        availabilityGateReason({ signedIn: true, activeKind: kind, profile: named([]) }).reason,
      ).toBe("wrong_profile");
    }
    for (const kind of ["player", "trainer", null]) {
      expect(
        availabilityGateReason({
          signedIn: true,
          activeKind: kind,
          profile: named([{ level: LEVEL }]),
        }).reason,
      ).toBeNull();
    }
  });

  it("the wrong profile reports nothing missing: that is the player profile's question", () => {
    expect(
      availabilityGateReason({ signedIn: true, activeKind: "team", profile: named([]) }).missing,
    ).toEqual({ name: false, sportLevel: false });
  });

  it("one sport with a level is enough, among others without", () => {
    expect(
      availabilityGateReason({
        signedIn: true,
        activeKind: "player",
        profile: named([{ level: null }, { level: LEVEL }, {}]),
      }),
    ).toEqual({ reason: null, missing: { name: false, sportLevel: false } });
  });

  it("says exactly what an incomplete profile lacks", () => {
    const check = (profile: Parameters<typeof availabilityGateReason>[0]["profile"]) =>
      availabilityGateReason({ signedIn: true, activeKind: "player", profile });
    expect(check(named([]))).toEqual({
      reason: "incomplete_profile",
      missing: { name: false, sportLevel: true },
    });
    expect(check(named([{ level: null }, {}]))).toEqual({
      reason: "incomplete_profile",
      missing: { name: false, sportLevel: true },
    });
    // A level with an empty tier is no level.
    expect(check(named([{ level: { tier: "" } }])).missing.sportLevel).toBe(true);
    expect(check({ name: "   ", sports: [{ level: LEVEL }] })).toEqual({
      reason: "incomplete_profile",
      missing: { name: true, sportLevel: false },
    });
    expect(check({ name: null, sports: [] })).toEqual({
      reason: "incomplete_profile",
      missing: { name: true, sportLevel: true },
    });
    expect(check({ name: "Sam" })).toEqual({
      reason: "incomplete_profile",
      missing: { name: false, sportLevel: true },
    });
  });

  it("no profile yet is not a refusal", () => {
    expect(availabilityGateReason({ signedIn: true, activeKind: null, profile: null })).toEqual({
      reason: null,
      missing: { name: false, sportLevel: false },
    });
  });
});

describe("canStartQuickPost", () => {
  const none = { name: false, sportLevel: false };
  it("opens for a member who may post", () => {
    expect(canStartQuickPost(null, none)).toBe(true);
  });
  it("opens for a member who lacks only a sport with a level: the sheet asks for it", () => {
    expect(canStartQuickPost("incomplete_profile", { name: false, sportLevel: true })).toBe(true);
  });
  it("stays shut for a missing name, with or without a sport", () => {
    expect(canStartQuickPost("incomplete_profile", { name: true, sportLevel: false })).toBe(false);
    expect(canStartQuickPost("incomplete_profile", { name: true, sportLevel: true })).toBe(false);
  });
  it("stays shut for a signed-out visitor and for the wrong profile", () => {
    expect(canStartQuickPost("signed_out", none)).toBe(false);
    expect(canStartQuickPost("wrong_profile", none)).toBe(false);
  });
});

describe("quickPostStep", () => {
  const step = (checking: boolean, canStartQuickPost: boolean, profilePending = false) =>
    quickPostStep({ checking, canStartQuickPost, profilePending });

  it("opens the sheet as soon as it may", () => {
    // `canStartQuickPost` is only ever true once sign-in and the profiles are known.
    expect(step(true, true)).toBe("sheet");
    expect(step(false, true)).toBe("sheet");
    expect(step(false, true, true)).toBe("sheet");
  });
  it("waits while the check loads and the sheet may not open yet", () => {
    expect(step(true, false)).toBe("wait");
  });
  it("no answer waits for the list of the member's posts: a refusal does not rest on it either", () => {
    // `loading` also covers that list. A member acting as their team would wait for it, and for its retries when it
    // fails, before being told to switch profiles.
    const postsStillLoading = {
      checking: false,
      loading: true,
      canStartQuickPost: false,
      profilePending: false,
    };
    expect(quickPostStep(postsStillLoading)).toBe("refuse");
    expect(quickPostStep({ ...postsStillLoading, canStartQuickPost: true })).toBe("sheet");
  });
  it("a refusal waits for the stored profile: this browser's copy alone does not send a member away", () => {
    expect(step(false, false, true)).toBe("wait");
    expect(step(true, false, true)).toBe("wait");
  });
  it("then explains", () => {
    expect(step(false, false)).toBe("refuse");
  });
});

describe("availabilityGateMessage", () => {
  it("names what is missing", () => {
    expect(availabilityGateMessage("incomplete_profile", { name: true, sportLevel: false })).toBe(
      "Add your name to post availability.",
    );
    expect(availabilityGateMessage("incomplete_profile", { name: true, sportLevel: true })).toBe(
      "Add your name, a sport and your level to post availability.",
    );
    expect(availabilityGateMessage("incomplete_profile", { name: false, sportLevel: true })).toBe(
      "Add your sports and level to post availability.",
    );
  });
  it("without the detail it says what it always said", () => {
    expect(availabilityGateMessage("incomplete_profile")).toBe(
      "Add your sports and level to post availability.",
    );
    expect(availabilityGateMessage("signed_out")).toBe("Sign in to post your availability.");
    expect(availabilityGateMessage("wrong_profile")).toBe(
      "Availability is posted from your player profile.",
    );
    expect(availabilityGateMessage(null)).toBe("");
  });
});
