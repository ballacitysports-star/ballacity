import { afterEach, describe, expect, it, vi } from "vitest";
import {
  formatAllDayDates,
  formatDatedWhen,
  formatGameEnds,
  formatGameWhen,
  formatWhen,
  formatWhenDate,
} from "./format";

const TIME_RE = /\d{1,2}:\d{2}/;

describe("formatGameWhen", () => {
  const iso = "2026-09-05T22:00:00Z";

  it("shows a clock time for timed games", () => {
    expect(formatGameWhen({ date: iso })).toMatch(/\d{1,2}:\d{2}\s?(AM|PM)/);
  });

  it("never shows a clock time for all-day games", () => {
    const label = formatGameWhen({ date: iso, allDay: true });
    expect(label).toContain("All day");
    expect(label).not.toMatch(TIME_RE);
  });

  it("treats null allDay as timed", () => {
    expect(formatGameWhen({ date: iso, allDay: null })).toMatch(TIME_RE);
  });
});

describe("formatGameEnds", () => {
  const start = "2026-09-05T22:00:00Z";
  const end = "2026-09-06T01:00:00Z";

  it("shows the end date and time for timed games", () => {
    expect(formatGameEnds({ date: start, endsAt: end })).toMatch(TIME_RE);
  });

  it("derives the end from duration when endsAt is missing", () => {
    expect(formatGameEnds({ date: start, duration: "2h" })).toMatch(/ · 8:00\sPM$/);
    expect(formatGameEnds({ date: start, duration: "90 min" })).toMatch(/ · 7:30\sPM$/);
  });

  it("shows only the end date for all-day games", () => {
    const label = formatGameEnds({ date: start, endsAt: end, allDay: true });
    expect(label).not.toMatch(TIME_RE);
    expect(label).toBe(formatWhenDate(end));
  });

  it("falls back to the start date for all-day games with no end", () => {
    const label = formatGameEnds({ date: start, allDay: true });
    expect(label).not.toMatch(TIME_RE);
    expect(label).toBe(formatWhenDate(start));
    expect(formatGameEnds({ date: "not a date", allDay: true })).toBe("Invalid Date");
  });

  it("falls back to the raw length text when no end can be computed", () => {
    expect(formatGameEnds({ date: start, duration: "TBD" })).toBe("TBD");
  });
});

// Stored from midnight to midnight, so the stored end is already the next day.
describe("formatGameEnds: an all-day game ends on its last day", () => {
  afterEach(() => vi.useRealTimers());
  const at = (iso: string) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(iso));
  };
  const saturday = { date: "2026-12-19T05:00:00Z", endsAt: "2026-12-20T05:00:00Z", allDay: true };

  it("for a one-day game, on the day, the day before and earlier", () => {
    at("2026-12-19T17:00:00Z");
    expect(formatGameWhen(saturday)).toBe("Today · All day");
    expect(formatGameEnds(saturday)).toBe("Today");
    at("2026-12-20T02:00:00Z"); // still Saturday, 9 PM
    expect(formatGameEnds(saturday)).toBe("Today");
    at("2026-12-18T17:00:00Z");
    expect(formatGameEnds(saturday)).toBe("Tomorrow");
    at("2026-12-17T17:00:00Z");
    expect(formatGameEnds(saturday)).toBe("Sat, Dec 19");
  });

  it.each([
    ["a Friday to Sunday game", "2026-12-18T05:00:00Z", "2026-12-21T05:00:00Z", "Sun, Dec 20"],
    ["midnight in California", "2026-12-19T08:00:00Z", "2026-12-20T08:00:00Z", "Sat, Dec 19"],
    ["midnight in Hawaii in summer", "2026-07-11T10:00:00Z", "2026-07-12T10:00:00Z", "Sat, Jul 11"],
    // The editor lets a host change the start's clock time, and the game stays whole days long.
    ["one day from 9 AM", "2026-12-19T14:00:00Z", "2026-12-20T14:00:00Z", "Sat, Dec 19"],
    ["three days from 9 PM", "2026-12-19T02:00:00Z", "2026-12-22T02:00:00Z", "Sun, Dec 20"],
    ["midnight and 90 minutes long", "2026-12-19T05:00:00Z", "2026-12-19T06:30:00Z", "Sat, Dec 19"],
    ["Friday 6 PM to Sunday 7 AM", "2026-12-18T23:00:00Z", "2026-12-20T12:00:00Z", "Sun, Dec 20"],
    ["Friday 5 PM to Sunday 6 AM", "2026-12-18T22:00:00Z", "2026-12-20T11:00:00Z", "Sat, Dec 19"],
    // 24 hours from midnight are 1 AM or 11 PM when the day has 23 or 25 hours.
    [
      "the day the clocks go forward",
      "2027-03-14T05:00:00Z",
      "2027-03-15T05:00:00Z",
      "Sun, Mar 14",
    ],
    ["the day the clocks go back", "2026-11-01T04:00:00Z", "2026-11-02T04:00:00Z", "Sun, Nov 1"],
    [
      "a 6 to 8 PM game made all-day",
      "2026-12-19T23:00:00Z",
      "2026-12-20T01:00:00Z",
      "Sat, Dec 19",
    ],
  ])("%s", (_n, date, endsAt, label) => {
    at("2026-10-01T12:00:00Z");
    expect(formatGameEnds({ date, endsAt, allDay: true })).toBe(label);
  });

  it("when only its length is stored", () => {
    at("2026-10-01T12:00:00Z");
    const { date } = saturday;
    expect(formatGameEnds({ date, duration: "24 h", allDay: true })).toBe("Sat, Dec 19");
    expect(formatGameEnds({ date, duration: "2880 min", allDay: true })).toBe("Sun, Dec 20");
  });
});

describe("Today and Tomorrow are New York calendar days", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });
  const at = (iso: string) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(iso));
  };

  it("on a New York evening, when UTC is already on the next day", () => {
    at("2026-12-20T01:30:00Z"); // Sat Dec 19, 8:30 PM
    expect(formatWhen("2026-12-20T02:30:00Z")).toBe("Today · 9:30 PM");
    expect(formatWhen("2026-12-20T23:00:00Z")).toBe("Tomorrow · 6:00 PM");
    expect(formatWhen("2026-12-21T23:00:00Z")).toBe("Mon, Dec 21 · 6:00 PM");
    expect(formatWhenDate("2026-12-20T17:00:00Z")).toBe("Tomorrow");
    expect(formatWhenDate("2026-12-21T17:00:00Z")).toBe("Mon, Dec 21");
  });

  it("on a daylight-time evening", () => {
    at("2026-07-12T00:30:00Z"); // Sat Jul 11, 8:30 PM
    expect(formatWhen("2026-07-12T22:00:00Z")).toBe("Tomorrow · 6:00 PM");
  });

  it("for an early game tomorrow and an early game today", () => {
    at("2026-12-19T15:00:00Z"); // Sat Dec 19, 10 AM
    expect(formatWhen("2026-12-20T11:00:00Z")).toBe("Tomorrow · 6:00 AM");
    expect(formatWhen("2026-12-19T11:00:00Z")).toBe("Today · 6:00 AM");
    expect(formatWhen("2026-12-19T04:59:00Z")).toBe("Fri, Dec 18 · 11:59 PM");
  });

  it("changes at midnight in New York", () => {
    const game = "2026-12-20T23:00:00Z";
    at("2026-12-20T04:59:59Z");
    expect(formatWhen(game)).toBe("Tomorrow · 6:00 PM");
    at("2026-12-20T05:00:00Z");
    expect(formatWhen(game)).toBe("Today · 6:00 PM");
  });

  it("across both clock changes and the new year", () => {
    at("2026-11-01T03:30:00Z"); // Sat Oct 31, 11:30 PM; the next day has 25 hours
    expect(formatWhen("2026-11-02T04:30:00Z")).toBe("Tomorrow · 11:30 PM");
    at("2027-03-14T04:30:00Z"); // Sat Mar 13, 11:30 PM; the next day has 23 hours
    expect(formatWhen("2027-03-15T04:30:00Z")).toBe("Mon, Mar 15 · 12:30 AM");
    at("2027-01-01T01:00:00Z"); // Thu Dec 31, 8 PM
    expect(formatWhen("2027-01-01T17:00:00Z")).toBe("Tomorrow · 12:00 PM");
  });

  it("without building a formatter to find the day, which made long lists slow", () => {
    const build = vi.spyOn(Intl, "DateTimeFormat");
    expect(formatWhenDate(new Date().toISOString())).toBe("Today");
    expect(build).not.toHaveBeenCalled();
  });

  it("and an invalid date is neither", () => {
    expect(formatWhenDate("not a date")).toBe("Invalid Date");
  });

  it("for all-day games, stored as midnight in New York", () => {
    at("2026-12-20T01:30:00Z");
    expect(formatGameWhen({ date: "2026-12-19T05:00:00Z", allDay: true })).toBe("Today · All day");
    expect(formatGameWhen({ date: "2026-12-20T05:00:00Z", allDay: true })).toBe(
      "Tomorrow · All day",
    );
  });
});

describe("formatDatedWhen (stored and push text)", () => {
  afterEach(() => vi.useRealTimers());

  it("names the weekday and date in New York time where the relative line says Tomorrow", () => {
    // 7:30 PM on Sunday Nov 8 in New York is already Monday in UTC.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-09T00:30:00Z"));
    const mondayEvening = "2026-11-09T23:00:00Z";
    expect(formatWhen(mondayEvening)).toBe("Tomorrow · 6:00 PM");
    expect(formatDatedWhen({ date: mondayEvening })).toBe("Mon, Nov 9 · 6:00 PM");
  });

  it("names the New York date when the UTC date is already the next day", () => {
    // 10 PM on Tuesday in New York is 3 AM on Wednesday in UTC.
    expect(formatDatedWhen({ date: "2026-11-11T03:00:00Z" })).toBe("Tue, Nov 10 · 10:00 PM");
  });

  it("uses the same day and time format as the app's other game times, in daylight time too", () => {
    expect(formatDatedWhen({ date: "2026-07-04T22:00:00Z" })).toBe("Sat, Jul 4 · 6:00 PM");
    expect(formatDatedWhen({ date: "2026-07-04T22:00:00Z", allDay: null })).toMatch(TIME_RE);
  });

  it("shows the date only for an all-day game (stored as midnight in New York)", () => {
    expect(formatDatedWhen({ date: "2026-11-10T05:00:00Z", allDay: true })).toBe(
      "Tue, Nov 10 (all day)",
    );
  });
});

describe("formatAllDayDates (stored and push text)", () => {
  afterEach(() => vi.useRealTimers());

  it("names the day, or the first and last day, also when that is today or tomorrow", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-18T17:00:00Z"));
    const game = { date: "2026-12-18T05:00:00Z", allDay: true };
    expect(formatAllDayDates(game)).toBe("on Fri, Dec 18");
    expect(formatAllDayDates({ ...game, duration: "1440 min" })).toBe("on Fri, Dec 18");
    expect(formatAllDayDates({ ...game, duration: "4320 min" })).toBe(
      "from Fri, Dec 18 to Sun, Dec 20",
    );
  });
});
