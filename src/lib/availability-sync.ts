import { distanceLimitMi, postTravelKm } from "@/lib/distance";
import { levelTiers, serializeSkillTiers, ANY_SKILL, type SportLevel } from "@/lib/sport-levels";
import {
  listMyAvailabilities,
  updateAvailability,
  type PlayerAvailability,
} from "@/lib/availability";
import { buildSkillFields, parsePostSkillLevels } from "@/lib/availability-levels";

/** What profile saves changed. A part that is missing was not changed, and stays as it is on the posts. */
export type ProfileSyncInput = {
  /** The profile's sports after the save, with their levels. This device may not know all of the member's sports. */
  sports?: { name: string; level?: SportLevel | null }[];
  /** The sports removed from the profile. */
  removedSports?: string[];
  /** The sports whose level was set, changed or cleared. */
  changedLevels?: string[];
  city?: string | null;
  /** Location preference in miles. */
  searchRadiusMi?: number | null;
};

/**
 * The patch a single open post needs to follow a profile save.
 * Returns null when nothing would change.
 */
export function availabilityPatchFromProfile(
  post: Pick<
    PlayerAvailability,
    | "sports"
    | "skill_level"
    | "city"
    | "formatted_address"
    | "place_id"
    | "lat"
    | "lng"
    | "travel_radius_km"
  > & { skill_levels?: unknown },
  input: ProfileSyncInput,
): Partial<PlayerAvailability> | null {
  const patch: Partial<PlayerAvailability> = {};

  // Sports: drop what was removed from the profile; fall back to the profile's
  // full set when that would leave the post empty.
  const postSports = post.sports ?? [];
  const kept = postSports.filter((s) => !input.removedSports?.includes(s));
  if (kept.length < postSports.length) {
    const nextSports = kept.length ? kept : (input.sports ?? []).map((s) => s.name);
    if (nextSports.length) patch.sports = nextSports;
  }

  // Skill, when the post's primary sport or its level changed: levels the player
  // picked on the post itself stay; otherwise the profile level wins.
  const finalSports = patch.sports ?? postSports;
  const postLevels = parsePostSkillLevels(post.skill_levels, finalSports);
  const primary = finalSports[0] ?? null;
  if (primary && (primary !== postSports[0] || input.changedLevels?.includes(primary))) {
    const level = input.sports?.find((s) => s.name === primary)?.level ?? null;
    const explicit = postLevels[primary];
    const nextSkill = explicit
      ? serializeSkillTiers(primary, explicit)
      : level
        ? serializeSkillTiers(primary, levelTiers(level))
        : ANY_SKILL;
    if (nextSkill !== post.skill_level) patch.skill_level = nextSkill;
  }
  // Drop picked levels for sports the post no longer lists.
  if (patch.sports && post.skill_levels && typeof post.skill_levels === "object") {
    const before = Object.keys(post.skill_levels as Record<string, unknown>).length;
    if (Object.keys(postLevels).length !== before) {
      patch.skill_levels = buildSkillFields(finalSports, postLevels).skill_levels;
    }
  }

  // Location: keep the city text aligned, and only drop the saved Places
  // details when they no longer belong to the new city.
  const city = (input.city ?? "").trim();
  if (city && city !== (post.city ?? "")) {
    patch.city = city;
    const addr = (post.formatted_address ?? "").toLowerCase();
    if (addr && !addr.includes(city.toLowerCase())) {
      patch.place_id = null;
      patch.formatted_address = null;
      patch.lat = null;
      patch.lng = null;
    }
  }

  if (input.searchRadiusMi != null) {
    const km = postTravelKm(input.searchRadiusMi);
    // "Any distance" is no number a post can say: it widens one to what a new post says, and never narrows it.
    const any = distanceLimitMi(input.searchRadiusMi) == null;
    if (any ? km > post.travel_radius_km : km !== post.travel_radius_km)
      patch.travel_radius_km = km;
  }

  return Object.keys(patch).length ? patch : null;
}

/**
 * Mirrors what a profile save changed (sports, skill level, location) onto the
 * member's open availability posts so they never advertise stale details.
 * Best-effort: failures are logged, never surfaced as a profile save error.
 * Returns how many posts it updated, or null when it failed: the same input
 * can then be sent again.
 */
export async function syncAvailabilitiesFromProfile(
  userId: string,
  input: ProfileSyncInput,
): Promise<number | null> {
  try {
    const rows = await listMyAvailabilities();
    // The list is that of whoever is signed in by now, which can be another account after a switch.
    const open = rows.filter((r) => r.status === "open" && r.user_id === userId);
    if (!open.length) return 0;
    let updated = 0;
    for (const post of open) {
      const patch = availabilityPatchFromProfile(post, input);
      if (!patch) continue;
      await updateAvailability(post.id, patch);
      updated += 1;
    }
    return updated;
  } catch (e) {
    console.warn("availability sync from profile failed", e);
    return null;
  }
}
