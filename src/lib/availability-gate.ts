import { useEffect, useMemo, useState } from "react";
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
   * answered yet, and may hold the level this copy lacks, as it does in a browser that has not read the profile
   * before, or where the level was added on another device since. A caller that would act on the refusal waits for
   * it. It is false again once the stored profile has answered, whether or not it could be read.
   *
   * In practice it is a missing level that is pending. Until the stored profile answers, the copy's name falls back
   * to the sign-in details (a name, or the start of the email address), so a name is missing that early only if
   * those hold a blank one; that waits like the level does. A stored name that is blank shows only afterwards: the
   * usual order is from "the sheet may open" to "add your name", not the other way.
   */
  profilePending: boolean;
  /** The viewer already has at least one usable open availability post. */
  hasOpenAvailability: boolean;
  /**
   * True while the answer itself is still loading: sign-in, and the account's profiles. The list of the member's own
   * posts is no part of the answer; `loading` waits for that list as well, for `hasOpenAvailability`.
   */
  checking: boolean;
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
  const { profile, loaded, failed } = useMyProfileState();
  // The stored profile has answered: it was read, or it could not be.
  const profileAnswered = loaded || failed;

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

  const checking = authLoading || profilesLoading;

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
    canPost: !checking && reason === null,
    reason,
    missing: stableMissing,
    // The same wait as `canPost`: the posts query is not part of either answer.
    canStartQuickPost: !checking && canStartQuickPost(reason, missing),
    profilePending: reason === "incomplete_profile" && !profileAnswered,
    hasOpenAvailability,
    checking,
    loading: checking || availQuery.isLoading,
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
 * Neither answer rests on the list of the member's own posts, so no tap waits for that list (`checking`, not
 * `loading`). A refusal sends the member away to fix something, so it waits for all it does rest on: sign-in, the
 * account's profiles, and the stored profile.
 */
export function quickPostStep(
  gate: Pick<AvailabilityGate, "checking" | "canStartQuickPost" | "profilePending">,
): "wait" | "sheet" | "refuse" {
  if (gate.canStartQuickPost) return "sheet";
  return gate.checking || gate.profilePending ? "wait" : "refuse";
}

/**
 * A tap on "post", from the tap to what opens: the "I'm available" sheet, or the dialog that explains a refusal.
 * Home and Find players share it, so both answer a tap the same way.
 *
 * - `start` is the tap. It opens the sheet or the dialog at once when the check has its answer (`quickPostStep`),
 *   and otherwise waits for it: `waiting` is true meanwhile, for the page to show and say.
 * - The dialog explains a refusal. When the refusal ends while it is open, the next step takes its place. That is
 *   what "Switch to my player profile" does: the switch shows in the app at once, before it is saved, so the check
 *   answers for the player profile at the tap. Nothing here waits for the save, which ends seconds later, when the
 *   member may have closed the dialog or posted already.
 * - `offered` is false where the page offers no posting, and so draws neither the sheet nor the dialog (Find
 *   players in Parent Mode). Nothing is open or waiting then, and nothing is kept for later. A guardian acting as
 *   a team who taps that switch is in Parent Mode at once; a sheet marked open unseen would slide up by itself if
 *   the save then failed and the team profile came back.
 */
export function useQuickPostFlow(
  gate: Pick<AvailabilityGate, "checking" | "canStartQuickPost" | "profilePending">,
  offered = true,
) {
  const step = quickPostStep(gate);
  const [sheetOpen, setSheetOpen] = useState(false);
  const [refusalOpen, setRefusalOpen] = useState(false);
  const [waiting, setWaiting] = useState(false);
  const start = () => {
    if (!offered) return;
    if (step === "wait") setWaiting(true);
    else if (step === "sheet") setSheetOpen(true);
    else setRefusalOpen(true);
  };
  useEffect(() => {
    if (offered) return;
    setSheetOpen(false);
    setRefusalOpen(false);
    setWaiting(false);
  }, [offered]);
  useEffect(() => {
    if (!offered || !waiting || step === "wait") return;
    setWaiting(false);
    if (step === "sheet") setSheetOpen(true);
    else setRefusalOpen(true);
  }, [offered, waiting, step]);
  useEffect(() => {
    if (!offered || !refusalOpen || step === "refuse") return;
    setRefusalOpen(false);
    setWaiting(true);
  }, [offered, refusalOpen, step]);
  return {
    start,
    waiting: offered && waiting,
    sheetOpen: offered && sheetOpen,
    setSheetOpen,
    refusalOpen: offered && refusalOpen,
    setRefusalOpen,
  };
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
