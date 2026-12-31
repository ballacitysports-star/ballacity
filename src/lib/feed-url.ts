import type { FeedDay } from "@/lib/feed-day";
import { feedSearchSchema } from "@/lib/feed-search";
import { serializeSportList } from "@/lib/sport-filter";
import { DEFAULT_PREFS, type FeedPrefs } from "@/lib/user-prefs-store";

type Search = Record<string, unknown>;

/** What Home shows, as its address says it: only what differs from the defaults. */
export function feedAddress(shown: {
  q: string;
  prefs: FeedPrefs;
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
  return next;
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
