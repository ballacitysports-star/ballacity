import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { useAuth } from "@/hooks/use-auth";
import { useMyProfiles } from "@/lib/account-profiles";
import { useMyProfileState } from "@/lib/user-prefs-store";
import { listMyAvailabilities } from "@/lib/availability";
import { parseTimeSlots } from "@/lib/availability-timeslots";

export type AvailabilityGateReason = null | "signed_out" | "wrong_profile" | "incomplete_profile";

/** What an `incomplete_profile` still lacks. Both false for every other reason. */
export type AvailabilityGateMissing = { name: boolean; sportLevel: boolean };

const NOTHING_MISSING: AvailabilityGateMissing = { name: false, sportLevel: false };

export type AvailabilityGate = {
  /** True when the viewer may post/edit their player availability. */
  canPost: boolean;
  reason: AvailabilityGateReason;
  /** What an incomplete profile lacks. Depend on its two fields, not on the object. */
  missing: AvailabilityGateMissing;
  /**
   * True when the "I'm available" sheet may open: the viewer may post, or all that is missing is a sport with a
   * level, which that sheet asks for and saves to the profile. The rule is the same as ever: nothing is posted
   * without a name and one sport with a level on the profile. Only where the question is asked has moved.
   */
  canStartQuickPost: boolean;
  /**
   * True while "incomplete profile" rests on this browser's copy of the profile alone: the stored profile has not
   * answered yet, and may hold the level (or the name) this copy lacks, as it does in a browser the member never
   * saved their profile in. A caller that would act on the refusal waits for it. It is false again once the stored
   * profile has answered, whether or not it could be read.
   */
  profilePending: boolean;
  /** The viewer already has at least one usable open availability post. */
  hasOpenAvailability: boolean;
  loading: boolean;
};

/**
 * Availability belongs to the personal player profile, so posting requires a
 * usable player (or trainer) profile — a gym/team context has to switch first.
 * Also reports whether the viewer already has an open post, which the game
 * flows use to prompt for completion.
 */
export function useAvailabilityGate(): AvailabilityGate {
  const { user, loading: authLoading } = useAuth();
  const { active, loading: profilesLoading } = useMyProfiles();
  const { profile, loaded: profileLoaded } = useMyProfileState();

  const availQuery = useQuery({
    queryKey: ["my-availabilities", user?.id],
    queryFn: () => listMyAvailabilities(),
    enabled: !!user,
    staleTime: 30_000,
  });

  const hasOpenAvailability = useMemo(() => {
    const rows = availQuery.data ?? [];
    return rows.some(
      (r) =>
        r.status === "open" &&
        (r.sports?.length ?? 0) > 0 &&
        parseTimeSlots(r.time_slots ?? []).length > 0,
    );
  }, [availQuery.data]);

  const loading = authLoading || profilesLoading;

  const { reason, missing } = availabilityGateReason({
    signedIn: !!user,
    activeKind: active?.kind ?? null,
    profile,
  });
  const nameMissing = missing.name;
  const sportLevelMissing = missing.sportLevel;
  // One object for as long as the answer is the same, so a caller may pass it on as a prop.
  const stableMissing = useMemo(
    () =>
      nameMissing || sportLevelMissing
        ? { name: nameMissing, sportLevel: sportLevelMissing }
        : NOTHING_MISSING,
    [nameMissing, sportLevelMissing],
  );

  return {
    canPost: !loading && reason === null,
    reason,
    missing: stableMissing,
    // The same loading as `canPost`: the posts query is not part of either answer.
    canStartQuickPost: !loading && canStartQuickPost(reason, missing),
    profilePending: reason === "incomplete_profile" && !profileLoaded,
    hasOpenAvailability,
    loading: loading || availQuery.isLoading,
  };
}

/** Why the viewer may not post, and what an incomplete profile lacks. Pure, so every case can be tested. */
export function availabilityGateReason(input: {
  signedIn: boolean;
  /** The active profile's kind, or null while none is known. */
  activeKind: string | null;
  profile: { name?: string | null; sports?: { level?: { tier?: string } | null }[] } | null;
}): { reason: AvailabilityGateReason; missing: AvailabilityGateMissing } {
  const { signedIn, activeKind, profile } = input;
  if (!signedIn) return { reason: "signed_out", missing: NOTHING_MISSING };
  if (activeKind && activeKind !== "player" && activeKind !== "trainer")
    return { reason: "wrong_profile", missing: NOTHING_MISSING };
  if (!profile) return { reason: null, missing: NOTHING_MISSING };
  const name = !profile.name?.trim();
  const sportLevel = !(profile.sports ?? []).some((s) => !!s.level?.tier);
  if (!name && !sportLevel) return { reason: null, missing: NOTHING_MISSING };
  return { reason: "incomplete_profile", missing: { name, sportLevel } };
}

/** Whether the quick sheet may open for this answer: see `AvailabilityGate.canStartQuickPost`. */
export function canStartQuickPost(
  reason: AvailabilityGateReason,
  missing: AvailabilityGateMissing,
): boolean {
  if (reason === null) return true;
  return reason === "incomplete_profile" && !missing.name;
}

/**
 * What a tap on "post" does for this answer: open the "I'm available" sheet, wait for the check, or explain why not.
 *
 * Whether the sheet may open is answered without the list of the member's posts, so a tap that may open it does not
 * wait for that list. A refusal sends the member away to fix something, so it waits for all it rests on, the stored
 * profile included.
 */
export function quickPostStep(
  gate: Pick<AvailabilityGate, "loading" | "canStartQuickPost" | "profilePending">,
): "wait" | "sheet" | "refuse" {
  if (gate.canStartQuickPost) return "sheet";
  return gate.loading || gate.profilePending ? "wait" : "refuse";
}

export function availabilityGateMessage(
  reason: AvailabilityGateReason,
  missing?: AvailabilityGateMissing,
): string {
  switch (reason) {
    case "signed_out":
      return "Sign in to post your availability.";
    case "wrong_profile":
      return "Availability is posted from your player profile.";
    case "incomplete_profile":
      if (missing?.name && !missing.sportLevel) return "Add your name to post availability.";
      if (missing?.name) return "Add your name, a sport and your level to post availability.";
      return "Add your sports and level to post availability.";
    default:
      return "";
  }
}
