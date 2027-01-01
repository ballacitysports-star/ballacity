/** The zone every game day and time is shown in, wherever the viewer is. */
export const APP_TIME_ZONE = "America/New_York";

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
/** An end up to 6 AM is the night of the day before. */
const NIGHT_MS = 6 * HOUR_MS;

/**
 * The last day of an all-day event, counted in days. `dayOf` gives the calendar day an instant (ms) is on in the event's
 * zone.
 * - Created all-day, it is a number of whole days, 24 hours each, and they are counted from the first one. The end
 *   instant can't tell: it is an hour off after a clock change, and the start can have got a daytime clock time.
 * - Any other length is a timed event made all-day later, which ends on the day, or night, of its end.
 *
 * In a file of its own because every page loads src/lib/format.ts first, and src/lib/datetime.ts, which needs the same
 * rule, is too big to come with it.
 */
export function allDayLastDay(start: number, end: number, dayOf: (at: number) => number): number {
  const days = (end - start) / DAY_MS;
  if (days > 0 && Number.isInteger(days)) return dayOf(start) + days - 1;
  return timedLastDay(start, end, dayOf);
}

/** The last day of a timed event: the day, or night, of its end. */
export function timedLastDay(start: number, end: number, dayOf: (at: number) => number): number {
  return Math.max(dayOf(start), dayOf(end - NIGHT_MS - 1));
}

const wallClocks = new Map<string, Intl.DateTimeFormat>();

/** The clock on the wall in a zone at an instant (ms), counted as if it were UTC. */
function wallClock(at: number, zone: string): number {
  let format = wallClocks.get(zone);
  if (!format) {
    format = new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      second: "numeric",
      hourCycle: "h23",
    });
    wallClocks.set(zone, format);
  }
  const part: Record<string, number> = {};
  for (const { type, value } of format.formatToParts(at)) part[type] = Number(value);
  return Date.UTC(part.year!, part.month! - 1, part.day!, part.hour!, part.minute!, part.second!);
}

/**
 * When an all-day event is over (ms). Stored as created all-day (from midnight, whole days), it is its stored end, which
 * the database goes by too. A timed event made all-day that still has its old times ends at the midnight after its last day.
 */
export function allDayEnd(start: number, end: number, zone: string): number {
  const first = wallClock(start, zone);
  // The stored end is what the other rules go by, so on a day the clocks change it is an hour off midnight.
  if (first % DAY_MS === 0 && end > start && (end - start) % DAY_MS === 0) return end;
  const last = allDayLastDay(start, end, (at) => Math.floor(wallClock(at, zone) / DAY_MS));
  const midnight = (last + 1) * DAY_MS;
  const offset = (at: number) => wallClock(at, zone) - at;
  return midnight - offset(midnight - offset(midnight));
}
