import { afterEach, describe, expect, it } from "vitest";
import { datetimeLocalValue, instantToSave } from "@/lib/datetime-local-value";

/**
 * The payment deadline is shown in an <input type="datetime-local"> and saved with new Date(value).toISOString(). The
 * forms used to show the stored UTC string cut to 16 characters, so each Save moved the deadline by the device's UTC
 * offset. Node takes a change of process.env.TZ at once, so the tests run in a zone that is not UTC.
 */
const tz = process.env.TZ;
afterEach(() => {
  if (tz === undefined) delete process.env.TZ;
  else process.env.TZ = tz;
});

describe("datetimeLocalValue", () => {
  it("shows the stored instant in local time, which Save reads back as the same instant", () => {
    process.env.TZ = "America/New_York";
    const value = datetimeLocalValue("2030-01-01T18:00:00+00:00");
    expect(value).toBe("2030-01-01T13:00");
    expect(new Date(value).toISOString()).toBe("2030-01-01T18:00:00.000Z");
  });

  it("works east of UTC and across a date line", () => {
    process.env.TZ = "Asia/Tokyo";
    const value = datetimeLocalValue("2030-01-01T18:00:00.000Z");
    expect(value).toBe("2030-01-02T03:00");
    expect(new Date(value).toISOString()).toBe("2030-01-01T18:00:00.000Z");
  });

  it("answers '' for no value or one that is not a time", () => {
    expect(datetimeLocalValue(null)).toBe("");
    expect(datetimeLocalValue(undefined)).toBe("");
    expect(datetimeLocalValue("")).toBe("");
    expect(datetimeLocalValue("not a date")).toBe("");
  });
});

describe("instantToSave", () => {
  it("sends the stored instant back while the field still shows it, even in the hour that repeats", () => {
    process.env.TZ = "America/New_York";
    // Clocks go back at 02:00 on 3 Nov 2030 in New York, so 01:30 happens twice; 06:30 UTC is the second.
    const stored = "2030-11-03T06:30:00+00:00";
    const shown = datetimeLocalValue(stored);
    expect(shown).toBe("2030-11-03T01:30");
    // What reading the shown value back gives: the first 01:30, an hour earlier.
    expect(new Date(shown).toISOString()).toBe("2030-11-03T05:30:00.000Z");
    expect(instantToSave(shown, stored)).toBe("2030-11-03T06:30:00.000Z");
  });

  it("keeps the seconds of an untouched stored time", () => {
    process.env.TZ = "America/New_York";
    const stored = "2030-01-01T18:00:45.000Z";
    expect(instantToSave(datetimeLocalValue(stored), stored)).toBe(stored);
  });

  it("sends the instant a changed value names", () => {
    process.env.TZ = "America/New_York";
    expect(instantToSave("2030-01-01T14:00", "2030-01-01T18:00:00.000Z")).toBe(
      "2030-01-01T19:00:00.000Z",
    );
    expect(instantToSave("2030-01-01T14:00", null)).toBe("2030-01-01T19:00:00.000Z");
  });

  it("answers null for an empty value", () => {
    expect(instantToSave("", "2030-01-01T18:00:00.000Z")).toBeNull();
    expect(instantToSave("", null)).toBeNull();
  });
});
