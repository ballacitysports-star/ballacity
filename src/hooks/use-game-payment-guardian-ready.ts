import { useCallback, useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import { useWaitDeadline } from "@/hooks/use-wait-deadline";

type GuardianCheckRpc = "game_payment_guardian_ready" | "game_manual_claim_guardian_ready";

/**
 * How long the viewer waits for a guardian check's answer to their current request before the check counts as failed
 * (the pay page's "We couldn't check…" card with Retry). The same bound as the pay page's other entry reads: the
 * viewer's request and payments, the host's payment settings and methods, and the PayPal config (6 s each).
 */
export const GUARDIAN_CHECK_DEADLINE_MS = 6000;

export type GuardianCheck = {
  /**
   * The answer for this game, viewer and request. While the answer for a new request loads, the previous request's
   * answer for the same game and viewer stands in, up to the deadline. Undefined when there is none, and once the
   * deadline passed with no answer for this request: an unanswered check is never an answer.
   */
  data: boolean | undefined;
  /** The check failed with nothing loaded, or its deadline passed first. The caller fails closed. */
  isError: boolean;
  /** The deadline passed with no answer for this request (isError is true for it). */
  timedOut: boolean;
  /** Ask again now: a new request to the server (one still out is cancelled first) with a new deadline. */
  refetch: () => void;
};

/**
 * One of the guardian checks for the signed-in viewer and a game. `requestKey` should change whenever the viewer's
 * request for the game does (its status or guardian stamp), so the answer is asked again. The previous answer for the
 * same game and viewer is kept while the new one loads, so the proof form is not torn down on a refresh; another
 * viewer's answer never is. An error is an error: the caller fails closed.
 *
 * The wait for an answer has a deadline (`deadlineMs`). Past it, with no answer for this request, the check reads as
 * failed (data undefined, isError), the previous request's answer included. The request is not given up: an answer
 * that comes after the deadline is used. `refetch` cancels a request still out and sends a new one.
 */
function useGuardianCheck(
  rpc: GuardianCheckRpc,
  gameId: string | undefined,
  userId: string | null,
  requestKey: string,
  deadlineMs: number,
): GuardianCheck {
  const queryClient = useQueryClient();
  const game = gameId ?? "";
  const viewer = userId ?? "anon";
  const enabled = !!gameId && !!userId;
  const queryKey = useMemo(
    () => [rpc.replace(/_/g, "-"), game, viewer, requestKey],
    [rpc, game, viewer, requestKey],
  );
  const query = useQuery<boolean>({
    queryKey,
    enabled,
    placeholderData: (previous, previousQuery) =>
      previousQuery?.queryKey[1] === game && previousQuery?.queryKey[2] === viewer
        ? previous
        : undefined,
    staleTime: 30_000,
    retry: 1,
    // While the answer is no, a guardian may approve (or end the link) from their own device: ask again now and then.
    refetchInterval: (q) => (q.state.data === false ? 15_000 : false),
    queryFn: async ({ signal }): Promise<boolean> => {
      // The signal lets a Retry cancel a request still out (react-query aborts it), rather than leave it holding a
      // connection.
      const { data, error } = await supabase
        .rpc(rpc as never, { _game_id: gameId } as never)
        .abortSignal(signal);
      if (error) throw new Error(error.message);
      if (typeof data !== "boolean") throw new Error(`${rpc}: no answer`);
      return data;
    },
  });
  const [attempt, setAttempt] = useState(0);
  // The viewer is waiting on this request's answer: none yet, or the previous request's standing in for it.
  const awaiting = enabled && (query.isPending || query.isPlaceholderData);
  // A new request, a Retry, or a new try after a failure is a new wait.
  const timedOut = useWaitDeadline(
    awaiting,
    `${JSON.stringify(queryKey)}#${attempt}#${query.errorUpdateCount}`,
    deadlineMs,
  );
  const { refetch } = query;
  const askAgain = useCallback(() => {
    if (!enabled) return;
    setAttempt((n) => n + 1);
    // A request still out would otherwise be the one refetch waits on: cancel it (react-query aborts it) first.
    void queryClient.cancelQueries({ queryKey, exact: true }).then(() => refetch());
  }, [enabled, queryClient, queryKey, refetch]);
  return {
    data: timedOut ? undefined : query.data,
    isError: query.isError || timedOut,
    timedOut,
    refetch: askAgain,
  };
}

/**
 * public.game_payment_guardian_ready(game) for the signed-in viewer (20261111100000): false while the viewer has an
 * active guardian link and no guardian-approved request for this game (an adult with a stored birthday is exempt).
 * The PayPal checkout asks the same on the server; the pay page asks it before it shows the host's handles, because a
 * host-approved request can still be waiting on the guardian.
 */
export function useGamePaymentGuardianReady(
  gameId: string | undefined,
  userId: string | null,
  requestKey: string,
  deadlineMs: number = GUARDIAN_CHECK_DEADLINE_MS,
): GuardianCheck {
  return useGuardianCheck("game_payment_guardian_ready", gameId, userId, requestKey, deadlineMs);
}

/**
 * public.game_manual_claim_guardian_ready(game) for the signed-in viewer (20261124200000): the manual-claim trigger's
 * own rule (enforce_guardian_before_payment), with no adult exemption. It differs from useGamePaymentGuardianReady only
 * for a viewer known to be 18 or over whose guardian link from before 18 is still active: PayPal takes their payment,
 * the database refuses their Venmo / Cash App proof. The pay page asks it before it shows a manual method
 * (payManualMethodsStep, docs/paid-path-gates.md section 6 (d)).
 */
export function useGameManualClaimGuardianReady(
  gameId: string | undefined,
  userId: string | null,
  requestKey: string,
  deadlineMs: number = GUARDIAN_CHECK_DEADLINE_MS,
): GuardianCheck {
  return useGuardianCheck(
    "game_manual_claim_guardian_ready",
    gameId,
    userId,
    requestKey,
    deadlineMs,
  );
}
