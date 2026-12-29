import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { DiscoverCardActions } from "@/components/feed/DiscoverCardActions";
import { matchesOrgQuery } from "@/lib/org-search";
import { pageHead } from "@/lib/seo";
import { useEffect, useMemo, useRef, useState } from "react";
import { motion } from "framer-motion";
import { Megaphone, MapPin, Shield } from "lucide-react";
import { EmptyState } from "@/components/ui/empty-state";
import { zodValidator, fallback } from "@tanstack/zod-adapter";
import { z } from "zod";
import { useAllOrgs, useOrgsSettled } from "@/lib/org-store";
import { followersDesc, useOrgFollowCounts } from "@/lib/org-follow-counts";
import { ListSkeleton } from "@/components/ui/loading-state";
import { OrgCard } from "@/components/OrgCard";
import { SportChips } from "@/components/SportChips";
import {
  matchesSportList,
  parseSportList,
  serializeSportList,
  toggleSport,
} from "@/lib/sport-filter";
import { listState, markSportChoice, useProfileSportDefault } from "@/lib/default-sports";
import { ViewDensityToggle, type ViewMode, type Density } from "@/components/ViewDensityToggle";
import { TeamsMapView } from "@/components/TeamsMapView";
import { FilterBar } from "@/components/FilterBar";
import { FilterSection, ChipRow } from "@/components/FilterSheet";
import { useMyProfile } from "@/lib/user-prefs-store";
import { useAuth } from "@/hooks/use-auth";
import { usePersistedSearch } from "@/hooks/use-persisted-search";
import { Distance } from "@/components/Distance";
import { useUserLocation } from "@/lib/geo";
import { orgDistance } from "@/lib/org-distance";
import { SortSection, SortSummary } from "@/components/filters/SortSection";
import { featuredRecruitingTeam, openSpotCount } from "@/lib/team-recruiting";
import { spotsOpenLabel } from "@/lib/spots-urgency";
import { PreviewGate } from "@/components/public/PreviewGate";

type SortBy = "nearest" | "followers" | "name";

const TEAM_SORTS = [
  { value: "nearest" as const, label: "Nearest" },
  { value: "followers" as const, label: "Most followers" },
  { value: "name" as const, label: "Name A–Z" },
];

// URL-persisted Teams state. Refreshing or sharing the URL restores the
// exact view: search text, sport, availability, sort, and the view/density
// toggles. Trainers/coaches now live at /trainers.
const teamsSearchSchema = z.object({
  q: fallback(z.string(), "").default(""),
  kind: fallback(z.string(), "team").default("team"),
  sport: fallback(z.string(), "").default(""),
  avail: fallback(z.string(), "any").default("any"),
  sort: fallback(z.string(), "nearest").default("nearest"),
  view: fallback(z.string(), "list").default("list"),
  density: fallback(z.string(), "list").default("list"),
});

export const Route = createFileRoute("/_tabs/teams")({
  head: () =>
    pageHead({
      path: "/teams",
      title: "Find Local Sports Teams & Players | BallaCity",
      description:
        "Discover teams and clubs near you. Follow squads, find tryouts, and join open runs.",
      noindex: true,
    }),
  validateSearch: zodValidator(teamsSearchSchema),
  component: TeamsPageGate,
});

/** A signed-out visitor gets a blurred sample preview; the real page mounts only for a member. */
function TeamsPageGate() {
  return (
    <PreviewGate tab="teams">
      <TeamsPage />
    </PreviewGate>
  );
}

function TeamsPage() {
  const { user } = useAuth();
  const profile = useMyProfile(user);
  const search = Route.useSearch();
  type TeamsSearch = typeof search;
  const navigate = useNavigate({ from: "/teams" });
  const updateSearch = (patch: Partial<TeamsSearch>) =>
    navigate({
      search: (prev: TeamsSearch) => ({ ...prev, ...patch }),
      state: listState(patch),
      replace: true,
    });
  const { hydrated, openedByLink } = usePersistedSearch("openrun:teams-search", search, "/teams", {
    q: "",
    kind: "team",
    sport: "",
    avail: "any",
    sort: "nearest",
    view: "list",
    density: "list",
  });

  // Legacy /teams?kind=coach → redirect to /trainers preserving other params.
  const redirectedRef = useRef(false);
  useEffect(() => {
    if (redirectedRef.current) return;
    if (search.kind === "coach") {
      redirectedRef.current = true;
      navigate({
        to: "/trainers",
        search: {
          q: search.q,
          sport: search.sport,
          avail: search.avail,
          sort: search.sort,
          view: search.view,
          density: search.density,
        },
        replace: true,
      });
    }
  }, [search, navigate]);

  const q = search.q;
  // `sport` is a comma-separated multi-sport selection.
  const sports = useMemo(() => parseSportList(search.sport), [search.sport]);
  const sortBy: SortBy =
    search.sort === "followers" || search.sort === "name" ? search.sort : "nearest";
  const avail: "any" | "recruiting" | "weekly" | "casual" =
    search.avail === "recruiting" || search.avail === "weekly" || search.avail === "casual"
      ? search.avail
      : "any";
  const viewMode: ViewMode = search.view === "map" ? "map" : "list";
  const density: Density = search.density === "grid" ? "grid" : "list";

  const setQ = (v: string) => updateSearch({ q: v });
  const toggleSportFilter = (v: string | null) => {
    markSportChoice("teams");
    updateSearch({ sport: serializeSportList(toggleSport(sports, v)) });
  };
  // Default to the viewer's profile sports until they pick for themselves. A link's sports stay for the visit.
  useProfileSportDefault("teams", {
    ready: hydrated && !openedByLink,
    current: sports,
    apply: (next) => updateSearch({ sport: serializeSportList(next) }),
  });
  const setSortBy = (v: SortBy) => updateSearch({ sort: v });
  const setAvail = (v: "any" | "recruiting" | "weekly" | "casual") => updateSearch({ avail: v });
  const switchView = (v: ViewMode) => updateSearch({ view: v });
  const switchDensity = (d: Density) => updateSearch({ density: d });

  // One-time migration from previously-persisted localStorage keys.
  const migratedRef = useRef(false);
  useEffect(() => {
    if (migratedRef.current) return;
    migratedRef.current = true;
    if (typeof window === "undefined") return;
    try {
      const hasSearch = window.location.search.length > 1;
      const rawV = window.localStorage.getItem("openrun:teams-view");
      const rawD = window.localStorage.getItem("openrun:teams-density");
      if (!hasSearch && (rawV || rawD)) {
        const patch: Partial<TeamsSearch> = {};
        if (rawV === "map" || rawV === "list") patch.view = rawV;
        if (rawD === "grid" || rawD === "list") patch.density = rawD;
        if (Object.keys(patch).length > 0) {
          navigate({ search: (prev: TeamsSearch) => ({ ...prev, ...patch }), replace: true });
        }
      }
      window.localStorage.removeItem("openrun:teams-view");
      window.localStorage.removeItem("openrun:teams-density");
    } catch {
      // ignore
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const orgs = useAllOrgs();
  const orgsSettled = useOrgsSettled();
  // Real follower counts for the cards and the "Most followers" order (P1-1).
  const followCounts = useOrgFollowCounts();
  const { coords } = useUserLocation();

  const list = useMemo(() => {
    const isRecruiting = (o: (typeof orgs)[number]) => openSpotCount(o.positionsNeeded) > 0;
    const cadenceMatches = (o: (typeof orgs)[number], target: "weekly" | "casual") => {
      const c = (o.cadence ?? "").toLowerCase();
      if (!c) return false;
      if (target === "weekly") return /week|multiple|daily/.test(c);
      return /month|casual|occasion|pickup|drop/.test(c);
    };
    const filtered = orgs
      .filter((o) => o.kind === "team")
      .filter((o) => matchesSportList(o.sports, sports))
      .filter((o) => {
        if (avail === "any") return true;
        if (avail === "recruiting") return isRecruiting(o);
        return cadenceMatches(o, avail);
      })
      .filter((o) => matchesOrgQuery(o, q));
    const withDist = filtered.map((o) => ({ o, dist: orgDistance(o, coords) }));
    withDist.sort((a, b) => {
      if (sortBy === "nearest") {
        // Teams we can't measure sort last, then alphabetically.
        const ax = a.dist?.mi ?? Infinity;
        const bx = b.dist?.mi ?? Infinity;
        if (ax !== bx) return ax - bx;
        return a.o.name.localeCompare(b.o.name);
      }
      if (sortBy === "followers") {
        return followersDesc(followCounts, a.o.id, b.o.id) || a.o.name.localeCompare(b.o.name);
      }
      return a.o.name.localeCompare(b.o.name);
    });
    return withDist;
  }, [orgs, sports, q, sortBy, avail, coords, followCounts]);

  const featured = featuredRecruitingTeam(orgs);
  const featuredSpots = featured ? openSpotCount(featured.positionsNeeded) : 0;

  return (
    <div className="page-shell-content pt-6">
      <motion.div initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} className="mb-4">
        <h1 className="page-title">Teams & clubs.</h1>
        <p className="text-muted-foreground text-sm inline-flex items-center gap-1">
          {coords && sortBy === "nearest" ? (
            <>
              <MapPin className="h-3.5 w-3.5 text-lime" /> Nearest to {profile?.city || "you"} ·{" "}
              {list.length} {list.length === 1 ? "result" : "results"}
            </>
          ) : (
            <>
              {list.length} {list.length === 1 ? "result" : "results"}
              {!profile?.city && !coords ? (
                <>
                  {" "}
                  ·{" "}
                  <Link to="/profile/edit" className="text-lime font-semibold">
                    Set your city
                  </Link>{" "}
                  for nearby
                </>
              ) : null}
            </>
          )}
        </p>
      </motion.div>

      {/* Featured banner: only a team that has posted open spots, linking to its page */}
      {featured && (
        <motion.div
          initial={{ opacity: 0, scale: 0.98 }}
          animate={{ opacity: 1, scale: 1 }}
          className="mb-5 overflow-hidden rounded-3xl border border-lime/30 bg-surface"
        >
          <Link to="/teams/$teamId" params={{ teamId: featured.id }} className="relative block">
            <img src={featured.cover} alt="" className="h-32 w-full object-cover opacity-50" />
            <div className="absolute inset-0 bg-gradient-to-r from-background via-background/60 to-transparent" />
            <div className="absolute inset-0 p-4 flex flex-col justify-end">
              <span className="inline-flex w-fit items-center gap-1 rounded-full bg-lime/15 px-2 py-0.5 text-[10px] font-bold text-lime uppercase tracking-wider">
                <Megaphone className="h-3 w-3" /> Recruiting · {spotsOpenLabel(featuredSpots)}
              </span>
              <div className="mt-1 font-display text-xl font-bold">{featured.name}</div>
              <div className="text-xs text-muted-foreground">{featured.tagline}</div>
            </div>
          </Link>
        </motion.div>
      )}

      {/* Search */}
      <ViewDensityToggle
        view={viewMode}
        onViewChange={switchView}
        density={density}
        onDensityChange={switchDensity}
      />

      {(() => {
        const activeFilterCount =
          (sports.length ? 1 : 0) + (avail !== "any" ? 1 : 0) + (sortBy !== "nearest" ? 1 : 0);
        return (
          <FilterBar
            q={q}
            onQChange={setQ}
            searchPlaceholder="Search teams, sport, city"
            activeFilterCount={activeFilterCount}
            create={{ to: "/teams/create", label: "Create team" }}
            sheetTitle="Filter teams"
            onReset={() => updateSearch({ sport: "", avail: "any", sort: "nearest" })}
            resetDisabled={activeFilterCount === 0}
            sheet={
              <>
                <FilterSection label="Sports">
                  <SportChips multi selected={sports} onSelect={toggleSportFilter} />
                </FilterSection>
                <FilterSection label="Availability">
                  <ChipRow
                    value={avail}
                    onChange={setAvail}
                    options={[
                      { value: "any", label: "Any" },
                      { value: "recruiting", label: "Recruiting" },
                      { value: "weekly", label: "Weekly+" },
                      { value: "casual", label: "Casual" },
                    ]}
                  />
                </FilterSection>
                <SortSection value={sortBy} onChange={setSortBy} options={TEAM_SORTS} />
              </>
            }
          />
        );
      })()}

      <div className="mb-4 flex items-center justify-between gap-2 text-xs text-muted-foreground">
        <span>
          {list.length} {list.length === 1 ? "result" : "results"}
        </span>
        <SortSummary value={sortBy} options={TEAM_SORTS} />
      </div>

      {!orgsSettled && orgs.length === 0 ? (
        <ListSkeleton rows={3} label="Loading teams…" />
      ) : viewMode === "map" ? (
        <TeamsMapView orgs={list.map((x) => x.o)} kind="team" />
      ) : (
        <div
          className={
            density === "grid" ? "grid grid-cols-1 sm:grid-cols-2 gap-3 pb-6" : "space-y-3 pb-6"
          }
        >
          {list.map(({ o, dist }, i) => (
            <div key={o.id} className="relative">
              <OrgCard org={o} index={i} followers={followCounts?.get(o.id)?.followers} />
              {/* P2-5: follow, and parents message the team's staff, from the list. */}
              <DiscoverCardActions org={o} />
              {dist && (
                <span className="pointer-events-none absolute top-3 right-3 rounded-full bg-background/70 backdrop-blur px-2 py-0.5 text-[10px] font-bold text-foreground">
                  {dist.approx && "~"}
                  <Distance mi={dist.mi} decimals={dist.mi < 10 ? 1 : 0} />
                </span>
              )}
            </div>
          ))}
          {list.length === 0 && (
            <EmptyState
              className="sm:col-span-2"
              icon={<Shield className="h-6 w-6" aria-hidden />}
              title={
                q || sports.length > 0 || avail !== "any"
                  ? "No teams match your filters"
                  : "No teams yet"
              }
              description={
                q || sports.length > 0 || avail !== "any"
                  ? "Try a different sport or search — new teams are added all the time."
                  : "Be the first to put your team on the map."
              }
              action={
                q || sports.length > 0 || avail !== "any" ? (
                  <button
                    type="button"
                    onClick={() => updateSearch({ q: "", sport: "", avail: "any" })}
                    className="inline-flex rounded-full bg-lime px-5 py-2.5 text-sm font-bold text-primary-foreground"
                  >
                    Clear filters
                  </button>
                ) : (
                  <Link
                    to="/teams/create"
                    className="inline-flex rounded-full bg-lime px-5 py-2.5 text-sm font-bold text-primary-foreground"
                  >
                    Create a team
                  </Link>
                )
              }
            />
          )}
        </div>
      )}
    </div>
  );
}
