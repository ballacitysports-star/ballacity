import { APP_TIME_ZONE, allDayLastDay } from "@/lib/all-day";

// Use a fixed timezone so SSR and client hydration render identically.
// The app is NYC-centric, so we display everything in America/New_York.
const TZ = APP_TIME_ZONE;
const HOUR_MS = 3600_000;

/** Built once: building a formatter costs far more than using it, and long lists make a label per row. */
const DAY_PARTS = new Intl.DateTimeFormat("en-US", {
  timeZone: TZ,
  year: "numeric",
  month: "numeric",
  day: "numeric",
});

/** The calendar day in the app's zone, counted in days, or NaN for an invalid date. */
export function dayNumber(at: Date | number): number {
  const d = new Date(at);
  if (Number.isNaN(d.getTime())) return Number.NaN;
  const part: Record<string, number> = {};
  for (const { type, value } of DAY_PARTS.formatToParts(d)) part[type] = Number(value);
  return Date.UTC(part.year!, part.month! - 1, part.day!) / (24 * HOUR_MS);
}

/** "Today" or "Tomorrow" by the calendar day in the app's zone, or null for any other day. */
function relativeDay(d: Date): "Today" | "Tomorrow" | null {
  const days = dayNumber(d) - dayNumber(new Date());
  return days === 0 ? "Today" : days === 1 ? "Tomorrow" : null;
}

/** "Sat, Sep 5" in the app's zone. */
function dayLabel(d: Date) {
  return d.toLocaleDateString("en-US", {
    weekday: "short",
    month: "short",
    day: "numeric",
    timeZone: TZ,
  });
}

/** "6:00 PM" in the app's zone. */
function timeLabel(d: Date) {
  return d.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", timeZone: TZ });
}

export function formatWhen(iso: string) {
  const d = new Date(iso);
  return `${relativeDay(d) ?? dayLabel(d)} · ${timeLabel(d)}`;
}

/** Date-only "when" line (no time), used for all-day events. */
export function formatWhenDate(iso: string | Date) {
  const d = new Date(iso);
  return relativeDay(d) ?? dayLabel(d);
}

/** Minimal shape needed to format an event's "when" line. */
export type WhenLike = { date: string; allDay?: boolean | null };

/**
 * Canonical "when" line for games. All-day events never show a clock time —
 * they render as the date plus an "All day" marker instead.
 */
export function formatGameWhen(game: WhenLike): string {
  return game.allDay ? `${formatWhenDate(game.date)} · All day` : formatWhen(game.date);
}

/** When a game starts, for structured data: an all-day game's day alone ("2026-12-19"), else the instant. */
export function gameStartDate(game: WhenLike): string {
  const day = game.allDay ? dayNumber(new Date(game.date)) : Number.NaN;
  return Number.isNaN(day) ? game.date : new Date(day * 24 * HOUR_MS).toISOString().slice(0, 10);
}

/** Minimal shape needed to format an event's "ends" line. */
export type EndsLike = WhenLike & { duration?: string | null; endsAt?: string | null };

/** When a game ends: its stored end, else its start plus its length. Infinity when neither says. */
function endMs(game: EndsLike): number {
  const start = new Date(game.date).getTime();
  if (game.endsAt) {
    const e = new Date(game.endsAt).getTime();
    if (Number.isFinite(e) && e > start) return e;
  }
  const m = game.duration && /(\d+(?:\.\d+)?)\s*(h|hour|hr|m|min)/i.exec(game.duration);
  if (!m || !Number.isFinite(start)) return Number.POSITIVE_INFINITY;
  const n = Number(m[1]);
  return start + (/^h/i.test(m[2]!) ? n * 60 : n) * 60_000;
}

/** A moment on the last day of an all-day game, in the app's zone (its start when its end isn't known). */
function lastDay(game: EndsLike): Date {
  const start = new Date(game.date).getTime();
  const end = endMs(game);
  if (!Number.isFinite(end)) return new Date(start);
  // 5 PM UTC is about noon in New York, on the same date.
  return new Date((allDayLastDay(start, end, dayNumber) * 24 + 17) * HOUR_MS);
}

/**
 * Canonical "ends" line for games. All-day events never show a clock time —
 * they render their last day only (falling back to the start date).
 */
export function formatGameEnds(game: EndsLike): string {
  if (game.allDay) return formatWhenDate(lastDay(game));
  const end = endMs(game);
  if (!Number.isFinite(end)) return game.duration ?? "—";
  return formatWhen(new Date(end).toISOString());
}

/**
 * "When" line that names the weekday and date and never says "Today" or "Tomorrow", for text that is
 * stored, sent or read later, such as a notification, a push on a lock screen, a shared message or a
 * link preview: a stored "Tomorrow" is wrong once the day changes. Same format and zone
 * (America/New_York) as the app's other game times, whatever zone the server runs in. All-day games
 * show the date only.
 */
export function formatDatedWhen(game: WhenLike): string {
  const d = new Date(game.date);
  return game.allDay ? `${dayLabel(d)} (all day)` : `${dayLabel(d)} · ${timeLabel(d)}`;
}

/**
 * An all-day game's first day for stored or sent text: "on Sat, Dec 19", or "starting Fri, Dec 18" when it has more
 * days. The last one isn't named: it is worked out from the game's length, and a sent message can't be corrected.
 */
export function formatAllDayStart(game: EndsLike): string {
  const first = dayLabel(new Date(game.date));
  return `${first === dayLabel(lastDay(game)) ? "on" : "starting"} ${first}`;
}
