import { describe, expect, it } from "vitest";
import { CANCEL_UNCONFIRMED, cancelThrown } from "./tryout-cancel-outcome";

const FAILED = "Couldn't cancel your signup. Please try again.";

describe("cancelThrown", () => {
  it("an auth refusal is definite: refused before anything was written", () => {
    expect(cancelThrown(new Error("Unauthorized: Invalid token"), FAILED)).toEqual({
      words: "Your session has ended. Sign in again to continue.",
      maybeSaved: false,
    });
    expect(cancelThrown(new Error("Forbidden"), FAILED)).toEqual({
      words: "You don't have permission to do that.",
      maybeSaved: false,
    });
  });

  it("any other throw may have been saved, and says so in fixed words", () => {
    for (const e of [
      new TypeError("Failed to fetch"),
      new Error('duplicate key value violates unique constraint "event_registrations_pkey"'),
      { message: "canceling statement due to statement timeout" },
      "boom",
      null,
    ]) {
      expect(cancelThrown(e, FAILED)).toEqual({ words: CANCEL_UNCONFIRMED, maybeSaved: true });
    }
  });
});
