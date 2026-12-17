import { useQuery } from "@tanstack/react-query";
import { getJoinGuardianNeeds } from "@/lib/join-guardian.functions";

type GuardianNeed = Awaited<ReturnType<typeof getJoinGuardianNeeds>>[number];

export type JoinGuardianNeeds = {
  /** The answer by request id; empty until one comes. */
  byRequest: Map<string, GuardianNeed>;
  /**
   * The read failed with no answer for these requests: the host is told so, never "no parent needed". It stays true
   * while a later read is out (with no answer, that read puts the query back to pending), until one answers.
   */
  failed: boolean;
  retry: () => void;
  /** A read is out, Try again's included: Try again is disabled until it answers. */
  fetching: boolean;
};

/**
 * Host only: which of the game's requests come from a minor with a guardian, and whether the guardian has approved
 * (join-guardian.server). Asked again when a request changes. A failed later refresh keeps the answer on screen.
 */
export function useJoinGuardianNeeds(
  gameId: string,
  hostRequests: { id: string; status: string; guardian_approved_at?: string | null }[],
  isHost: boolean,
): JoinGuardianNeeds {
  const query = useQuery({
    queryKey: [
      "join-guardian-needs",
      gameId,
      hostRequests.map((r) => `${r.id}:${r.status}:${r.guardian_approved_at ? 1 : 0}`).join(","),
    ],
    enabled: isHost && hostRequests.length > 0,
    staleTime: 30_000,
    queryFn: () => getJoinGuardianNeeds({ data: { gameId } }),
  });
  return {
    byRequest: new Map((query.data ?? []).map((n) => [n.requestId, n] as const)),
    failed: !query.data && (query.isError || query.errorUpdateCount > 0),
    retry: () => void query.refetch(),
    fetching: query.isFetching,
  };
}
