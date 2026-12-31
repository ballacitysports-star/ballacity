import { APP_TIME_ZONE } from "@/lib/all-day";
import { REMINDER_PRESETS, formatDuration, formatTimeOfDay } from "@/lib/datetime";
import { formatWhenDate } from "@/lib/format";

/**
 * "1 day before", "2 hours before": a preset's own label. formatDuration(1440)
 * is "All day" (right for an event's length, and other screens rely on it),
 * which made a reminder read "All day before".
 */
export function reminderLeadLabel(minutes: number): string {
  const preset = REMINDER_PRESETS.find((p) => p.min === minutes);
  return preset ? preset.label : `${formatDuration(minutes)} before`;
}

function andList(parts: string[], and: string): string {
  if (parts.length < 2) return parts.join("");
  return `${parts.slice(0, -1).join(", ")}${and}${parts[parts.length - 1]}`;
}

/** "today", "tomorrow" or "on Sat, Jan 9", in the middle of a sentence. */
function dayWords(at: number): string {
  const day = formatWhenDate(new Date(at));
  return day === "Today" || day === "Tomorrow" ? day.toLowerCase() : `on ${day}`;
}

/**
 * When the reminders with these lead times come: "We'll remind you tomorrow at 10:43 AM and on Sun, Jan 10 at 8:43 AM."
 * An all-day game starts at midnight, which nobody would call its start, so only the days are named.
 */
export function reminderTimesLine(
  game: { date: string; allDay?: boolean | null },
  leadTimes: readonly number[],
): string {
  const start = new Date(game.date).getTime();
  const days = new Map<string, string[]>();
  for (const min of [...leadTimes].sort((a, b) => b - a)) {
    const at = start - min * 60_000;
    const times = days.get(dayWords(at)) ?? [];
    if (!game.allDay) times.push(formatTimeOfDay(at, APP_TIME_ZONE));
    days.set(dayWords(at), times);
  }
  const parts = [...days].map(([day, times]) =>
    times.length > 0 ? `${day} at ${andList(times, " and ")}` : day,
  );
  // "…, and on Sat, Jan 9 at 5:00 PM and 6:30 PM": the second "and" belongs to one day.
  const and = [...days.values()].some((times) => times.length > 1) ? ", and " : " and ";
  return `We'll remind you ${andList(parts, and)}.`;
}
