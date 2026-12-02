import { useEffect, useState } from "react";
import type { Game } from "@/lib/sample-data";
import { fetchHostedGame } from "@/lib/hosted-games-store";
import { readUntilAnswered } from "@/lib/read-retry";

export type HostedGameLookup = {
  /** The game the lookup found; null until it answers, when it found none, and when the page already holds it. */
  remoteGame: Game | null;
  /** True once the page holds the game or the lookup has answered for this game, found or not. */
  lookupComplete: boolean;
  /** True while the lookup is incomplete and a try has failed or reached its deadline (it is being tried again). */
  retrying: boolean;
};

/**
 * The game page's lookup by id, for a game the page does not already hold (it is not in the live list: the list has not
 * loaded yet, or the game is hidden from it, which its host and players may still open).
 *
 * `known` is a boolean on purpose (see useGameLookup): the caller derives it from the live list, which is a new array
 * on every render.
 *
 * "No such game" is an answer: the page says "Game not found". A failed read is not: the lookup stays incomplete, so
 * the page keeps loading (and says it is trying again), and it is tried again (src/lib/read-retry.ts: each try has a
 * deadline, so a hung request is retried too) until it answers, the game turns up in the live list, or the page goes
 * away. One failed read used to leave "Game not found" until a reload.
 *
 * The answer belongs to one game: after the id changes, the last game's answer is never returned for the new one.
 */
export function useHostedGameLookup(
  gameId: string,
  known: boolean,
  fetchGame: (id: string, signal?: AbortSignal) => Promise<Game | null> = fetchHostedGame,
): HostedGameLookup {
  const [state, setState] = useState<{
    gameId: string;
    game: Game | null;
    complete: boolean;
    failed: boolean;
  } | null>(null);

  useEffect(() => {
    if (known) return;
    setState({ gameId, game: null, complete: false, failed: false });
    return readUntilAnswered(
      (signal) => fetchGame(gameId, signal),
      (found) => setState({ gameId, game: found, complete: true, failed: false }),
      () => setState({ gameId, game: null, complete: false, failed: true }),
    );
    // fetchGame is a dependency in name only: callers pass a stable function.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [gameId, known]);

  const mine = state && state.gameId === gameId ? state : null;
  if (known) return { remoteGame: mine?.game ?? null, lookupComplete: true, retrying: false };
  return {
    remoteGame: mine?.game ?? null,
    lookupComplete: !!mine?.complete,
    retrying: !!mine && !mine.complete && mine.failed,
  };
}
