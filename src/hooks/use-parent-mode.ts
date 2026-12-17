import { useCallback } from "react";
import { useIsGuardianAccount } from "@/components/child/GuardianProfileCard";
import { useAuth } from "@/hooks/use-auth";
import { useMyProfiles } from "@/lib/account-profiles";
import { isManagedUser } from "@/lib/managed-children";

/**
 * Parent Mode is the guardian's base identity, not every session owned by a
 * guardian. Switching into a child or an organization profile deliberately
 * restores that profile's normal athlete/manager experience.
 */
export function useParentMode() {
  const { user } = useAuth();
  const guardian = useIsGuardianAccount();
  const profiles = useMyProfiles();
  const isParentMode =
    guardian.isGuardian && profiles.active?.kind === "player" && !isManagedUser(user);
  // A team, trainer or gym profile, or a managed child's session, is never Parent Mode, whatever the guardian check
  // answers, so a failed check leaves nothing unknown there. Anywhere else (the player profile, or an active profile
  // that is not known) a failed check stays a failure.
  const answerMatters =
    !isManagedUser(user) && (profiles.active === null || profiles.active.kind === "player");
  // The profile list has settled with no active profile (its read failed). After a yes, the active profile decides
  // Parent Mode, so Parent Mode is not known either: never taken as "not Parent Mode".
  const activeUnknown = !profiles.loading && profiles.active === null;
  const { refetch: askGuardianAgain } = guardian;
  const { refetch: askProfilesAgain } = profiles;
  const refetch = useCallback(() => {
    askGuardianAgain();
    if (activeUnknown) void askProfilesAgain();
  }, [askGuardianAgain, askProfilesAgain, activeUnknown]);

  return {
    isParentMode,
    loading: guardian.loading || profiles.loading,
    /**
     * Whether this is Parent Mode is not known, so isParentMode is false then: the guardian check failed with no
     * answer (an error, or no answer within its deadline), or it said yes and the active profile is not known. A page
     * that must not show a guardian the athlete's screen checks this, and offers `refetch` (ask again: the guardian
     * check, and the profile list when it has no active profile). Only where the answer decides Parent Mode: never
     * with a team, trainer or gym profile active, or in a managed child's session, where isParentMode is false even
     * after a yes.
     */
    isError: answerMatters && (guardian.isError || (guardian.isGuardian && activeUnknown)),
    refetch,
  };
}
