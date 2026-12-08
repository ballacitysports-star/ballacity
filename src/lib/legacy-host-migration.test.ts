// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * runLegacyHostMigration claims a game this browser hosted before host ids were stored, by creating its settings row
 * for the signed-in user. It read the row first and then upserted, so a row made in between (another tab, another
 * device) was written over: approval switched off and fee reset. The row is now only created
 * (saveGamePaymentSettingsIfUnchanged with null), and one found there is claimed only when it is this user's.
 */
const env = vi.hoisted(() => ({
  games: [] as { id: string; title?: string; price?: number }[],
  claimed: [] as [string, string][],
  reads: [] as unknown[],
  write: vi.fn(async (_input: unknown, _readFrom: unknown): Promise<unknown> => undefined),
}));

vi.mock("@/lib/hosted-games-store", () => ({
  listUnclaimedHostedGames: () => env.games,
  claimHostedGame: (gameId: string, userId: string) => env.claimed.push([gameId, userId]),
}));
vi.mock("@/lib/payments", () => ({
  getGamePaymentSettings: async () => env.reads.shift() ?? null,
  saveGamePaymentSettingsIfUnchanged: env.write,
}));

const { runLegacyHostMigration } = await import("@/lib/legacy-host-migration");

beforeEach(() => {
  window.localStorage.clear();
  env.games = [{ id: "g1", title: "Old run", price: 5 }];
  env.claimed = [];
  env.reads = [];
  env.write.mockReset();
  env.write.mockResolvedValue({ kind: "written", row: { host_id: "u1" } });
});

describe("runLegacyHostMigration", () => {
  it("creates the settings row (never writes over one) and claims the game when the game has none", async () => {
    const result = await runLegacyHostMigration("u1", { force: true });
    expect(env.write).toHaveBeenCalledTimes(1);
    expect(env.write.mock.calls[0]![0]).toMatchObject({ game_id: "g1", entry_fee: 5 });
    expect(env.write.mock.calls[0]![1]).toBeNull();
    expect(env.claimed).toEqual([["g1", "u1"]]);
    expect(result).toMatchObject({ claimed: 1, scanned: 1 });
    expect(result.plan[0]).toMatchObject({ action: "claim-new-settings", newSettingsHostId: "u1" });
  });

  it("claims the game when a row made since the read is this user's", async () => {
    env.write.mockResolvedValueOnce({ kind: "changed" });
    env.reads = [null, { host_id: "u1" }];
    const result = await runLegacyHostMigration("u1", { force: true });
    expect(env.claimed).toEqual([["g1", "u1"]]);
    expect(result.claimed).toBe(1);
    expect(result.plan[0]).toMatchObject({
      action: "claim-matching-settings",
      currentSettingsHostId: "u1",
      newSettingsHostId: "u1",
    });
  });

  it("leaves the game alone when a row made since the read is another host's", async () => {
    env.write.mockResolvedValueOnce({ kind: "changed" });
    env.reads = [null, { host_id: "someone-else" }];
    const result = await runLegacyHostMigration("u1", { force: true });
    expect(env.claimed).toEqual([]);
    expect(result.claimed).toBe(0);
    expect(result.plan[0]).toMatchObject({
      action: "skip-other-host",
      currentSettingsHostId: "someone-else",
      newSettingsHostId: "someone-else",
      newHostUserId: null,
    });
  });

  it("writes nothing on a dry run", async () => {
    const result = await runLegacyHostMigration("u1", { dryRun: true });
    expect(env.write).not.toHaveBeenCalled();
    expect(env.claimed).toEqual([]);
    expect(result.plan[0]).toMatchObject({ action: "claim-new-settings" });
  });
});
