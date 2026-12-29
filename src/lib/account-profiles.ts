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
 * profile before the first is saved. What shows is always the last one tapped that has not been refused. So the end
 * of an earlier switch must not put its own list, or a read of its own, over a later one that is still being saved;
 * and a switch that is refused goes back to the one tapped before it, never to one that was refused meanwhile
 * (useSwitchProfile).
 */
let switchTurns = 0;
/**
 * The switch whose profile the list shows: the last one tapped with a list to show it in, or the one that a refused
 * switch went back to.
 */
let shownTurn = 0;
/** The switches whose save has answered, while the client still counts them as on their way: until their end is over. */
const answeredSwitches = new Set<number>();
/**
 * The accounts with a switch that was stored and left its reads to a later one. The switch that ends the row then
 * reads everything, as a stored switch on its own does, also when it was itself refused.
 */
const everythingUnread = new Set<string>();

type ProfilesKey = ReturnType<typeof myProfilesKey>;
/** What a switch changes in the list before it is saved. */
type ShownProfile = Pick<MyProfilesResult, "activeId" | "active">;
type SwitchContext = {
  key: ProfilesKey;
  turn: number;
  /**
   * What the list showed at the tap, and the switch that had put it there: where this switch goes back to if it is
   * refused. Null when there was no list to change. If that earlier switch is refused first, it writes its own
   * `back` here, so that nothing goes back to a refused profile.
   */
  back: { shown: ShownProfile; turn: number } | null;
};

/** The list with this profile as the active one: what a switch shows before it is saved. */
const withActive = (list: MyProfilesResult, profile: AccountProfile): MyProfilesResult => ({
  ...list,
  activeId: profile.id,
  active: list.profiles.find((p) => p.id === profile.id) ?? profile,
});

/**
 * The other switches of this account that are still being saved: those tapped after this one, and whether one
 * tapped before it is among them. Asked of the client and not counted here, so a switch that was dropped with the
 * member who made it, and never answers, is not waited for. A switch of another account, still on its way after
 * that member signed out, is none of this account's.
 */
function otherSwitchesOut(
  qc: QueryClient,
  turn: number,
  key: ProfilesKey,
): { newer: Array<SwitchContext | undefined>; older: boolean } {
  const pending = qc
    .getMutationCache()
    .findAll({ mutationKey: SWITCH_PROFILE_KEY, status: "pending" })
    .map((m) => m.state.context as SwitchContext | undefined);
  for (const t of answeredSwitches) {
    if (!pending.some((c) => c?.turn === t)) answeredSwitches.delete(t);
  }
  // No context yet: the tap was a moment ago, and nothing shows for it so far. It is the newest there is.
  const out = pending.filter((c) => !c || (c.key[1] === key[1] && !answeredSwitches.has(c.turn)));
  return {
    newer: out.filter((c) => !c || c.turn > turn),
    older: out.some((c) => c && c.turn < turn),
  };
}
/** Whether any switch of this account is still being saved. */
const aSwitchIsOut = (qc: QueryClient, key: ProfilesKey) =>
  otherSwitchesOut(qc, 0, key).newer.length > 0;
/**
 * Whether a switch of this account has not ended yet: still being saved, or answered and at its own reads. One with
 * nothing noted for it yet was tapped a moment ago, on this page, and counts.
 */
const aSwitchHasNotEnded = (qc: QueryClient, key: ProfilesKey) =>
  qc.isMutating({
    mutationKey: SWITCH_PROFILE_KEY,
    predicate: (m) => {
      const c = m.state.context as SwitchContext | undefined;
      return !c || c.key[1] === key[1];
    },
  }) > 0;

export function useMyProfiles() {
  const { user, loading } = useAuth();
  const qc = useQueryClient();
  // A switch of profile shows in the app before it is saved (useSwitchProfile). A read begun in between answers
  // with the profile from before the switch, and would put it back on every page until the save ends: a sheet that
  // has just opened for the player profile would refuse its post. So no read is begun here while a switch of this
  // account is on its way. Such a switch ends with a read of its own, whether it was saved or not. Of several on
  // their way at once, one that ends while a later one is still out leaves the reading to that one, and so does
  // the latest one when it is refused while an earlier one is out; whichever ends last always reads
  // (useSwitchProfile). The switch of a member who has signed out since is not this account's: it holds back no
  // read here, and ends without one.
  const key = myProfilesKey(user?.id);
  const switching = () => aSwitchHasNotEnded(qc, key);
  const query = useQuery({
    queryKey: key,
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
    onMutate: async (profile): Promise<SwitchContext> => {
      const turn = ++switchTurns;
      // A read of the profiles that is already on its way was begun before the switch. Its answer is the old
      // active profile, and it would land on top of the new one written here. (Waited for: a read that is
      // cancelled puts back what the list held before it, and that must not come after the write below.)
      await qc.cancelQueries({ queryKey: key });
      const prev = qc.getQueryData<MyProfilesResult>(key);
      // No list to show it in: nothing is shown for this switch, and nothing ever goes back to it.
      if (!prev) return { key, turn, back: null };
      qc.setQueryData<MyProfilesResult>(key, withActive(prev, profile));
      const back = { shown: { activeId: prev.activeId, active: prev.active }, turn: shownTurn };
      shownTurn = turn;
      return { key, turn, back };
    },
    onError: (_e, _profile, ctx) => {
      if (!ctx) {
        // Refused before anything was shown for it.
        void qc.invalidateQueries({ queryKey: key });
        return;
      }
      answeredSwitches.add(ctx.turn);
      // The member who made this switch signed out before its save answered, and their list went with them
      // (dropLoadedQueries). Nothing is put back and nothing is read: what is loaded now is the next member's.
      if (!qc.getQueryState(ctx.key)) {
        everythingUnread.delete(ctx.key[1]);
        return;
      }
      const others = otherSwitchesOut(qc, ctx.turn, ctx.key);
      if (shownTurn === ctx.turn) {
        // The list shows this switch's profile: back to what it showed at the tap. Only the active profile, so
        // that whatever else the list was told meanwhile stays.
        const list = qc.getQueryData<MyProfilesResult>(ctx.key);
        if (list && ctx.back) {
          qc.setQueryData<MyProfilesResult>(ctx.key, { ...list, ...ctx.back.shown });
          shownTurn = ctx.back.turn;
        }
      } else {
        // A switch tapped after this one shows instead. If it is refused too, it must not go back to this
        // profile: it goes back to where this one would have gone.
        for (const later of others.newer) {
          if (later?.back?.turn === ctx.turn) later.back = ctx.back;
        }
      }
      // A switch tapped after this one is still being saved, and it reads the list when it ends. So does one
      // tapped before it: a read begun now would answer with the profile from before that switch, on top of the
      // profile it shows.
      if (others.newer.length > 0 || others.older) return;
      // What shows now is from before the tap, and the reads that would have refreshed it meanwhile were
      // cancelled or held back. Read it now, and everything with it if a stored switch left that to this one.
      // Not waited for: whoever started the switch is told of the failure first.
      const everything = everythingUnread.delete(ctx.key[1]);
      void qc.invalidateQueries(everything ? { refetchType: "all" } : { queryKey: ctx.key });
    },
    onSuccess: async (_data, _profile, ctx) => {
      answeredSwitches.add(ctx.turn);
      // As in onError: stored for a member who has signed out since, it reads nothing of the next member's.
      if (!qc.getQueryState(ctx.key)) {
        everythingUnread.delete(ctx.key[1]);
        return;
      }
      // A switch tapped after this one, and still being saved, does the reading when it ends. One that has
      // ended already is read again here, because the two saves may have been stored in either order.
      if (otherSwitchesOut(qc, ctx.turn, ctx.key).newer.length > 0) {
        everythingUnread.add(ctx.key[1]);
        return;
      }
      await qc.invalidateQueries({ queryKey: ctx.key });
      // A switch tapped while that read was out cancelled it, and shows its own profile now.
      if (otherSwitchesOut(qc, ctx.turn, ctx.key).newer.length > 0) {
        everythingUnread.add(ctx.key[1]);
        return;
      }
      everythingUnread.delete(ctx.key[1]);
      // `refetchType: "all"` also refreshes queries that are currently
      // unmounted (Settings / profile edit when opened from another tab), so
      // they never mount with pre-switch data.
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
    // Whose list this is about is settled at the tap, as for a switch (useSwitchProfile): a save that answers
    // once another member is signed in tells their list nothing.
    onMutate: () => ({ key: myProfilesKey(user?.id) }),
    onSuccess: async (_data, profile, { key }) => {
      // The default is stored, so the list is told of it here, before any read. A switch tapped while the read
      // below is out cancels it, which puts the list back as it was when that read began: with this in it.
      qc.setQueryData<MyProfilesResult>(
        key,
        (list) => list && { ...list, defaultId: profile?.id ?? null },
      );
      // A read begun while a switch is being saved answers with the profile from before the switch, and would put
      // it back (see useMyProfiles). The switch reads the list when it ends.
      if (aSwitchIsOut(qc, key)) return;
      await qc.invalidateQueries({ queryKey: key });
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
