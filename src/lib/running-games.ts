import { ALL_DAY_LOOKBACK_MS, gameEndsAt } from "@/lib/game-time";

/** The columns isRunningAllDay goes by. */
export type RunningGameRow = {
  date: string;
  all_day?: boolean | null;
  duration?: string | null;
  ends_at?: string | null;
  timezone?: string | null;
  status?: string | null;
  completed_at?: string | null;
};

/** True for an all-day game that has begun, is not over yet and was not closed out by its host. */
export function isRunningAllDay(g: RunningGameRow, now: number): boolean {
  if (!g.all_day || g.status === "completed" || g.completed_at) return false;
  if (!(Date.parse(g.date) < now)) return false;
  return gameEndsAt({ ...g, duration: g.duration ?? "", endsAt: g.ends_at, allDay: true }) > now;
}

type Filters = {
  eq(column: string, value: unknown): Filters;
  is(column: string, value: null): Filters;
  lt(column: string, value: string): Filters;
  gte(column: string, value: string): Filters;
  or(filters: string): Filters;
  order(column: string, options: { ascending: boolean }): Filters;
};

/** An all-day game ends at most one day, 25 hours at a clock change, after its stored end. */
const LAST_DAY_MS = 25 * 60 * 60 * 1000;

/**
 * Narrows a read of hosted_games to the all-day games that may still be running, newest first. A list of upcoming games
 * reads these beside the ones from now on, never under the same limit: they start earlier, so they would push the upcoming
 * ones out. The stored end keeps out the games that have been over for a day or more. One that ended last night still
 * comes back and uses up the read's own limit, so leave room for those and ask isRunningAllDay.
 */
export function mayBeRunningAllDay<Q>(query: Q, now: number): Q {
  return (query as unknown as Filters)
    .eq("all_day", true)
    .is("completed_at", null)
    .lt("date", new Date(now).toISOString())
    .gte("date", new Date(now - ALL_DAY_LOOKBACK_MS).toISOString())
    .or(`ends_at.is.null,ends_at.gt.${new Date(now - LAST_DAY_MS).toISOString()}`)
    .order("date", { ascending: false }) as unknown as Q;
}
