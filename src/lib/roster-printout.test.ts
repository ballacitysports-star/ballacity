import { describe, expect, it } from "vitest";
import {
  PRINTOUT_GUARDIANS_READ_FAILED,
  PRINTOUT_NOT_SENT,
  PRINTOUT_ROSTER_READ_FAILED,
} from "./roster-printout";

describe("roster printout words", () => {
  it("are the sentences emailRosterPrintout throws when it sent nothing", () => {
    expect(PRINTOUT_ROSTER_READ_FAILED).toBe(
      "Couldn't load the roster, so no emails were sent. Please try again.",
    );
    expect(PRINTOUT_GUARDIANS_READ_FAILED).toBe(
      "Couldn't check guardians, so no emails were sent. Please try again.",
    );
    expect([...PRINTOUT_NOT_SENT]).toEqual([
      PRINTOUT_ROSTER_READ_FAILED,
      PRINTOUT_GUARDIANS_READ_FAILED,
    ]);
  });
});
