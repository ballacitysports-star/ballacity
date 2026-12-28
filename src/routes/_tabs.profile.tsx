import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { pageHead } from "@/lib/seo";
import { zodValidator, fallback } from "@tanstack/zod-adapter";
import { z } from "zod";
import { formatSportLevel } from "@/lib/sport-levels";

import {
  Settings,
  Clock,
  Star,
  Crown,
  Users,
  Clapperboard,
  Loader2,
  CalendarCheck,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { GameRecapPanel, ReelManageRow } from "@/components/GameRecapPanel";
import { InlineVideoPlayer } from "@/components/InlineVideoPlayer";
import { RECAP_COLUMNS, type RecapSummary } from "@/lib/recaps";
import { useFollow } from "@/lib/follows";
import { FollowSheet } from "@/components/FollowSheet";
import { ME, GAMES, type Game } from "@/lib/sample-data";
import { GameCard } from "@/components/GameCard";
import { RequestGameCard } from "@/components/RequestGameCard";
import { RequestGameCardSkeleton } from "@/components/RequestGameCardSkeleton";
import { GameCardSkeleton } from "@/components/GameCardSkeleton";
import { InfiniteList } from "@/components/InfiniteList";
import { EmptyRequestsState } from "@/components/EmptyRequestsState";
import { ErrorLine, ErrorState } from "@/components/ui/error-state";
import { ReviewsSection } from "@/components/ReviewsSection";
import { SkillRatingCard } from "@/components/SkillRatingCard";
import { HERO_IMAGE } from "@/lib/sample-data";
import { computeReputation } from "@/lib/reviews";
import { useReviewsFor } from "@/lib/reviews-db";
import { useReviewSubjectIsAdult } from "@/lib/review-subject";
import { ReputationBadge } from "@/components/ReputationBadge";
import { useEffect, useMemo, useRef, useState } from "react";
import type { User } from "@supabase/supabase-js";
import { getCurrentUser, useAuth } from "@/hooks/use-auth";
import { toast } from "sonner";
import { userErrorMessage } from "@/lib/user-error";
import { retryRosterLoad, useJoinedGameIds, useRosterLoadState } from "@/lib/games-store";
import { useQuery } from "@tanstack/react-query";
import {
  fetchMyHiddenGames,
  retryHostedGames,
  useHostedGames,
  useHostedGamesStatus,
  type HostedGamesLoad,
} from "@/lib/hosted-games-store";
import { readOverrides, useMyProfile } from "@/lib/user-prefs-store";
import { ProfileLinksList } from "@/components/ProfileLinks";
import {
  listMyJoinRequests,
  listHostJoinRequests,
  listMyGameRemovals,
  cancelMyJoinRequest,
  reviewJoinRequest,
  type JoinRequest,
} from "@/lib/payments";
import { withdrawFromGame } from "@/lib/leave-game";
import { LeaveFlowButton } from "@/components/LeaveFlowButton";
import { AttachReelDialog } from "@/components/profile/AttachReelDialog";
import { MySignups } from "@/components/profile/MySignups";
import { groupProfileGames } from "@/lib/game-series";
import { supabase } from "@/integrations/supabase/client";
import { liveChannel, onLive } from "@/lib/realtime-channel";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { deleteReels } from "@/lib/reels.functions";
import { setSelectedReelsHidden } from "@/lib/reels-bulk-hidden";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { BadgeList } from "@/components/BadgeList";
import { earnedBadgeIds, makeBadgeStats } from "@/lib/badges";
import { ShareBadge } from "@/components/posts/ShareBadge";
import { ProfileSwitcher } from "@/components/ProfileSwitcher";
import { useMyProfiles } from "@/lib/account-profiles";
import { ActiveProfileView } from "@/components/profile/ActiveProfileView";
import {
  ProfileChannelHeader,
  ChannelPill,
  channelPillClass,
} from "@/components/profile/ProfileChannelHeader";
import { ProfileAboutSheet, AboutBlock, AboutStats } from "@/components/profile/ProfileAboutSheet";
import { ChannelTabs } from "@/components/profile/ChannelTabs";
import { ProfileVisibilityRow } from "@/components/profile/ProfileVisibilityRow";
import { MyWaitlistCard } from "@/components/MyWaitlistCard";
import { ProfileGuardianGate } from "@/components/profile/ProfileGuardianGate";
import { PreviewGate } from "@/components/public/PreviewGate";
import { useAuthSearchHere } from "@/lib/auth-return";
import { useParentMode } from "@/hooks/use-parent-mode";
import { useMyChildStatus } from "@/lib/child-safety";
import { meQuickLinks } from "@/lib/me-quick-links";
import { FamilyCard } from "@/components/child/FamilyCard";
import { isGuardianOnlyRequest, listablePlayerRequests } from "@/lib/guarded-open-join";
import { pluralize } from "@/lib/pluralize";

export const Route = createFileRoute("/_tabs/profile")({
  head: () =>
    pageHead({
      path: "/profile",
      title: "Your profile — BallaCity",
      description:
        "Your BallaCity profile: sports, skill levels, availability, games, and reviews.",
      noindex: true,
    }),
  // URL-persisted requests filter (all/host/player).
  validateSearch: zodValidator(z.object({ req: fallback(z.string(), "").default("") })),
  component: ProfileRouteGate,
});

/** The two reads behind the Requests tab: what the player sent, and what players sent the host. */
type RequestList = "mine" | "host";
type RequestReads = Record<RequestList, { sent: number; applied: number; failed: number }>;
const newRequestReads = (): RequestReads => ({
  mine: { sent: 0, applied: 0, failed: 0 },
  host: { sent: 0, applied: 0, failed: 0 },
});

/** Several reads as one: failed if any failed, and ready (an empty list means "none") only once all have answered. */
function loadOfAll(...loads: HostedGamesLoad[]): HostedGamesLoad {
  if (loads.includes("error")) return "error";
  return loads.includes("loading") ? "loading" : "ready";
}

/** A signed-out visitor gets a blurred sample preview; the real page mounts only for a member. */
function ProfileRouteGate() {
  return (
    <PreviewGate tab="profile">
      <ProfileRoute />
    </PreviewGate>
  );
}

/**
 * The Profile tab follows the account's active profile: the personal player
 * profile renders the player view, a team/trainer/gym renders that profile.
 */
function ProfileRoute() {
  const { active, loading } = useMyProfiles();
  // A guardian goes to the Parent Center; until the guardian check answers, neither view shows (ProfileGuardianGate).
  return (
    <ProfileGuardianGate>
      {!loading && active && active.kind !== "player" ? (
        <div className="page-shell-flush">
          <div className="flex items-center justify-between gap-2 px-4 pt-3">
            <ProfileSwitcher />
          </div>
          <ActiveProfileView profile={active} />
        </div>
      ) : (
        <PlayerProfile />
      )}
    </ProfileGuardianGate>
  );
}

function PlayerProfile() {
  const authSearch = useAuthSearchHere();
  const myReviews = useReviewsFor("me");
  const myRep = useMemo(() => computeReputation(myReviews, "player"), [myReviews]);
  // Reviews and reputation are shown only for a confirmed adult; never for a person under 18.
  const reputationVisible = useReviewSubjectIsAdult("me", "player") === true;
  const { user, loading } = useAuth();
  const { isParentMode } = useParentMode();
  const childStatus = useMyChildStatus();
  // Until the age status has loaded, the policy engine answers "allowed" for everything,
  // so the shortcuts wait for it rather than flash a link a minor may not use.
  const statusKnown = childStatus.isSuccess;
  const quickLinks = meQuickLinks({
    canHost: statusKnown && childStatus.can("game_hosting").allowed,
    canUploadVideo: statusKnown && childStatus.can("video_upload").allowed,
    parentMode: isParentMode,
  });
  const [confirmedUser, setConfirmedUser] = useState<User | null>(null);
  const [reviewsOpen, setReviewsOpen] = useState(false);
  const [aboutOpen, setAboutOpen] = useState(false);

  const [followList, setFollowList] = useState<null | "followers" | "following">(null);
  const [activeTab, setActiveTab] = useState<
    "games" | "hosting" | "requests" | "reviews" | "archive"
  >("games");
  const profileUser = user ?? confirmedUser;
  const me = useMyProfile(profileUser);
  const follow = useFollow(profileUser?.id ?? "");
  const joinedGameIds = useJoinedGameIds();
  const hosted = useHostedGames();
  // The feed leaves hidden games out; the people linked to one still list it.
  const hiddenMine = useQuery({
    queryKey: ["my-hidden-games", profileUser?.id],
    enabled: !!profileUser,
    staleTime: 15_000,
    queryFn: fetchMyHiddenGames,
  });
  const gamesLoad = useHostedGamesStatus();
  const rosterLoad = useRosterLoadState();
  const hiddenLoad: HostedGamesLoad = hiddenMine.data
    ? "ready"
    : hiddenMine.isError
      ? "error"
      : "loading";
  const hostingLoad = loadOfAll(gamesLoad, hiddenLoad);
  const myGamesLoad = loadOfAll(hostingLoad, rosterLoad);
  const retryMyGames = () => {
    if (gamesLoad === "error") retryHostedGames();
    if (rosterLoad === "error") retryRosterLoad();
    if (hiddenLoad === "error") void hiddenMine.refetch();
  };
  const upcomingGroups = useMemo(
    () =>
      groupProfileGames(
        [...hosted, ...(hiddenMine.data ?? []), ...GAMES],
        new Set(joinedGameIds),
        profileUser?.id,
      ),
    [joinedGameIds, hosted, hiddenMine.data, profileUser?.id],
  );

  // Pending / recently-reviewed join requests for player and host views
  const [myRequests, setMyRequests] = useState<JoinRequest[]>([]);
  const [hostRequests, setHostRequests] = useState<JoinRequest[]>([]);
  const [requestsLoad, setRequestsLoad] = useState<Record<RequestList, HostedGamesLoad>>({
    mine: "loading",
    host: "loading",
  });
  // The games the host removed the viewer from, among their pending requests to the parent (20261202100000): those
  // wait for the host too, so their line must not say the parent's yes is enough (playerRequestLine).
  const [myRemovedGameIds, setMyRemovedGameIds] = useState<Set<string>>(() => new Set());
  const guardianOnlyPendingKey = useMemo(
    () =>
      myRequests
        .filter((r) => r.status === "pending" && isGuardianOnlyRequest(r))
        .map((r) => r.game_id)
        .sort()
        .join(","),
    [myRequests],
  );
  useEffect(() => {
    if (!guardianOnlyPendingKey) {
      setMyRemovedGameIds(new Set());
      return;
    }
    let cancelled = false;
    void listMyGameRemovals(guardianOnlyPendingKey.split(",")).then((ids) => {
      if (!cancelled) setMyRemovedGameIds(ids);
    });
    return () => {
      cancelled = true;
    };
  }, [guardianOnlyPendingKey]);
  const search = Route.useSearch();
  const profileNav = useNavigate({ from: "/profile" });
  const requestFilter: "all" | "host" | "player" =
    search.req === "host" || search.req === "player" ? search.req : "all";
  const setRequestFilter = (v: "all" | "host" | "player") =>
    profileNav({ search: (p: any) => ({ ...p, req: v === "all" ? "" : v }), replace: true });
  // Each list's reads, numbered as they are sent. The read on mount, the one on SUBSCRIBED and those
  // after each change can be out at once and answer in any order: an answer from a read sent
  // earlier must not replace a later one's. Another account starts a new set, so nothing read for
  // the last one lands in its lists.
  const requestReads = useRef(newRequestReads());
  // Each list stands for itself: one that fails keeps what it had and says so, and the other shows.
  const readRequests = async (
    list: RequestList,
    read: () => Promise<JoinRequest[]>,
    show: (rows: JoinRequest[]) => void,
  ) => {
    const reads = requestReads.current;
    const seq = reads[list];
    const readNo = ++seq.sent;
    let rows: JoinRequest[] | null = null;
    try {
      rows = await read();
    } catch {
      seq.failed = Math.max(seq.failed, readNo);
    }
    if (requestReads.current !== reads) return;
    if (rows) {
      if (readNo < seq.applied) return;
      seq.applied = readNo;
      show(rows);
    }
    const load = seq.failed > seq.applied ? "error" : "ready";
    setRequestsLoad((prev) => ({ ...prev, [list]: load }));
  };
  const refreshRequests = async (opts: { silent?: boolean } = {}) => {
    if (!profileUser) {
      setMyRequests([]);
      setHostRequests([]);
      return;
    }
    // Try again: a list that failed is loading once more.
    if (!opts.silent)
      setRequestsLoad((prev) => ({
        mine: prev.mine === "error" ? "loading" : prev.mine,
        host: prev.host === "error" ? "loading" : prev.host,
      }));
    await Promise.all([
      readRequests("mine", listMyJoinRequests, setMyRequests),
      readRequests("host", listHostJoinRequests, setHostRequests),
    ]);
  };
  useEffect(() => {
    // Nothing of the last account stays: a failed read would keep it on screen.
    requestReads.current = newRequestReads();
    setMyRequests([]);
    setHostRequests([]);
    setRequestsLoad({ mine: "loading", host: "loading" });
    setAllRecaps([]);
    setRecapsByGame({});
    setRecapsFailed(false);
    refreshRequests(); /* eslint-disable-next-line react-hooks/exhaustive-deps */
  }, [profileUser?.id]);
  useEffect(() => {
    if (!profileUser) return;
    const applyPayload = (
      payload: { eventType: string; new: any; old: any },
      bucket: "mine" | "host",
    ) => {
      const setter = bucket === "mine" ? setMyRequests : setHostRequests;
      setter((prev) => {
        if (payload.eventType === "DELETE") {
          return prev.filter((r) => r.id !== payload.old?.id);
        }
        const row = payload.new as JoinRequest;
        if (!row) return prev;
        const idx = prev.findIndex((r) => r.id === row.id);
        if (idx === -1) return [row, ...prev];
        const next = prev.slice();
        next[idx] = { ...next[idx], ...row };
        return next;
      });
    };
    // join_requests is in the supabase_realtime publication, so the join can wait until its
    // changes are live.
    const ch = liveChannel(`profile-join-requests-${profileUser.id}`)
      .on(
        "postgres_changes",
        {
          event: "*",
          schema: "public",
          table: "join_requests",
          filter: `player_id=eq.${profileUser.id}`,
        },
        (payload) => {
          applyPayload(payload as any, "mine");
          refreshRequests({ silent: true });
        },
      )
      .on(
        "postgres_changes",
        {
          event: "*",
          schema: "public",
          table: "join_requests",
          filter: `host_id=eq.${profileUser.id}`,
        },
        (payload) => {
          // A guarded minor's request to their guardian on an open game is not the host's to answer: the refresh
          // below decides whether it shows, so it does not flash into the list first.
          if (
            !isGuardianOnlyRequest((payload as { new?: { idempotency_key?: string | null } }).new)
          )
            applyPayload(payload as any, "host");
          refreshRequests({ silent: true });
        },
      )
      // The read on mount may have been answered before the changes were live, and changes made
      // while the channel was down are not replayed: read the requests again on every SUBSCRIBED.
      .subscribe(onLive(() => void refreshRequests({ silent: true })));
    return () => {
      supabase.removeChannel(ch);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [profileUser?.id]);

  const gameLookup = useMemo(() => {
    const m = new Map<string, Game>();
    [...hosted, ...GAMES].forEach((g) => {
      if (!m.has(g.id)) m.set(g.id, g);
    });
    return m;
  }, [hosted]);

  // A request to the parent on an open game stays pending once the child is in; leave it out then.
  const listedMine = useMemo(
    () => listablePlayerRequests(myRequests, joinedGameIds),
    [myRequests, joinedGameIds],
  );
  const allRequests = useMemo(() => [...listedMine, ...hostRequests], [listedMine, hostRequests]);
  const filteredRequests = useMemo(() => {
    if (requestFilter === "all") return allRequests;
    if (requestFilter === "host") return hostRequests;
    return listedMine;
  }, [requestFilter, allRequests, hostRequests, listedMine]);
  const pendingRequests = filteredRequests.filter((r) => r.status === "pending");
  const recentlyReviewed = filteredRequests.filter((r) => r.status !== "pending").slice(0, 3);
  const pendingWithGame = pendingRequests.filter((r) => gameLookup.has(r.game_id));
  const reviewedWithGame = recentlyReviewed.filter((r) => gameLookup.has(r.game_id));
  // What the chosen filter shows rests on these reads, and on the games when a request's game is not here yet.
  const mineLoad = requestFilter === "host" ? "ready" : requestsLoad.mine;
  const hostLoad = requestFilter === "player" ? "ready" : requestsLoad.host;
  const requestGamesLoad =
    pendingWithGame.length + reviewedWithGame.length <
    pendingRequests.length + recentlyReviewed.length
      ? gamesLoad
      : "ready";
  const shownRequestsLoad = loadOfAll(mineLoad, hostLoad, requestGamesLoad);
  const requestsFailedTitle =
    mineLoad === "error" && hostLoad === "error"
      ? "Couldn't load your requests."
      : hostLoad === "error"
        ? "Couldn't load requests to join your games."
        : mineLoad === "error"
          ? "Couldn't load the requests you sent."
          : "Couldn't load the games for your requests.";
  const retryRequests = () => {
    if (mineLoad === "error" || hostLoad === "error") void refreshRequests();
    if (requestGamesLoad === "error") retryHostedGames();
  };

  // Recaps (highlight reels) per finished game, for the Archive status + inline player.
  const [recapsByGame, setRecapsByGame] = useState<Record<string, RecapSummary[]>>({});
  const [allRecaps, setAllRecaps] = useState<RecapSummary[]>([]);
  const [recapsFailed, setRecapsFailed] = useState(false);
  const [recapTick, setRecapTick] = useState(0);
  useEffect(() => {
    if (!profileUser) {
      setRecapsByGame({});
      setAllRecaps([]);
      return;
    }
    let cancelled = false;
    // Loads, numbered as they are sent. The load on mount, the one on SUBSCRIBED and those after
    // each change can be out at once and answer in any order: an answer from a load sent earlier
    // must not replace a later one's.
    let loadsSent = 0;
    let newestLoadApplied = 0;
    const load = () => {
      const loadNo = ++loadsSent;
      return supabase
        .from("highlight_reels")
        .select(RECAP_COLUMNS)
        .eq("user_id", profileUser.id)
        .order("created_at", { ascending: false })
        .then(({ data, error }) => {
          if (error) {
            // Not "no reels": what was here stays.
            if (!cancelled && loadNo > newestLoadApplied) setRecapsFailed(true);
            return;
          }
          if (cancelled || loadNo < newestLoadApplied) return;
          newestLoadApplied = loadNo;
          const rows = (data ?? []) as RecapSummary[];
          setAllRecaps(rows);
          setRecapsFailed(false);
          const map: Record<string, RecapSummary[]> = {};
          rows.forEach((r) => {
            if (!r.game_id) return;
            (map[r.game_id] ??= []).push(r);
          });
          setRecapsByGame(map);
        });
    };
    load();

    // Live progress: pipeline updates land as UPDATEs on the user's own rows. highlight_reels is in
    // the supabase_realtime publication, so the join can wait until its changes are live.
    const channel = liveChannel(`recaps-${profileUser.id}`)
      .on(
        "postgres_changes",
        {
          event: "*",
          schema: "public",
          table: "highlight_reels",
          filter: `user_id=eq.${profileUser.id}`,
        },
        (payload) => {
          const row = payload.new as RecapSummary | null;
          if (row?.status === "completed" && (payload.old as any)?.status !== "completed") {
            toast.success(`Recap ready${row.game_title ? ` · ${row.game_title}` : ""}`);
          }
          load();
        },
      )
      // The load on mount may have been answered before the changes were live, and changes made
      // while the channel was down are not replayed: load again on every SUBSCRIBED.
      .subscribe(onLive(() => void load()));

    return () => {
      cancelled = true;
      supabase.removeChannel(channel);
    };
  }, [profileUser?.id, recapTick]);

  useEffect(() => {
    if (user) setConfirmedUser(user);
  }, [user]);

  useEffect(() => {
    if (loading || profileUser || me) return;
    let cancelled = false;
    getCurrentUser().then((currentUser) => {
      if (!cancelled && currentUser) setConfirmedUser(currentUser);
      if (!cancelled && !currentUser) setConfirmedUser(null);
    });
    return () => {
      cancelled = true;
    };
  }, [loading, profileUser, me]);

  // Sync locally stored profile overrides up to the server profiles row,
  // so other users can see this user's avatar, cover, city, bio, and external links.
  useEffect(() => {
    if (!profileUser || !me) return;
    const key = `openrun.profileSync.v1.${profileUser.id}`;
    if (typeof window === "undefined") return;
    const local = readOverrides(profileUser.id);
    const hasLocalData = [
      "name",
      "username",
      "avatar",
      "bio",
      "city",
      "avatarUrl",
      "coverUrl",
      "links",
      "birthday",
      "graduatingClass",
    ].some((field) => Object.prototype.hasOwnProperty.call(local, field));
    if (!hasLocalData) return;
    const payload = {
      id: profileUser.id,
      display_name: local.name ?? me.name,
      username: (local.username ?? me.username).replace(/^@/, "") || null,
      avatar_initials: local.avatar ?? me.avatar,
      bio: (local.bio ?? me.bio) || null,
      city: (local.city ?? me.city) || null,
      avatar_url: local.avatarUrl ?? me.avatarUrl ?? null,
      cover_url: local.coverUrl ?? me.coverUrl ?? null,
      birthday: local.birthday ?? me.birthday ?? null,
      graduating_class: local.graduatingClass ?? me.graduatingClass ?? null,
      links: Array.isArray(local.links) ? local.links : (me.links ?? []),
    };
    const signature = JSON.stringify(payload);
    if (window.localStorage.getItem(key) === signature) return;
    let cancelled = false;
    (async () => {
      try {
        const { supabase } = await import("@/integrations/supabase/client");
        const { error } = await supabase
          .from("profiles")
          .upsert(payload as any, { onConflict: "id" });
        if (!cancelled && !error) window.localStorage.setItem(key, signature);
      } catch {
        /* ignore */
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [profileUser, me]);

  if (loading) return null;
  if (!profileUser || !me) {
    return (
      <div className="page-shell-content flex min-h-dvh flex-col items-center justify-center pb-28 text-center">
        <div className="grid h-16 w-16 place-items-center rounded-3xl bg-lime-gradient font-display text-xl font-bold text-primary-foreground glow-lime">
          O
        </div>
        <h1 className="mt-5 page-title">Sign in to view your profile</h1>
        <p className="mt-2 page-subtitle">
          Your games, reviews, and profile stay private until you sign in.
        </p>
        <Link
          to="/auth"
          search={authSearch}
          className="mt-6 inline-flex rounded-full bg-lime-gradient px-6 py-3 text-sm font-bold text-primary-foreground"
        >
          Sign in
        </Link>
      </div>
    );
  }

  const age = me.birthday ? ageFrom(me.birthday) : null;
  // The badge engine's stats, from the database aggregates (never sample data).
  const badgeStats = makeBadgeStats({
    gamesPlayed: me.stats.played,
    hosted: me.stats.hosted ?? 0,
    showUpRate: (me.stats.reliability ?? 0) / 100,
    onTimeRate: (me.stats.reliability ?? 0) / 100,
    sportsmanshipRating: me.stats.sportsmanship ?? 0,
  });
  const shareableBadges = new Set(earnedBadgeIds(badgeStats));

  return (
    <div className="page-shell-flush">
      <div className="flex items-center justify-between gap-2 px-4 pt-3">
        <ProfileSwitcher />
      </div>
      <ProfileChannelHeader
        bannerUrl={me.coverUrl ?? HERO_IMAGE}
        bannerOverlay={
          <Link
            to="/settings"
            className="grid h-9 w-9 place-items-center rounded-full bg-background/70 backdrop-blur"
            aria-label="Settings"
          >
            <Settings className="h-4 w-4" />
          </Link>
        }
        avatarUrl={me.avatarUrl}
        avatarFallback={me.avatar}
        name={me.name}
        meta={[
          me.username,
          age != null ? `${age}` : null,
          me.city,
          <button
            key="followers"
            type="button"
            onClick={() => setFollowList("followers")}
            className="underline-offset-2 hover:underline"
          >
            {pluralize(follow.followers, "follower")}
          </button>,
          <button
            key="following"
            type="button"
            onClick={() => setFollowList("following")}
            className="underline-offset-2 hover:underline"
          >
            {follow.following} following
          </button>,
          upcomingGroups.total > 0 || myGamesLoad === "ready"
            ? `${upcomingGroups.total} game${upcomingGroups.total === 1 ? "" : "s"}`
            : null,
        ].filter(Boolean)}
        description={me.bio}
        onOpenAbout={() => setAboutOpen(true)}
        actions={
          <>
            <Link to="/profile/edit" className={channelPillClass("primary")}>
              Edit profile
            </Link>
            {reputationVisible && (
              <ChannelPill onClick={() => setReviewsOpen(true)}>
                <Star className="h-3.5 w-3.5" /> Reviews · {myRep.count}
              </ChannelPill>
            )}
            {quickLinks.map((l) =>
              l.to === "/reels" ? (
                <Link
                  key={l.to}
                  to="/reels"
                  search={{ game: "", title: "", upload: "" }}
                  className={channelPillClass()}
                >
                  {l.label}
                </Link>
              ) : l.to === "/availability" ? (
                // WP 4.1: posts, game invitations and requests on one screen; a full 44px tap target.
                <Link key={l.to} to="/availability" className={cn(channelPillClass(), "min-h-11")}>
                  <CalendarCheck className="h-3.5 w-3.5" aria-hidden /> {l.label}
                </Link>
              ) : (
                <Link key={l.to} to={l.to} className={channelPillClass()}>
                  {l.label}
                </Link>
              ),
            )}
            <ChannelPill onClick={() => setAboutOpen(true)}>About</ChannelPill>
            <Link to="/settings" className={channelPillClass()}>
              Settings
            </Link>
            <Link to="/account/ai-privacy" className={channelPillClass()}>
              AI &amp; Video Privacy
            </Link>
          </>
        }
      />

      {isParentMode ? (
        <div className="mx-4 mt-4">
          <FamilyCard />
        </div>
      ) : null}

      <ProfileVisibilityRow />

      <ProfileAboutSheet open={aboutOpen} onOpenChange={setAboutOpen}>
        {me.bio && (
          <AboutBlock label="Bio">
            <p className="whitespace-pre-wrap">{me.bio}</p>
          </AboutBlock>
        )}
        <AboutBlock label="Details">
          <ul className="space-y-1 text-sm text-muted-foreground">
            <li>{me.username}</li>
            {me.city && <li>{me.city}</li>}
            {me.birthday && <li>Born {formatBirthday(me.birthday)}</li>}
            {me.graduatingClass && <li>Class of {me.graduatingClass}</li>}
          </ul>
        </AboutBlock>
        <AboutBlock label="Stats">
          <AboutStats
            items={[
              { k: `${me.stats.reliability}%`, v: "Reliable" },
              { k: me.stats.sportsmanship, v: "Sport" },
              { k: me.stats.friends, v: "Crew" },
            ]}
          />
        </AboutBlock>
        {me.links && me.links.length > 0 && (
          <AboutBlock label="Links">
            <ProfileLinksList links={me.links} />
          </AboutBlock>
        )}
        {reputationVisible && (
          <AboutBlock label="Reputation">
            <ReputationBadge rep={myRep} onClick={() => setReviewsOpen(true)} />
          </AboutBlock>
        )}
      </ProfileAboutSheet>

      <div className="px-4">
        {recapsFailed && (
          <ErrorLine
            className="mt-5"
            onRetry={() => {
              setRecapsFailed(false);
              setRecapTick((t) => t + 1);
            }}
          >
            Couldn't load your highlight reels.
          </ErrorLine>
        )}
        <ProfileReelsSection recaps={allRecaps} onChanged={() => setRecapTick((t) => t + 1)} />
        <ChannelTabs
          className="mt-5"
          value={activeTab}
          onChange={(v) => setActiveTab(v)}
          tabs={[
            { k: "games" as const, label: "Games" },
            { k: "hosting" as const, label: "Hosting" },
            { k: "requests" as const, label: "Requests", count: pendingWithGame.length },
            ...(reputationVisible ? [{ k: "reviews" as const, label: "Reviews" }] : []),
            {
              k: "archive" as const,
              label: "Archive",
              count: upcomingGroups.archiveTotal,
            },
          ]}
        />

        {/* Pending approvals */}

        <section className={`mt-6 ${activeTab === "requests" ? "" : "hidden"}`}>
          <div className="mb-3 flex items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <span className="grid h-8 w-8 place-items-center rounded-2xl border border-coral/30 bg-coral/10 text-coral">
                <Clock className="h-4 w-4" />
              </span>
              <div>
                <h2 className="section-eyebrow text-foreground">Pending approvals</h2>
                <p className="text-[10px] text-muted-foreground">Join requests needing action</p>
              </div>
            </div>
            {pendingWithGame.length > 0 && (
              <span className="rounded-full bg-coral/15 px-2.5 py-1 text-[10px] font-bold text-coral">
                {pendingWithGame.length}
              </span>
            )}
          </div>
          <Tabs
            value={requestFilter}
            onValueChange={(v) => setRequestFilter(v as "all" | "host" | "player")}
            className="mb-3"
          >
            <TabsList className="h-8 w-full rounded-full bg-surface-2 p-1 border border-border">
              <TabsTrigger
                value="all"
                className="flex-1 rounded-full text-xs data-[state=active]:bg-primary data-[state=active]:text-primary-foreground"
              >
                All
              </TabsTrigger>
              <TabsTrigger
                value="host"
                className="flex-1 rounded-full text-xs data-[state=active]:bg-primary data-[state=active]:text-primary-foreground"
              >
                Host actions
              </TabsTrigger>
              <TabsTrigger
                value="player"
                className="flex-1 rounded-full text-xs data-[state=active]:bg-primary data-[state=active]:text-primary-foreground"
              >
                My sent requests
              </TabsTrigger>
            </TabsList>
          </Tabs>
          <LoadProblem
            load={shownRequestsLoad}
            hasRows={pendingWithGame.length > 0 || reviewedWithGame.length > 0}
            title={requestsFailedTitle}
            onRetry={retryRequests}
          />
          {pendingWithGame.length > 0 || reviewedWithGame.length > 0 ? (
            <InfiniteList
              items={[
                ...pendingWithGame.map((r) => ({ r, phase: "pending" as const })),
                ...reviewedWithGame.map((r) => ({ r, phase: "reviewed" as const })),
              ]}
              pageSize={6}
              keyFor={({ r }) => r.id}
              renderSkeleton={() => <RequestGameCardSkeleton />}
              resetKey={`req-${requestFilter}-${pendingWithGame.length}-${reviewedWithGame.length}`}
              renderItem={({ r, phase }, i) => {
                const g = gameLookup.get(r.game_id)!;
                const isHost = r.host_id === profileUser?.id;
                if (phase === "pending") {
                  return (
                    <RequestGameCard
                      game={g}
                      request={r}
                      index={i}
                      isHost={isHost}
                      removedByHost={!isHost && myRemovedGameIds.has(r.game_id)}
                      onCancel={
                        isHost
                          ? undefined
                          : async () => {
                              const prev = myRequests;
                              setMyRequests((rs) => rs.filter((x) => x.id !== r.id));
                              try {
                                await cancelMyJoinRequest(r.game_id);
                                toast("Request canceled.");
                              } catch (e: any) {
                                setMyRequests(prev);
                                toast.error(
                                  userErrorMessage(
                                    e,
                                    "Couldn't cancel your request. Please try again.",
                                  ),
                                );
                              }
                            }
                      }
                      onApprove={
                        isHost
                          ? async () => {
                              const prev = hostRequests;
                              setHostRequests((rs) =>
                                rs.map((x) => (x.id === r.id ? { ...x, status: "approved" } : x)),
                              );
                              try {
                                await reviewJoinRequest(r.id, "approved");
                                toast("Player approved.");
                              } catch (e: any) {
                                setHostRequests(prev);
                                toast.error(
                                  userErrorMessage(
                                    e,
                                    "Couldn't approve this player. Please try again.",
                                  ),
                                );
                              }
                            }
                          : undefined
                      }
                      onDecline={
                        isHost
                          ? async () => {
                              const prev = hostRequests;
                              setHostRequests((rs) =>
                                rs.map((x) => (x.id === r.id ? { ...x, status: "rejected" } : x)),
                              );
                              try {
                                await reviewJoinRequest(r.id, "rejected");
                                toast("Player declined.");
                              } catch (e: any) {
                                setHostRequests(prev);
                                toast.error(
                                  userErrorMessage(
                                    e,
                                    "Couldn't decline this player. Please try again.",
                                  ),
                                );
                              }
                            }
                          : undefined
                      }
                    />
                  );
                }
                return (
                  <RequestGameCard
                    game={g}
                    request={r}
                    index={i}
                    isHost={isHost}
                    onWithdraw={
                      isHost || r.status !== "approved"
                        ? undefined
                        : async () => {
                            const prev = myRequests;
                            setMyRequests((rs) => rs.filter((x) => x.id !== r.id));
                            try {
                              await withdrawFromGame(r.game_id, g.title);
                              toast("You withdrew from the game.");
                            } catch (e: any) {
                              setMyRequests(prev);
                              toast.error(
                                userErrorMessage(
                                  e,
                                  "Couldn't withdraw from this game. Please try again.",
                                ),
                              );
                            }
                          }
                    }
                  />
                );
              }}
            />
          ) : shownRequestsLoad === "ready" ? (
            <EmptyRequestsState filter={requestFilter} />
          ) : null}
          {shownRequestsLoad === "loading" && (
            <div className="mt-3 space-y-3">
              <RequestGameCardSkeleton />
              <RequestGameCardSkeleton />
            </div>
          )}
        </section>

        {/* Hosting */}
        <section className={`mt-6 ${activeTab === "hosting" ? "" : "hidden"}`}>
          <div className="mb-3 flex items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <span className="grid h-8 w-8 place-items-center rounded-2xl border border-lime/30 bg-lime/10 text-lime">
                <Crown className="h-4 w-4" />
              </span>
              <div>
                <h2 className="section-eyebrow text-foreground">Hosting</h2>
                <p className="text-[10px] text-muted-foreground">Games you're running</p>
              </div>
            </div>
            {upcomingGroups.hosting.length > 0 && (
              <span className="rounded-full bg-lime/15 px-2.5 py-1 text-[10px] font-bold text-lime">
                {upcomingGroups.hosting.length}
              </span>
            )}
          </div>
          <LoadProblem
            load={hostingLoad}
            hasRows={upcomingGroups.hosting.length > 0}
            title="Couldn't load your hosted games."
            onRetry={retryMyGames}
          />
          {upcomingGroups.hosting.length > 0 ? (
            <InfiniteList
              items={upcomingGroups.hosting}
              pageSize={6}
              keyFor={(g) => g.id}
              renderItem={(g, i) => <GameCard game={g} index={i} />}
              renderSkeleton={() => <GameCardSkeleton />}
              resetKey="hosting"
            />
          ) : hostingLoad === "loading" ? (
            <GameCardSkeleton />
          ) : hostingLoad === "error" ? null : (
            <Link
              to="/create"
              className="block rounded-2xl border border-dashed border-border bg-surface/40 p-5 text-center transition-colors hover:border-lime/40"
            >
              <div className="font-display text-base font-bold">No hosted games</div>
              <p className="text-xs text-muted-foreground mt-1">Create a game to start hosting.</p>
            </Link>
          )}
        </section>

        {/* Tryouts, camps and trainer sessions — cancellable from here */}
        <div className={activeTab === "games" ? "" : "hidden"}>
          <MySignups />
        </div>

        {/* Pickup / Playing */}
        <section className={`mt-6 ${activeTab === "games" ? "" : "hidden"}`}>
          <div className="mb-3 flex items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <span className="grid h-8 w-8 place-items-center rounded-2xl border border-lime/30 bg-lime/10 text-lime">
                <Users className="h-4 w-4" />
              </span>
              <div>
                <h2 className="section-eyebrow text-foreground">Pickup</h2>
                <p className="text-[10px] text-muted-foreground">Games you're joining</p>
              </div>
            </div>
            {upcomingGroups.playing.length > 0 && (
              <span className="rounded-full bg-lime/15 px-2.5 py-1 text-[10px] font-bold text-lime">
                {upcomingGroups.playing.length}
              </span>
            )}
          </div>
          <LoadProblem
            load={myGamesLoad}
            hasRows={upcomingGroups.playing.length > 0}
            title="Couldn't load your pickup games."
            onRetry={retryMyGames}
          />
          {upcomingGroups.playing.length > 0 ? (
            <InfiniteList
              items={upcomingGroups.playing}
              pageSize={6}
              keyFor={(g) => g.id}
              renderItem={(g, i) => (
                <div>
                  <GameCard game={g} index={i} />
                  {/* Cancel / withdraw / leave, whichever fits where they are in the flow. */}
                  <div className="mt-1.5 text-right">
                    <LeaveFlowButton gameId={g.id} gameTitle={g.title} variant="link" />
                  </div>
                </div>
              )}
              renderSkeleton={() => <GameCardSkeleton />}
              resetKey="playing"
            />
          ) : myGamesLoad === "loading" ? (
            <GameCardSkeleton />
          ) : myGamesLoad === "error" ? null : (
            <Link
              to="/feed"
              className="block rounded-2xl border border-dashed border-border bg-surface/40 p-5 text-center transition-colors hover:border-lime/40"
            >
              <div className="font-display text-base font-bold">No pickup games</div>
              <p className="text-xs text-muted-foreground mt-1">Join a game to see it here.</p>
            </Link>
          )}
        </section>

        {/* Archive — completed games */}
        <section className={`mt-6 ${activeTab === "archive" ? "" : "hidden"}`}>
          <LoadProblem
            load={myGamesLoad}
            hasRows={upcomingGroups.archiveTotal > 0}
            title="Couldn't load your completed games."
            onRetry={retryMyGames}
          />
          {upcomingGroups.archiveTotal === 0 && myGamesLoad !== "ready" ? (
            myGamesLoad === "loading" && <GameCardSkeleton />
          ) : upcomingGroups.archiveTotal === 0 ? (
            <div className="rounded-2xl border border-dashed border-border bg-surface/40 p-5 text-center">
              <div className="font-display text-base font-bold">No completed games yet</div>
              <p className="text-xs text-muted-foreground mt-1">
                Games you host or join will appear here once they finish.
              </p>
            </div>
          ) : (
            <div className="space-y-8">
              {upcomingGroups.archiveHosting.length > 0 && (
                <div>
                  <div className="mb-3 flex items-center justify-between gap-3">
                    <div className="flex items-center gap-2">
                      <span className="grid h-8 w-8 place-items-center rounded-2xl border border-border bg-surface text-muted-foreground">
                        <Crown className="h-4 w-4" />
                      </span>
                      <div>
                        <h2 className="section-eyebrow text-foreground">Hosted</h2>
                        <p className="text-[10px] text-muted-foreground">Completed games you ran</p>
                      </div>
                    </div>
                    <span className="rounded-full bg-surface px-2.5 py-1 text-[10px] font-bold text-muted-foreground">
                      {upcomingGroups.archiveHosting.length}
                    </span>
                  </div>
                  <InfiniteList
                    items={upcomingGroups.archiveHosting}
                    pageSize={6}
                    keyFor={(g) => g.id}
                    renderItem={(g, i) => (
                      <ArchiveGameItem
                        game={g}
                        index={i}
                        recaps={recapsByGame[g.id] ?? []}
                        onRecapsChanged={() => setRecapTick((t) => t + 1)}
                      />
                    )}
                    renderSkeleton={() => <GameCardSkeleton />}
                    resetKey="archive-hosting"
                  />
                </div>
              )}
              {upcomingGroups.archivePlaying.length > 0 && (
                <div>
                  <div className="mb-3 flex items-center justify-between gap-3">
                    <div className="flex items-center gap-2">
                      <span className="grid h-8 w-8 place-items-center rounded-2xl border border-border bg-surface text-muted-foreground">
                        <Users className="h-4 w-4" />
                      </span>
                      <div>
                        <h2 className="section-eyebrow text-foreground">Joined</h2>
                        <p className="text-[10px] text-muted-foreground">
                          Completed games you played
                        </p>
                      </div>
                    </div>
                    <span className="rounded-full bg-surface px-2.5 py-1 text-[10px] font-bold text-muted-foreground">
                      {upcomingGroups.archivePlaying.length}
                    </span>
                  </div>
                  <InfiniteList
                    items={upcomingGroups.archivePlaying}
                    pageSize={6}
                    keyFor={(g) => g.id}
                    renderItem={(g, i) => (
                      <ArchiveGameItem
                        game={g}
                        index={i}
                        recaps={recapsByGame[g.id] ?? []}
                        onRecapsChanged={() => setRecapTick((t) => t + 1)}
                      />
                    )}
                    renderSkeleton={() => <GameCardSkeleton />}
                    resetKey="archive-playing"
                  />
                </div>
              )}
            </div>
          )}
        </section>

        <div className={activeTab === "games" ? "" : "hidden"}>
          <MyWaitlistCard />
        </div>

        {/* Sports */}
        <div className={`mt-8 ${activeTab === "games" && me.sports.length > 0 ? "" : "hidden"}`}>
          <h2 className="section-eyebrow text-muted-foreground mb-2">Sports</h2>
          <div className="space-y-2">
            {me.sports.map((s) => (
              <div key={s.name} className="rounded-2xl border border-border bg-surface p-3">
                <div className="flex items-center gap-2 text-sm font-semibold">
                  <span>{s.name}</span>
                  {formatSportLevel(s.level) && (
                    <span className="rounded-full border border-lime/40 bg-lime/10 px-2 py-0.5 text-[10px] font-bold text-lime">
                      {formatSportLevel(s.level)}
                    </span>
                  )}
                </div>

                {s.positions && s.positions.length > 0 && (
                  <div className="mt-2 flex flex-wrap gap-1.5">
                    {s.positions.map((p) => (
                      <span
                        key={p}
                        className="rounded-full border border-lime/30 bg-lime/10 px-2 py-0.5 text-[10px] font-semibold text-lime"
                      >
                        {p}
                      </span>
                    ))}
                  </div>
                )}
              </div>
            ))}
          </div>
        </div>

        {/* Badges — earned from attendance reliability + sportsmanship */}
        <BadgeList
          className={`mt-8 ${activeTab === "games" ? "" : "hidden"}`}
          badgeIds={me.badges}
          stats={badgeStats}
          showProgress
          // P3-8: only badges the engine earned from real activity can be shared.
          renderAction={(id) => (shareableBadges.has(id) ? <ShareBadge badgeId={id} /> : null)}
        />

        {/* Reviews tab — inline */}
        <div className={`mt-6 ${activeTab === "reviews" ? "" : "hidden"}`}>
          <SkillRatingCard userId={user?.id} isOwner />
          <ReviewsSection revieweeId="me" revieweeKind="player" revieweeName={me.name} isOwner />
        </div>

        {/* Follow list sheet */}
        <FollowSheet
          open={followList !== null}
          onOpenChange={(v: boolean) => !v && setFollowList(null)}
          userId={profileUser.id}
          displayName={me.name}
          initialTab={followList ?? "followers"}
        />

        {/* Reviews popup */}
        <Dialog open={reviewsOpen} onOpenChange={setReviewsOpen}>
          <DialogContent className="max-h-[90dvh] overflow-y-auto p-0 sm:max-w-xl">
            <DialogHeader className="sr-only">
              <DialogTitle>Reviews</DialogTitle>
            </DialogHeader>
            <div className="p-4">
              <ReviewsSection
                revieweeId="me"
                revieweeKind="player"
                revieweeName={me.name}
                isOwner
              />
            </div>
          </DialogContent>
        </Dialog>
      </div>
    </div>
  );
}

/** Above a list whose read failed: the full error when nothing shows, one line when what was there still does. */
function LoadProblem({
  load,
  hasRows,
  title,
  onRetry,
}: {
  load: HostedGamesLoad;
  hasRows: boolean;
  title: string;
  onRetry: () => void;
}) {
  if (load !== "error") return null;
  return hasRows ? (
    <ErrorLine className="mb-3" onRetry={onRetry}>
      {title}
    </ErrorLine>
  ) : (
    <ErrorState
      title={title}
      description="It's usually temporary — try again in a moment."
      onRetry={onRetry}
    />
  );
}

/** A single reel on the profile: playable when completed, with manage controls. */
/**
 * A failed reel's stored `error_message` can be the worker's raw catch text (AI, ffmpeg, storage), so only the
 * sentences we write there ourselves are shown: the plan's clip-length refusal and the AI-off notice (WP 4.0).
 */
function reelFailureMessage(stored: string | null | undefined): string {
  const text = stored?.trim() ?? "";
  if (/^This clip is [\d:]+ long\. Your plan allows clips up to [\d:]+\.$/.test(text)) return text;
  if (text.startsWith("AI analysis is turned off for this account")) return text;
  return "Processing didn't finish";
}

function ProfileReelItem({
  reel,
  onChanged,
  selectable,
  selected,
  onToggleSelected,
  onAttach,
}: {
  reel: RecapSummary;
  onChanged?: () => void;
  selectable?: boolean;
  selected?: boolean;
  onToggleSelected?: () => void;
  onAttach?: () => void;
}) {
  const [thumbUrl, setThumbUrl] = useState<string | null>(null);

  useEffect(() => {
    setThumbUrl(null);
    if (!reel.thumbnail_path) return;
    let cancelled = false;
    supabase.storage
      .from("highlight-videos")
      .createSignedUrl(reel.thumbnail_path, 3600)
      .then(({ data }) => {
        if (!cancelled) setThumbUrl(data?.signedUrl ?? null);
      });
    return () => {
      cancelled = true;
    };
  }, [reel.id, reel.thumbnail_path]);

  return (
    <div
      className={`rounded-2xl border bg-surface p-3 ${
        selectable && selected ? "border-lime" : "border-border"
      }`}
    >
      {selectable && (
        <label className="mb-2 flex items-center gap-2 text-xs text-muted-foreground">
          <Checkbox checked={!!selected} onCheckedChange={() => onToggleSelected?.()} />
          Select this reel
        </label>
      )}
      {reel.status === "completed" ? (
        <InlineVideoPlayer
          videoPath={reel.playback_path ?? reel.video_path}
          fallbackVideoPath={reel.playback_path ? reel.video_path : null}
          thumbnailUrl={thumbUrl}
          ariaLabel={`Highlight reel ${reel.ai_title || reel.title}`}
          repair={{ reelId: reel.id, videoPath: reel.video_path, onRepaired: onChanged }}
        />
      ) : (
        <div className="flex items-center gap-2 rounded-lg border border-border bg-background/60 px-2.5 py-2">
          {reel.status === "processing" ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin text-lime" />
          ) : (
            <Clapperboard className="h-3.5 w-3.5 text-amber-300" />
          )}
          <p className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
            {reel.status === "processing" ? "Processing…" : reelFailureMessage(reel.error_message)}
          </p>
        </div>
      )}
      <div className="mt-2 flex items-center justify-between gap-2">
        <p className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
          {reel.hidden_at && (
            <span className="mr-1 rounded bg-surface px-1 py-0.5 text-[9px] font-bold uppercase tracking-wide">
              Hidden
            </span>
          )}
          {reel.ai_title || reel.title}
        </p>
        <ReelManageRow reel={reel} onChanged={onChanged} />
      </div>
      <div className="mt-2 flex items-center justify-between gap-2">
        <p className="min-w-0 flex-1 truncate text-[10px] text-muted-foreground">
          {reel.game_title ? `Linked to ${reel.game_title}` : "Not linked to a game"}
        </p>
        <button
          type="button"
          onClick={onAttach}
          className="rounded-full border border-border px-2 py-1 text-[10px] font-semibold text-foreground hover:border-lime"
        >
          {reel.game_id ? "Change game" : "Attach to game"}
        </button>
      </div>
    </div>
  );
}

type ReelSort = "newest" | "oldest" | "sport";

function reelSport(r: RecapSummary): string | null {
  const s = (r.ai_sport ?? "").trim();
  return s ? s : null;
}

/** Highlight reels strip on the own profile: every reel, game-linked or not. */
function ProfileReelsSection({
  recaps,
  onChanged,
}: {
  recaps: RecapSummary[];
  onChanged?: () => void;
}) {
  const [sport, setSport] = useState<string>("all");
  const [sort, setSort] = useState<ReelSort>("newest");
  const [selecting, setSelecting] = useState(false);
  const [selected, setSelected] = useState<string[]>([]);
  const [attachReel, setAttachReel] = useState<RecapSummary | null>(null);
  const [busy, setBusy] = useState(false);

  const sports = useMemo(() => {
    const set = new Set<string>();
    recaps.forEach((r) => {
      const s = reelSport(r);
      if (s) set.add(s);
    });
    return Array.from(set).sort((a, b) => a.localeCompare(b));
  }, [recaps]);

  const visible = useMemo(() => {
    const filtered =
      sport === "all"
        ? recaps
        : sport === "none"
          ? recaps.filter((r) => !reelSport(r))
          : recaps.filter((r) => reelSport(r) === sport);
    const rows = [...filtered];
    rows.sort((a, b) => {
      if (sort === "sport") {
        const cmp = (reelSport(a) ?? "zzz").localeCompare(reelSport(b) ?? "zzz");
        if (cmp !== 0) return cmp;
      }
      const ta = new Date(a.created_at).getTime();
      const tb = new Date(b.created_at).getTime();
      return sort === "oldest" ? ta - tb : tb - ta;
    });
    return rows;
  }, [recaps, sport, sort]);

  const selectedRows = useMemo(
    () => visible.filter((r) => selected.includes(r.id)),
    [visible, selected],
  );

  const toggle = (id: string) =>
    setSelected((cur) => (cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id]));

  const runBulk = async (action: "hide" | "show" | "delete") => {
    const reelIds = selectedRows.map((r) => r.id);
    if (reelIds.length === 0) return;
    if (action === "delete" && !confirm(`Delete ${reelIds.length} reel(s)? This can't be undone.`))
      return;
    setBusy(true);
    try {
      if (action === "delete") {
        await deleteReels({ data: { reelIds } });
        toast.success(`Deleted ${reelIds.length} reel(s)`);
      } else {
        // Reloads the list after a failure too: a bulk show can show some reels before it is refused.
        await setSelectedReelsHidden(reelIds, action === "hide", onChanged);
        toast.success(action === "hide" ? "Reels hidden" : "Reels visible again");
      }
      setSelected([]);
      setSelecting(false);
      onChanged?.();
    } catch (e) {
      toast.error(userErrorMessage(e, "Couldn't update the selected reels. Please try again."));
    } finally {
      setBusy(false);
    }
  };

  if (recaps.length === 0) return null;
  return (
    <section className="mt-5">
      <div className="mb-3 flex items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <span className="grid h-8 w-8 place-items-center rounded-2xl border border-lime/30 bg-lime/10 text-lime">
            <Clapperboard className="h-4 w-4" />
          </span>
          <div>
            <h2 className="section-eyebrow text-foreground">Highlight reels</h2>
            <p className="text-[10px] text-muted-foreground">
              {visible.length} of {recaps.length} shown
            </p>
          </div>
        </div>
        <Link
          to="/reels"
          search={{ game: "", title: "", upload: "" }}
          className="text-xs font-medium text-lime"
        >
          Open Reels
        </Link>
      </div>

      <div className="mb-3 flex flex-wrap items-center gap-2">
        <Select value={sport} onValueChange={setSport}>
          <SelectTrigger className="h-8 w-40 text-xs">
            <SelectValue placeholder="Sport" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All sports</SelectItem>
            {sports.map((s) => (
              <SelectItem key={s} value={s}>
                {s}
              </SelectItem>
            ))}
            <SelectItem value="none">No sport detected</SelectItem>
          </SelectContent>
        </Select>
        <Select value={sort} onValueChange={(v) => setSort(v as ReelSort)}>
          <SelectTrigger className="h-8 w-40 text-xs">
            <SelectValue placeholder="Sort" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="newest">Newest first</SelectItem>
            <SelectItem value="oldest">Oldest first</SelectItem>
            <SelectItem value="sport">Sport A–Z</SelectItem>
          </SelectContent>
        </Select>
        <button
          type="button"
          onClick={() => {
            setSelecting((s) => !s);
            setSelected([]);
          }}
          className="rounded-full border border-border px-3 py-1.5 text-xs font-semibold text-foreground hover:border-lime"
        >
          {selecting ? "Done" : "Select"}
        </button>
      </div>

      {selecting && (
        <div className="mb-3 flex flex-wrap items-center gap-2 rounded-xl border border-border bg-surface px-3 py-2">
          <span className="text-xs text-muted-foreground">{selectedRows.length} selected</span>
          <button
            type="button"
            onClick={() => setSelected(visible.map((r) => r.id))}
            className="text-xs font-semibold text-lime"
          >
            Select all
          </button>
          <button
            type="button"
            onClick={() => setSelected([])}
            className="text-xs font-semibold text-muted-foreground"
          >
            Clear
          </button>
          <div className="ml-auto flex items-center gap-2">
            <button
              type="button"
              disabled={busy || selectedRows.length === 0}
              onClick={() => runBulk("hide")}
              className="rounded-full border border-border px-3 py-1 text-xs font-semibold disabled:opacity-50"
            >
              Hide
            </button>
            <button
              type="button"
              disabled={busy || selectedRows.length === 0}
              onClick={() => runBulk("show")}
              className="rounded-full border border-border px-3 py-1 text-xs font-semibold disabled:opacity-50"
            >
              Show
            </button>
            <button
              type="button"
              disabled={busy || selectedRows.length === 0}
              onClick={() => runBulk("delete")}
              className="rounded-full border border-destructive/40 px-3 py-1 text-xs font-semibold text-destructive disabled:opacity-50"
            >
              Delete
            </button>
          </div>
        </div>
      )}

      <div className="grid gap-3 sm:grid-cols-2">
        {visible.map((r) => (
          <ProfileReelItem
            key={r.id}
            reel={r}
            onChanged={onChanged}
            selectable={selecting}
            selected={selected.includes(r.id)}
            onToggleSelected={() => toggle(r.id)}
            onAttach={() => setAttachReel(r)}
          />
        ))}
      </div>

      {attachReel && (
        <AttachReelDialog
          reel={attachReel}
          onClose={() => setAttachReel(null)}
          onChanged={onChanged}
        />
      )}
    </section>
  );
}

function formatBirthday(iso: string): string {
  const d = new Date(iso + "T00:00:00");
  if (isNaN(d.getTime())) return iso;
  return d.toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
}

function ageFrom(iso: string): number | null {
  const d = new Date(iso + "T00:00:00");
  if (isNaN(d.getTime())) return null;
  const now = new Date();
  let age = now.getFullYear() - d.getFullYear();
  const m = now.getMonth() - d.getMonth();
  if (m < 0 || (m === 0 && now.getDate() < d.getDate())) age--;
  return age >= 0 && age < 150 ? age : null;
}

/** A finished game in the Archive, with recap status, inline player, and share. */
function ArchiveGameItem({
  game,
  index,
  recaps,
  onRecapsChanged,
}: {
  game: Game;
  index: number;
  recaps: RecapSummary[];
  onRecapsChanged?: () => void;
}) {
  return (
    <div>
      <GameCard game={game} index={index} />
      <GameRecapPanel
        game={{ id: game.id, title: game.title }}
        recaps={recaps}
        isOwner
        onChanged={onRecapsChanged}
      />
    </div>
  );
}
