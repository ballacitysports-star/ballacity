import { createFileRoute, Link, useNavigate, useRouter } from "@tanstack/react-router";
import { pageHead } from "@/lib/seo";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft,
  CalendarSearch,
  List,
  Map as MapIcon,
  RefreshCw,
  Search,
  WifiOff,
} from "lucide-react";
import { EmptyState } from "@/components/ui/empty-state";
import { Bell, MessageCircle, MapPin } from "lucide-react";
import { PlayMapView } from "@/components/PlayMapView";
import { useUnreadNotificationCount } from "@/lib/notifications";
import { Logo } from "@/components/Logo";
import { MyAvatar } from "@/components/UserAvatar";
import { SportChips } from "@/components/SportChips";
import { parseSportList, serializeSportList } from "@/lib/sport-filter";
import { GameCard } from "@/components/GameCard";
import { GameCardSkeleton } from "@/components/GameCardSkeleton";
import { FilterBar, FiltersOnRow } from "@/components/FilterBar";
import { FeedPreferencesBody, FeedViewsRow } from "@/components/feed/FeedPreferencesSheet";
import { useFeedPrefsSync } from "@/hooks/use-feed-prefs-sync";
import { GAMES, SPORTS, POSITIONS_BY_SPORT, type Sport } from "@/lib/sample-data";
import {
  HOSTED_GAMES_READ_DEADLINE_MS,
  retryHostedGames,
  useHostedGames,
  useHostedGamesPagesSent,
  useHostedGamesStatus,
} from "@/lib/hosted-games-store";
import { myHiddenGamesQuery, resendMyHiddenGames } from "@/lib/my-hidden-games-query";
import { feedEmptyCopy, feedEmptyKind, mapEmptyView, showsSavedCopyNote } from "@/lib/feed-empty";
import {
  feedGamesFor,
  hasUpcomingOfMine,
  hiddenGamesRead,
  mineKnown,
  mineReadsToRetry,
} from "@/lib/feed-mine";
import { countActiveFilters } from "@/lib/feed-views";
import { retryRosterLoad, useJoinedGameIds, useRosterLoadState } from "@/lib/games-store";
import { DEFAULT_PREFS, useMyProfile } from "@/lib/user-prefs-store";
import {
  OWN_SPORTS,
  useDefaultSports,
  useFeedSportDefault,
  useShownFeedPrefs,
} from "@/lib/default-sports";
import { clearFilters } from "@/lib/feed-views";
import { useAuth } from "@/hooks/use-auth";
import { useUserLocation } from "@/lib/geo";
import { gameDistanceMi } from "@/lib/game-distance";

import { clearScrollRestore, useScrollRestore } from "@/hooks/use-scroll-restore";
import { motion } from "framer-motion";
import { zodValidator, fallback } from "@tanstack/zod-adapter";
import { z } from "zod";
import { hideFinishedGames, onlyFinishedGames } from "@/lib/game-time";
import { LocationAccessDialog } from "@/components/LocationAccessDialog";
import { PreviewGate } from "@/components/public/PreviewGate";
import { NeedsActionStrip } from "@/components/home/NeedsActionStrip";
import { AvailabilityHome } from "@/components/home/AvailabilityHome";
import { useParentMode } from "@/hooks/use-parent-mode";
import { useWaitedTooLong } from "@/hooks/use-waited-too-long";
import { KidsUpcomingSection } from "@/components/home/KidsUpcomingSection";
import { FeedEventsList, FeedTypeChips } from "@/components/feed/FeedEvents";
import { NetworkPostsSection } from "@/components/posts/NetworkPostsSection";
import {
  VENUE_EVENTS_SETTING_KEY,
  kindsForFeedType,
  parseFeedType,
  type FeedType,
} from "@/lib/feed-events";
import { isAppSwitchOn, isEventsV2Enabled, type EventsClient } from "@/lib/events-read";
import { supabase as feedEventsClient } from "@/integrations/supabase/client";
import { useQuery as useFeedQuery, useQueryClient } from "@tanstack/react-query";
import { pluralize } from "@/lib/pluralize";

// URL-persisted feed state. Refreshing or sharing the URL preserves search
// text, sport chip, sort, distance cap, position, view/density toggles, and
// section flags. Values fall back to defaults when malformed or absent.
const feedSearchSchema = z.object({
  q: fallback(z.string(), "").default(""),
  sport: fallback(z.string(), "").default(""),
  sort: fallback(z.string(), "").default(""),
  dist: fallback(z.number().nullable(), null).default(null),
  pos: fallback(z.string(), "").default(""),
  view: fallback(z.string(), "").default(""),
  density: fallback(z.string(), "").default(""),
  urgent: fallback(z.boolean().optional(), undefined).default(undefined),
  foryou: fallback(z.boolean().optional(), undefined).default(undefined),
  hosted: fallback(z.boolean().optional(), undefined).default(undefined),
  joined: fallback(z.boolean().optional(), undefined).default(undefined),
  free: fallback(z.boolean().optional(), undefined).default(undefined),
  paid: fallback(z.boolean().optional(), undefined).default(undefined),
  tab: fallback(z.string(), "upcoming").default("upcoming"),
  // Home feed type chips (docs/design/home-feed.md, slice D).
  type: fallback(z.string(), "all").default("all"),
});

export const Route = createFileRoute("/_tabs/feed")({
  head: () =>
    pageHead({
      path: "/feed",
      title: "Pickup Sports Games Near You | BallaCity",
      description: "Pickup runs picked for your sports, skill level, and distance.",
      noindex: true,
    }),
  validateSearch: zodValidator(feedSearchSchema),
  component: FeedGate,
});

/** A signed-out visitor gets a blurred sample preview; the real page mounts only for a member. */
function FeedGate() {
  return (
    <PreviewGate tab="feed">
      <Feed />
    </PreviewGate>
  );
}

function Feed() {
  const search = Route.useSearch();
  const navigate = useNavigate({ from: "/feed" });
  const [q, setQ] = useState(search.q ?? "");
  const [tab, setTab] = useState<"upcoming" | "archive">(
    search.tab === "archive" ? "archive" : "upcoming",
  );
  // Slice D: the type chips appear only while events reads are switched on (events_v2).
  const eventsOn =
    useFeedQuery({
      queryKey: ["events-v2-switch"],
      queryFn: () => isEventsV2Enabled(feedEventsClient as unknown as EventsClient),
      staleTime: 5 * 60_000,
    }).data === true;
  // Slice E: venue events and the Camps, Tournaments and Open gym chips (venue_events).
  const venueEventsOn =
    useFeedQuery({
      queryKey: ["venue-events-switch"],
      queryFn: () =>
        isAppSwitchOn(feedEventsClient as unknown as EventsClient, VENUE_EVENTS_SETTING_KEY),
      staleTime: 5 * 60_000,
      enabled: eventsOn,
    }).data === true;
  const [feedTypeState, setFeedType] = useState<FeedType>(parseFeedType(search.type));
  const feedType: FeedType = !eventsOn
    ? "all"
    : !venueEventsOn && kindsForFeedType(feedTypeState).length === 0 && feedTypeState !== "pickup"
      ? "all"
      : feedTypeState;
  const showGames = feedType === "all" || feedType === "pickup";

  const [viewMode, setViewMode] = useState<"list" | "map">(() => {
    if (search.view === "list" || search.view === "map") return search.view;
    if (typeof window === "undefined") return "list";
    return (localStorage.getItem("openrun:play-view") as "list" | "map") ?? "list";
  });
  const switchView = (m: "list" | "map") => {
    setViewMode(m);
    try {
      localStorage.setItem("openrun:play-view", m);
    } catch {
      /* ignore */
    }
  };
  // Card density is automatic: one column on phones, 2–3 on wider screens.
  const listContainerClass = "grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3";
  const emptyColSpan = "sm:col-span-2 lg:col-span-3";
  const renderGame = (g: (typeof GAMES)[number], i: number) => (
    <GameCard key={g.id} game={g} index={i} />
  );
  const renderSkeletons = (count: number) =>
    Array.from({ length: count }, (_, i) => <GameCardSkeleton key={`sk-${i}`} />);
  const [positionFilter, setPositionFilter] = useState<string | null>(search.pos || null);
  const hosted = useHostedGames();
  const loadStatus = useHostedGamesStatus();
  const joinedIds = useJoinedGameIds();
  const shownPrefs = useShownFeedPrefs(parseSportList(search.sport));
  const { prefs, fromLink, change: changePrefs } = shownPrefs;
  const { user: authUser } = useAuth();
  // A guardian's Profile tab is the Parent Center, which has no Upcoming list: the empty list must not send them there.
  const { upcomingOnMe } = useParentMode();
  const prefsAnswered = useFeedPrefsSync();
  const profile = useMyProfile();
  const {
    coords,
    status: geoStatus,
    remembered: locationRemembered,
    explanation: locationExplanation,
    request: requestLocation,
    error: locationError,
  } = useUserLocation();
  const [locationDialogOpen, setLocationDialogOpen] = useState(false);
  // A tap must always do something: fall back to manual entry when the browser
  // refuses to hand over a position.
  // The prompt is shown once per session; dismissing it hides it until the next.
  const [locPromptHidden, setLocPromptHidden] = useState(false);
  useEffect(() => {
    try {
      if (sessionStorage.getItem("openrun:loc-prompt-hidden") === "1") setLocPromptHidden(true);
    } catch {
      /* storage unavailable */
    }
  }, []);
  const dismissLocPrompt = () => {
    setLocPromptHidden(true);
    try {
      sessionStorage.setItem("openrun:loc-prompt-hidden", "1");
    } catch {
      /* ignore */
    }
  };
  const handleLocationTap = async () => {
    if (geoStatus === "denied" || geoStatus === "unsupported" || locationError) {
      setLocationDialogOpen(true);
      return;
    }
    const snap = await requestLocation();
    if (!snap?.coords || snap.status !== "granted") setLocationDialogOpen(true);
  };

  const joinedSet = useMemo(() => new Set(joinedIds), [joinedIds]);
  const rosterLoad = useRosterLoadState();
  // Who the "My games" filter is about: "I host" is the games this member hosts, "I joined" the ones they are in.
  const viewer = useMemo(
    () => ({ userId: authUser?.id, joinedIds: joinedSet }),
    [authUser?.id, joinedSet],
  );

  // One-time hydration: URL wins over the stored prefs so a shared link
  // reproduces exactly what the sender saw. Runs once on mount. Its sports
  // are not stored: useShownFeedPrefs shows them for this visit.
  const hydratedRef = useRef(false);
  useEffect(() => {
    if (hydratedRef.current) return;
    hydratedRef.current = true;
    const patch: Partial<typeof DEFAULT_PREFS> = {};
    if (search.sort === "nearest" || search.sort === "soonest") patch.sortBy = search.sort;
    if (search.dist !== undefined) patch.maxDistanceMi = search.dist;
    const sec = { ...prefs.sections };
    let secTouched = false;
    for (const [k, v] of [
      ["showUrgent", search.urgent],
      ["showForYou", search.foryou],
      ["hostedByMeOnly", search.hosted],
      ["joinedOnly", search.joined],
      ["freeOnly", search.free],
      ["paidOnly", search.paid],
    ] as const) {
      if (typeof v === "boolean") {
        (sec as any)[k] = v;
        secTouched = true;
      }
    }
    if (secTouched) patch.sections = sec;
    if (Object.keys(patch).length > 0) changePrefs(patch);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const { sports: mySports } = useDefaultSports();
  // Until they pick their own: the feed filtered to the viewer's profile sports.
  // Signed-out viewers are mid-redirect to /auth — writing prefs there would
  // trigger the URL sync below and fight that redirect (nothing has answered then).
  useFeedSportDefault(prefsAnswered);

  // Reflect current state back into the URL so refresh/share preserves it.
  useEffect(() => {
    if (!hydratedRef.current) return;
    const next: Record<string, unknown> = {};
    if (q) next.q = q;
    if (prefs.preferredSports.length) next.sport = serializeSportList(prefs.preferredSports);
    if (prefs.sortBy !== DEFAULT_PREFS.sortBy) next.sort = prefs.sortBy;
    if (prefs.maxDistanceMi != null) next.dist = prefs.maxDistanceMi;
    if (positionFilter) next.pos = positionFilter;
    if (viewMode !== "list") next.view = viewMode;
    if (tab !== "upcoming") next.tab = tab;
    if (feedTypeState !== "all") next.type = feedTypeState;
    for (const [k, defKey, urlKey] of [
      ["showUrgent", "showUrgent", "urgent"],
      ["showForYou", "showForYou", "foryou"],
      ["hostedByMeOnly", "showUrgent" as any, "hosted"],
      ["joinedOnly", "showUrgent" as any, "joined"],
      ["freeOnly", "showUrgent" as any, "free"],
      ["paidOnly", "showUrgent" as any, "paid"],
    ] as const) {
      const cur = (prefs.sections as any)[k];
      const def = (DEFAULT_PREFS.sections as any)[k];
      if (cur !== def) next[urlKey] = cur;
      void defKey;
    }
    // Only write the URL while this route is still the active match and the
    // viewer is signed in — otherwise this fights the auth gate's redirect to
    // /auth and can strand the app on the loading screen.
    if (!authUser) return;
    if (!router.state.location.pathname.startsWith("/feed")) return;
    try {
      navigate({ search: next as any, state: fromLink ? {} : OWN_SPORTS, replace: true });
    } catch (e) {
      console.warn("feed url sync skipped", e);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [q, prefs, fromLink, positionFilter, viewMode, tab, authUser, feedTypeState]);

  const userCityToken = useMemo(
    () => (profile?.city ?? "").toLowerCase().split(",")[0].trim(),
    [profile?.city],
  );

  const isLocal = (g: { location: string; neighborhood?: string }) => {
    if (!userCityToken) return false;
    const hay = `${g.location} ${g.neighborhood ?? ""}`.toLowerCase();
    return hay.includes(userCityToken);
  };

  // Chip row mirrors the multi-select made in the filter sheet. Tapping a
  // chip toggles that sport in/out of preferredSports; "All sports" clears.
  const chipSelected: string[] = prefs.preferredSports;

  const setChipSport = (s: string | null) => {
    if (s === null) {
      changePrefs({ preferredSports: [], sportsPicked: true });
    } else {
      const has = prefs.preferredSports.includes(s as Sport);
      const next = has
        ? prefs.preferredSports.filter((x) => x !== s)
        : [...prefs.preferredSports, s as Sport];
      changePrefs({ preferredSports: next, sportsPicked: true });
    }
    setPositionFilter(null);
  };

  // "My games" first, then multi-day series collapsed so one event never shows duplicate cards (feedGamesFor). Kept
  // apart from the other filters: when the list is empty, what it says depends on whether this one held a game.
  const mineGames = useMemo(
    () => feedGamesFor([...hosted, ...GAMES], tab, prefs.mineFilter, viewer),
    [hosted, tab, prefs.mineFilter, viewer],
  );
  // How many games this list holds before "My games", the other filters and the search. The copy this device saved
  // also holds finished games, so "some games are saved" does not mean this list has one.
  const tabGameCount = useMemo(
    () =>
      prefs.mineFilter === "all"
        ? mineGames.length
        : feedGamesFor([...hosted, ...GAMES], tab, "all", viewer).length,
    [hosted, tab, prefs.mineFilter, viewer, mineGames],
  );
  const filtered = useMemo(() => {
    return (
      mineGames
        .filter((g) =>
          prefs.preferredSports.length ? prefs.preferredSports.includes(g.sport) : true,
        )
        .filter((g) =>
          positionFilter
            ? !!(g.positionsNeeded && (g.positionsNeeded[positionFilter] ?? 0) > 0)
            : true,
        )
        .filter((g) => (prefs.moneyFilter === "free" ? g.price === 0 : true))
        .filter((g) => (prefs.moneyFilter === "paid" ? g.price > 0 : true))

        // Distance cap uses the live viewer→venue distance. Games we can't
        // measure (no viewer location yet, or an ungeocoded venue) are never
        // hidden — hiding them would look like the game vanished.
        .filter((g) => {
          if (prefs.maxDistanceMi == null) return true;
          const mi = gameDistanceMi(g, coords);
          return mi == null ? true : mi <= prefs.maxDistanceMi;
        })
        .filter((g) =>
          q
            ? (
                g.title +
                " " +
                g.location +
                " " +
                g.host.name +
                " " +
                g.sport +
                " " +
                (g.neighborhood ?? "")
              )
                .toLowerCase()
                .includes(q.toLowerCase())
            : true,
        )
        .sort((a, b) => {
          // Archive lists the most recently finished games first.
          if (tab === "archive") return +new Date(b.date) - +new Date(a.date);
          // Runs that need players now lead the one unified list (their cards
          // carry the urgency badge) instead of a separate duplicate section.
          if (prefs.sections.showUrgent) {
            const ua = a.urgent && a.joined < a.maxPlayers ? 0 : 1;
            const ub = b.urgent && b.joined < b.maxPlayers ? 0 : 1;
            if (ua !== ub) return ua - ub;
          }
          if (prefs.sortBy === "nearest") {
            // Nearest first; prefer local city, then distanceMi, then date.
            const la = isLocal(a) ? 0 : 1;
            const lb = isLocal(b) ? 0 : 1;
            if (la !== lb) return la - lb;
            const dA = gameDistanceMi(a, coords) ?? Infinity;
            const dB = gameDistanceMi(b, coords) ?? Infinity;
            if (dA !== dB) return dA - dB;
            return +new Date(a.date) - +new Date(b.date);
          }
          // Soonest first; break ties by distance.
          const da = +new Date(a.date) - +new Date(b.date);
          if (da !== 0) return da;
          return (gameDistanceMi(a, coords) ?? Infinity) - (gameDistanceMi(b, coords) ?? Infinity);
        })
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [q, mineGames, prefs, userCityToken, positionFilter, tab, coords]);

  const suggestions = useMemo(() => {
    if (!q) return [] as { label: string; sub: string }[];
    const needle = q.toLowerCase();
    const seen = new Set<string>();
    const out: { label: string; sub: string }[] = [];
    for (const g of hideFinishedGames([...hosted, ...GAMES])) {
      for (const cand of [
        { label: g.title, sub: g.location },
        { label: g.location, sub: g.sport },
        { label: g.host.name, sub: "Host" },
      ]) {
        if (out.length >= 5) break;
        if (!cand.label.toLowerCase().includes(needle)) continue;
        const key = cand.label.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(cand);
      }
      if (out.length >= 5) break;
    }
    return out;
  }, [q, hosted]);

  const positionSport =
    chipSelected.length === 1 && POSITIONS_BY_SPORT[chipSelected[0] as Sport]?.length > 0
      ? (chipSelected[0] as Sport)
      : null;
  const finishedCount = useMemo(() => onlyFinishedGames([...hosted, ...GAMES]).length, [hosted]);
  // What the badge and "N filters on" count: every filter that can hide a game (sport, distance, price, "I host" or
  // "I joined", a position). The layout switches in the sheet hide nothing, so they are not counted, and "Clear all"
  // always brings the count to zero.
  const activeFilterCount = countActiveFilters(prefs) + (positionFilter ? 1 : 0);
  // "Show all games" on an empty list and "Clear all" on the filter bar: every filter goes, saved views stay. "All
  // sports" is the member's own choice from here on, so their profile's sports do not come back (clearFilters), and a
  // link's sports end with it (useShownFeedPrefs).
  const showAllGames = () => {
    setPositionFilter(null);
    changePrefs(clearFilters(prefs));
  };

  // Infinite scroll: paginate the main filtered list. Page size scales with
  // viewport so tablets/desktops fill their wider grids in one batch.
  const PAGE_SIZE = 12;
  const [visibleCount, setVisibleCount] = useState(PAGE_SIZE);

  const sentinelRef = useRef<HTMLDivElement | null>(null);
  const filterKey = `${tab}|${q}|${JSON.stringify(prefs)}|${hosted.length}`;
  // Locks: prevent overlapping refresh and pagination so the same cards
  // never get appended twice when the user pulls while a fetch is mid-flight
  // (or the IO sentinel fires multiple times during a single scroll).
  const loadingMoreRef = useRef(false);
  const refreshingRef = useRef(false);
  useEffect(() => {
    setVisibleCount(PAGE_SIZE);
  }, [filterKey]);
  const hasMore = visibleCount < filtered.length;
  useEffect(() => {
    if (!hasMore) return;
    const el = sentinelRef.current;
    if (!el) return;
    const io = new IntersectionObserver(
      (entries) => {
        if (!entries.some((e) => e.isIntersecting)) return;
        if (loadingMoreRef.current || refreshingRef.current) return;
        loadingMoreRef.current = true;
        setVisibleCount((c) => Math.min(c + PAGE_SIZE, filtered.length));
        // Release on next frame so a single sentinel crossing yields a single page bump.
        requestAnimationFrame(() => {
          loadingMoreRef.current = false;
        });
      },
      { rootMargin: "600px 0px" },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [hasMore, filtered.length]);
  const visible = useMemo(() => filtered.slice(0, visibleCount), [filtered, visibleCount]);
  const offline = typeof navigator !== "undefined" && navigator.onLine === false;
  // The "I joined" or "I host" filter narrows both lists, the finished games as well as the ones still to come.
  const mineFilter = prefs.mineFilter;
  // A hidden game is left out of this list, and Me still lists it for the people linked to it (the same read, under
  // the same key). So before this list says a member hosts or has joined nothing still to come, it asks about those
  // too. Finished games never say that, so they do not ask.
  const queryClient = useQueryClient();
  const hiddenMine = useFeedQuery({
    ...myHiddenGamesQuery(viewer.userId),
    enabled: tab === "upcoming" && mineFilter !== "all" && !!viewer.userId,
  });
  // How that read stands. An answer in hand stays the answer while a later refresh is out or has failed; a first
  // read waiting for a connection has not answered (hiddenGamesRead).
  const hiddenAnswer = hiddenMine.data;
  const hiddenLoad = hiddenGamesRead(hiddenMine);
  // What is known about the member's own games for this list (mineKnown): the empty list blames a filter or the
  // member only once every read that could still bring one of their games has answered.
  const mineState = useMemo(() => {
    if (mineFilter === "all" || !viewer.userId) return null;
    return mineKnown({
      filter: mineFilter,
      tab,
      onHand: mineGames.length > 0,
      joinedCount: viewer.joinedIds.size,
      games: loadStatus,
      roster: rosterLoad,
      hidden: hiddenLoad,
      hiddenHasOne:
        hiddenAnswer !== undefined && hasUpcomingOfMine(hiddenAnswer, mineFilter, viewer),
    });
  }, [mineFilter, viewer, tab, mineGames, loadStatus, rosterLoad, hiddenLoad, hiddenAnswer]);
  // The member's places are read with no time limit of their own, and a first read of the hidden games tries
  // twice. After the wait the games themselves get, placeholders give way to the words for a failed read, with
  // Try again. The games get that wait for each page of them, so this one starts over as each page is sent: a
  // long list that is arriving in time has not failed.
  const [mineTries, setMineTries] = useState(0);
  const gamePages = useHostedGamesPagesSent();
  const mineOverdue = useWaitedTooLong(
    mineState === "loading",
    HOSTED_GAMES_READ_DEADLINE_MS,
    `${mineTries}:${gamePages}`,
  );
  const emptyKind = feedEmptyKind({
    loading: loadStatus === "loading",
    failed: loadStatus === "error",
    totalGames: tabGameCount,
    query: q,
    filtersActive: activeFilterCount > 0,
    mine: mineFilter,
    tab,
    mineKnown: mineOverdue ? "error" : mineState,
  });
  // "Try again" under a list whose own games could not be read: every read that failed is sent again, and one this
  // list rests on that has been out too long (mineReadsToRetry). The wait then starts over.
  const retryMine = () => {
    const again = mineReadsToRetry({
      filter: mineFilter,
      tab,
      games: loadStatus,
      roster: rosterLoad,
      hidden: hiddenLoad,
      overdue: mineOverdue,
    });
    if (again.games) retryHostedGames();
    if (again.roster) retryRosterLoad();
    // Not the query's own refetch: that sends nothing while a first read is still out (resendMyHiddenGames).
    if (again.hidden) void resendMyHiddenGames(queryClient, viewer.userId);
    setMineTries((n) => n + 1);
  };
  // What an empty list says, and its one button. The list and the map share it: a filter or a search that hides
  // every game must say so in either view, with the way out.
  const emptyCopy =
    emptyKind === "loading"
      ? null
      : feedEmptyCopy(emptyKind, {
          tab,
          offline,
          query: q,
          mine: mineFilter,
          upcomingOnMe,
        });
  const emptyButtonClass =
    "inline-flex min-h-11 items-center rounded-full bg-lime px-5 py-2.5 text-sm font-bold text-primary-foreground";
  const emptyState = emptyCopy && (
    <EmptyState
      className={emptyColSpan}
      icon={
        emptyKind === "error" || emptyKind === "mine-error" ? (
          <WifiOff className="h-6 w-6" aria-hidden />
        ) : emptyKind === "search" ? (
          <Search className="h-6 w-6" aria-hidden />
        ) : (
          <CalendarSearch className="h-6 w-6" aria-hidden />
        )
      }
      title={emptyCopy.title}
      description={emptyCopy.description}
      action={
        emptyCopy.action === "host" ? (
          <Link to="/create" className={emptyButtonClass}>
            {emptyCopy.actionLabel}
          </Link>
        ) : (
          <button
            type="button"
            onClick={
              emptyCopy.action === "retry"
                ? () => retryHostedGames()
                : emptyCopy.action === "retry-mine"
                  ? retryMine
                  : emptyCopy.action === "clear-search"
                    ? () => setQ("")
                    : showAllGames
            }
            className={emptyButtonClass}
          >
            {emptyCopy.actionLabel}
          </button>
        )
      }
    />
  );
  // The map has no filter bar, and its own empty words are about the area in view. So with no game to pin it gives
  // way to placeholders while a read is out, and to the list's words and button when a filter, a search or a failed
  // read is why (mapEmptyView).
  const mapShows = filtered.length === 0 ? mapEmptyView(emptyKind) : "map";
  // The games shown are the copy this device saved: the read that refreshes them failed. Said above the list and
  // above the map alike, but not above an empty list that already says a read failed (showsSavedCopyNote).
  const savedCopyRow = showsSavedCopyNote({
    failed: loadStatus === "error",
    savedGames: hosted.length,
    shown: filtered.length,
    emptyKind,
  }) && (
    <div
      role="status"
      className="mb-3 flex items-center justify-between gap-3 rounded-2xl border border-border bg-surface px-4 py-3 text-xs text-muted-foreground"
    >
      <span>
        {offline
          ? "You're offline. Showing the games saved on this device."
          : "Couldn't refresh games. Showing what's saved."}
      </span>
      <button
        type="button"
        onClick={() => retryHostedGames()}
        className="shrink-0 font-semibold text-foreground underline"
      >
        Try again
      </button>
    </div>
  );

  // Persist + restore scroll position and pagination depth across refresh /
  // back-forward so the user lands right back where they left off.
  useScrollRestore("feed", {
    pages: visibleCount,
    enabled: filtered.length > 0,
    onRestorePages: (n) => {
      if (!Number.isFinite(n)) return;
      setVisibleCount((cur) => Math.max(cur, Math.max(PAGE_SIZE, Math.min(n, filtered.length))));
    },
  });

  // Pull-to-refresh: drag from the top of the page when scrollY === 0.
  const router = useRouter();
  const [pull, setPull] = useState(0); // px pulled (clamped)
  const [refreshing, setRefreshing] = useState(false);
  const startYRef = useRef<number | null>(null);
  const PULL_MAX = 96;
  const PULL_THRESHOLD = 64;
  const runRefresh = useCallback(async () => {
    if (refreshingRef.current) return; // ignore overlapping pulls
    refreshingRef.current = true;
    setRefreshing(true);
    setVisibleCount(PAGE_SIZE);
    clearScrollRestore("feed");
    try {
      await router.invalidate();
      await new Promise((r) => setTimeout(r, 450));
    } finally {
      setRefreshing(false);
      refreshingRef.current = false;
      setPull(0);
      startYRef.current = null;
    }
  }, [router]);

  useEffect(() => {
    const onTouchStart = (e: TouchEvent) => {
      if (window.scrollY > 0 || refreshing) return;
      startYRef.current = e.touches[0].clientY;
    };
    const onTouchMove = (e: TouchEvent) => {
      if (startYRef.current == null || refreshing) return;
      const dy = e.touches[0].clientY - startYRef.current;
      if (dy <= 0) {
        setPull(0);
        return;
      }
      if (window.scrollY > 0) {
        startYRef.current = null;
        setPull(0);
        return;
      }
      // Rubber-band resistance.
      const resisted = Math.min(PULL_MAX, dy * 0.5);
      setPull(resisted);
      if (e.cancelable) e.preventDefault();
    };
    const onTouchEnd = () => {
      if (startYRef.current == null) return;
      if (pull >= PULL_THRESHOLD) {
        void runRefresh();
      } else {
        setPull(0);
        startYRef.current = null;
      }
    };
    window.addEventListener("touchstart", onTouchStart, { passive: true });
    window.addEventListener("touchmove", onTouchMove, { passive: false });
    window.addEventListener("touchend", onTouchEnd);
    window.addEventListener("touchcancel", onTouchEnd);
    return () => {
      window.removeEventListener("touchstart", onTouchStart);
      window.removeEventListener("touchmove", onTouchMove);
      window.removeEventListener("touchend", onTouchEnd);
      window.removeEventListener("touchcancel", onTouchEnd);
    };
  }, [pull, refreshing, runRefresh]);
  const indicatorOffset = refreshing ? 56 : pull;
  const indicatorProgress = Math.min(1, pull / PULL_THRESHOLD);

  return (
    <div
      className="relative page-shell pt-6"
      style={{
        transform: `translateY(${indicatorOffset}px)`,
        transition: pull === 0 || refreshing ? "transform 200ms ease" : "none",
      }}
    >
      <PullIndicator
        offset={indicatorOffset}
        progress={indicatorProgress}
        refreshing={refreshing}
      />
      <div className="flex items-center justify-between mb-5">
        <Logo />
        <div className="flex items-center gap-2">
          <Link
            to="/messages"
            className="grid h-10 w-10 place-items-center rounded-full border border-border bg-surface"
            aria-label="Messages"
          >
            <MessageCircle className="h-5 w-5" />
          </Link>
          <BellLink />
          <Link
            to="/profile"
            aria-label="Your profile"
            className="grid h-10 w-10 place-items-center rounded-full border border-border bg-surface"
          >
            <MyAvatar size="sm" />
          </Link>
        </div>
      </div>

      <h1 className="sr-only">{tab === "archive" ? "Finished games" : "Pickup games"}</h1>
      {/* WP 1.6: availability first (switch: app_settings home_availability_first). */}
      {tab !== "archive" && (
        <AvailabilityHome
          className="mb-4"
          onFindGames={() => {
            // Home's "Find games": everyone's games, then the list. "My games" is a link to the Upcoming list on Me
            // and never filters this one.
            changePrefs({ mineFilter: "all" });
            requestAnimationFrame(() =>
              document
                .getElementById("feed-games")
                ?.scrollIntoView({ behavior: "smooth", block: "start" }),
            );
          }}
        />
      )}
      {tab !== "archive" && <NeedsActionStrip />}
      {tab !== "archive" && <KidsUpcomingSection className="mb-4" />}
      {tab !== "archive" && eventsOn && (
        <FeedTypeChips value={feedType} onChange={setFeedType} venueEventsOn={venueEventsOn} />
      )}
      {tab !== "archive" && eventsOn && feedType !== "pickup" && (
        <FeedEventsList
          kinds={kindsForFeedType(feedType, venueEventsOn)}
          sports={prefs.preferredSports}
          limit={feedType === "all" ? 3 : undefined}
          heading={
            feedType === "all" ? (venueEventsOn ? "Coming up" : "Tryouts & clinics") : undefined
          }
        />
      )}
      {/* Posts (network_posts switch) belong to All: people, teams and venues, with a Following tab. */}
      {tab !== "archive" && feedType === "all" && <NetworkPostsSection />}
      {showGames && (
        <>
          {/* Tier 2: where you are + game count on the left (tap to update
          location), one Map/List switch on the right. */}
          <motion.div
            id="feed-games"
            initial={{ opacity: 0, y: 8 }}
            animate={{ opacity: 1, y: 0 }}
            className="mb-3 flex scroll-mt-4 items-center justify-between gap-3"
          >
            {tab === "archive" ? (
              <button
                type="button"
                onClick={() => setTab("upcoming")}
                className="inline-flex min-h-9 items-center gap-1 text-sm font-semibold text-lime"
              >
                <ArrowLeft className="h-4 w-4" /> Back to upcoming
              </button>
            ) : (
              <button
                type="button"
                onClick={handleLocationTap}
                title={locationExplanation}
                className="inline-flex min-h-9 min-w-0 items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground"
              >
                <MapPin className="h-3.5 w-3.5 shrink-0 text-lime" />
                <span className="truncate">
                  <span className="font-semibold text-foreground">
                    {geoStatus === "prompting"
                      ? "Locating…"
                      : profile?.city || (coords ? "Near you" : "Set location")}
                  </span>
                  {" · "}
                  {pluralize(filtered.length, "game")}
                </span>
              </button>
            )}
            <button
              type="button"
              onClick={() => switchView(viewMode === "map" ? "list" : "map")}
              aria-label={viewMode === "map" ? "Show list" : "Show map"}
              className="inline-flex min-h-9 shrink-0 items-center gap-1.5 rounded-full border border-border bg-surface px-3 text-xs font-bold"
            >
              {viewMode === "map" ? (
                <>
                  <List className="h-3.5 w-3.5" /> List
                </>
              ) : (
                <>
                  <MapIcon className="h-3.5 w-3.5" /> Map
                </>
              )}
            </button>
          </motion.div>
          <LocationAccessDialog open={locationDialogOpen} onOpenChange={setLocationDialogOpen} />

          {viewMode === "map" ? (
            <>
              {/* The filters themselves are set in the list; here the map says they are on, with the way out. */}
              <FiltersOnRow count={activeFilterCount} onReset={showAllGames} className="mb-2" />
              {savedCopyRow}
              {mapShows === "placeholders" ? (
                <div className={listContainerClass}>{renderSkeletons(3)}</div>
              ) : mapShows === "words" ? (
                emptyState
              ) : (
                <PlayMapView
                  items={filtered}
                  getHref={(g) => ({ to: "/games/$gameId", params: { gameId: g.id } })}
                />
              )}
            </>
          ) : (
            <>
              <div className="relative mb-3">
                <FilterBar
                  q={q}
                  onQChange={setQ}
                  searchPlaceholder="Search pickup games"
                  activeFilterCount={activeFilterCount}
                  create={{ to: "/create", label: "Create game" }}
                  sheetTitle="Feed filters"
                  sheet={
                    <div className="space-y-5">
                      {positionSport && (
                        <section>
                          <h3 className="section-eyebrow mb-2 text-muted-foreground">
                            {positionSport} position
                          </h3>
                          <div className="flex flex-wrap gap-2">
                            {[null, ...POSITIONS_BY_SPORT[positionSport]].map((p) => {
                              const active = positionFilter === p;
                              return (
                                <button
                                  key={p ?? "any"}
                                  type="button"
                                  aria-pressed={active}
                                  onClick={() => setPositionFilter(p)}
                                  className={`min-h-9 rounded-full border px-3 text-xs font-semibold transition-colors ${
                                    active
                                      ? "border-lime bg-lime text-primary-foreground"
                                      : "border-border bg-surface text-foreground hover:border-lime/40"
                                  }`}
                                >
                                  {p ?? "Any position"}
                                </button>
                              );
                            })}
                          </div>
                        </section>
                      )}
                      {prefs.savedViews.length > 0 && <FeedViewsRow shown={shownPrefs} compact />}
                      {/* The sheet's own "Clear all filters" is the same reset as the bar's and the empty list's. */}
                      <FeedPreferencesBody shown={shownPrefs} onClearAll={showAllGames} />
                      {tab === "upcoming" && finishedCount > 0 && (
                        <button
                          type="button"
                          onClick={() => setTab("archive")}
                          className="inline-flex min-h-11 w-full items-center justify-center rounded-full border border-border bg-surface text-sm font-semibold"
                        >
                          View finished games ({finishedCount})
                        </button>
                      )}
                    </div>
                  }
                  onReset={showAllGames}
                  chips={
                    <SportChips
                      multi
                      selected={chipSelected}
                      onSelect={setChipSport}
                      prioritize={mySports}
                    />
                  }
                />
                {q && suggestions.length > 0 && (
                  <div className="absolute left-0 right-14 top-[2.9rem] z-20 overflow-hidden rounded-2xl border border-border bg-surface shadow-lg">
                    {suggestions.map((s, idx) => (
                      <button
                        key={`${s.label}-${idx}`}
                        onClick={() => setQ(s.label)}
                        className="w-full border-b border-border px-4 py-2.5 text-left text-sm last:border-b-0 hover:bg-background"
                      >
                        <div className="truncate font-semibold">{s.label}</div>
                        <div className="truncate text-xs text-muted-foreground">{s.sub}</div>
                      </button>
                    ))}
                  </div>
                )}
              </div>

              {q && (
                <h2 className="section-eyebrow mb-2 text-muted-foreground">
                  {filtered.length} result{filtered.length === 1 ? "" : "s"} for "{q}"
                </h2>
              )}
              {savedCopyRow}
              <div className={listContainerClass}>
                {refreshing && filtered.length === 0
                  ? renderSkeletons(3)
                  : visible.map((g, i) => renderGame(g, i))}
                {hasMore && !refreshing && renderSkeletons(3)}
                {!refreshing &&
                  filtered.length === 0 &&
                  emptyKind === "loading" &&
                  renderSkeletons(3)}
                {!refreshing && filtered.length === 0 && emptyState}
              </div>
              <InfiniteSentinel ref={sentinelRef} hasMore={hasMore} total={filtered.length} />
            </>
          )}
        </>
      )}
    </div>
  );
}

function PullIndicator({
  offset,
  progress,
  refreshing,
}: {
  offset: number;
  progress: number;
  refreshing: boolean;
}) {
  if (offset <= 0 && !refreshing) return null;
  return (
    <div
      className="pointer-events-none absolute left-0 right-0 -top-12 flex justify-center"
      aria-hidden={!refreshing}
    >
      <div
        className="grid h-10 w-10 place-items-center rounded-full border border-border bg-surface shadow-md"
        style={{ opacity: Math.max(progress, refreshing ? 1 : 0) }}
      >
        <RefreshCw
          className={`h-4 w-4 text-lime ${refreshing ? "animate-spin" : ""}`}
          style={{ transform: refreshing ? undefined : `rotate(${progress * 270}deg)` }}
        />
      </div>
    </div>
  );
}

const InfiniteSentinel = ({
  ref,
  hasMore,
  total,
}: {
  ref: React.Ref<HTMLDivElement>;
  hasMore: boolean;
  total: number;
}) => {
  if (total === 0) return null;
  return (
    <div ref={ref} className="mt-2 flex items-center justify-center py-4" aria-live="polite">
      {hasMore ? (
        <span className="sr-only">Loading more games…</span>
      ) : (
        <span className="text-xs text-muted-foreground">
          You're all caught up · {pluralize(total, "game")}
        </span>
      )}
    </div>
  );
};

function BellLink() {
  const unread = useUnreadNotificationCount();
  return (
    <Link
      to="/messages"
      search={{ tab: "alerts" } as any}
      className="relative grid h-10 w-10 place-items-center rounded-full border border-border bg-surface"
      aria-label="Notifications"
    >
      <Bell className="h-5 w-5" />
      {unread > 0 && (
        <span className="absolute -top-1 -right-1 grid h-4 min-w-4 px-1 place-items-center rounded-full bg-coral-strong text-[10px] font-bold text-white">
          {unread > 9 ? "9+" : unread}
        </span>
      )}
    </Link>
  );
}
