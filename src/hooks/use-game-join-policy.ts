import { useEffect, useState } from "react";
import { getGameJoinPolicy, type GamePaymentSettings } from "@/lib/payments";
import { readUntilAnswered } from "@/lib/read-retry";

export type GameJoinPolicy = {
  /**
   * The host's flag: true when the host approves joiners. `null` while the answer is not in, and when the answer is
   * in but the game has no settings row; the caller applies its own approval-by-default either way.
   */
  requiresApproval: boolean | null;
  /**
   * Whether the answer is in: the viewer reads this game's settings row, or the public read has answered for this
   * game. Until then a caller must not offer a new join or request (the game page's button reads "Checking…").
   */
  known: boolean;
};

/**
 * Whether a game requires host approval to join, whoever is looking.
 *
 * The host and linked players hold the full settings row, so they read the flag
 * straight from it. Everyone else (visitors, players who haven't asked to join)
 * cannot read that row, so they get the flag from the public
 * `get_game_join_policy` RPC instead of falling back to the request-to-join
 * default on every game.
 *
 * The public read is retried until it answers (src/lib/read-retry.ts: each try
 * has a deadline, 8 s and then 16 s once a try has run out of time, and the
 * pause after a failed try starts at 1 s and doubles, at most 8 s). One failed
 * read (a 504 from a busy database, a dropped connection) used to leave the
 * answer unknown for the life of the page, so a free game offered "Request
 * Spot" until a reload.
 *
 * An answer belongs to one game: another game's answer, or a settings row for
 * another game, never stands in for this one. While the viewer reads the row,
 * its flag is recorded as the game's latest answer, so a viewer who stops
 * reading it (they left the game) keeps the flag they last saw while the public
 * read runs again.
 */
export function useGameJoinPolicy(
  gameId: string | undefined,
  settings: GamePaymentSettings | null,
): GameJoinPolicy {
  const [answer, setAnswer] = useState<{
    gameId: string;
    requiresApproval: boolean | null;
  } | null>(null);
  const row = gameId && settings && settings.game_id === gameId ? settings : null;
  const readsRow = !!row;
  const rowFlag = row ? !!row.requires_approval : null;
  useEffect(() => {
    if (gameId && rowFlag !== null) setAnswer({ gameId, requiresApproval: rowFlag });
  }, [gameId, rowFlag]);
  useEffect(() => {
    if (!gameId || readsRow) return;
    return readUntilAnswered(
      (signal) => getGameJoinPolicy(gameId, signal),
      (p) => setAnswer({ gameId, requiresApproval: p ? p.requires_approval : null }),
    );
  }, [gameId, readsRow]);
  if (rowFlag !== null) return { requiresApproval: rowFlag, known: true };
  if (gameId && answer && answer.gameId === gameId) {
    return { requiresApproval: answer.requiresApproval, known: true };
  }
  return { requiresApproval: null, known: false };
}
