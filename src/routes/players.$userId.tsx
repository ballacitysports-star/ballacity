import { createFileRoute, useNavigate, Navigate } from "@tanstack/react-router";
import { BackButton } from "@/components/layout/BackButton";
import { useMessageOrGuardian } from "@/components/messages/useMessageOrGuardian";
import { pageHead, ogImageUrl } from "@/lib/seo";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useWaitDeadline } from "@/hooks/use-wait-deadline";
import { useReelRealtime } from "@/hooks/use-reel-realtime";

import {
  MessageCircle,
  Loader2,
  Calendar,
  MapPin,
  Trophy,
  UserPlus,
  UserCheck,
  Share2,
  Clapperboard,
} from "lucide-react";
import { usePublicPrivacyFlags } from "@/lib/privacy";
import { useFollow } from "@/lib/follows";
import { toast } from "sonner";
import { formatAvailabilityWindow } from "@/lib/availability-timeslots";
import { supabase } from "@/integrations/supabase/client";
import { useAuth } from "@/hooks/use-auth";
import { Button } from "@/components/ui/button";
import { ErrorState } from "@/components/ui/error-state";
import { SPORTS, HERO_IMAGE } from "@/lib/sample-data";
import { formatSportLevel, parseSportLevels } from "@/lib/sport-levels";

import { kmToMi, formatDistance } from "@/lib/distance";
import type { PlayerAvailability } from "@/lib/availability";
import { ReviewsSection } from "@/components/ReviewsSection";
import { SkillRatingCard } from "@/components/SkillRatingCard";
import { PlayerPassportSection } from "@/components/players/PlayerPassportSection";
import { PlayerOrgsSection } from "@/components/players/PlayerOrgsSection";
import { ProfileUnavailable } from "@/components/players/ProfileUnavailable";
import { FollowSheet, UserSafetyMenu } from "@/components/FollowSheet";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { ReputationBadge } from "@/components/ReputationBadge";
import { computeReputation } from "@/lib/reviews";
import { useReviewsFor } from "@/lib/reviews-db";
import { useReviewSubjectIsAdult } from "@/lib/review-subject";
import { useProfileOverrides, useDistanceUnit } from "@/lib/user-prefs-store";
import { ProfileLinksList } from "@/components/ProfileLinks";
import { ProfileChannelHeader, ChannelPill } from "@/components/profile/ProfileChannelHeader";
import { ProfileAboutSheet, AboutBlock } from "@/components/profile/ProfileAboutSheet";
import { ExpandableAboutSection } from "@/components/ExpandableAboutSection";
import { PlayerShareCard } from "@/components/PlayerShareCard";
import { AvailabilityIntentBadges } from "@/components/players/AvailabilityIntentBadges";
import { parseIntents, postTiersForSport } from "@/lib/availability-levels";
import { BadgeList } from "@/components/BadgeList";
import { InlineVideoPlayer } from "@/components/InlineVideoPlayer";
import { listPublicReels } from "@/lib/reels.functions";
import { PostEngagement } from "@/components/PostEngagement";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { pluralize } from "@/lib/pluralize";

export const Route = createFileRoute("/players/$userId")({
  head: ({ params }) => ({
    ...pageHead({
      path: `/players/${params.userId}`,
      title: "Player Profile | BallaCity Sports Profile",
      description:
        "See this player's sports, skill levels, availability, badges, and reviews on BallaCity.",
      ogType: "profile",
      image: ogImageUrl({
        kind: "player",
        title: "Player profile",
        subtitle: "Sports, availability, badges, and reviews",
        meta: ["BallaCity player"],
      }),
      jsonLd: {
        "@context": "https://schema.org",
        "@type": "ProfilePage",
        url: `https://ballacity.com/players/${params.userId}`,
      },
    }),
  }),
  component: PlayerProfilePage,
});

type ProfileRow = {
  id: string;
  display_name: string;
  avatar_initials: string | null;
  bio: string | null;
  sport: string | null;
  username: string | null;
  city: string | null;
  search_radius_mi?: number | null;
  avatar_url: string | null;
  cover_url: string | null;
  graduating_class: number | null;
  links: any;
};

/**
 * How long the page waits for the profile read before it says it couldn't load, with Try again. The read is not given
 * up: an answer that comes later is shown.
 */
const PROFILE_READ_DEADLINE_MS = 6000;

/**
 * Every profile id is a UUID (profiles.id). Any other id names no profile, so none of this page's profile, availability
 * or age reads are sent for it (the other hooks on the page still read).
 */
const PROFILE_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Throws unless the session the client holds now is `viewerId`'s ("anon": none). supabase-js sends each request with
 * the session it holds then. Each read below calls this with the viewer its key names, just before it is sent and
 * again when it has answered, before it returns or throws: a read is refused unless the client held that viewer's
 * session at both points, and a read refused before it is sent sends nothing. Not covered: a session that changes and
 * changes back while the read is out. That read may have gone out with the other session, and its answer is stored
 * under the viewer's key. Reads keyed to a viewer other than the session's happen: a profile switch refetches every
 * cached read (src/lib/account-profiles.ts), and a sign-in reloads the reads in use before this page has rendered for
 * the new viewer (__root.tsx). A refused read is a failed read: its key keeps its own earlier answer, if any.
 */
async function assertSentAs(viewerId: string): Promise<void> {
  const { data } = await supabase.auth.getSession();
  const sentAs = data.session?.user.id ?? "anon";
  if (sentAs !== viewerId) throw new Error("read sent as another viewer");
}

/**
 * The player's profile as the viewer may see it. A failed read throws (the page offers Try again); no row is an answer
 * (ProfileUnavailable): a missing account and one the read rule hides from this viewer both come back as no row.
 */
async function readProfile(
  userId: string,
  viewerId: string,
  signal: AbortSignal,
): Promise<ProfileRow | null> {
  await assertSentAs(viewerId);
  const { data, error } = await supabase
    .from("profiles")
    .select(
      "id, display_name, avatar_initials, bio, sport, username, city, avatar_url, cover_url, graduating_class, search_radius_mi, links, sport_levels",
    )
    .eq("id", userId)
    .abortSignal(signal)
    .maybeSingle();
  await assertSentAs(viewerId);
  if (error) throw error;
  return (data as ProfileRow | null) ?? null;
}

/**
 * The player's newest open availability, read beside the profile and never holding it up. A failed read throws; the
 * page then leaves the card out, as when there is none, and never says there is none.
 */
async function readOpenAvailability(
  userId: string,
  viewerId: string,
  signal: AbortSignal,
): Promise<PlayerAvailability | null> {
  await assertSentAs(viewerId);
  const { data, error } = await supabase
    .from("player_availabilities" as any)
    .select("*")
    .eq("user_id", userId)
    .eq("status", "open")
    .order("created_at", { ascending: false })
    .limit(1)
    .abortSignal(signal)
    .maybeSingle();
  await assertSentAs(viewerId);
  if (error) throw error;
  return (data as unknown as PlayerAvailability) ?? null;
}

/**
 * The age beside the name, as profile_ages answers this viewer (a minor's age only to themselves, a guardian or a
 * moderator). A failed read throws; the page then shows no age, as for anyone whose age is not shown to this viewer.
 * A signed-out visitor may not call profile_ages (EXECUTE is revoked from anon), so the page never asks it for one.
 */
async function readAge(
  userId: string,
  viewerId: string,
  signal: AbortSignal,
): Promise<number | null> {
  await assertSentAs(viewerId);
  const { data, error } = await supabase
    .rpc("profile_ages", { _ids: [userId] })
    .abortSignal(signal);
  await assertSentAs(viewerId);
  if (error) throw error;
  return data?.[0]?.age ?? null;
}

type PublicReel = {
  id: string;
  title: string;
  videoUrl: string | null;
  fallbackVideoUrl?: string | null;
  thumbnailUrl: string | null;
  sport: string | null;
  caption: string | null;
  hashtags: string[];
  gameTitle: string | null;
  createdAt: string;
};

/** Read-only highlight reels shown on the public player card. */
function PublicReelsSection({ userId }: { userId: string }) {
  const [reels, setReels] = useState<PublicReel[]>([]);
  const [loaded, setLoaded] = useState(false);

  const load = useCallback(
    (opts?: { silent?: boolean }) => {
      if (!opts?.silent) setLoaded(false);
      return listPublicReels({ data: { userId } })
        .then((rows) => setReels((rows as PublicReel[]) ?? []))
        .catch(() => {
          if (!opts?.silent) setReels([]);
        })
        .finally(() => setLoaded(true));
    },
    [userId],
  );

  useEffect(() => {
    void load();
  }, [load]);

  // Newly uploaded / newly finished reels appear without a refresh.
  useReelRealtime(() => void load({ silent: true }), { userId });

  if (!loaded || reels.length === 0) return null;

  return (
    <div className="mt-6">
      <h2 className="mb-2 flex items-center gap-1.5 section-eyebrow text-muted-foreground">
        <Clapperboard className="h-4 w-4" /> Highlight reels
      </h2>
      <div className="space-y-3">
        {reels.map((reel) => (
          <div key={reel.id} className="rounded-2xl border border-border bg-surface p-3">
            <InlineVideoPlayer
              videoUrl={reel.videoUrl}
              fallbackVideoUrl={reel.fallbackVideoUrl}
              thumbnailUrl={reel.thumbnailUrl}
              ariaLabel={`Highlight reel ${reel.title}`}
            />
            <div className="mt-2 flex items-center gap-2">
              <p className="min-w-0 flex-1 truncate text-sm font-semibold">{reel.title}</p>
              {reel.sport && (
                <span className="shrink-0 rounded-full bg-lime/15 px-2 py-0.5 micro-label text-lime">
                  {reel.sport}
                </span>
              )}
            </div>
            {reel.gameTitle && (
              <p className="mt-0.5 truncate text-xs text-muted-foreground">{reel.gameTitle}</p>
            )}
            {reel.caption && (
              <p className="mt-1 line-clamp-2 text-xs text-muted-foreground">{reel.caption}</p>
            )}
            {reel.hashtags.length > 0 && (
              <p className="mt-1 truncate text-[11px] text-lime">
                {reel.hashtags.map((t) => (t.startsWith("#") ? t : `#${t}`)).join(" ")}
              </p>
            )}
            <ReelComments reelId={reel.id} />
          </div>
        ))}
      </div>
    </div>
  );
}

/** Collapsible discussion thread under a public reel. */
function ReelComments({ reelId }: { reelId: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="mt-2 border-t border-border pt-2">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="inline-flex items-center gap-1 text-xs font-semibold text-muted-foreground hover:text-lime"
      >
        <MessageCircle className="h-3.5 w-3.5" />
        {open ? "Hide comments" : "Comments"}
      </button>
      {open && <PostEngagement subjectType="highlight_reel" subjectId={reelId} />}
    </div>
  );
}

function PlayerProfilePage() {
  const { userId } = Route.useParams();
  const { user, loading: authLoading } = useAuth();
  const navigate = useNavigate();
  const [opening, setOpening] = useState(false);
  const [reviewsOpen, setReviewsOpen] = useState(false);
  const [aboutOpen, setAboutOpen] = useState(false);
  const [followList, setFollowList] = useState<null | "followers" | "following">(null);
  const [unfollowOpen, setUnfollowOpen] = useState(false);
  const [shareOpen, setShareOpen] = useState(false);

  const overrides = useProfileOverrides(userId);
  const guardianFallback = useMessageOrGuardian();
  const unit = useDistanceUnit();
  const reviews = useReviewsFor(userId);
  const rep = useMemo(() => computeReputation(reviews, "player"), [reviews]);
  // Reviews and reputation are shown only for a confirmed adult; never for a person under 18.
  const reputationVisible = useReviewSubjectIsAdult(userId, "player") === true;
  const follow = useFollow(userId);
  const privacyFlags = usePublicPrivacyFlags(userId);
  const showSports = privacyFlags.data?.show_sports ?? true;

  // Read as the signed-in viewer, once the session is known: under RLS the answer depends on who asks. Each read is
  // keyed by the viewer, and assertSentAs refuses it unless the client held that viewer's session just before it was
  // sent and again when it answered; a session that changes and changes back while the read is out is not seen. The
  // page shows each viewer only the answers under their own key.
  const viewerId = authLoading ? null : (user?.id ?? "anon");
  const idIsProfileId = PROFILE_ID_RE.test(userId);
  const readsOn = viewerId !== null && idIsProfileId;
  // profile_ages refuses a signed-out visitor every time: it is not asked for one, nor by Try again (no age shows).
  const ageReadOn = readsOn && viewerId !== "anon";
  const queryClient = useQueryClient();
  const profileKey = useMemo(
    () => ["player-profile", userId, viewerId] as const,
    [userId, viewerId],
  );
  const profileQuery = useQuery({
    queryKey: profileKey,
    queryFn: ({ signal }) => readProfile(userId, viewerId as string, signal),
    enabled: readsOn,
  });
  // Beside the profile, never holding it up: a failed or slow read leaves the card out, and shows no age.
  const availabilityQuery = useQuery({
    queryKey: ["player-availability", userId, viewerId],
    queryFn: ({ signal }) => readOpenAvailability(userId, viewerId as string, signal),
    enabled: readsOn,
  });
  const ageQuery = useQuery({
    queryKey: ["player-age", userId, viewerId],
    queryFn: ({ signal }) => readAge(userId, viewerId as string, signal),
    enabled: ageReadOn,
  });
  // null is an answer (no row); undefined is none yet.
  const answered = profileQuery.data !== undefined;
  const profile = profileQuery.data ?? null;
  const availability = availabilityQuery.data ?? null;
  const age = ageQuery.data ?? null;

  // Try again, counted per read (this player, this viewer). Another player or viewer starts from none, with a deadline
  // of its own. A return to an earlier one sends its read again and starts from none too: the count is reset, and the
  // visit counted, while rendering. If its read had neither answered nor failed, the skeleton shows, with a fresh
  // deadline, and no frame shows the card. If it had failed (the cached query keeps errorUpdateCount), the card shows
  // at once, busy until the new read's own deadline, as on a fresh mount over a cached failed read.
  const readKey = `${userId}#${viewerId}`;
  const [tryAgain, setTryAgain] = useState({ readKey, visit: 0, count: 0 });
  if (tryAgain.readKey !== readKey) {
    setTryAgain({ readKey, visit: tryAgain.visit + 1, count: 0 });
  }
  const tries = tryAgain.readKey === readKey ? tryAgain.count : 0;
  // Waiting on the profile: no answer and no failure yet (loading, a quiet retry after a failure, or paused offline).
  // Each wait, each visit and each Try again has its own deadline.
  const waiting = readsOn && !answered && !profileQuery.isError;
  const timedOut = useWaitDeadline(
    waiting,
    `${readKey}#${tryAgain.visit}#${tries}`,
    PROFILE_READ_DEADLINE_MS,
  );
  const retryProfile = () => {
    setTryAgain({ readKey, visit: tryAgain.visit, count: tries + 1 });
    // A read still out would be the one refetch waits on: cancel it (react-query aborts it) and send a new one.
    void queryClient
      .cancelQueries({ queryKey: profileKey, exact: true })
      .then(() => profileQuery.refetch());
    // The reads beside it that failed (as a rule, in the same outage) are read again with it; those that answered are
    // not, and the age is never asked for a signed-out visitor.
    if (availabilityQuery.isError) void availabilityQuery.refetch();
    if (ageReadOn && ageQuery.isError) void ageQuery.refetch();
  };

  // If viewing your own card, redirect to the full profile page
  if (user && user.id === userId) {
    return <Navigate to="/profile" />;
  }

  const handleMessage = async () => {
    if (!user) {
      toast.error("Sign in to message this player.");
      return;
    }
    setOpening(true);
    try {
      await guardianFallback.startMessage(userId, profile?.display_name ?? "this player");
    } finally {
      setOpening(false);
    }
  };

  // An id that is not a profile id names no profile: the same screen as no row, and none of this page's profile,
  // availability or age reads are sent (the other hooks above still read).
  if (!idIsProfileId) return <ProfileUnavailable kind="profile" />;

  // No answer yet (loading, paused offline, or retrying): the skeleton, until the deadline. A failed read, or one with
  // no answer by the deadline, offers Try again, never "unavailable", and keeps it while Try again's read is out (with
  // no answer, that read puts the query back to pending), disabled until that read's own deadline. Offline, Try
  // again's read waits for the network and is not sent, so none is out: Try again stays pressable. A failed later
  // refresh keeps the answer on screen. An answer that comes after the deadline is shown.
  if (!answered) {
    const failed =
      profileQuery.isError || profileQuery.errorUpdateCount > 0 || timedOut || tries > 0;
    return (
      <div className="page-shell-content pt-6 pb-24">
        {failed ? (
          <ErrorState
            className="rounded-lg px-4 py-5"
            title="Couldn't load this profile."
            description="It's usually temporary — try again in a moment."
            onRetry={retryProfile}
            retryBusy={profileQuery.isFetching && !timedOut}
          />
        ) : (
          <div data-testid="player-profile-loading">
            <div className="h-44 animate-pulse rounded-2xl bg-surface/40" />
            <div className="mt-4 h-40 animate-pulse rounded-2xl border border-border bg-surface/40" />
          </div>
        )}
      </div>
    );
  }

  // A missing account and one hidden by its visibility setting (minors default to
  // private) both come back as no row under RLS; both get the same screen, so it
  // never says which.
  if (!profile) return <ProfileUnavailable kind="profile" />;

  const initials =
    overrides.avatar || profile.avatar_initials || profile.display_name.slice(0, 2).toUpperCase();
  const displayName = overrides.name || profile.display_name;
  const username = (
    overrides.username || (profile.username ? `@${profile.username.replace(/^@/, "")}` : "")
  ).trim();
  const bio = overrides.bio ?? profile.bio ?? "";
  const city = overrides.city ?? profile.city ?? "";
  const searchRadiusMi = (profile as any).search_radius_mi as number | null | undefined;
  const sportLevels = parseSportLevels((profile as any).sport_levels);
  const sportsBase: { name: string }[] = overrides.sports?.length
    ? overrides.sports
    : Object.keys(sportLevels).length
      ? Object.keys(sportLevels).map((name) => ({ name }))
      : availability?.sports?.length
        ? availability.sports.map((name) => ({ name }))
        : profile.sport
          ? [{ name: profile.sport as any }]
          : [];
  const sportsList = showSports
    ? sportsBase.map((s) => ({
        ...s,
        level: (s as any).level ?? sportLevels[s.name] ?? null,
      }))
    : [];

  const badges = overrides.badges ?? [];
  const dbLinks = Array.isArray(profile.links) ? (profile.links as any[]) : [];
  const links = overrides.links?.length ? overrides.links : dbLinks;
  const avatarUrl = overrides.avatarUrl ?? profile.avatar_url ?? undefined;
  const coverUrl = overrides.coverUrl ?? profile.cover_url ?? undefined;

  return (
    <div className="page-shell-flush pb-28">
      {guardianFallback.dialog}
      <ProfileChannelHeader
        bannerUrl={coverUrl ?? HERO_IMAGE}
        bannerOverlay={<BackButton fallbackTo="/players" variant="overlay" />}
        avatarUrl={avatarUrl}
        avatarFallback={initials}
        name={displayName}
        meta={[
          username,
          age != null ? `${age}` : null,
          city,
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
        ].filter(Boolean)}
        description={bio}
        onOpenAbout={() => setAboutOpen(true)}
        actions={
          <>
            {follow.isFollowing ? (
              <Popover open={unfollowOpen} onOpenChange={setUnfollowOpen}>
                <PopoverTrigger asChild>
                  <ChannelPill disabled={follow.pending || !user}>
                    <UserCheck className="h-4 w-4" /> Following
                  </ChannelPill>
                </PopoverTrigger>
                <PopoverContent align="start" className="w-64 p-3">
                  <p className="text-sm">
                    Unfollow <span className="font-semibold">{displayName}</span>?
                  </p>
                  <div className="mt-3 flex justify-end gap-2">
                    <Button size="sm" variant="ghost" onClick={() => setUnfollowOpen(false)}>
                      Cancel
                    </Button>
                    <Button
                      size="sm"
                      variant="destructive"
                      disabled={follow.pending}
                      onClick={() => {
                        follow.toggle();
                        setUnfollowOpen(false);
                      }}
                    >
                      Unfollow
                    </Button>
                  </div>
                </PopoverContent>
              </Popover>
            ) : (
              <ChannelPill
                variant="primary"
                disabled={follow.pending}
                onClick={() => {
                  if (!user) {
                    toast.error("Sign in to follow this player.");
                    return;
                  }
                  follow.toggle();
                }}
              >
                <UserPlus className="h-4 w-4" /> Follow
              </ChannelPill>
            )}
            <ChannelPill onClick={handleMessage} disabled={opening}>
              {opening ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <MessageCircle className="h-4 w-4" />
              )}
              Message
            </ChannelPill>
            {reputationVisible && (
              <ChannelPill onClick={() => setReviewsOpen(true)}>Reviews · {rep.count}</ChannelPill>
            )}
            <ChannelPill onClick={() => setAboutOpen(true)}>About</ChannelPill>
            <ChannelPill onClick={() => setShareOpen(true)}>
              <Share2 className="h-4 w-4" /> Share
            </ChannelPill>
            <UserSafetyMenu userId={userId} displayName={displayName} align="end" />
          </>
        }
      />

      <PlayerShareCard
        open={shareOpen}
        onOpenChange={setShareOpen}
        data={{
          userId,
          displayName,
          username: username || undefined,
          initials,
          avatarUrl,
          bio,
          city: city || undefined,
          travelRadius: searchRadiusMi != null ? formatDistance(searchRadiusMi, unit) : undefined,
          sports: sportsList.map((s) => ({
            name: s.name,
            level: s.level ? formatSportLevel(s.level as any) : null,
          })),
          trustScore: reputationVisible ? rep.trustScore : undefined,
          reviewCount: reputationVisible ? rep.count : undefined,
          linkCount: links.length,
        }}
      />

      <ProfileAboutSheet open={aboutOpen} onOpenChange={setAboutOpen}>
        {bio && (
          <AboutBlock label="Bio">
            <p className="whitespace-pre-wrap">{bio}</p>
          </AboutBlock>
        )}
        <AboutBlock label="Details">
          <ul className="space-y-1 text-sm text-muted-foreground">
            {username && <li>{username}</li>}
            {searchRadiusMi != null && (
              <li className="flex items-center gap-1">
                <MapPin className="h-3.5 w-3.5 text-lime" />
                {city || "Anywhere"} · travels up to {formatDistance(searchRadiusMi, unit)}
              </li>
            )}
            {!searchRadiusMi && city && <li>{city}</li>}
            {profile.graduating_class && <li>Class of {profile.graduating_class}</li>}
          </ul>
        </AboutBlock>
        {links.length > 0 && (
          <AboutBlock label="Links">
            <ProfileLinksList links={links} />
          </AboutBlock>
        )}
        {reputationVisible && (
          <AboutBlock label="Reputation">
            <ReputationBadge
              rep={rep}
              onClick={() => setReviewsOpen(true)}
              ariaLabel={`Open reviews for ${displayName}. Trust score ${rep.trustScore}, ${rep.avg.toFixed(1)} out of 5 from ${rep.count} review${rep.count === 1 ? "" : "s"}.`}
            />
          </AboutBlock>
        )}
      </ProfileAboutSheet>

      <div className="px-4">
        {/* About — shown directly on the card */}
        {(bio || links.length > 0 || searchRadiusMi != null || city) && (
          <div className="mt-4 rounded-2xl border border-border bg-surface p-4">
            {bio && (
              <section>
                <h2 className="mb-1.5 section-eyebrow text-muted-foreground">About</h2>
                <p className="text-sm leading-relaxed text-foreground/90 whitespace-pre-wrap">
                  {bio}
                </p>
              </section>
            )}
            <section className={bio ? "mt-4" : ""}>
              <h3 className="mb-1.5 section-eyebrow text-muted-foreground">Details</h3>
              <ul className="space-y-1 text-sm text-muted-foreground">
                {username && <li>{username}</li>}
                {searchRadiusMi != null && (
                  <li className="flex items-center gap-1">
                    <MapPin className="h-3.5 w-3.5 text-lime" />
                    {city || "Anywhere"} · travels up to {formatDistance(searchRadiusMi, unit)}
                  </li>
                )}
                {!searchRadiusMi && city && <li>{city}</li>}
                {profile.graduating_class && <li>Class of {profile.graduating_class}</li>}
              </ul>
            </section>
            <div className="mt-2 border-t border-border/60 pt-1">
              {links.length > 0 && (
                <ExpandableAboutSection label="Links" count={links.length}>
                  <ProfileLinksList links={links} />
                </ExpandableAboutSection>
              )}

              {reputationVisible && (
                <ExpandableAboutSection
                  label="Reputation"
                  badge={
                    <span className="inline-flex items-center gap-1 rounded-full bg-lime/15 px-2 py-0.5 text-[10px] font-bold text-lime">
                      {rep.trustScore}
                    </span>
                  }
                >
                  <ReputationBadge
                    rep={rep}
                    onClick={() => setReviewsOpen(true)}
                    ariaLabel={`Open reviews for ${displayName}. Trust score ${rep.trustScore}, ${rep.avg.toFixed(1)} out of 5 from ${rep.count} review${rep.count === 1 ? "" : "s"}.`}
                  />
                </ExpandableAboutSection>
              )}
            </div>
          </div>
        )}

        <PlayerOrgsSection userId={userId} />

        <PlayerPassportSection userId={userId} enabled={!!user} />

        <PublicReelsSection userId={userId} />

        {/* Open availability */}
        {availability && (
          <div className="mt-6">
            <h2 className="section-eyebrow text-muted-foreground mb-2 flex items-center gap-1.5">
              <Calendar className="h-4 w-4" /> Open availability
            </h2>
            <PlayerCard a={availability} />
          </div>
        )}

        {/* Sports */}
        {sportsList.length > 0 && (
          <div className="mt-6">
            <h2 className="section-eyebrow text-muted-foreground mb-2">Sports</h2>
            <div className="space-y-2">
              {sportsList.map((s) => (
                <div key={s.name} className="rounded-2xl border border-border bg-surface p-3">
                  <div className="flex items-center gap-2 text-sm font-semibold">
                    <span>
                      {SPORTS.find((sp) => sp.name === s.name)?.emoji ?? "🎯"} {s.name}
                    </span>
                    {formatSportLevel(s.level) && (
                      <span className="rounded-full border border-lime/40 bg-lime/10 px-2 py-0.5 text-[10px] font-bold text-lime">
                        {formatSportLevel(s.level)}
                      </span>
                    )}
                  </div>

                  {"positions" in s &&
                    Array.isArray((s as any).positions) &&
                    (s as any).positions.length > 0 && (
                      <div className="mt-2 flex flex-wrap gap-1.5">
                        {((s as any).positions as string[]).map((p) => (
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
        )}

        {/* Badges — earned from attendance reliability + sportsmanship */}
        {badges.length > 0 && <BadgeList className="mt-6" badgeIds={badges} />}
        <SkillRatingCard userId={userId} isOwner={user?.id === userId} />

        {/* Reviews popup */}
        <Dialog open={reviewsOpen} onOpenChange={setReviewsOpen}>
          <DialogContent
            className="max-h-[90dvh] overflow-y-auto p-0 sm:max-w-xl"
            aria-labelledby="player-reviews-title"
            aria-describedby="player-reviews-desc"
          >
            <DialogHeader className="sr-only">
              <DialogTitle id="player-reviews-title">Reviews for {displayName}</DialogTitle>
              <DialogDescription id="player-reviews-desc">
                Browse, filter, and sort reviews left for this player. Press Escape to close.
              </DialogDescription>
            </DialogHeader>
            <div className="p-4">
              <ReviewsSection
                revieweeId={userId}
                revieweeKind="player"
                revieweeName={displayName}
                isOwner={user?.id === userId}
              />
            </div>
          </DialogContent>
        </Dialog>

        <FollowSheet
          open={followList !== null}
          onOpenChange={(v: boolean) => !v && setFollowList(null)}
          userId={userId}
          displayName={displayName}
          initialTab={followList ?? "followers"}
        />
      </div>
    </div>
  );
}

function PlayerCard({ a }: { a: PlayerAvailability }) {
  const window = formatWindow(a);
  return (
    <div className="rounded-2xl border border-border bg-surface p-4">
      <div className="flex items-center justify-between gap-2">
        <span className="section-eyebrow text-muted-foreground">Looking to play</span>
        {parseIntents(a.looking_for).length > 0 ? (
          <AvailabilityIntentBadges value={a.looking_for} className="justify-end" />
        ) : (
          <span className="shrink-0 rounded-full bg-lime/15 px-2 py-0.5 text-[10px] font-bold text-lime">
            {a.skill_level}
          </span>
        )}
      </div>
      <div className="mt-2 flex flex-wrap gap-1">
        {a.sports.length === 0 ? (
          <span className="text-xs text-muted-foreground">Any sport</span>
        ) : (
          a.sports.map((s) => {
            const emoji = SPORTS.find((sp) => sp.name === s)?.emoji ?? "🎯";
            const tiers = postTiersForSport(a, s);
            return (
              <span
                key={s}
                className="inline-flex items-center gap-1 rounded-full border border-border px-2 py-0.5 text-[11px] font-semibold"
              >
                {emoji} {s}
                {tiers.length > 0 && (
                  <span className="rounded-full bg-lime/15 px-1.5 text-[10px] font-bold text-lime">
                    {tiers.join(" · ")}
                  </span>
                )}
              </span>
            );
          })
        )}
      </div>
      {window && (
        <p className="mt-2 flex items-start gap-1 text-xs text-muted-foreground">
          <Calendar className="mt-0.5 h-3.5 w-3.5 shrink-0" />{" "}
          <span className="min-w-0 flex-1 whitespace-normal break-words">{window}</span>
        </p>
      )}
      {(a.city || a.travel_radius_km) && (
        <p className="mt-1 flex items-center gap-1 text-xs text-muted-foreground">
          <MapPin className="h-3.5 w-3.5" /> {a.city || "Anywhere"} · up to{" "}
          {kmToMi(a.travel_radius_km)} mi
        </p>
      )}
      {a.note && <p className="mt-3 text-sm leading-snug">{a.note}</p>}
    </div>
  );
}

const formatWindow = (a: PlayerAvailability): string => formatAvailabilityWindow(a);

function fmtDate(iso: string) {
  const d = new Date(iso + "T00:00:00");
  return d.toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

function formatBirthday(iso: string): string {
  const d = new Date(iso + "T00:00:00");
  if (isNaN(d.getTime())) return iso;
  return d.toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
}
