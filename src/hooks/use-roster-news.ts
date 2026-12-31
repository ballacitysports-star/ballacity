import { useCallback, useEffect, useRef } from "react";
import { toast } from "sonner";
import { playingWords } from "@/lib/game-summary";
import {
  isCompleteRoster,
  rosterChanges,
  rosterNewsText,
  type RosterPerson,
} from "@/lib/roster-news";

/** Changes this close together are one message. */
export const ROSTER_NEWS_PAUSE_MS = 700;

/**
 * Says when other players join or leave while the game page is open. Silent on the first complete list, on the viewer's
 * own join and leave (each has its own message), on what the host does here (see `expect`) and on a game that is
 * cancelled or over.
 */
export function useRosterNews(input: {
  roster: readonly RosterPerson[];
  /** Everyone the newest full read of the roster found (useLiveParticipants). */
  answerIds: ReadonlySet<string> | null;
  viewerId: string | null;
  isHost: boolean;
  maxPlayers: number;
  /** The game is cancelled or over. */
  over: boolean;
}): {
  /**
   * This host is taking a player off the roster ("go"), or could not ("stay"): the page already says so, so the change
   * that follows is not said again.
   */
  expect: (userId: string, to: "go" | "stay") => void;
} {
  const { roster, answerIds, viewerId, isHost, maxPlayers, over } = input;
  // The last complete list, or null while there is none.
  const known = useRef<ReadonlySet<string> | null>(null);
  // Players this host is taking off the list ("go"), has taken off ("gone"), or could not and gets back ("stay").
  const expected = useRef(new Map<string, "go" | "gone" | "stay">());
  const onRoster = useRef<ReadonlySet<string>>(new Set());
  onRoster.current = new Set(roster.map((p) => p.userId));

  useEffect(() => {
    if (over || !isCompleteRoster({ roster, answerIds, viewerId, isHost })) {
      known.current = null;
      return;
    }
    const ids = new Set(roster.map((p) => p.userId));
    const before = known.current;
    // A session that ran out reads as nobody at all (row-level security answers no rows), never as an error. A full
    // game that is empty in the next answer is that, not everyone leaving at once.
    if (isHost && ids.size === 0 && before && before.size > 1) {
      known.current = null;
      return;
    }
    if (!before) {
      known.current = ids;
      return;
    }
    const timer = setTimeout(() => {
      const except = new Set(
        [...expected.current].filter(([, to]) => to !== "gone").map(([id]) => id),
      );
      if (viewerId) except.add(viewerId);
      const text = rosterNewsText(rosterChanges(before, roster, except));
      known.current = ids;
      for (const [id, to] of expected.current) {
        if (to === "go" && !ids.has(id)) expected.current.set(id, "gone");
        else if (to !== "go" && ids.has(id)) expected.current.delete(id);
      }
      if (!text) return;
      toast(text, {
        id: "roster-news",
        description: playingWords({
          joined: ids.size,
          maxPlayers,
          spotsLeft: Math.max(0, maxPlayers - ids.size),
          showSpots: true,
        }),
        duration: 4000,
      });
    }, ROSTER_NEWS_PAUSE_MS);
    return () => clearTimeout(timer);
  }, [roster, answerIds, viewerId, isHost, maxPlayers, over]);

  const expect = useCallback((userId: string, to: "go" | "stay") => {
    // Only a player who would move is expected to: not one whose request was declined, who was never on the list, nor
    // one whose removal failed before the list changed. Their next join or leave is news.
    const moves = onRoster.current.has(userId)
      ? to === "go"
      : to === "stay" && expected.current.has(userId);
    if (moves) expected.current.set(userId, to);
    else expected.current.delete(userId);
  }, []);
  return { expect };
}
