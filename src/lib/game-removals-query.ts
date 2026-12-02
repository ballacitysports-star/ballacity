import type { QueryClient } from "@tanstack/react-query";

/**
 * The query behind the host's "Removed from this game" list (RemovedPlayersSection): the game's removal records, the
 * host's blocks and the names the host can read. The roster is part of the full key, so a roster change starts a new
 * read on its own; a change that leaves the roster as it was (a removal of a player awaiting payment, an approval that
 * lifts a record without a place, a block) needs a refresh of the game's prefix instead, which invalidateGameRemovals
 * does for every roster. The list's states (Invited, Declined this week) come from the game's invitations
 * (["game-invites", gameId], GameInvitesPanel), and the same changes can end an invitation (a removal or a decline
 * cancels a pending one; an accept approves the request and lifts the record), so the refresh re-reads both.
 */
export function gameRemovalsKey(gameId: string, rosterIds?: readonly string[]) {
  return rosterIds === undefined
    ? (["game-removals", gameId] as const)
    : (["game-removals", gameId, rosterIds.join(",")] as const);
}

/**
 * Refresh the game's "Removed from this game" list, whatever roster it was read with, and the game's invitations it
 * labels its rows from. Call it once a change is in.
 */
export async function invalidateGameRemovals(qc: QueryClient, gameId: string): Promise<void> {
  await Promise.all([
    qc.invalidateQueries({ queryKey: gameRemovalsKey(gameId) }),
    qc.invalidateQueries({ queryKey: ["game-invites", gameId] }),
  ]);
}
