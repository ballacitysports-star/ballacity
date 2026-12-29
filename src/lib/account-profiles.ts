import { useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import { useAuth } from "@/hooks/use-auth";
import { ACCOUNT_TYPE_META, isAccountType, type AccountType } from "@/lib/account-type";
import { teamInitials, teamLogoUrl } from "@/lib/team-avatar";

/**
 * An account can hold several profiles at once: one personal player profile
 * (always present) plus any number of team, trainer, and gym profiles. The
 * `account_profiles` table lists them and `profiles.active_profile_id` points
 * at the one the user is currently acting as.
 */
export type AccountProfile = {
  id: string;
  kind: AccountType;
  /** teams.id / trainer_orgs.id for linked profiles, null for the player profile. */
  refId: string | null;
  name: string;
  handle: string | null;
  avatarUrl: string | null;
  avatarFallback: string;
  /** Where to open this profile. */
  href: { to: string; params?: Record<string, string> };
};

export type MyProfilesResult = {
  profiles: AccountProfile[];
  activeId: string | null;
  active: AccountProfile | null;
  /** Profile the app starts in on any device / new session. */
  defaultId: string | null;
  /**
   * Set when the account registered as a team, trainer, or gym during
   * onboarding but never finished creating that profile. Until it exists the
   * app would silently fall back to the player profile, so surfaces label the
   * registered type as "setup incomplete" and the tabs route into setup.
   */
  pendingKind: Exclude<AccountType, "player"> | null;
};

function initials(name: string): string {
  return (
    name
      .split(/\s+/)
      .filter(Boolean)
      .slice(0, 2)
      .map((w) => w[0]?.toUpperCase() ?? "")
      .join("") || "?"
  );
}

export const myProfilesKey = (userId: string | null | undefined) => [
  "my-account-profiles",
  userId ?? "anon",
];

/**
 * The account's profiles, built from four reads plus a lookup of each linked team, trainer and gym.
 *
 * If any read fails, this throws that read's error instead of answering. A failed read comes back
 * empty, and an answer built on it is wrong in ways the app acts on: a profile missing from it
 * looks deleted (the saved active profile would be reset to the player one), and a registered
 * team, trainer or gym with no profile looks like an unfinished registration (the tabs would send
 * the member to the finish-setup screen, whose button turns the account into a player account).
 * Thrown, React Query keeps the last answer it had and tries again. That kept answer can be from
 * before a write, so the tabs only act on pendingKind once a read has answered (readSinceMount).
 */
export async function fetchMyProfiles(userId: string): Promise<MyProfilesResult> {
  const [rowsRes, meRes, myTeamsRes, myOrgsRes] = await Promise.all([
    supabase
      .from("account_profiles")
      .select("id, kind, ref_id, created_at")
      .eq("user_id", userId)
      .order("created_at", { ascending: true }),
    supabase
      .from("profiles")
      .select(
        "display_name, username, avatar_url, avatar_initials, active_profile_id, default_profile_id, account_type",
      )
      .eq("id", userId)
      .maybeSingle(),
    supabase.from("teams").select("id, kind").eq("owner_id", userId),
    supabase.from("trainer_orgs").select("id").eq("owner_id", userId),
  ]);
  // An empty answer from a read that failed is not "this profile is gone" or "never created".
  const readError = rowsRes.error || meRes.error || myTeamsRes.error || myOrgsRes.error;
  if (readError) throw readError;
  const { data: rows } = rowsRes;
  const { data: me } = meRes;
  const { data: myTeams } = myTeamsRes;
  const { data: myOrgs } = myOrgsRes;

  const list = (rows ?? []) as {
    id: string;
    kind: string;
    ref_id: string | null;
  }[];

  // Self-heal: every team/coach/gym the user owns must appear as a profile,
  // even if its account_profiles row was never written.
  const owned: { kind: "team" | "trainer" | "gym"; ref: string }[] = [
    ...((myTeams ?? []) as { id: string; kind: string }[]).map((t) => ({
      kind: (t.kind === "coach" ? "trainer" : "team") as "team" | "trainer",
      ref: t.id,
    })),
    ...((myOrgs ?? []) as { id: string }[]).map((o) => ({
      kind: "gym" as const,
      ref: String(o.id),
    })),
  ];
  for (const o of owned) {
    if (list.some((r) => r.ref_id === o.ref && r.kind === o.kind)) continue;
    const { data: inserted } = await supabase
      .from("account_profiles")
      .insert({ user_id: userId, kind: o.kind, ref_id: o.ref } as never)
      .select("id")
      .maybeSingle();
    const id = (inserted as { id?: string } | null)?.id ?? `local-${o.kind}-${o.ref}`;
    list.push({ id, kind: o.kind, ref_id: o.ref });
  }

  const teamRefs = list
    .filter((r) => (r.kind === "team" || r.kind === "trainer") && r.ref_id)
    .map((r) => r.ref_id as string);
  const orgRefs = list.filter((r) => r.kind === "gym" && r.ref_id).map((r) => r.ref_id as string);

  const [teamsRes, orgsRes] = await Promise.all([
    teamRefs.length
      ? supabase.from("teams").select("id, name, handle, avatar, avatar_url").in("id", teamRefs)
      : Promise.resolve({ data: [] as unknown[] }),
    orgRefs.length
      ? supabase
          .from("trainer_orgs")
          .select("id, name, handle, avatar, avatar_url")
          .in("id", orgRefs)
      : Promise.resolve({ data: [] as unknown[] }),
  ]);

  const lookupError =
    (teamsRes as { error?: unknown }).error || (orgsRes as { error?: unknown }).error;
  if (lookupError) throw lookupError;

  const teams = new Map(
    (
      (teamsRes.data ?? []) as {
        id: string;
        name: string;
        handle: string;
        avatar: string;
        avatar_url: string | null;
      }[]
    ).map((t) => [t.id, t]),
  );
  const orgs = new Map(
    (
      (orgsRes.data ?? []) as {
        id: string;
        name: string;
        handle: string;
        avatar: string | null;
        avatar_url: string | null;
      }[]
    ).map((o) => [o.id, o]),
  );

  const profile = (me ?? null) as {
    display_name?: string;
    username?: string | null;
    avatar_url?: string | null;
    avatar_initials?: string | null;
    active_profile_id?: string | null;
    default_profile_id?: string | null;
    account_type?: string | null;
  } | null;

  const profiles: AccountProfile[] = [];
  for (const row of list) {
    if (!isAccountType(row.kind)) continue;
    if (row.kind === "player") {
      const name = profile?.display_name || "My profile";
      profiles.push({
        id: row.id,
        kind: "player",
        refId: null,
        name,
        handle: profile?.username ?? null,
        avatarUrl: profile?.avatar_url ?? null,
        avatarFallback: profile?.avatar_initials || initials(name),
        href: { to: "/profile" },
      });
      continue;
    }
    if (row.kind === "gym") {
      const org = row.ref_id ? orgs.get(row.ref_id) : undefined;
      if (!org) continue;
      profiles.push({
        id: row.id,
        kind: "gym",
        refId: org.id,
        name: org.name,
        handle: org.handle,
        avatarUrl:
          org.avatar_url ?? (/^(https?:|data:|blob:)/.test(org.avatar ?? "") ? org.avatar : null),
        avatarFallback: /^(https?:|data:|blob:)/.test(org.avatar ?? "")
          ? initials(org.name)
          : org.avatar || initials(org.name),
        href: { to: "/orgs/$orgId", params: { orgId: org.id } },
      });
      continue;
    }
    const team = row.ref_id ? teams.get(row.ref_id) : undefined;
    if (!team) continue;
    profiles.push({
      id: row.id,
      kind: row.kind,
      refId: team.id,
      name: team.name,
      handle: team.handle,
      // The logo lives in `avatar_url` (older rows kept it in `avatar`).
      avatarUrl: teamLogoUrl(team),
      avatarFallback: teamInitials(team) || initials(team.name),
      href: { to: "/teams/$teamId", params: { teamId: team.id } },
    });
  }

  // Every account has a base personal profile. If its account_profiles row is
  // missing (older accounts), try to restore it and otherwise synthesize it so
  // the profile switcher and "Add a profile" options never disappear.
  if (profile && !profiles.some((p) => p.kind === "player")) {
    let id: string | null = null;
    const { data: inserted } = await supabase
      .from("account_profiles")
      .insert({ user_id: userId, kind: "player" } as never)
      .select("id")
      .maybeSingle();
    id = (inserted as { id?: string } | null)?.id ?? null;
    if (!id) id = profile.active_profile_id ?? `local-player-${userId}`;
    const name = profile.display_name || "My profile";
    profiles.push({
      id,
      kind: "player",
      refId: null,
      name,
      handle: profile.username ?? null,
      avatarUrl: profile.avatar_url ?? null,
      avatarFallback: profile.avatar_initials || initials(name),
      href: { to: "/profile" },
    });
  }

  // Player profile always first.
  profiles.sort((a, b) => (a.kind === "player" ? -1 : b.kind === "player" ? 1 : 0));

  const exists = (id: string | null | undefined) => !!id && profiles.some((p) => p.id === id);

  // A starred default (or the active profile) can disappear when the linked
  // team/trainer/gym is deleted. Fall back to the player profile so no page
  // ends up rendering with a dangling profile id, and repair the account row.
  // Every read answered (a failed one threw above), so a missing profile is really gone.
  const fallback = profiles.find((p) => p.kind === "player") ?? profiles[0] ?? null;
  const defaultId = exists(profile?.default_profile_id) ? profile!.default_profile_id! : null;
  const activeId = exists(profile?.active_profile_id)
    ? profile!.active_profile_id!
    : (defaultId ?? fallback?.id ?? null);
  const active = profiles.find((p) => p.id === activeId) ?? fallback;

  const staleDefault = !!profile?.default_profile_id && !defaultId;
  const staleActive = !!profile?.active_profile_id && profile.active_profile_id !== activeId;
  if ((staleDefault || staleActive) && active) {
    const patch: {
      default_profile_id?: string | null;
      active_profile_id?: string | null;
      account_type?: string | null;
    } = {};
    if (staleDefault) patch.default_profile_id = null;
    if (staleActive) {
      patch.active_profile_id = active.id;
      patch.account_type = active.kind;
    }
    // Best-effort self-heal; the returned values above already reflect it.
    await supabase.from("profiles").update(patch).eq("id", userId);
  }

  // Registered as a team/trainer/gym but that profile was never created.
  const registered = profile?.account_type;
  const pendingKind =
    isAccountType(registered) &&
    registered !== "player" &&
    !profiles.some((p) => p.kind === registered)
      ? (registered as Exclude<AccountType, "player">)
      : null;

  return { profiles, activeId, defaultId, active, pendingKind };
}

/** Names the save of a profile switch, so a read of the profiles can tell that one is on its way. */
const SWITCH_PROFILE_KEY = ["switch-active-profile"] as const;
/**
 * The switches of this tab, numbered as they are tapped, whichever button made them. A member can tap a second
 * profile before the first is saved. What shows then is the second, so the end of the first must not put its own
 * answer over it, and neither may read the list while the other is still being saved (useSwitchProfile).
 */
let switchTurns = 0;
/** The switches whose save has answered, while the client still counts them as on their way: until their end is over. */
const answeredSwitches = new Set<number>();
/**
 * Whether another switch is still being saved: one tapped after this one, or one tapped before it. Asked of the
 * client and not counted here, so a switch that was dropped with the member who made it, and never answers, is
 * not waited for.
 */
function switchesStillOut(qc: QueryClient, turn: number): { newer: boolean; older: boolean } {
  const held = qc
    .getMutationCache()
    .findAll({ mutationKey: SWITCH_PROFILE_KEY, status: "pending" })
    // No turn yet: the tap was a moment ago, and its save has not been sent.
    .map((m) => (m.state.context as { turn?: number } | undefined)?.turn);
  for (const t of answeredSwitches) if (!held.includes(t)) answeredSwitches.delete(t);
  const out = held.filter((t) => t === undefined || !answeredSwitches.has(t));
  return {
    newer: out.some((t) => t === undefined || t > turn),
    older: out.some((t) => t !== undefined && t < turn),
  };
}

export function useMyProfiles() {
  const { user, loading } = useAuth();
  const qc = useQueryClient();
  // A switch of profile shows in the app before it is saved (useSwitchProfile). A read begun in between answers
  // with the profile from before the switch, and would put it back on every page until the save ends: a sheet that
  // has just opened for the player profile would refuse its post. So no read is begun while a switch is on its
  // way. The switch ends with a read of its own, whether it was saved or not; of several on their way at once,
  // only the last to be answered reads.
  const switching = () => qc.isMutating({ mutationKey: SWITCH_PROFILE_KEY }) > 0;
  const query = useQuery({
    queryKey: myProfilesKey(user?.id),
    queryFn: () => fetchMyProfiles(user!.id),
    enabled: !!user && !loading,
    // The active profile decides what Settings, profile edit and the Profile
    // tab render, so it must never be served from a stale window: refetch on
    // every mount and when the tab regains focus (a switch can happen on
    // another device or in another tab). Cached data still renders instantly,
    // so this only trades a background request for correctness. A refetch
    // whose read fails throws, so the last answer stays and is tried again.
    staleTime: 0,
    refetchOnMount: () => (switching() ? false : "always"),
    refetchOnWindowFocus: () => !switching(),
    refetchOnReconnect: () => !switching(),
    placeholderData: (prev) => prev,
  });
  return {
    profiles: query.data?.profiles ?? [],
    active: query.data?.active ?? null,
    activeId: query.data?.activeId ?? null,
    defaultId: query.data?.defaultId ?? null,
    pendingKind: query.data?.pendingKind ?? null,
    /**
     * True once a read made since this component mounted has answered, and the latest read did not
     * fail. A failed refetch keeps the previous answer, which can be from before a write (a profile
     * just created, or "Continue as a player"), so code that acts on pendingKind by itself waits
     * for this.
     */
    readSinceMount: query.isSuccess && query.isFetchedAfterMount,
    loading: loading || query.isLoading,
    refetch: query.refetch,
  };
}

export function useActiveProfile() {
  const { active, loading } = useMyProfiles();
  return { active, loading };
}

/**
 * Points `profiles.active_profile_id` at the given account profile and keeps
 * `profiles.account_type` mirrored so existing account-type reads stay correct.
 */
export async function setActiveProfile(profile: AccountProfile): Promise<void> {
  const { data: userRes } = await supabase.auth.getUser();
  const uid = userRes.user?.id;
  if (!uid) throw new Error("Not signed in");
  const { error } = await supabase
    .from("profiles")
    .update({ active_profile_id: profile.id, account_type: profile.kind })
    .eq("id", uid);
  if (error) throw error;
}

/** Switches into a freshly created team/trainer/gym profile by its linked id. */
export async function setActiveProfileByRef(kind: AccountType, refId: string): Promise<void> {
  const { data: userRes } = await supabase.auth.getUser();
  const uid = userRes.user?.id;
  if (!uid) return;
  const { data } = await supabase
    .from("account_profiles")
    .select("id")
    .eq("user_id", uid)
    .eq("kind", kind)
    .eq("ref_id", refId)
    .maybeSingle();
  const id = (data as { id?: string } | null)?.id;
  if (!id) return;
  await supabase
    .from("profiles")
    .update({ active_profile_id: id, account_type: kind })
    .eq("id", uid);
}

export function useSwitchProfile() {
  const qc = useQueryClient();
  const { user } = useAuth();
  const key = myProfilesKey(user?.id);
  return useMutation({
    mutationKey: SWITCH_PROFILE_KEY,
    mutationFn: (profile: AccountProfile) => setActiveProfile(profile),
    // Write the new active profile into the cache before the refetch lands so
    // Settings, profile edit and the Profile tab flip over before the next paint.
    onMutate: async (profile) => {
      const turn = ++switchTurns;
      // A read of the profiles that is already on its way was begun before the switch. Its answer is the old
      // active profile, and it would land on top of the new one written here. (Waited for: a read that is
      // cancelled puts back what the list held before it, and that must not come after the write below.)
      await qc.cancelQueries({ queryKey: key });
      const prev = qc.getQueryData<MyProfilesResult>(key);
      if (prev) {
        qc.setQueryData<MyProfilesResult>(key, {
          ...prev,
          activeId: profile.id,
          active: prev.profiles.find((p) => p.id === profile.id) ?? profile,
        });
      }
      return { prev, key, turn };
    },
    onError: (_e, _profile, ctx) => {
      if (ctx) answeredSwitches.add(ctx.turn);
      const others = ctx ? switchesStillOut(qc, ctx.turn) : { newer: false, older: false };
      // A switch tapped after this one is still being saved. What shows is its profile, and it reads the list
      // when it ends: neither this one's old list nor a read begun now may land on top of it.
      if (others.newer) return;
      // Back to the list it came from, unless that one was dropped with the member it belongs to, or a switch
      // tapped after this one has written the list since.
      if (ctx?.prev && ctx.turn === switchTurns && qc.getQueryData(ctx.key)) {
        qc.setQueryData(ctx.key, ctx.prev);
      }
      // A switch tapped before this one is still being saved, and the list just put back shows its profile. A read
      // begun now would answer with the profile from before it. That switch reads when it ends.
      if (others.older) return;
      // That list is from before the tap, and the reads that would have refreshed it meanwhile were cancelled or
      // held back. Read it now. Not waited for: whoever started the switch is told of the failure first.
      void qc.invalidateQueries({ queryKey: ctx?.key ?? key });
    },
    onSuccess: async (_data, _profile, ctx) => {
      answeredSwitches.add(ctx.turn);
      // As above: a switch tapped after this one, and still being saved, does the reading when it ends. One that
      // has ended already is read again here, because the two saves may have been stored in either order.
      if (switchesStillOut(qc, ctx.turn).newer) return;
      // `refetchType: "all"` also refreshes queries that are currently
      // unmounted (Settings / profile edit when opened from another tab), so
      // they never mount with pre-switch data.
      await qc.invalidateQueries({ queryKey: key });
      // A switch tapped while that read was out cancelled it, and shows its own profile now.
      if (switchesStillOut(qc, ctx.turn).newer) return;
      await qc.invalidateQueries({ refetchType: "all" });
    },
  });
}

/**
 * Stores the profile the app should start in. Saved on the account, so it
 * applies on every device and every new session. Pass `null` to clear it.
 */
export async function setDefaultProfile(profile: AccountProfile | null): Promise<void> {
  const { data: userRes } = await supabase.auth.getUser();
  const uid = userRes.user?.id;
  if (!uid) throw new Error("Not signed in");
  const { error } = await supabase
    .from("profiles")
    .update({ default_profile_id: profile?.id ?? null })
    .eq("id", uid);
  if (error) throw error;
}

export function useSetDefaultProfile() {
  const qc = useQueryClient();
  const { user } = useAuth();
  return useMutation({
    mutationFn: (profile: AccountProfile | null) => setDefaultProfile(profile),
    onSuccess: async () => {
      await qc.invalidateQueries({ queryKey: myProfilesKey(user?.id) });
    },
  });
}

export function profileTypeLabel(kind: AccountType): string {
  return ACCOUNT_TYPE_META[kind].label;
}

/** Route for adding another profile of a given type. */
/**
 * Escape hatch out of an unfinished team/trainer/gym registration: turns the
 * account back into a plain player account and activates the player profile.
 */
export async function continueAsPlayer(): Promise<void> {
  const { data: userRes } = await supabase.auth.getUser();
  const uid = userRes.user?.id;
  if (!uid) throw new Error("Not signed in");
  const { data } = await supabase
    .from("account_profiles")
    .select("id")
    .eq("user_id", uid)
    .eq("kind", "player")
    .maybeSingle();
  const playerId = (data as { id?: string } | null)?.id ?? null;
  const { error } = await supabase
    .from("profiles")
    .update({ account_type: "player", ...(playerId ? { active_profile_id: playerId } : {}) })
    .eq("id", uid);
  if (error) throw error;
}

export function addProfileRoute(kind: Exclude<AccountType, "player">): string {
  return kind === "team"
    ? "/teams/create"
    : kind === "trainer"
      ? "/trainers/create"
      : "/orgs/create";
}
