import { useEffect, type ReactNode } from "react";
import { useNavigate } from "@tanstack/react-router";
import { Loader2 } from "lucide-react";
import { useIsGuardianAccount } from "@/components/child/GuardianProfileCard";
import { ErrorState } from "@/components/ui/error-state";

/**
 * The Profile tab's guardian check. A guardian's home is the Parent Center, so an account the check says is a
 * guardian's is sent to /parent; any other account sees the profile (`children`).
 *
 * It fails closed: until the check has answered, neither happens. While it asks (offline included) the tab waits, and
 * a check that failed or ran past its deadline (GUARDIAN_ACCOUNT_READ_DEADLINE_MS) shows an error with Try again,
 * never the player profile (a parent would land on a player's page) and never the redirect (a player would be sent
 * away). An answer already in stands while a later refresh fails.
 */
export function ProfileGuardianGate({ children }: { children: ReactNode }) {
  const guardian = useIsGuardianAccount();
  const navigate = useNavigate();
  useEffect(() => {
    if (guardian.isGuardian) navigate({ to: "/parent", replace: true });
  }, [guardian.isGuardian, navigate]);
  if (guardian.isError) {
    return (
      <div className="px-4 py-10">
        <ErrorState
          title="Couldn't load your profile."
          description="It's usually temporary — try again in a moment."
          onRetry={guardian.refetch}
        />
      </div>
    );
  }
  if (guardian.loading || guardian.isGuardian) {
    return (
      <div className="flex justify-center py-16">
        <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" aria-hidden />
      </div>
    );
  }
  return <>{children}</>;
}
