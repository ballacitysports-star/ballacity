import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GameTiming } from "./game-time";
import { formatGameWhenRange } from "./game-when-range";

/** An instant from a date and a clock time in New York, whose offset the caller gives. */
const ny = (local: string, offset = "-05:00") => new Date(`${local}:00${offset}`).toISOString();
const game = (over: Partial<GameTiming>): GameTiming => ({
  date: ny("2027-01-09T18:00"),
  duration: "90 min",
  ...over,
});

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(ny("2027-01-05T12:00")));
});
afterEach(() => vi.useRealTimers());

describe("formatGameWhenRange", () => {
  it("names the day once, and the start and end times", () => {
    expect(formatGameWhenRange(game({ date: ny("2027-01-09T10:43"), duration: "2 hours" }))).toBe(
      "Sat, Jan 9 · 10:43 AM – 12:43 PM",
    );
    // One AM or PM when it is the same for both, as the app writes a range elsewhere.
    expect(formatGameWhenRange(game({}))).toBe("Sat, Jan 9 · 6:00 – 7:30 PM");
  });

  it("says Today and Tomorrow, by the day in New York", () => {
    const at = (local: string) => formatGameWhenRange(game({ date: ny(local) }));
    expect(at("2027-01-05T18:00")).toBe("Today · 6:00 – 7:30 PM");
    expect(at("2027-01-06T18:00")).toBe("Tomorrow · 6:00 – 7:30 PM");
    expect(at("2027-01-07T18:00")).toBe("Thu, Jan 7 · 6:00 – 7:30 PM");
  });

  it("the stored end wins over the length", () => {
    expect(formatGameWhenRange(game({ endsAt: ny("2027-01-09T21:15") }))).toBe(
      "Sat, Jan 9 · 6:00 – 9:15 PM",
    );
    // An end that is not after the start says nothing.
    expect(formatGameWhenRange(game({ endsAt: ny("2027-01-09T18:00") }))).toBe(
      "Sat, Jan 9 · 6:00 – 7:30 PM",
    );
  });

  it("keeps a game that runs past midnight on its own day", () => {
    const late = { date: ny("2027-01-08T22:00") };
    expect(formatGameWhenRange(game({ ...late, duration: "3 h" }))).toBe(
      "Fri, Jan 8 · 10:00 PM – 1:00 AM",
    );
    expect(formatGameWhenRange(game({ ...late, endsAt: ny("2027-01-09T06:00") }))).toBe(
      "Fri, Jan 8 · 10:00 PM – 6:00 AM",
    );
    // An early game is not taken for the night before.
    expect(formatGameWhenRange(game({ date: ny("2027-01-09T05:00") }))).toBe(
      "Sat, Jan 9 · 5:00 – 6:30 AM",
    );
  });

  it("names both days when it ends on another day", () => {
    const from = { date: ny("2027-01-08T10:00") };
    expect(formatGameWhenRange(game({ ...from, endsAt: ny("2027-01-09T06:01") }))).toBe(
      "Fri, Jan 8 · 10:00 AM – Sat, Jan 9 · 6:01 AM",
    );
    expect(formatGameWhenRange(game({ ...from, endsAt: ny("2027-01-10T18:00") }))).toBe(
      "Fri, Jan 8 · 10:00 AM – Sun, Jan 10 · 6:00 PM",
    );
    expect(
      formatGameWhenRange(game({ date: ny("2027-01-05T10:00"), endsAt: ny("2027-01-06T14:00") })),
    ).toBe("Today · 10:00 AM – Tomorrow · 2:00 PM");
  });

  it("gives only the start when the game does not say when it ends", () => {
    expect(formatGameWhenRange(game({ duration: "" }))).toBe("Sat, Jan 9 · 6:00 PM");
    expect(formatGameWhenRange(game({ duration: "until dark" }))).toBe("Sat, Jan 9 · 6:00 PM");
  });

  it("gives an all-day game its days and never a clock time", () => {
    const allDay = { allDay: true, timezone: "America/New_York", date: ny("2027-01-09T00:00") };
    expect(formatGameWhenRange(game({ ...allDay, duration: "1440 min" }))).toBe(
      "Sat, Jan 9 · All day",
    );
    expect(formatGameWhenRange(game({ ...allDay, endsAt: ny("2027-01-12T00:00") }))).toBe(
      "Sat, Jan 9 – Mon, Jan 11 · All day",
    );
    // A timed game made all-day later keeps its old times; it ends on the day, or the night, of its end.
    expect(
      formatGameWhenRange(
        game({ ...allDay, date: ny("2027-01-09T21:00"), endsAt: ny("2027-01-10T01:00") }),
      ),
    ).toBe("Sat, Jan 9 · All day");
  });

  it("is right on the days the clocks change", () => {
    // 1:30 AM exists twice on Nov 7, 2027: 90 minutes from midnight EDT to 1:30 AM EDT.
    expect(formatGameWhenRange(game({ date: ny("2027-11-07T00:00", "-04:00") }))).toBe(
      "Sun, Nov 7 · 12:00 – 1:30 AM",
    );
    // An all-day Sunday of 25 hours, stored as one whole day of 24.
    expect(
      formatGameWhenRange(
        game({ allDay: true, date: ny("2027-11-07T00:00", "-04:00"), duration: "1440 min" }),
      ),
    ).toBe("Sun, Nov 7 · All day");
  });

  it("does not throw on a date that cannot be read", () => {
    expect(formatGameWhenRange(game({ date: "soon" }))).toContain("Invalid Date");
  });
});
