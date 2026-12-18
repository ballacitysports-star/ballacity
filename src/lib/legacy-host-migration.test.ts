// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * runLegacyHostMigration claims a game this browser hosted before host ids were stored, by creating its settings row
 * for the signed-in user. It read the row first and then upserted, so a row made in between (another tab, another
 * device) was written over: approval switched off and fee reset. The row is now only created
 * (saveGamePaymentSettingsIfUnchanged with null), and one found there is claimed only when it is this user's.
 *
 * A game whose settings could not be read or written used to drop out silently, and the run was marked done anyway,
 * so the automatic run never tried it again. It is now listed in `failed` (not in the plan, not claimed), and the run
 * is marked done only when every game was checked.
 */
const env = vi.hoisted(() => ({
  games: [] as { id: string; title?: string; price?: number }[],
  claimed: [] as [string, string][],
  /** Each settings read's answer in turn; an Error is thrown, as getGamePaymentSettings throws a failed read. */
  reads: [] as unknown[],
  write: vi.fn(async (_input: unknown, _readFrom: unknown): Promise<unknown> => undefined),
}));

const RUN_KEY = "openrun.legacyHostMigration.v1:u1";

vi.mock("@/lib/hosted-games-store", () => ({
  listUnclaimedHostedGames: () => env.games,
  claimHostedGame: (gameId: string, userId: string) => env.claimed.push([gameId, userId]),
}));
vi.mock("@/lib/payments", () => ({
  getGamePaymentSettings: async () => {
    const next = env.reads.shift() ?? null;
    if (next instanceof Error) throw next;
    return next;
  },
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

describe("runLegacyHostMigration: a game that could not be checked", () => {
  beforeEach(() => {
    env.games = [
      { id: "g1", title: "Old run", price: 5 },
      { id: "g2", title: "Pickup", price: 0 },
      { id: "g3" },
    ];
  });

  it("lists it as failed, leaves it out of the plan and the claims, and does not mark the run done", async () => {
    env.reads = [null, new Error("Failed to fetch"), new Error("Failed to fetch")];
    const result = await runLegacyHostMigration("u1", { force: true });
    expect(result).toMatchObject({ claimed: 1, scanned: 3 });
    expect(result.failed).toEqual([
      { gameId: "g2", title: "Pickup" },
      { gameId: "g3", title: "g3" },
    ]);
    expect(result.plan.map((p) => p.gameId)).toEqual(["g1"]);
    expect(env.claimed).toEqual([["g1", "u1"]]);
    // The automatic run tries again next session.
    expect(window.localStorage.getItem(RUN_KEY)).toBeNull();
  });

  it("lists a game whose settings row could not be written, not as a claim", async () => {
    env.games = [{ id: "g1", title: "Old run", price: 5 }];
    env.write.mockRejectedValueOnce(new Error("Failed to fetch"));
    const result = await runLegacyHostMigration("u1", { force: true });
    expect(result.failed).toEqual([{ gameId: "g1", title: "Old run" }]);
    expect(result.plan).toEqual([]);
    expect(result.claimed).toBe(0);
    expect(env.claimed).toEqual([]);
    expect(window.localStorage.getItem(RUN_KEY)).toBeNull();
  });

  it("runs again automatically while a game failed, and is done once every game is checked", async () => {
    env.games = [{ id: "g1", title: "Old run", price: 5 }];
    env.reads = [new Error("Failed to fetch")];
    const first = await runLegacyHostMigration("u1");
    expect(first.failed).toHaveLength(1);
    expect(window.localStorage.getItem(RUN_KEY)).toBeNull();

    const second = await runLegacyHostMigration("u1");
    expect(second).toMatchObject({ claimed: 1, scanned: 1, failed: [] });
    expect(window.localStorage.getItem(RUN_KEY)).toBe("1");

    // Done: a later automatic run reads nothing.
    env.write.mockClear();
    const third = await runLegacyHostMigration("u1");
    expect(third).toMatchObject({ claimed: 0, scanned: 0, failed: [] });
    expect(env.write).not.toHaveBeenCalled();
  });

  it("lists failures in a dry run, writing nothing and marking nothing", async () => {
    env.reads = [null, new Error("Failed to fetch"), { host_id: "someone-else" }];
    const result = await runLegacyHostMigration("u1", { dryRun: true });
    expect(result.failed).toEqual([{ gameId: "g2", title: "Pickup" }]);
    expect(result.plan.map((p) => [p.gameId, p.action])).toEqual([
      ["g1", "claim-new-settings"],
      ["g3", "skip-other-host"],
    ]);
    expect(env.write).not.toHaveBeenCalled();
    expect(window.localStorage.getItem(RUN_KEY)).toBeNull();
  });

  it("marks the run done, with nothing failed, when every game was checked", async () => {
    env.reads = [null, { host_id: "u1" }, { host_id: "someone-else" }];
    const result = await runLegacyHostMigration("u1", { force: true });
    expect(result).toMatchObject({ claimed: 2, scanned: 3, failed: [] });
    expect(window.localStorage.getItem(RUN_KEY)).toBe("1");
  });
});
