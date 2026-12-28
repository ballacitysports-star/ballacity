import type { Org } from "@/lib/sample-data";

/**
 * Open roster spots a team has posted: every sport → position count, added up. Only for the sports the team plays: its
 * editor lists no others, so nobody could take down a spot that is still stored for a sport it gave up.
 */
export function openSpotCount(team: {
  sports: readonly string[];
  positionsNeeded?: Org["positionsNeeded"];
}): number {
  let total = 0;
  for (const [sport, byPosition] of Object.entries(team.positionsNeeded ?? {})) {
    if (!team.sports.includes(sport)) continue;
    for (const n of Object.values(byPosition ?? {})) {
      const count = Number(n);
      if (Number.isFinite(count) && count > 0) total += count;
    }
  }
  return total;
}

/**
 * The team to feature at the top of the Teams tab: a verified team that has
 * posted open spots, else any team that has. Nothing is featured when no team
 * is recruiting, so the banner never claims openings that aren't there.
 */
export function featuredRecruitingTeam<
  T extends Pick<Org, "kind" | "verified" | "sports" | "positionsNeeded">,
>(orgs: T[]): T | undefined {
  const recruiting = orgs.filter((o) => o.kind === "team" && openSpotCount(o) > 0);
  return recruiting.find((o) => o.verified) ?? recruiting[0];
}
