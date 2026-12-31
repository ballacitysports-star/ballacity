import {
  DEFAULT_FILTERS,
  type FeedFilterSnapshot,
  type FeedPrefs,
  type FeedView,
} from "@/lib/user-prefs-store";
import type { LinkSettings } from "@/lib/feed-url";
import type { DistanceUnit } from "@/lib/measurement-system";
import { formatDistance } from "@/lib/distance";

/** The saveable part of the prefs: everything that narrows or orders results. */
export function filterSnapshot(p: FeedPrefs): FeedFilterSnapshot {
  return {
    preferredSports: [...p.preferredSports],
    maxDistanceMi: p.maxDistanceMi,
    distanceUnit: p.distanceUnit,
    sortBy: p.sortBy,
    moneyFilter: p.moneyFilter,
    mineFilter: p.mineFilter,
  };
}

function normalize(f: FeedFilterSnapshot) {
  return JSON.stringify({ ...f, preferredSports: [...f.preferredSports].sort() });
}

export function sameFilters(a: FeedFilterSnapshot, b: FeedFilterSnapshot): boolean {
  return normalize(a) === normalize(b);
}

export function isDefaultFilters(f: FeedFilterSnapshot): boolean {
  return sameFilters(f, DEFAULT_FILTERS);
}

/** How many result-narrowing filters are active (sort/unit don't narrow). */
export function countActiveFilters(f: FeedFilterSnapshot): number {
  return (
    (f.preferredSports.length > 0 ? 1 : 0) +
    (f.maxDistanceMi != null ? 1 : 0) +
    (f.moneyFilter !== "all" ? 1 : 0) +
    (f.mineFilter !== "all" ? 1 : 0)
  );
}

/** A readable default name for "save current as view", e.g. "Basketball · 10 mi · Nearest". */
export function suggestViewName(f: FeedFilterSnapshot, unit: DistanceUnit): string {
  const parts: string[] = [];
  if (f.preferredSports.length === 1) parts.push(f.preferredSports[0]);
  else if (f.preferredSports.length > 1) parts.push(`${f.preferredSports.length} sports`);
  if (f.maxDistanceMi != null) parts.push(formatDistance(f.maxDistanceMi, unit));
  if (f.moneyFilter === "free") parts.push("Free");
  if (f.moneyFilter === "paid") parts.push("Paid");
  if (f.mineFilter === "hosting") parts.push("Hosting");
  if (f.mineFilter === "joined") parts.push("Joined");
  // The order everyone starts with is not worth a word.
  if (f.sortBy === "nearest") parts.push("Nearest");
  return parts.join(" · ").slice(0, 40) || "All games";
}

/** The view's filters, its sports and its order included: choosing a view is picking them. */
export function applyView(prefs: FeedPrefs, view: FeedView): FeedPrefs {
  return {
    ...prefs,
    ...view.filters,
    sportsPicked: true,
    sortPicked: true,
    activeViewId: view.id,
  };
}

/** The filters a link asked for, as the person's own pick. The sections it names are the layout, and in no view. */
export function pickedFromLink(link: LinkSettings): Partial<FeedPrefs> {
  const { preferredSports, sortBy, maxDistanceMi } = link;
  return {
    ...(preferredSports && { preferredSports, sportsPicked: true }),
    ...(sortBy && { sortBy, sortPicked: true }),
    ...(maxDistanceMi && { maxDistanceMi }),
  };
}

/**
 * No filters, soonest first. That is the person's own choice, of every sport, like a tap on "All sports", and of the
 * order: the profile's sports do not come back, nor does an order picked before on another device. The saved views and
 * the layout stay.
 */
export function clearFilters(prefs: FeedPrefs): FeedPrefs {
  return {
    ...prefs,
    ...DEFAULT_FILTERS,
    sportsPicked: true,
    sortPicked: true,
    activeViewId: null,
  };
}

export function makeViewId(): string {
  return typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `v_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

/** True when the live filters drifted away from the saved view they came from. */
export function viewIsEdited(prefs: FeedPrefs): boolean {
  if (!prefs.activeViewId) return false;
  const view = prefs.savedViews.find((v) => v.id === prefs.activeViewId);
  if (!view) return false;
  return !sameFilters(view.filters, filterSnapshot(prefs));
}
