/**
 * Refusals, not failures, for the manager-only tryout reads (getTeamRosterOverview and the others in
 * tryouts.functions.ts). The team pages show their own "Only owners, managers and coaches…" text for a refusal; any
 * other error is a failed read, shown as an error with Try again. Pure, so it is shared by those pages.
 */
import { isAuthRefusal, messageOf } from "@/lib/error-report";

/** What the manager-only tryout reads throw for an account that is not the team's owner, manager or coach. */
export const NOT_A_TEAM_MANAGER = "Only owners, managers and coaches can view this.";

/** requireSupabaseAuth's "Unauthorized: …" (not signed in, or a bad token), or the manager check's no. */
export function isTeamManagerRefusal(error: unknown): boolean {
  return isAuthRefusal(error) || messageOf(error)?.trim() === NOT_A_TEAM_MANAGER;
}
