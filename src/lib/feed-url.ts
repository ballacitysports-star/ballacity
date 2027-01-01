import { distanceLimitMi } from "@/lib/distance";
import type { FeedDay } from "@/lib/feed-day";
import { feedSearchSchema, type FeedSearch } from "@/lib/feed-search";
import type { Sport } from "@/lib/sample-data";
import { parseSportList, serializeSportList } from "@/lib/sport-filter";
import {
  DEFAULT_PREFS,
  type FeedPrefs,
  type FeedSectionToggles,
  type FeedSortBy,
} from "@/lib/user-prefs-store";

type Search = Record<string, unknown>;

/** Of Home's saved settings, those a link can ask for: its address names them. */
export type LinkSettings = Partial<
  { preferredSports: Sport[]; sortBy: FeedSortBy; maxDistanceMi: number } & FeedSectionToggles
>;

/** The settings an address names. What it leaves out, or gives as nothing they can be, is no wish for the default. */
export function settingsInAddress(search: Partial<FeedSearch>): LinkSettings {
  const { sort, urgent, foryou } = search;
  const preferredSports = parseSportList(search.sport) as Sport[];
  const maxDistanceMi = distanceLimitMi(search.dist);
  return {
    ...(preferredSports.length > 0 && { preferredSports }),
    ...((sort === "nearest" || sort === "soonest") && { sortBy: sort }),
    ...(maxDistanceMi !== null && { maxDistanceMi }),
    ...(urgent !== undefined && { showUrgent: urgent }),
    ...(foryou !== undefined && { showForYou: foryou }),
  };
}

/** The other way round. */
export function linkAddress(link: LinkSettings): Search {
  const { preferredSports, sortBy, maxDistanceMi, showUrgent, showForYou } = link;
  return {
    ...(preferredSports && { sport: serializeSportList(preferredSports) }),
    ...(sortBy && { sort: sortBy }),
    ...(maxDistanceMi && { dist: maxDistanceMi }),
    ...(showUrgent !== undefined && { urgent: showUrgent }),
    ...(showForYou !== undefined && { foryou: showForYou }),
  };
}

/**
 * What Home shows, as its address says it: only what differs from the defaults, and all that a link asked for, which
 * holds for as long as the address says it (useShownFeedPrefs).
 */
export function feedAddress(shown: {
  q: string;
  prefs: FeedPrefs;
  link: LinkSettings;
  position: string | null;
  day: FeedDay | null;
  view: "list" | "map";
  tab: "upcoming" | "archive";
  type: string;
}): Search {
  const { prefs } = shown;
  const { showUrgent, showForYou } = prefs.sections;
  const next: Search = {};
  if (shown.q) next.q = shown.q;
  if (prefs.preferredSports.length) next.sport = serializeSportList(prefs.preferredSports);
  if (prefs.sortBy !== DEFAULT_PREFS.sortBy) next.sort = prefs.sortBy;
  if (prefs.maxDistanceMi != null) next.dist = prefs.maxDistanceMi;
  if (shown.position) next.pos = shown.position;
  if (shown.day) next.day = shown.day;
  if (shown.view !== "list") next.view = shown.view;
  if (shown.tab !== "upcoming") next.tab = shown.tab;
  if (shown.type !== "all") next.type = shown.type;
  if (showUrgent !== DEFAULT_PREFS.sections.showUrgent) next.urgent = showUrgent;
  if (showForYou !== DEFAULT_PREFS.sections.showForYou) next.foryou = showForYou;
  return { ...next, ...linkAddress(shown.link) };
}

const given = (search: Search) => Object.entries(search).filter(([, value]) => value !== undefined);

/**
 * Whether Home still has to write `next` into its address. Only then: each write is a navigation, and one that changes
 * nothing still loads the page again and puts it back where it last stood, under the finger of someone scrolling.
 *
 * `next` names only what differs from the defaults, while the router fills them all in, so the two are compared with the
 * defaults filled in on both sides. A key Home does not know (an old `?hosted=true`, a campaign's) makes a difference:
 * it is written away.
 */
export function feedAddressDiffers(address: Search, next: Search): boolean {
  const now = given(address);
  const then = new Map(given(feedSearchSchema.parse(next)));
  return now.length !== then.size || now.some(([key, value]) => then.get(key) !== value);
}
