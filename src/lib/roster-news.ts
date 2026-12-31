/**
 * What the game page says when other people join or leave while it is open.
 *
 * The page used to compare each roster with the one before, starting from the empty list it has while loading, so a
 * player who had just joined heard "X joined the game" for everybody already in, one message each. Now it compares
 * only complete lists (isCompleteRoster), and puts what changed within a moment into one message.
 */

export type RosterPerson = { userId: string; displayName: string };

/** The name everybody reads for a player whose profile is hidden (game-roster.ts). */
const HIDDEN_NAME = "Player";

/**
 * Whether `roster` is everyone in the game, so that a difference from the last one is a real change. Only the host and
 * the game's own players can read a roster; for anyone else the answer is empty or holds just their own row, and it
 * fills up the moment they join. So the viewer has to be the host, or be in both the newest full answer and the list.
 */
export function isCompleteRoster(input: {
  roster: readonly RosterPerson[];
  /** Everyone the newest full read found; null before a read has answered (the list is empty then too). */
  answerIds: ReadonlySet<string> | null;
  viewerId: string | null;
  isHost: boolean;
}): boolean {
  const { roster, answerIds, viewerId, isHost } = input;
  if (!answerIds) return false;
  if (isHost) return true;
  return !!viewerId && answerIds.has(viewerId) && roster.some((p) => p.userId === viewerId);
}

/** Who came and how many went between two complete lists, leaving out everyone in `except`. */
export function rosterChanges(
  before: ReadonlySet<string>,
  roster: readonly RosterPerson[],
  except: ReadonlySet<string>,
): { joined: string[]; left: number } {
  const now = new Set(roster.map((p) => p.userId));
  return {
    joined: roster
      .filter((p) => !before.has(p.userId) && !except.has(p.userId))
      .map((p) => p.displayName),
    left: [...before].filter((id) => !now.has(id) && !except.has(id)).length,
  };
}

function joinedWords(names: string[]): string {
  if (names.length > 2) return `${names.length} players joined`;
  const known = names.filter((n) => n !== HIDDEN_NAME);
  if (names.length === 1) return `${known[0] ?? "A player"} joined`;
  if (known.length === 2) return `${known[0]} and ${known[1]} joined`;
  return known.length === 1 ? `${known[0]} and another player joined` : "2 players joined";
}

/** One message for all of it: "Sam and Alex joined the game", "Sam joined and 1 player left". Null when nobody did. */
export function rosterNewsText(changes: { joined: string[]; left: number }): string | null {
  const { joined, left } = changes;
  if (joined.length === 0 && left <= 0) return null;
  if (left <= 0) return `${joinedWords(joined)} the game`;
  if (joined.length === 0) return `${left === 1 ? "A player" : `${left} players`} left the game`;
  return `${joinedWords(joined)} and ${left === 1 ? "1 player" : `${left} players`} left`;
}
