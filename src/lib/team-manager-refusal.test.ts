import { describe, expect, it } from "vitest";
import { NOT_A_TEAM_MANAGER, isTeamManagerRefusal } from "./team-manager-refusal";

describe("isTeamManagerRefusal", () => {
  it("is the manager check's no, or a sign-in refusal", () => {
    expect(isTeamManagerRefusal(new Error(NOT_A_TEAM_MANAGER))).toBe(true);
    expect(isTeamManagerRefusal(new Error("Unauthorized: No authorization header provided"))).toBe(
      true,
    );
  });

  it("is never a failed read", () => {
    expect(isTeamManagerRefusal(new Error("Couldn't load roster details. Please try again."))).toBe(
      false,
    );
    expect(isTeamManagerRefusal(new TypeError("Failed to fetch"))).toBe(false);
    expect(isTeamManagerRefusal({ message: "canceling statement due to statement timeout" })).toBe(
      false,
    );
    expect(isTeamManagerRefusal(null)).toBe(false);
    // Another page's refusal is not this one.
    expect(
      isTeamManagerRefusal(new Error("Only owners, managers and coaches can email the roster.")),
    ).toBe(false);
  });
});
