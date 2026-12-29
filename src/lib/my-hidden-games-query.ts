import type { QueryClient } from "@tanstack/react-query";
import { fetchMyHiddenGames } from "@/lib/hosted-games-store";

/**
 * The read of the hidden games linked to a member, for React Query. Home's "I joined" and "I host" lists and Me's
 * Upcoming, Hosting and Archive lists use the same key, so they share one answer.
 */
export function myHiddenGamesQuery(userId: string | undefined) {
  return {
    queryKey: ["my-hidden-games", userId] as const,
    queryFn: ({ signal }: { signal: AbortSignal }) => fetchMyHiddenGames(signal),
    staleTime: 15_000,
    // One more try for a dropped request, about a second after the first. Each try has its own time limit
    // (fetchMyHiddenGames), so a read that stalls ends as a failed one within some twenty seconds, where the
    // default four tries would take most of a minute. Home's lists and Me's Upcoming list do not wait that long
    // to say so: each ends its placeholders itself after HOSTED_GAMES_READ_DEADLINE_MS, with Try again
    // (resendMyHiddenGames). Me's Hosting and Archive lists wait for the read itself to fail, and only when they
    // have no game to show.
    retry: 1,
  };
}

/**
 * Sends that read again now, for a Try again. Asking the query to refetch is not enough while its first read is
 * still out: with no answer held yet, React Query hands back the request already out and sends nothing, so a
 * stalled read would be waited on once more. The read still out is ended first.
 */
export async function resendMyHiddenGames(
  queryClient: QueryClient,
  userId: string | undefined,
): Promise<void> {
  const { queryKey } = myHiddenGamesQuery(userId);
  await queryClient.cancelQueries({ queryKey, exact: true });
  await queryClient.refetchQueries({ queryKey, exact: true, type: "active" });
}
