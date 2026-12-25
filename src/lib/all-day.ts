/**
 * The last day an event is on, by its own zone's calendar. A small file of its own because every page loads
 * src/lib/format.ts first, and src/lib/datetime.ts, which needs the same rule, is far too big to come with it.
 */
export const DAY_MS = 24 * 3_600_000;
/** An end up to 6 AM is the night of the day before. */
const NIGHT_MS = 6 * 3_600_000;

/** The calendar day an instant (ms) is on, counted in days. */
type DayOf = (at: number) => number;

/** The last day of a timed event: the day, or night, of its end. */
export function timedLastDay(start: number, end: number, dayOf: DayOf): number {
  return Math.max(dayOf(start), dayOf(end - NIGHT_MS - 1));
}

/**
 * The last day of an all-day event.
 * - Created all-day, it is a number of whole days, 24 hours each, and they are counted from the first one. The end
 *   instant can't tell: it is an hour off after a clock change, and the start can have got a daytime clock time.
 * - Any other length is a timed event made all-day later (timedLastDay).
 */
export function allDayLastDay(start: number, end: number, dayOf: DayOf): number {
  const days = (end - start) / DAY_MS;
  if (days > 0 && Number.isInteger(days)) return dayOf(start) + days - 1;
  return timedLastDay(start, end, dayOf);
}
