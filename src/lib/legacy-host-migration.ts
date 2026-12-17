import { listUnclaimedHostedGames, claimHostedGame } from "@/lib/hosted-games-store";
import { getGamePaymentSettings, saveGamePaymentSettingsIfUnchanged } from "@/lib/payments";
const RUN_KEY = "openrun.legacyHostMigration.v1";
/** Runs a device starts on its own before it stops trying (the admin page's force still runs). */
export const LEGACY_HOST_MIGRATION_MAX_ATTEMPTS = 5;
let inFlight: Promise<MigrationResult> | null = null;
/** Users this page load has already started its own run for: one that failed is retried on a later load. */
const startedThisLoad = new Set<string>();

export type PlanAction = "claim-new-settings" | "claim-matching-settings" | "skip-other-host";

export interface PlanEntry {
  gameId: string;
  title: string;
  action: PlanAction;
  currentHostUserId: string | null;
  newHostUserId: string | null;
  currentSettingsHostId: string | null;
  newSettingsHostId: string | null;
}

export interface MigrationResult {
  claimed: number;
  scanned: number;
  plan: PlanEntry[];
  /**
   * Games whose settings could not be read or written: not in `plan`, not claimed. A later automatic run tries
   * them again while the done flag is unset and attempts remain.
   */
  failed: { gameId: string; title: string }[];
  dryRun: boolean;
}

/**
 * Per signed-in user, until every game is handled (at most
 * LEGACY_HOST_MIGRATION_MAX_ATTEMPTS runs the device starts on its own): for every
 * locally-hosted game with no hostUserId and no DB game_payment_settings row, stamp
 * local hostUserId AND create the settings row with host_id = userId. After a run
 * that handles every game, each game this user hosts on this device carries their id.
 *
 * If a settings row already exists with a different host_id, the local game is
 * left unstamped so we never steal ownership from the original DB host.
 *
 * The done flag is stored only when every game was handled (claimed, or skipped as
 * another host's): a read or write that failed leaves it unset, so a later page
 * load runs again. Each run the device starts on its own is counted beside the
 * flag first, and after LEGACY_HOST_MIGRATION_MAX_ATTEMPTS the device stops
 * trying; a page load starts at most one per user. `force` ignores the flag and the
 * count and leaves the count as it was: a force run that handles every game stores the
 * flag, and one that fails part way does not clear a flag already stored.
 *
 * Pass `{ dryRun: true }` to return a per-game plan WITHOUT writing anything.
 */
export async function runLegacyHostMigration(
  userId: string,
  opts: { force?: boolean; dryRun?: boolean } = {},
): Promise<MigrationResult> {
  const empty: MigrationResult = {
    claimed: 0,
    scanned: 0,
    plan: [],
    failed: [],
    dryRun: !!opts.dryRun,
  };
  if (!userId || typeof window === "undefined") return empty;
  const key = `${RUN_KEY}:${userId}`;
  if (!opts.dryRun && !opts.force) {
    if (inFlight) {
      await inFlight;
      return empty;
    }
    if (startedThisLoad.has(userId) || !takeAttempt(key)) return empty;
    startedThisLoad.add(userId);
  }

  const run = (async (): Promise<MigrationResult> => {
    let claimed = 0;
    let scanned = 0;
    const plan: PlanEntry[] = [];
    const failed: MigrationResult["failed"] = [];
    const unclaimed = listUnclaimedHostedGames();
    for (const game of unclaimed) {
      scanned++;
      const planned = plan.length;
      try {
        const existing = await getGamePaymentSettings(game.id);
        const currentHostUserId = (game as any).hostUserId ?? null;
        if (existing) {
          if (existing.host_id === userId) {
            plan.push({
              gameId: game.id,
              title: game.title ?? game.id,
              action: "claim-matching-settings",
              currentHostUserId,
              newHostUserId: userId,
              currentSettingsHostId: existing.host_id,
              newSettingsHostId: existing.host_id,
            });
            if (!opts.dryRun) {
              claimHostedGame(game.id, userId);
              claimed++;
            } else {
              claimed++;
            }
          } else {
            plan.push({
              gameId: game.id,
              title: game.title ?? game.id,
              action: "skip-other-host",
              currentHostUserId,
              newHostUserId: currentHostUserId,
              currentSettingsHostId: existing.host_id,
              newSettingsHostId: existing.host_id,
            });
          }
          continue;
        }
        const entry: PlanEntry = {
          gameId: game.id,
          title: game.title ?? game.id,
          action: "claim-new-settings",
          currentHostUserId,
          newHostUserId: userId,
          currentSettingsHostId: null,
          newSettingsHostId: userId,
        };
        plan.push(entry);
        if (!opts.dryRun) {
          // Only creates the row: one made since the read above (another tab, another device) is never written over.
          const result = await saveGamePaymentSettingsIfUnchanged(
            {
              game_id: game.id,
              entry_fee: Number(game.price ?? 0),
              accepted_method_ids: [],
              requires_approval: false,
            },
            null,
          );
          if (result.kind === "changed") {
            // Claimed only if the row now there is this user's, as for a row found by the read.
            const now = await getGamePaymentSettings(game.id);
            entry.currentSettingsHostId = now?.host_id ?? null;
            entry.newSettingsHostId = now?.host_id ?? null;
            if (now?.host_id !== userId) {
              entry.action = "skip-other-host";
              entry.newHostUserId = currentHostUserId;
              continue;
            }
            entry.action = "claim-matching-settings";
          }
          claimHostedGame(game.id, userId);
          claimed++;
        } else {
          claimed++;
        }
      } catch {
        // Not handled: out of the plan, listed as failed, and the done flag stays unset, so a later
        // page load tries again (an automatic run at most LEGACY_HOST_MIGRATION_MAX_ATTEMPTS times).
        plan.length = planned;
        failed.push({ gameId: game.id, title: game.title ?? game.id });
      }
    }
    if (!opts.dryRun && failed.length === 0) {
      try {
        window.localStorage.setItem(key, "1");
      } catch {
        // Storage refused: a run the device started was counted first, so it still stops at the limit.
      }
    }
    return { claimed, scanned, plan, failed, dryRun: !!opts.dryRun };
  })();

  if (!opts.dryRun) {
    // Cleared once this run settles, and only if it is still the one in flight. A run with no game
    // to check finishes before it is assigned here, so clearing inside it would leave it set for the
    // rest of the page load, and every later automatic call would wait on it and do nothing.
    inFlight = run;
    const clear = () => {
      if (inFlight === run) inFlight = null;
    };
    void run.then(clear, clear);
  }
  return run;
}

/**
 * Counts a run the device starts on its own. False, so no run, when the device is
 * done, has used its attempts, or cannot keep the count (an uncounted run could repeat every session).
 */
function takeAttempt(doneKey: string): boolean {
  const attemptsKey = `${doneKey}:attempts`;
  try {
    if (window.localStorage.getItem(doneKey) === "1") return false;
    const used = Number(window.localStorage.getItem(attemptsKey)) || 0;
    if (used >= LEGACY_HOST_MIGRATION_MAX_ATTEMPTS) return false;
    window.localStorage.setItem(attemptsKey, String(used + 1));
    return true;
  } catch {
    return false;
  }
}
