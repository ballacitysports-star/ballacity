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
  const first = dayOf(start);
  const days = (end - start) / DAY_MS;
  if (days > 0 && Number.isInteger(days)) return first + days - 1;
  return Math.max(first, dayOf(end - NIGHT_MS - 1));
}
