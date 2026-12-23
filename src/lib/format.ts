import { dateKeyInZone, daysBetweenKeys } from "@/lib/datetime";

// Use a fixed timezone so SSR and client hydration render identically.
// The app is NYC-centric, so we display everything in America/New_York.
const TZ = "America/New_York";

/** "Today" or "Tomorrow" by the calendar day in the app's zone, or null for any other day. */
function relativeDay(d: Date): "Today" | "Tomorrow" | null {
  const key = dateKeyInZone(d, TZ);
  if (!key) return null;
  const days = daysBetweenKeys(dateKeyInZone(new Date(), TZ), key);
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
export function formatWhenDate(iso: string) {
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

/** Minimal shape needed to format an event's "ends" line. */
export type EndsLike = WhenLike & { duration?: string | null; endsAt?: string | null };

/**
 * Canonical "ends" line for games. All-day events never show a clock time —
 * they render the end date only (falling back to the start date).
 */
export function formatGameEnds(game: EndsLike): string {
  const start = new Date(game.date).getTime();
  let end = Number.POSITIVE_INFINITY;
  if (game.endsAt) {
    const e = new Date(game.endsAt).getTime();
    if (Number.isFinite(e) && e > start) end = e;
  }
  if (!Number.isFinite(end) && game.duration) {
    const m = /(\d+(?:\.\d+)?)\s*(h|hour|hr|m|min)/i.exec(game.duration);
    if (m && Number.isFinite(start)) {
      const n = Number(m[1]);
      const mins = /^h/i.test(m[2]!) ? n * 60 : n;
      end = start + mins * 60_000;
    }
  }
  if (game.allDay) {
    const iso = Number.isFinite(end) ? new Date(end).toISOString() : game.date;
    return formatWhenDate(iso);
  }
  if (!Number.isFinite(end)) return game.duration ?? "—";
  return formatWhen(new Date(end).toISOString());
}

/**
 * Notification "when" line that names the weekday and date and never says "Today" or
 * "Tomorrow", for text that is stored or read later, such as a reminder in the notifications list
 * or a push on a lock screen: a stored "Tomorrow" is wrong once the day changes. Same
 * format and zone (America/New_York) as the app's other game times, whatever zone the server
 * runs in. All-day games show the date only.
 */
export function formatDatedWhen(game: WhenLike): string {
  const d = new Date(game.date);
  return game.allDay ? `${dayLabel(d)} (all day)` : `${dayLabel(d)} · ${timeLabel(d)}`;
}
