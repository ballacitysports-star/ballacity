import { listUnclaimedHostedGames, claimHostedGame } from "@/lib/hosted-games-store";
import { getGamePaymentSettings, saveGamePaymentSettingsIfUnchanged } from "@/lib/payments";
const RUN_KEY = "openrun.legacyHostMigration.v1";
let inFlight: Promise<MigrationResult> | null = null;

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
  /** Games whose settings could not be read or written: not in `plan`, not claimed, tried again next session. */
  failed: { gameId: string; title: string }[];
  dryRun: boolean;
}

/**
 * One-shot per signed-in user: for every locally-hosted game with no hostUserId
 * and no DB game_payment_settings row, stamp local hostUserId AND create the
 * settings row with host_id = userId. After this runs, the legacyLocalHost
 * fallback can never grant host controls.
 *
 * If a settings row already exists with a different host_id, the local game is
 * left unstamped so we never steal ownership from the original DB host.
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
  if (!opts.dryRun && !opts.force && window.localStorage.getItem(key) === "1") return empty;
  if (inFlight && !opts.force && !opts.dryRun) {
    await inFlight;
    return empty;
  }

  const run = (async (): Promise<MigrationResult> => {
    let claimed = 0;
    let scanned = 0;
    const plan: PlanEntry[] = [];
    const failed: MigrationResult["failed"] = [];
    try {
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
          // Not checked: out of the plan, listed as failed, and tried again next session.
          plan.length = planned;
          failed.push({ gameId: game.id, title: game.title ?? game.id });
        }
      }
      // Done only when every game was checked; otherwise the next session runs it again.
      if (!opts.dryRun && failed.length === 0) window.localStorage.setItem(key, "1");
      return { claimed, scanned, plan, failed, dryRun: !!opts.dryRun };
    } finally {
      if (!opts.dryRun) inFlight = null;
    }
  })();

  if (!opts.dryRun) inFlight = run;
  return run;
}
