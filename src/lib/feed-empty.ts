import type { FeedDay } from "@/lib/feed-day";
import type { MineKnown } from "@/lib/feed-mine";
import type { FeedMineFilter } from "@/lib/user-prefs-store";

/**
 * What the game list should say when it has nothing to show. One wrong answer used
 * to cover every case ("your filters are narrowing this down"), including a list
 * that had not loaded yet, one that failed to load, and an area with no games at
 * all. Pure, so each case can be tested.
 */
export type FeedEmptyKind =
  | "loading"
  | "error"
  | "none-yet"
  | "search"
  | "filters"
  /** "I joined" is on and the member has joined no game that is still to come. */
  | "not-joined"
  /** "I host" is on and the member hosts no game that is still to come. */
  | "not-hosting"
  /**
   * "I joined" or "I host" is on, none of the member's games is on hand, and a read that could bring one failed:
   * nothing is known to be missing.
   */
  | "mine-error"
  /** A day is chosen ("Today"), and the games there are fall on others. */
  | "day";

export function feedEmptyKind(input: {
  /** The first load has not finished. */
  loading: boolean;
  /** The first load failed. */
  failed: boolean;
  /**
   * How many games this list holds before any filter or search: the ones still to come, or the finished ones for
   * the finished list. Not every game this device has saved: a copy that holds only finished games has nothing
   * for the list of games still to come.
   */
  totalGames: number;
  query: string;
  /** Any filter that can hide a game is on: sport, distance, price, "I joined" or "I host", or a position. */
  filtersActive: boolean;
  /** The "I joined" or "I host" filter. It narrows the finished games as well as the ones still to come. */
  mine?: FeedMineFilter;
  /** Which list is on screen. Left out, the games still to come. */
  tab?: "upcoming" | "archive";
  /**
   * What is known about the member's own games of that kind in this list (mineKnown, src/lib/feed-mine.ts). Null or
   * left out when it cannot be asked (nobody is signed in): the filter is then blamed, never the member.
   */
  mineKnown?: MineKnown | null;
  /** The same list, search and filters and all, holds a game on another day than the one chosen. */
  otherDays?: boolean;
}): FeedEmptyKind {
  // This list holds no game at all. While the read of the games is out, or once it failed, that is the reason:
  // "no games listed" is only known after it answered.
  const nothingListed = input.totalGames === 0;
  if (nothingListed && input.failed) return "error";
  if (nothingListed && input.loading) return "loading";
  const mineOn = input.mine === "joined" || input.mine === "hosting";
  // Ahead of the search. Both mean none of the member's games is on hand, so nothing that was typed is what emptied
  // the list. (With one of their saved games on hand it is "some", and a search or filter that hides it says so.)
  if (mineOn && input.mineKnown === "loading") return "loading";
  if (mineOn && input.mineKnown === "error") return "mine-error";
  // Ahead of the search and the filters: with the day off, they leave something to show. While the games are still
  // coming in, one on that day may be among them.
  if (input.otherDays) return input.loading ? "loading" : "day";
  // A search hides nothing in a list that holds nothing.
  if (!nothingListed && input.query.trim()) return "search";
  // "You haven't joined a game yet" only when that is why the list is empty, and only about games still to come:
  // among finished games it would be about the wrong games. With one of their games on hand, another filter (a
  // sport, a price) is what hides it, and saying they joined nothing would be wrong. It is said over a list that
  // holds nothing as well: the filter stays on, and would hide the games other people list later.
  if (mineOn && input.mineKnown === "none" && input.tab !== "archive") {
    return input.mine === "joined" ? "not-joined" : "not-hosting";
  }
  if (nothingListed) {
    // No other filter hides a game here. One of the member's own can still be left out of this list (a hidden
    // game, "some"): then it is their filter that came up empty, not an area where nobody hosts.
    return mineOn && input.mineKnown === "some" ? "filters" : "none-yet";
  }
  return input.filtersActive ? "filters" : "none-yet";
}

/**
 * What the map view shows in place of the map when no game is left to pin. The map has no filter bar, and its own
 * empty words ("No games in this area. Pan the map or reset.") are about where the member is looking: right only
 * when the area is all that can be the reason ("none-yet"). Every other kind gives way: placeholders while a read is
 * out, and the list's own words and button for the rest (a filter or a search hiding every game, a read that failed).
 */
export function mapEmptyView(kind: FeedEmptyKind): "map" | "placeholders" | "words" {
  if (kind === "none-yet") return "map";
  return kind === "loading" ? "placeholders" : "words";
}

/**
 * Whether the row "Couldn't refresh games. Showing what's saved." goes above the games: the read that refreshes
 * them failed and this device has a copy. Not above an empty list that already says a read failed: that would say
 * it twice (offline, "You're offline" twice), and "showing what's saved" over no game at all.
 */
export function showsSavedCopyNote(input: {
  /** The read that refreshes the games failed. */
  failed: boolean;
  /** How many games this device has saved, finished ones included. */
  savedGames: number;
  /** How many games the list or the map shows. */
  shown: number;
  /** What the list says when it shows none. */
  emptyKind: FeedEmptyKind;
}): boolean {
  if (!input.failed || input.savedGames === 0) return false;
  const emptySaysReadFailed =
    input.shown === 0 && (input.emptyKind === "error" || input.emptyKind === "mine-error");
  return !emptySaysReadFailed;
}

/** What the button under an empty list does. The page supplies the action; the wording is decided here. */
export type FeedEmptyAction =
  "retry" | "retry-mine" | "clear-search" | "host" | "show-all" | "any-day";

export type FeedEmptyCopy = {
  title: string;
  description: string;
  action: FeedEmptyAction;
  actionLabel: string;
};

const ON_DAY: Record<FeedDay, string> = {
  today: "today",
  tomorrow: "tomorrow",
  weekend: "this weekend",
};

/**
 * The words an empty list shows, for every kind but "loading" (which shows placeholders). Kept here so the exact
 * sentences are tested: "You haven't joined a game yet" and "You aren't hosting a game yet" are the owner's wording,
 * each with "Show all games", and "No games match your filters" stays for every other filter.
 */
export function feedEmptyCopy(
  kind: Exclude<FeedEmptyKind, "loading">,
  ctx: {
    tab: "upcoming" | "archive";
    offline: boolean;
    query: string;
    /** The "I joined" or "I host" filter: which of the member's games a failed read was about. */
    mine: FeedMineFilter;
    /**
     * Me lists this member's own games under Upcoming, and that is known. A guardian's Me does not (their Profile
     * tab is the Parent Center), nor does Me while a team, trainer or gym profile is in use; where it is not known
     * yet, the words do not send anyone there either.
     */
    upcomingOnMe: boolean;
    /** The day chosen above the list, if one is. */
    day: FeedDay | null;
    /** A filter is on besides the day. */
    filtersActive: boolean;
  },
): FeedEmptyCopy {
  // Which of their games the member's filter is about, for a read that failed.
  const mineGames = ctx.mine === "hosting" ? "the games you host" : "the games you joined";
  const alsoOnMe = ctx.upcomingOnMe ? " and under Upcoming on Me" : "";
  switch (kind) {
    case "error":
      return {
        title: ctx.offline ? "You're offline" : "Couldn't load games",
        description: ctx.offline
          ? "Reconnect and your games will load."
          : "Check your connection and try again.",
        action: "retry",
        actionLabel: "Try again",
      };
    case "mine-error":
      return {
        title: ctx.offline ? "You're offline" : `Couldn't load ${mineGames}`,
        description: ctx.offline
          ? `Reconnect and ${mineGames} will load.`
          : "Check your connection and try again.",
        action: "retry-mine",
        actionLabel: "Try again",
      };
    case "day": {
      const searched = ctx.query.trim() !== "";
      const matching = searched || ctx.filtersActive;
      return {
        title: [
          `No games ${ctx.day ? ON_DAY[ctx.day] : "on that day"}`,
          searched ? ` match "${ctx.query}"` : ctx.filtersActive ? " match your filters" : "",
        ].join(""),
        description: matching
          ? "Games that match are on other days."
          : "There are games on other days.",
        action: "any-day",
        actionLabel: "Any day",
      };
    }
    case "search":
      return {
        title: `No games match "${ctx.query}"`,
        description: "Try a shorter search, or a different sport or city name.",
        action: "clear-search",
        actionLabel: "Clear search",
      };
    case "none-yet":
      return {
        title: ctx.tab === "archive" ? "No finished games yet" : "No games listed yet",
        description: "Be the first to host one in your area.",
        action: "host",
        actionLabel: "Host a game",
      };
    case "not-joined":
      return {
        title: "You haven't joined a game yet",
        description: `This list is set to games you joined. Games you join show up here${alsoOnMe}.`,
        action: "show-all",
        actionLabel: "Show all games",
      };
    case "not-hosting":
      return {
        title: "You aren't hosting a game yet",
        description: `This list is set to games you host. Games you host show up here${alsoOnMe}.`,
        action: "show-all",
        actionLabel: "Show all games",
      };
    case "filters":
      return {
        title:
          ctx.tab === "archive"
            ? "No finished games match your filters"
            : "No games match your filters",
        description:
          "Your sport, distance, price, or hosting/joined filters are narrowing this down. Clearing them shows everything nearby.",
        action: "show-all",
        actionLabel: "Show all games",
      };
  }
}
