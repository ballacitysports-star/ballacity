import { MAX_DISTANCE_MI } from "@/lib/distance";
import type { FeedMineFilter } from "@/lib/user-prefs-store";

/** How far away a game can be and still be called near, whatever distance a member set, and for one who set none. */
const NEAR_AT_MOST_MI = 50;
const NEAR_BY_DEFAULT_MI = 25;

type Miles = number | null | undefined;
/** The far end of the distance slider is "anywhere", which is no distance. */
const set = (mi: Miles) => (mi != null && mi < MAX_DISTANCE_MI ? mi : null);

/** The distance "near you" means for a member: their distance filter, else how far they travel (Me, Location). */
export function nearYouMi(filterMi: Miles, travelMi: Miles): number {
  return Math.min(set(filterMi) ?? set(travelMi) ?? NEAR_BY_DEFAULT_MI, NEAR_AT_MOST_MI);
}

/**
 * The heading over Home's games. "Games near you" only when it is true of the first ones shown (`near`): the list runs
 * by time, and no distance limit is on unless the member set one, so a game in another city can come first.
 */
export function feedHeading(mine: FeedMineFilter, near: boolean): string {
  if (mine === "hosting") return "Games you host";
  if (mine === "joined") return "Games you joined";
  return near ? "Games near you" : "Upcoming games";
}
