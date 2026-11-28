import { useCallback, useState } from "react";
import { retryHostedGames, useHostedGamesStatus } from "@/lib/hosted-games-store";
import { ROSTER_COUNT_DEADLINE_MS, rosterCountState, type CheckState } from "@/lib/pay-entry-gate";
import { useWaitDeadline } from "@/hooks/use-wait-deadline";

/**
 * The roster count the pay page's full-roster block rests on (payment_claim_block's GAME_FULL): the hosted-games store's
 * live count (`liveCount`, useLiveParticipantCount), which answers once the store has loaded from the database or once
 * the by-id lookup (fetchHostedGame) has read this game from it. Only this browser's saved copy waits for the store's
 * first full read: fail closed (rosterCountState).
 *
 * The page waits for it from when it `needs` it (it has the game and the viewer) for as long as for its other entry
 * reads (ROSTER_COUNT_DEADLINE_MS); past that a count still unknown is 'error', the "We couldn't check…" card with
 * Retry. A count that comes later is used. `retry` reads the store again (alongside a read still out) and starts a new
 * wait.
 */
export function usePayRosterCount(input: {
  gameId: string;
  liveCount: number | undefined;
  needed: boolean;
}): { count: CheckState<number>; retry: () => void } {
  const { gameId, liveCount, needed } = input;
  const store = useHostedGamesStatus();
  const [attempt, setAttempt] = useState(0);
  const waitExpired = useWaitDeadline(
    needed && liveCount === undefined && store !== "error",
    `${gameId}#${attempt}`,
    ROSTER_COUNT_DEADLINE_MS,
  );
  const retry = useCallback(() => {
    retryHostedGames();
    setAttempt((n) => n + 1);
  }, []);
  return { count: rosterCountState({ liveCount, store, waitExpired }), retry };
}
