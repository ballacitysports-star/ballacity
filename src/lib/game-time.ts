import { APP_TIME_ZONE, allDayEnd } from "@/lib/all-day";
import type { Game } from "@/lib/sample-data";

/** Grace period after a game's computed end time before it counts as finished. */
const GRACE_MS = 15 * 60 * 1000;

/**
 * How far back to read for an all-day game that is still on. An event with a stored end can be longer than two weeks:
 * after 14 days it leaves these lists.
 */
export const ALL_DAY_LOOKBACK_MS = 14 * 24 * 60 * 60 * 1000;

/** Parse durations like "90 min", "1.5 h", "2 hours" into minutes (default 90). */
export function parseDurationMin(duration: string | null | undefined): number {
  if (!duration) return 90;
  const match = duration.match(/([\d.]+)/);
  const value = match ? Number(match[1]) : NaN;
  if (!Number.isFinite(value) || value <= 0) return 90;
  return /h/i.test(duration) ? Math.round(value * 60) : Math.round(value);
}

/** A game shape that carries just enough to compute its end. */
export type GameTiming = Pick<Game, "date" | "duration"> & {
  endsAt?: string | null;
  allDay?: boolean | null;
  timezone?: string | null;
  /** Host lifecycle state; a cancelled game counts as finished for lists. */
  status?: string | null;
  cancelledAt?: string | null;
  completedAt?: string | null;
};

/** The end a game's stored times give (explicit end wins). */
export function storedEndsAt(game: GameTiming): number {
  const start = new Date(game.date).getTime();
  if (!Number.isFinite(start)) return Number.POSITIVE_INFINITY;
  if (game.endsAt) {
    const end = new Date(game.endsAt).getTime();
    if (Number.isFinite(end) && end > start) return end;
  }
  return start + parseDurationMin(game.duration) * 60 * 1000;
}

/** Timestamp (ms) when a game is expected to end: an all-day game at the end of its last day. */
export function gameEndsAt(game: GameTiming): number {
  const end = storedEndsAt(game);
  if (!game.allDay || !Number.isFinite(end)) return end;
  const start = new Date(game.date).getTime();
  try {
    return allDayEnd(start, end, game.timezone || APP_TIME_ZONE);
  } catch {
    // A stored zone this browser doesn't know.
    return allDayEnd(start, end, APP_TIME_ZONE);
  }
}

/**
 * Until when (ms) a game takes players by the clock: a timed one until it starts, an all-day one until it is over. The
 * database goes by the same rule (private_sec.game_takes_players_until).
 */
export function gameTakesPlayersUntil(game: GameTiming): number {
  return game.allDay ? gameEndsAt(game) : new Date(game.date).getTime();
}

/** True once a game's end time (plus a short grace period) has passed. */
export function isGameFinished(game: GameTiming, now: number = Date.now()): boolean {
  // A host decision outranks the clock: cancelled or closed-out games drop
  // out of discovery immediately instead of lingering until their end time.
  if (game.cancelledAt || game.status === "cancelled") return true;
  if (game.completedAt || game.status === "completed") return true;
  return gameEndsAt(game) + GRACE_MS < now;
}

/** Drop finished games from any list of games. */
export function hideFinishedGames<T extends GameTiming>(games: T[], now: number = Date.now()): T[] {
  return games.filter((g) => !isGameFinished(g, now));
}

/** Keep only finished games, for archive/history views. */
export function onlyFinishedGames<T extends GameTiming>(games: T[], now: number = Date.now()): T[] {
  return games.filter((g) => isGameFinished(g, now));
}
