import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { REMINDER_PRESETS, formatDuration } from "./datetime";
import { DEFAULT_GAME_REMINDER_OFFSETS, remindersAhead } from "./game-reminders";
import { reminderLeadLabel, reminderTimesLine } from "./reminder-copy";

describe("reminder lead copy", () => {
  it('reads "1 day before", not "All day before"', () => {
    expect(reminderLeadLabel(1440)).toBe("1 day before");
    expect(reminderLeadLabel(1440)).not.toMatch(/all day/i);
    // formatDuration keeps "All day" for event lengths; only the reminder copy changes.
    expect(formatDuration(1440)).toBe("All day");
  });

  it("matches every preset chip's label", () => {
    for (const p of REMINDER_PRESETS) expect(reminderLeadLabel(p.min)).toBe(p.label);
    expect(reminderLeadLabel(10080)).toBe("1 week before");
  });

  it("falls back to the duration for a non-preset offset", () => {
    expect(reminderLeadLabel(60)).toBe("1h before");
    expect(reminderLeadLabel(2880)).toBe("2 days before");
  });
});

const ny = (local: string) => new Date(`${local}:00-05:00`).toISOString();
const game = { date: ny("2027-01-10T10:43") };
const at = (local: string) => Date.parse(ny(local));

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(at("2027-01-08T12:00"));
});
afterEach(() => vi.useRealTimers());

describe("remindersAhead", () => {
  it("keeps only the lead times whose moment is still ahead, longest first", () => {
    const all = [30, 120, 1440, 10080];
    expect(remindersAhead(game, all, at("2027-01-01T12:00"))).toEqual([10080, 1440, 120, 30]);
    expect(remindersAhead(game, all, at("2027-01-08T12:00"))).toEqual([1440, 120, 30]);
    expect(remindersAhead(game, all, at("2027-01-10T08:00"))).toEqual([120, 30]);
    expect(remindersAhead(game, all, at("2027-01-10T09:13"))).toEqual([30]);
    expect(remindersAhead(game, all, at("2027-01-10T10:20"))).toEqual([]);
  });

  it("a time that is now has passed", () => {
    expect(remindersAhead(game, [120], at("2027-01-10T08:43"))).toEqual([]);
    expect(remindersAhead(game, [120], at("2027-01-10T08:43") - 1)).toEqual([120]);
  });

  it("offers nothing once the game has started, for a bad start, or for a lead time of none", () => {
    expect(remindersAhead(game, [1440, 30], at("2027-01-10T11:00"))).toEqual([]);
    expect(remindersAhead({ date: "soon" }, [1440, 30], 0)).toEqual([]);
    expect(remindersAhead(game, [0, -30, 30, 30])).toEqual([30]);
  });

  it("goes by the clock when no time is given", () => {
    vi.setSystemTime(at("2027-01-10T09:13"));
    expect(remindersAhead(game, [1440, 120, 30])).toEqual([30]);
  });

  it("the default lead times are all offered", () => {
    const offered = REMINDER_PRESETS.map((p) => p.min as number);
    for (const min of DEFAULT_GAME_REMINDER_OFFSETS) expect(offered).toContain(min);
  });
});

describe("reminderTimesLine", () => {
  it("names the day and the time of each reminder, the first one first", () => {
    expect(reminderTimesLine(game, [120, 1440])).toBe(
      "We'll remind you tomorrow at 10:43 AM and on Sun, Jan 10 at 8:43 AM.",
    );
    expect(reminderTimesLine({ date: ny("2027-01-08T21:56") }, [120])).toBe(
      "We'll remind you today at 7:56 PM.",
    );
  });

  it("names a day once when two reminders fall on it", () => {
    expect(reminderTimesLine(game, [120, 30])).toBe(
      "We'll remind you on Sun, Jan 10 at 8:43 AM and 10:13 AM.",
    );
    expect(reminderTimesLine(game, [1440, 120, 30])).toBe(
      "We'll remind you tomorrow at 10:43 AM, and on Sun, Jan 10 at 8:43 AM and 10:13 AM.",
    );
  });

  it("three different days", () => {
    const later = { date: ny("2027-01-20T10:00") };
    expect(reminderTimesLine(later, [10080, 1440, 30])).toBe(
      "We'll remind you on Wed, Jan 13 at 10:00 AM, on Tue, Jan 19 at 10:00 AM and on Wed, Jan 20 at 9:30 AM.",
    );
  });

  it("an all-day game names the days only, each once", () => {
    const allDay = { date: ny("2027-01-10T00:00"), allDay: true };
    // A day before midnight is midnight; two hours before it is the evening of the same day.
    expect(reminderTimesLine(allDay, [1440, 120])).toBe("We'll remind you tomorrow.");
    expect(reminderTimesLine(allDay, [10080, 1440, 120])).toBe(
      "We'll remind you on Sun, Jan 3 and tomorrow.",
    );
    expect(reminderTimesLine(allDay, [120])).not.toMatch(/\d{1,2}:\d{2}/);
  });
});
