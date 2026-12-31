import type { Game } from "@/lib/sample-data";
import type { FeedPrefs } from "@/lib/user-prefs-store";

/** How far a game is from the viewer, or null when it cannot be measured. */
type Measure = (game: Game) => number | null | undefined;

/** Whether a game passes Home's filters and its search. The day and "My games" come before (feedGamesOn, feedGamesFor). */
export function feedMatches({
  prefs,
  position,
  query,
  distance,
}: {
  prefs: FeedPrefs;
  /** The position filter, for a game that still needs one. */
  position: string | null;
  query: string;
  distance: Measure;
}): (game: Game) => boolean {
  const needle = query.toLowerCase();
  return (g) => {
    if (prefs.preferredSports.length > 0 && !prefs.preferredSports.includes(g.sport)) return false;
    if (position && !((g.positionsNeeded?.[position] ?? 0) > 0)) return false;
    if (prefs.moneyFilter === "free" && g.price !== 0) return false;
    if (prefs.moneyFilter === "paid" && !(g.price > 0)) return false;
    // A game we can't measure (no viewer location yet, or a venue that was never located) is never hidden: it would
    // look like the game vanished.
    if (prefs.maxDistanceMi != null && (distance(g) ?? 0) > prefs.maxDistanceMi) return false;
    if (!needle) return true;
    return [g.title, g.location, g.host.name, g.sport, g.neighborhood ?? ""]
      .join(" ")
      .toLowerCase()
      .includes(needle);
  };
}

/** The order of Home's games. Finished ones: the latest first, whatever the order of the games still to come. */
export function feedOrder({
  prefs,
  finished,
  isLocal,
  distance,
}: {
  prefs: FeedPrefs;
  finished: boolean;
  /** Whether a game is in the member's own city. */
  isLocal: (game: Game) => boolean;
  distance: Measure;
}): (a: Game, b: Game) => number {
  const start = (g: Game) => new Date(g.date).getTime();
  if (finished) return (a, b) => start(b) - start(a);
  const far = (g: Game) => distance(g) ?? Infinity;
  const nearer = (a: Game, b: Game) => (far(a) === far(b) ? 0 : far(a) - far(b));
  // Games that need players now lead the one list (their cards say so) instead of standing in a section of their own.
  const calls = (g: Game) =>
    prefs.sections.showUrgent && g.urgent && g.joined < g.maxPlayers ? 0 : 1;
  const away = (g: Game) => (isLocal(g) ? 0 : 1);
  return (a, b) =>
    calls(a) - calls(b) ||
    (prefs.sortBy === "nearest"
      ? away(a) - away(b) || nearer(a, b) || start(a) - start(b)
      : start(a) - start(b) || nearer(a, b));
}
