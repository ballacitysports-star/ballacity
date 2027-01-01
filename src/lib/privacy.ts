import { useCallback, useState } from "react";
import { useIsMutating, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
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

/** What a change with no signed-in account is refused with. */
const SIGN_IN_TO_CHANGE = "Sign in to change privacy settings";

/**
 * The read's answer: whose settings these are and what is stored. A member with no row yet has
 * never saved one, so the defaults are their settings; that is an answer too. `unconfirmed` marks
 * an answer that a save may have changed since it was read (a save that was stored, or that got
 * no answer): the database may hold something else (its triggers, or the change itself), so if
 * the read after the save fails it is not shown as stored.
 */
type PrivacyAnswer = { userId: string; prefs: PrivacyPreferences; unconfirmed?: true };

/**
 * Save errors that carry no PostgREST or Postgres code: no answer came back (a network failure,
 * an abort, a gateway's own error page). The write may still have been stored, so the screen
 * treats the settings as unconfirmed until a read answers.
 */
const unansweredSaves = new WeakSet<object>();

/**
 * Reads and updates the signed-in user's privacy preferences.
 *
 * `prefs` is undefined until the read answers (offline included) and stays undefined when it
 * fails: a failed read is never shown as the defaults. `loaded` says whether settings from this
 * account's own read are shown, `isError` whether the latest read failed and the settings have
 * not been updated in the cache since (a failed refresh keeps the earlier answer), and `refetch`
 * reads again.
 *
 * `update` writes only the columns it is given. The rest of the stored row is never sent, so a
 * change can't put back a value this screen read before another device changed it, and it never
 * depends on whether the read answered. A member with no row yet gets the table's column
 * defaults for the rest (the same values as DEFAULT_PRIVACY). After every save, successful or
 * not, the settings are read again, so the screen ends on what the database stored (its triggers
 * apply the minor floor and the AI clamp to every insert and update). If that read fails after a
 * successful save, or after a save that got no answer (it may have been stored), `prefs` is
 * undefined and `isError` is set, as for a failed first read. Until that read answers,
 * `unconfirmed` says that the settings shown may not be what the database holds.
 *
 * Read per account: right after an account switch (a guardian acting as a managed child
 * included) another account's answer is never shown; `prefs` stays undefined until the signed-in
 * account is known and its own read answers. While the client's session is still another
 * account's, the read is an error (with Try again), not an endless wait, and a change is refused.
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
    // Per account: when another account signs in, a save made for the previous one keeps its own
    // checks (a save paused offline, for example), so it is refused rather than written there.
    mutationKey: [...QUERY_KEY, "save", userId],
    mutationFn: async (patch: Partial<PrivacyPreferences>): Promise<void> => {
      if (!userId) throw new Error(SIGN_IN_TO_CHANGE);
      const { data: auth } = await supabase.auth.getUser();
      if (!auth.user) throw new Error(SIGN_IN_TO_CHANGE);
      // The change was made on this account's screen: a session still answering as another
      // account writes nothing.
      if (auth.user.id !== userId) throw new Error(PRIVACY_NOT_LOADED);
      // Only the changed columns. On an existing row the upsert updates just these, so every
      // other stored value stays as the database has it; a new row takes the column defaults.
      const { error, status } = await supabase
        .from("privacy_preferences" as never)
        .upsert({ ...patch, user_id: auth.user.id } as never, { onConflict: "user_id" });
      // Any status that is not a success counts, even with no error: postgrest-js hands back a
      // body of `0`, `false`, `""` or `null` on a failed status as a falsy error.
      if (error || status < 200 || status >= 300) {
        // postgrest-js hands back an error body that is not a JSON object (a gateway answering
        // `502`) as the error itself: kept as an object, so it can be recognised in onError.
        const failure: { code?: unknown; message?: string } =
          typeof error === "object" && error !== null
            ? error
            : { message: String(error ?? `HTTP ${status}`) };
        // PostgREST and Postgres answer with a text code; without one, no answer came back.
        if (typeof failure.code !== "string" || failure.code === "") unansweredSaves.add(failure);
        throw failure;
      }
    },
    onMutate: async (patch) => {
      // A read already on its way would land over this change with the value from before it.
      await qc.cancelQueries({ queryKey, exact: true });
      const current = qc.getQueryData<PrivacyAnswer>(queryKey);
      // Shown at once only on settings this account has read and is showing: never on the
      // defaults, and never on a saved change the read after it could not confirm (hidden).
      const hidden = qc.getQueryState(queryKey)?.status === "error" && !!current?.unconfirmed;
      const loaded = current?.userId === userId && !hidden ? current : undefined;
      if (loaded) {
        qc.setQueryData<PrivacyAnswer>(queryKey, {
          ...loaded,
          prefs: { ...loaded.prefs, ...patch },
        });
      }
      // The account this change was made for, even if the signed-in account changes meanwhile.
      return { queryKey, previous: loaded };
    },
    onError: (error, patch, context) => {
      if (!context) return;
      const current = qc.getQueryData<PrivacyAnswer>(context.queryKey);
      if (current?.userId !== context.queryKey[1]) return;
      // No answer came back: the change may have been stored, so it is not shown as read either.
      const unanswered = typeof error === "object" && error !== null && unansweredSaves.has(error);
      const previous = context.previous;
      if (!previous) {
        // The change was not shown. Settings a read put on screen during the write are marked
        // only if the change may have been stored, and only once: setting the data would also
        // clear a read error that hides them.
        if (unanswered && !current.unconfirmed) {
          qc.setQueryData<PrivacyAnswer>(context.queryKey, { ...current, unconfirmed: true });
        }
        return;
      }
      // Put back what was read for the columns this change set, until the read in onSettled
      // answers; only where the screen still shows what was sent, so a newer read stays.
      const restored = Object.fromEntries(
        (Object.keys(patch) as (keyof PrivacyPreferences)[])
          .filter((key) => current.prefs[key] === patch[key])
          .map((key) => [key, previous.prefs[key]]),
      ) as Partial<PrivacyPreferences>;
      qc.setQueryData<PrivacyAnswer>(context.queryKey, {
        ...current,
        prefs: { ...current.prefs, ...restored },
        ...(unanswered ? { unconfirmed: true as const } : {}),
      });
    },
    onSuccess: (_data, _patch, context) => {
      // Saved, but what the screen shows (the change, or a read that answered during the write)
      // is unconfirmed until the read in onSettled answers. An answer already marked is left as
      // it is: setting the data would also clear a read error that hides it.
      const current = qc.getQueryData<PrivacyAnswer>(context.queryKey);
      if (current?.userId !== context.queryKey[1] || current.unconfirmed) return;
      qc.setQueryData<PrivacyAnswer>(context.queryKey, { ...current, unconfirmed: true });
    },
    onSettled: async (_data, _error, _patch, context) => {
      if (!context) return;
      // Read again whether or not it saved: the screen ends on what the database stored, which
      // its triggers may have changed (the minor floor, the AI clamp) or another device may have.
      // A read that started before the write landed is cancelled first: it would answer with the
      // value from before the save, and invalidating alone does not cancel it when nothing is
      // cached yet or the screen was left during the save.
      await qc.cancelQueries({ queryKey: context.queryKey, exact: true });
      void qc.invalidateQueries({ queryKey: context.queryKey, exact: true });
    },
  });

  // Any save for this account still out, from this screen or another: signing out and back in
  // during a save does not enable the controls again before it answers. Counted during render,
  // so the first render after an account change already counts that account's saves;
  // useIsMutating only re-renders when the count changes.
  const savingFilters = { mutationKey: [...QUERY_KEY, "save", userId], exact: true };
  useIsMutating(savingFilters);
  const saving = qc.isMutating(savingFilters) > 0;

  const update = useCallback(
    (patch: Partial<PrivacyPreferences>) => mutation.mutateAsync(patch),
    [mutation],
  );

  // Only the signed-in account's own answer, and not a saved change the read after it failed to
  // confirm: that is the load error (with Try again), never a value the database may not hold.
  const answer =
    query.data?.userId === userId && !(query.isError && query.data.unconfirmed)
      ? query.data
      : undefined;
  const loaded = answer !== undefined;

  return {
    prefs: answer?.prefs,
    /**
     * Settings from this account's own read are shown. False until the first read answers, and
     * false again when the read after a save that was stored, or got no answer, fails.
     */
    loaded,
    /**
     * A save may have changed what is stored since the settings shown were read: one that was
     * stored, or one that got no answer. They are being read again, and until that read answers
     * what is shown is not known to be what the database holds. A save the database refused
     * changed nothing, and does not set this.
     */
    unconfirmed: !!answer?.unconfirmed,
    /** No answer yet and no failure: still waiting for the account or for the read. */
    isLoading: !loaded && !query.isError,
    /**
     * The latest read failed, and the cached settings have not been updated since (a change shown
     * at once, or settings marked after a save, clear it). With `loaded` the earlier answer is
     * still shown.
     */
    isError: query.isError,
    refetch: query.refetch,
    saving,
    update,
  };
}

/**
 * The member's profile visibility as it is stored, beside their privacy settings.
 *
 * A save shows in the settings at once, before it is stored (see `useMyPrivacy`), and may yet fail, or wait for a
 * connection for as long as there is none. Whatever tells a member who can see them follows what is stored: while a
 * save is on its way, `visibility` stays what it was, so nothing says a profile is hidden, or a name shown, while it
 * is not. Null: not read yet, or first seen while a save was on its way.
 */
export function useStoredVisibility() {
  const privacy = useMyPrivacy();
  const current = privacy.prefs?.profile_visibility ?? null;
  // `saving` counts the save from the tap itself, before the change shows in the settings.
  const [stored, setStored] = useState<ProfileVisibility | null>(privacy.saving ? null : current);
  if (!privacy.saving && stored !== current) setStored(current);
  return { ...privacy, visibility: privacy.saving ? stored : current };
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
