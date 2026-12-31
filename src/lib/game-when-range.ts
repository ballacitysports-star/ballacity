import { APP_TIME_ZONE } from "@/lib/all-day";
import { dateKeyInZone, formatTimeRange } from "@/lib/datetime";
import { formatGameEnds, formatGameWhen, formatWhen, formatWhenDate } from "@/lib/format";
import { gameEndsAt, type GameTiming } from "@/lib/game-time";

/** An end up to 6 AM is still the night of the day before, as for all-day games (src/lib/all-day.ts). */
const NIGHT_MS = 6 * 60 * 60 * 1000;

/** Whether the game says when it ends: a stored end after its start, or a length with a number in it. */
function saysWhenItEnds(game: GameTiming): boolean {
  if (game.endsAt && new Date(game.endsAt).getTime() > new Date(game.date).getTime()) return true;
  return /\d/.test(game.duration ?? "");
}

/**
 * When a game is, from start to end on one line, in the app's zone:
 *   "Tomorrow · 10:43 AM – 12:43 PM"
 *   "Fri, Jan 9 · 10:00 PM – 1:00 AM" (ends the same night)
 *   "Fri, Jan 9 · 10:00 AM – Sat, Jan 10 · 2:00 PM"
 *   "Sat, Jan 10 · All day", "Sat, Jan 10 – Mon, Jan 12 · All day"
 * Only the start for a game that does not say when it ends.
 */
export function formatGameWhenRange(game: GameTiming): string {
  const start = new Date(game.date).getTime();
  const end = gameEndsAt(game);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return formatGameWhen(game);
  const endsAt = new Date(end).toISOString();

  if (game.allDay) {
    const first = formatWhenDate(game.date);
    const last = formatGameEnds({ ...game, endsAt });
    return first === last ? `${first} · All day` : `${first} – ${last} · All day`;
  }

  if (!saysWhenItEnds(game)) return formatGameWhen(game);
  const lastNight = dateKeyInZone(end - NIGHT_MS - 1, APP_TIME_ZONE);
  if (lastNight > dateKeyInZone(start, APP_TIME_ZONE)) {
    return `${formatWhen(game.date)} – ${formatWhen(endsAt)}`;
  }
  return `${formatWhenDate(game.date)} · ${formatTimeRange(start, end, APP_TIME_ZONE)}`;
}
