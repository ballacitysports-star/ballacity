import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AvailabilityRule, DayOverride } from "./availability-resolve";
import { validateOverrides, validateRules } from "./availability-slots";
import { TeamPatch } from "./teams.functions";

const VENUE = "120 Peachtree St, Atlanta, GA, USA";
const venues = [VENUE];

function rule(patch: Partial<AvailabilityRule> = {}): AvailabilityRule {
  return {
    id: "r-1",
    label: "",
    weekdays: ["tue", "thu"],
    start: "17:00",
    end: "20:00",
    venue: VENUE,
    freq: "weekly",
    interval: 1,
    anchorDate: "2026-10-23",
    ...patch,
  };
}
const closed = (date: string): DayOverride => ({ date, closed: true, windows: [] });
const open = (date: string, venue = VENUE): DayOverride => ({
  date,
  windows: [{ start: "09:00", end: "11:00", venue }],
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date(2026, 11, 24, 9, 0) });
});
afterEach(() => {
  vi.useRealTimers();
});

describe("validateRules: a start date that has passed", () => {
  const past = { index: 0, message: "Start date is in the past." };

  it("is accepted when the rule was saved with it", () => {
    expect(validateRules([rule()], venues, [rule()])).toBeNull();
    // Other parts of a running rule can change.
    expect(
      validateRules([rule({ start: "18:00", weekdays: ["mon"], label: "Hitting" })], venues, [
        rule(),
      ]),
    ).toBeNull();
  });

  it("is refused on a new rule, also next to a saved one that started the same day", () => {
    expect(validateRules([rule()], venues)).toEqual(past);
    expect(validateRules([rule(), rule({ id: "r-2" })], venues, [rule()])).toEqual({
      ...past,
      index: 1,
    });
  });

  it("is refused when it replaces the saved one, in either direction", () => {
    expect(validateRules([rule({ anchorDate: "2026-10-22" })], venues, [rule()])).toEqual(past);
    expect(validateRules([rule({ anchorDate: "2026-12-23" })], venues, [rule()])).toEqual(past);
    expect(validateRules([rule({ anchorDate: "2026-12-24" })], venues, [rule()])).toBeNull();
  });

  it("does not excuse any other problem of a saved rule", () => {
    const check = (patch: Partial<AvailabilityRule>) =>
      validateRules([rule(patch)], venues, [rule(patch)])?.message;
    expect(check({ weekdays: [] })).toBe("Pick at least one weekday.");
    expect(check({ end: "16:00" })).toBe("End time must be after start time.");
    expect(check({ until: "2026-10-01" })).toBe("End date is before the start date.");
    expect(check({ venue: "Somewhere else, Atlanta" })).toBe(
      "Pick a venue from your verified list.",
    );
  });
});

// The limit is today + 6 months, and it moves back once a year: Aug 31 + 6 months is Mar 3, Sep 1 + 6 months is Mar 1.
describe("the 6-month limit, the day after it moved back", () => {
  beforeEach(() => {
    vi.setSystemTime(new Date(2026, 8, 1, 9, 0));
  });
  const last = "2027-03-03";

  it("accepts the dates a rule was saved with, and refuses the same dates on a new one", () => {
    const starts = rule({ anchorDate: last });
    expect(validateRules([starts], venues, [starts])).toBeNull();
    expect(validateRules([starts], venues)?.message).toBe(
      "Start date is beyond the 6-month horizon.",
    );
    const ends = rule({ anchorDate: "2026-09-01", until: last });
    expect(validateRules([ends], venues, [ends])).toBeNull();
    expect(validateRules([ends], venues, [rule({ anchorDate: "2026-09-01" })])?.message).toBe(
      "End date is beyond the 6-month horizon.",
    );
  });

  it("accepts a saved date exception, and refuses a new one", () => {
    expect(validateOverrides([closed(last)], venues, [closed(last)])).toBeNull();
    expect(validateOverrides([closed(last)], venues)?.message).toBe("Only up to 6 months out.");
  });
});

describe("validateOverrides: a date that has passed", () => {
  it("is accepted when it was saved, and refused when it is new", () => {
    expect(validateOverrides([closed("2026-11-26")], venues, [closed("2026-11-26")])).toBeNull();
    expect(
      validateOverrides([closed("2026-11-26"), closed("2026-12-01")], venues, [
        closed("2026-11-26"),
      ]),
    ).toEqual({ index: 1, message: "Date is in the past." });
  });

  // The calendar can't open a past day, so a problem on it could never be fixed.
  it("never blocks a save, also when its venue has been removed since", () => {
    const old = open("2026-11-26", "Old gym, Atlanta");
    expect(validateOverrides([old], venues, [old])).toBeNull();
  });

  it("does not excuse a saved date that is still to come", () => {
    const next = open("2026-12-26", "Old gym, Atlanta");
    expect(validateOverrides([next], venues, [next])).toEqual({
      index: 0,
      message: "Pick a venue from your verified list.",
    });
  });
});

describe("the server's checks on a trainer page (TeamPatch)", () => {
  it("accept a running schedule and a date exception that has passed", () => {
    const sent = {
      id: "c-1",
      venue_addresses: venues,
      verified_venues: [VENUE.toLowerCase()],
      availability_rules: [rule()],
      availability_overrides: [closed("2026-11-26")],
    };
    expect(TeamPatch.parse(sent)).toMatchObject(sent);
  });
});
