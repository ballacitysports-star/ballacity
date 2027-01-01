import { allDayLastDay, timedLastDay } from "@/lib/all-day";
import { feedGamesFor, passesMineFilter, type FeedViewer } from "@/lib/feed-mine";
import { dayNumber } from "@/lib/format";
import { gameEndsAt, storedEndsAt, type GameTiming } from "@/lib/game-time";
import type { Game } from "@/lib/sample-data";
import type { FeedMineFilter } from "@/lib/user-prefs-store";

/**
 * "Any day · Today · Tomorrow · This weekend" above Home's games. A choice for this visit: it is in the address
 * (`?day=`), so a reload and Back keep it, and never among the saved filters. A "Today" kept for the next visit would
 * answer another day's question.
 */
export type FeedDay = "today" | "tomorrow" | "weekend";

export const FEED_DAYS: { value: FeedDay | null; label: string }[] = [
  { value: null, label: "Any day" },
  { value: "today", label: "Today" },
  { value: "tomorrow", label: "Tomorrow" },
  { value: "weekend", label: "This weekend" },
];

/** The day an address asks for, or null for none and for anything else that stands there. */
export function parseFeedDay(value: unknown): FeedDay | null {
  return value === "today" || value === "tomorrow" || value === "weekend" ? value : null;
}

/** The first and the last calendar day of a choice (dayNumber). On a Sunday, that Sunday is what is left of the weekend. */
function daysOf(day: FeedDay, today: number): [first: number, last: number] {
  if (day === "today") return [today, today];
  if (day === "tomorrow") return [today + 1, today + 1];
  // Day 0 was a Thursday. 0 is a Sunday here, 6 a Saturday.
  const weekday = (today + 4) % 7;
  return weekday === 0 ? [today, today] : [today + 6 - weekday, today + 7 - weekday];
}

/**
 * Whether a game is on that day, by the calendar its card goes by (America/New_York, wherever the viewer is).
 *
 * A game that is over by 6 AM belongs to the evening it started: one at 11 PM tonight is not among tomorrow's, as its
 * card says "Today". A game over several days counts on each of them. A game from last night that is still being played
 * counts for today, and on a Saturday or a Sunday for the weekend.
 *
 * `today` is the calendar day it is (useAppDay).
 */
export function onFeedDay(
  day: FeedDay,
  today: number,
  now: number = Date.now(),
): (game: GameTiming) => boolean {
  const [from, to] = daysOf(day, today);
  return (game) => {
    const start = new Date(game.date).getTime();
    if (!Number.isFinite(start) || dayNumber(start) > to) return false;
    const lastDay = game.allDay ? allDayLastDay : timedLastDay;
    if (lastDay(start, storedEndsAt(game), dayNumber) >= from) return true;
    return from === today && gameEndsAt(game) > now;
  };
}

/**
 * Home's games still to come on that day. The day comes before the series are collapsed, so a series shows as its
 * session on that day, and its card still says how many sessions the whole series has.
 */
export function feedGamesOn<G extends Game & { hostUserId?: string }>(
  games: G[],
  day: FeedDay,
  today: number,
  filter: FeedMineFilter,
  viewer: FeedViewer,
  now: number = Date.now(),
): G[] {
  const sessions = new Map<string, number>();
  for (const g of games) {
    if (g.seriesId && passesMineFilter(filter, g, viewer))
      sessions.set(g.seriesId, (sessions.get(g.seriesId) ?? 0) + 1);
  }
  const onDay = games.filter(onFeedDay(day, today, now));
  return feedGamesFor(onDay, "upcoming", filter, viewer, now).map((g) =>
    g.seriesId ? { ...g, seriesCount: sessions.get(g.seriesId) } : g,
  );
}
