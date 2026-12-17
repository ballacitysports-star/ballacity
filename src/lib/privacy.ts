import { useCallback } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import { useAuth } from "@/hooks/use-auth";

/**
 * Privacy preferences — single source of truth for the app's privacy controls.
 *
 * Defaults are deliberately conservative for location (approximate only) while
 * keeping the social product usable out of the box. Nothing here is a legal
 * compliance guarantee; see /account/legal (LEGAL REVIEW REQUIRED).
 */

export type ProfileVisibility = "public" | "members" | "private";
export type LocationPrecision = "approximate" | "city" | "hidden";
export type ContactScope = "everyone" | "shared" | "nobody";

export type PrivacyPreferences = {
  profile_visibility: ProfileVisibility;
  /**
   * A private account: people must ask to follow and the account approves each one.
   * Always on for anyone under 18; the database enforces that, this only reflects it.
   */
  require_follow_approval: boolean;
  location_precision: LocationPrecision;
  show_sports: boolean;
  show_games_played: boolean;
  allow_messages: ContactScope;
  allow_invites: ContactScope;
  /**
   * Whether hosts you played with in the last 90 days may invite you to their games without an availability post (WP 3.2a).
   * Who can invite you at all still follows `allow_invites`.
   */
  allow_regular_invites: boolean;
  /** Whether other members may see when you were last active. */
  show_online_status: boolean;
  marketing_emails: boolean;
  ai_processing: boolean;
  /**
   * Separate, explicit consent for using uploaded videos as AI training data.
   * Never implied by `ai_processing`; no training pipeline reads videos today.
   */
  ai_training_opt_in: boolean;
  /** When the AI video disclosure was last acknowledged (ISO string). */
  ai_disclosure_ack_at: string | null;
};

export const DEFAULT_PRIVACY: PrivacyPreferences = {
  profile_visibility: "public",
  require_follow_approval: false,
  location_precision: "approximate",
  show_sports: true,
  show_games_played: true,
  allow_messages: "everyone",
  allow_invites: "everyone",
  allow_regular_invites: true,
  show_online_status: true,
  marketing_emails: false,
  ai_processing: true,
  ai_training_opt_in: false,
  ai_disclosure_ack_at: null,
};

export const PROFILE_VISIBILITY_OPTIONS: Array<{
  value: ProfileVisibility;
  label: string;
  description: string;
}> = [
  {
    value: "public",
    label: "Everyone",
    description: "Anyone, including visitors without an account, can open your profile.",
  },
  {
    value: "members",
    label: "Signed-in members",
    description: "Only people signed in to BallaCity can open your profile.",
  },
  {
    value: "private",
    label: "Only me",
    description: "Your profile is hidden from everyone else. You can still join games.",
  },
];

export const LOCATION_PRECISION_OPTIONS: Array<{
  value: LocationPrecision;
  label: string;
  description: string;
}> = [
  {
    value: "approximate",
    label: "Approximate area",
    description:
      "Your availability is matched using a ~1 km area, never a street address or live position.",
  },
  {
    value: "city",
    label: "City only",
    description: "Only your city is shared. Distance-based matching becomes less precise.",
  },
  {
    value: "hidden",
    label: "Hidden",
    description: "No location is shared. You won't appear in nearby results.",
  },
];

export const CONTACT_SCOPE_OPTIONS: Array<{
  value: ContactScope;
  label: string;
}> = [
  { value: "everyone", label: "Everyone" },
  { value: "shared", label: "Shared games or chats" },
  { value: "nobody", label: "No one" },
];

export function privacyLabel<T extends string>(
  options: Array<{ value: T; label: string }>,
  value: T,
): string {
  return options.find((o) => o.value === value)?.label ?? String(value);
}

const QUERY_KEY = ["privacy-preferences"] as const;

/** What a failed privacy read or a refused save is thrown as: words, never the database's text. */
const PRIVACY_NOT_LOADED = "Couldn't load your privacy settings. Please try again.";

/**
 * The read's answer: whose settings these are and what is stored. A member with no row yet has
 * never saved one, so the defaults are their settings; that is an answer too.
 */
type PrivacyAnswer = { userId: string; prefs: PrivacyPreferences };

/**
 * Reads and updates the signed-in user's privacy preferences.
 *
 * `prefs` is undefined until the read answers (offline included) and stays undefined when it
 * fails: a failed read is never shown or saved as the defaults. `update` writes only onto the
 * stored answer and refuses without one.
 *
 * Read per account: right after an account switch (a guardian acting as a managed child
 * included) another account's answer is never shown or saved; `prefs` stays undefined until the
 * signed-in account is known and its own read answers. While the client's session is still
 * another account's, the read is an error (with Try again), not an endless wait.
 */
export function useMyPrivacy() {
  const qc = useQueryClient();
  const { user } = useAuth();
  const userId = user?.id ?? null;
  const queryKey = [...QUERY_KEY, userId] as const;

  const query = useQuery({
    queryKey,
    enabled: !!userId,
    queryFn: async ({ queryKey: [, keyUserId] }): Promise<PrivacyAnswer> => {
      const { data: auth, error: authError } = await supabase.auth.getUser();
      if (authError || !auth.user) throw authError ?? new Error(PRIVACY_NOT_LOADED);
      // Only the account this read is for: a session still answering as another one is an error.
      if (auth.user.id !== keyUserId) throw new Error(PRIVACY_NOT_LOADED);
      const { data, error } = await supabase
        .from("privacy_preferences" as never)
        .select("*")
        .eq("user_id", auth.user.id)
        .maybeSingle();
      if (error) throw error;
      return {
        userId: auth.user.id,
        prefs: { ...DEFAULT_PRIVACY, ...((data ?? {}) as Partial<PrivacyPreferences>) },
      };
    },
  });

  const mutation = useMutation({
    mutationFn: async (patch: Partial<PrivacyPreferences>) => {
      const { data: auth } = await supabase.auth.getUser();
      if (!auth.user) throw new Error("Sign in to change privacy settings");
      // Merged onto this member's stored settings only: with no answer from the read, nothing is written.
      const stored = qc.getQueryData<PrivacyAnswer>(queryKey);
      if (!stored || stored.userId !== userId || stored.userId !== auth.user.id) {
        throw new Error(PRIVACY_NOT_LOADED);
      }
      const next = { ...stored.prefs, ...patch };
      const { error } = await supabase
        .from("privacy_preferences" as never)
        .upsert({ user_id: auth.user.id, ...next } as never, { onConflict: "user_id" });
      if (error) throw error;
      return next;
    },
    onMutate: (patch) => {
      const previous = qc.getQueryData<PrivacyAnswer>(queryKey);
      if (previous) {
        qc.setQueryData<PrivacyAnswer>(queryKey, {
          ...previous,
          prefs: { ...previous.prefs, ...patch },
        });
      }
      // The account this change was made for, even if the signed-in account changes meanwhile.
      return { queryKey, previous };
    },
    onSuccess: (next, _patch, context) => {
      qc.setQueryData<PrivacyAnswer>(context.queryKey, (current) =>
        current ? { ...current, prefs: next } : current,
      );
    },
    onError: (_error, _patch, context) => {
      // Back to what is stored, then read it again.
      if (context?.previous) qc.setQueryData(context.queryKey, context.previous);
      void qc.invalidateQueries({ queryKey: QUERY_KEY });
    },
  });

  const update = useCallback(
    (patch: Partial<PrivacyPreferences>) => mutation.mutateAsync(patch),
    [mutation],
  );

  // Only the signed-in account's own answer.
  const answer = query.data?.userId === userId ? query.data : undefined;

  return {
    prefs: answer?.prefs,
    isError: query.isError,
    refetch: query.refetch,
    saving: mutation.isPending,
    update,
  };
}

export type PublicPrivacyFlags = { show_sports: boolean; show_games_played: boolean };

/**
 * What another viewer is allowed to see on a player's public card. Only the two
 * display flags are exposed by the database helper — nothing else leaks.
 */
export function usePublicPrivacyFlags(userId: string | null | undefined) {
  return useQuery({
    queryKey: ["public-privacy-flags", userId],
    enabled: !!userId,
    queryFn: async (): Promise<PublicPrivacyFlags> => {
      const { data, error } = await (
        supabase.rpc as never as (
          fn: string,
          args: Record<string, unknown>,
        ) => Promise<{ data: unknown; error: unknown }>
      )("public_privacy_flags", {
        _ids: [userId],
      });
      if (error) return { show_sports: true, show_games_played: true };
      const row = ((data ?? []) as PublicPrivacyFlags[])[0];
      return {
        show_sports: row?.show_sports ?? true,
        show_games_played: row?.show_games_played ?? true,
      };
    },
  });
}
