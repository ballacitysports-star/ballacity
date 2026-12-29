import type { Game } from "@/lib/sample-data";
import type { FeedMineFilter } from "@/lib/user-prefs-store";
import { collapseSeriesGames } from "@/lib/game-series";
import { hideFinishedGames, onlyFinishedGames } from "@/lib/game-time";

type OwnedGame = Game & { hostUserId?: string };

/** The member the feed's "My games" filter is about: who they are and the games they are in. */
export type FeedViewer = { userId: string | undefined; joinedIds: ReadonlySet<string> };

/**
 * Whether a game passes the feed's "My games" filter: "I host" keeps the games the member hosts (not every hosted
 * game in the app), "I joined" the ones they are in, and "Everyone's" all of them.
 */
export function passesMineFilter(
  filter: FeedMineFilter,
  game: OwnedGame,
  viewer: FeedViewer,
): boolean {
  if (filter === "hosting") return !!viewer.userId && game.hostUserId === viewer.userId;
  if (filter === "joined") return viewer.joinedIds.has(game.id);
  return true;
}

/**
 * The feed's games for one view, upcoming or finished, after the "My games" filter, with a multi-day series as one
 * card. The filter runs before the series are collapsed: a series shows as its next session, so a member who joined
 * only a later session would otherwise get no card for it.
 */
export function feedGamesFor<G extends OwnedGame>(
  games: G[],
  tab: "upcoming" | "archive",
  filter: FeedMineFilter,
  viewer: FeedViewer,
  now: number = Date.now(),
): G[] {
  const own = filter === "all" ? games : games.filter((g) => passesMineFilter(filter, g, viewer));
  const pool = collapseSeriesGames(own, tab, now);
  return tab === "archive" ? onlyFinishedGames(pool, now) : hideFinishedGames(pool, now);
}

/** How one of the reads the feed's answers about the member's own games rest on stands. */
export type MineRead = "loading" | "ready" | "error";

/**
 * What the feed knows about the member's own games for the list on screen, when "I host" or "I joined" is on and
 * that list is empty:
 * - "some": one is on hand, or (for games still to come) a hidden one exists, which this list leaves out and Me shows;
 * - "none": every read that could bring one has answered, and there is none;
 * - "loading": none is on hand and a read that could bring one is still out;
 * - "error": none is on hand and such a read failed (another may still be out).
 */
export type MineKnown = "some" | "none" | "loading" | "error";

/**
 * Decides MineKnown. The list says "You haven't joined a game yet" only for "none", and blames a filter or a search
 * only for "some": while a read that could still bring one of the member's games is out or has failed, the empty
 * list is neither the member's doing nor a filter's.
 *
 * Which reads count: the games themselves; for "I joined" the member's places; and, for games still to come, the
 * hidden games linked to the member (finished games never say "you have none", so nothing there rests on those).
 * A game this device saved counts as on hand even while a read is out or failed: then a search or another filter is
 * what emptied the list.
 */
export function mineKnown(input: {
  filter: Exclude<FeedMineFilter, "all">;
  tab: "upcoming" | "archive";
  /** The list holds one of the member's games before the other filters and the search. */
  onHand: boolean;
  /** How many games the member is in at all, finished ones included, as their places read. */
  joinedCount: number;
  games: MineRead;
  /** The member's places. Only "I joined" rests on it. */
  roster: MineRead;
  /** The hidden games linked to the member. Only the games still to come rest on it. */
  hidden: MineRead;
  /** That read answered with a game of this kind that is still to come. */
  hiddenHasOne: boolean;
}): MineKnown {
  if (input.onHand) return "some";
  const joined = input.filter === "joined";
  // Their places have been read and they are in no game at all: nothing another read brings can be theirs.
  if (joined && input.roster === "ready" && input.joinedCount === 0) return "none";
  const reads = [input.games];
  if (joined) reads.push(input.roster);
  if (input.tab === "upcoming") reads.push(input.hidden);
  // A failed read first, even while another is still out: it is said at once, with Try again. The read still out
  // may never answer, and placeholders offer no way out.
  if (reads.includes("error")) return "error";
  if (reads.includes("loading")) return "loading";
  return input.tab === "upcoming" && input.hiddenHasOne ? "some" : "none";
}

/**
 * How the read of the hidden games linked to the member stands, from its query. An answer in hand stays the answer
 * while a later refresh is out or has failed, as the games and the member's places do: dropping it would turn "one
 * of yours is on Me" back into placeholders or a failed read. Offline the first try is never sent (it waits for a
 * connection): that is no answer, not "none hidden".
 */
export function hiddenGamesRead(query: {
  data: unknown;
  isFetching: boolean;
  isError: boolean;
  isPaused: boolean;
}): MineRead {
  if (query.data !== undefined) return "ready";
  if (query.isFetching) return "loading";
  return query.isError || query.isPaused ? "error" : "loading";
}

/**
 * Which reads "Try again" sends once more under a list whose own games could not be read: each one that failed,
 * and, once the wait ran out (`overdue`), each one this list rests on that is still out. The member's places are
 * read with no time limit of their own, and a first read of the hidden games tries twice, each try with a limit as
 * long as the wait: either can still be out when the wait ends, and is sent again then. The games have their own
 * limit, for each page of them: past it they read as failed, and until then they are not asked for again.
 */
export function mineReadsToRetry(input: {
  filter: FeedMineFilter;
  tab: "upcoming" | "archive";
  games: MineRead;
  roster: MineRead;
  hidden: MineRead;
  /** The list waited its limit for an answer (mineKnown was "loading" all that time). */
  overdue: boolean;
}): { games: boolean; roster: boolean; hidden: boolean } {
  const again = (read: MineRead, listRestsOnIt: boolean) =>
    read === "error" || (input.overdue && listRestsOnIt && read === "loading");
  return {
    games: input.games === "error",
    roster: again(input.roster, input.filter === "joined"),
    hidden: again(input.hidden, input.tab === "upcoming"),
  };
}

/** Whether the member hosts ("hosting") or is in ("joined") any game that is still to come. */
export function hasUpcomingOfMine(
  games: OwnedGame[],
  filter: Exclude<FeedMineFilter, "all">,
  viewer: FeedViewer,
  now: number = Date.now(),
): boolean {
  return hideFinishedGames(games, now).some((g) => passesMineFilter(filter, g, viewer));
}
