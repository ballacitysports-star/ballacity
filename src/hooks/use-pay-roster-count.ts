import { useCallback, useEffect, useState } from "react";
import { readHostedGame, retryHostedGames, useHostedGamesStatus } from "@/lib/hosted-games-store";
import { ROSTER_COUNT_DEADLINE_MS, rosterCountState, type CheckState } from "@/lib/pay-entry-gate";
import { useWaitDeadline } from "@/hooks/use-wait-deadline";

/**
 * The roster count the pay page's full-roster block rests on (payment_claim_block's GAME_FULL): the hosted-games store's
 * live count (`liveCount`, useLiveParticipantCount), which answers once the store has loaded from the database or once
 * it has read this game from it by id. Only this browser's saved copy waits for more: fail closed (rosterCountState).
 *
 * The page waits for it from when it `needs` it (it has the game and the viewer) and the store holds no count. Each
 * such wait reads this game's row by id (readHostedGame, one row, past the saved copy), beside the store's full read of
 * every game, so the count rests on a small read like the page's other entry reads, and it waits as long as they do
 * (ROSTER_COUNT_DEADLINE_MS); past that a count still unknown is 'error', the "We couldn't check…" card with Retry. A
 * count that comes later is used, and a count lost later (a full read that left the game out) is read and waited for
 * again. `retry` reads the row again with a new wait, and the store too while it reports its load failed (also while
 * a load past its deadline, or the store's own retry after a failure, is still out, so that Retry sends a second full
 * read beside it: retryHostedGames).
 */
export function usePayRosterCount(input: {
  gameId: string;
  liveCount: number | undefined;
  needed: boolean;
}): { count: CheckState<number>; retry: () => void } {
  const { gameId, liveCount, needed } = input;
  const store = useHostedGamesStatus();
  const [attempt, setAttempt] = useState(0);
  const waiting = needed && liveCount === undefined;
  const waitKey = `${gameId}#${attempt}`;
  const waitExpired = useWaitDeadline(waiting, waitKey, ROSTER_COUNT_DEADLINE_MS);
  // The wait whose by-id read has settled without bringing the count (no such game for this viewer, or a failure). A
  // wait that ends forgets it (set while rendering), so the next one reads again and counts its read as out.
  const [readSettledFor, setReadSettledFor] = useState<string | null>(null);
  if (!waiting && readSettledFor !== null) setReadSettledFor(null);
  useEffect(() => {
    if (!waiting) return;
    let current = true;
    const settled = () => {
      if (current) setReadSettledFor(waitKey);
    };
    // A count it brings reaches the page through the store (liveCount), which ends the wait.
    readHostedGame(gameId).then(settled, settled);
    return () => {
      current = false;
    };
  }, [waiting, waitKey, gameId]);
  const retry = useCallback(() => {
    if (store === "error") retryHostedGames();
    setAttempt((n) => n + 1);
  }, [store]);
  const read = !waiting ? "none" : readSettledFor === waitKey ? "settled" : "out";
  return { count: rosterCountState({ liveCount, store, read, waitExpired }), retry };
}
