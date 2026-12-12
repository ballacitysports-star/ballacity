import { useQuery } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { useAuth } from "@/hooks/use-auth";
import { getMyStaffAccess } from "@/lib/staff.functions";
import { NO_STAFF_ACCESS, type StaffAccess } from "@/lib/staff";

/**
 * Staff tiers for the signed-in user. Non-staff and signed-out users get no access. A failed read is not a "no":
 * `failed` says the latest read failed (the first read or a refresh), and `retry` reads again (`retrying` while a read
 * runs).
 */
export function useStaffAccess(): {
  access: StaffAccess;
  loading: boolean;
  failed: boolean;
  retry: () => void;
  retrying: boolean;
} {
  const { user, loading: authLoading } = useAuth();
  const fetchAccess = useServerFn(getMyStaffAccess);
  const query = useQuery({
    queryKey: ["staff-access", user?.id ?? null],
    queryFn: () => fetchAccess(),
    enabled: !!user,
    staleTime: 5 * 60_000,
    retry: 1,
  });
  return {
    // None on a failed first read. A failed refresh keeps this account's last answer: these are links, and each
    // dashboard checks again.
    access: query.data ?? NO_STAFF_ACCESS,
    // isPending, not isLoading: a read paused offline has no answer either.
    loading: authLoading || (!!user && query.isPending),
    failed: !!user && query.isError,
    retry: () => void query.refetch({ cancelRefetch: false }),
    retrying: query.isFetching,
  };
}
