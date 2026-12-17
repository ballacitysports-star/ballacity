// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * runLegacyHostMigration claims a game this browser hosted before host ids were stored, by creating its settings row
 * for the signed-in user. It read the row first and then upserted, so a row made in between (another tab, another
 * device) was written over: approval switched off and fee reset. The row is now only created
 * (saveGamePaymentSettingsIfUnchanged with null), and one found there is claimed only when it is this user's.
 *
 * A game whose settings could not be read or written used to drop out silently, and the run was marked done anyway,
 * so the automatic run never tried it again. It is now listed in `failed` (not in the plan, not claimed), and the run
 * is marked done only when every game was checked.
 *
 * A failed run is retried on a later page load, not on a later call in the same one: a page load starts at most one
 * automatic run per user, and the runs a device starts on its own are counted beside the done flag, up to a limit.
 * The admin page's force ignores both.
 */
const env = vi.hoisted(() => ({
  games: [] as { id: string; title?: string; price?: number }[],
  claimed: [] as [string, string][],
  /** What each settings read returns, in order: a row, null, or an Error to throw. */
  reads: [] as unknown[],
  readIds: [] as string[],
  write: vi.fn(async (_input: unknown, _readFrom: unknown): Promise<unknown> => undefined),
}));

vi.mock("@/lib/hosted-games-store", () => ({
  // A claimed game is stamped with its host, so the store no longer lists it.
  listUnclaimedHostedGames: () =>
    env.games.filter((g) => !env.claimed.some(([gameId]) => gameId === g.id)),
  claimHostedGame: (gameId: string, userId: string) => env.claimed.push([gameId, userId]),
}));
vi.mock("@/lib/payments", () => ({
  getGamePaymentSettings: async (gameId: string) => {
    env.readIds.push(gameId);
    const next = env.reads.shift();
    if (next instanceof Error) throw next;
    return next ?? null;
  },
  saveGamePaymentSettingsIfUnchanged: env.write,
}));

const { runLegacyHostMigration, LEGACY_HOST_MIGRATION_MAX_ATTEMPTS } =
  await import("@/lib/legacy-host-migration");

const DONE = "openrun.legacyHostMigration.v1:u1";
const ATTEMPTS = "openrun.legacyHostMigration.v1:u1:attempts";

/** A new page load: the module afresh, as each session starts it. The device's storage carries over. */
async function newSession() {
  vi.resetModules();
  return (await import("@/lib/legacy-host-migration")).runLegacyHostMigration;
}

beforeEach(() => {
  window.localStorage.clear();
  env.games = [{ id: "g1", title: "Old run", price: 5 }];
  env.claimed = [];
  env.reads = [];
  env.readIds = [];
  env.write.mockReset();
  env.write.mockResolvedValue({ kind: "written", row: { host_id: "u1" } });
});

afterEach(() => {
  vi.restoreAllMocks();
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
    expect(window.localStorage.getItem(DONE)).toBeNull();
  });

  it("lists a game whose settings row could not be written, not as a claim", async () => {
    env.games = [{ id: "g1", title: "Old run", price: 5 }];
    env.write.mockRejectedValueOnce(new Error("Failed to fetch"));
    const result = await runLegacyHostMigration("u1", { force: true });
    expect(result.failed).toEqual([{ gameId: "g1", title: "Old run" }]);
    expect(result.plan).toEqual([]);
    expect(result.claimed).toBe(0);
    expect(env.claimed).toEqual([]);
    expect(window.localStorage.getItem(DONE)).toBeNull();
  });

  it("runs again on the next page load while a game failed, and is done once every game is checked", async () => {
    env.games = [
      { id: "g1", title: "Old run", price: 5 },
      { id: "g2", title: "Their run", price: 3 },
    ];
    env.reads = [new Error("Failed to fetch"), { host_id: "someone-else" }];
    const first = await (await newSession())("u1");
    expect(first.failed).toEqual([{ gameId: "g1", title: "Old run" }]);
    expect(window.localStorage.getItem(DONE)).toBeNull();

    env.reads = [null, { host_id: "someone-else" }];
    const second = await (await newSession())("u1");
    expect(second).toMatchObject({ claimed: 1, scanned: 2, failed: [] });
    expect(window.localStorage.getItem(DONE)).toBe("1");

    // Done: g2 is still unclaimed, but a later automatic run reads nothing and counts nothing.
    env.write.mockClear();
    env.readIds = [];
    const third = await (await newSession())("u1");
    expect(third).toMatchObject({ claimed: 0, scanned: 0, failed: [] });
    expect(env.write).not.toHaveBeenCalled();
    expect(env.readIds).toEqual([]);
    expect(window.localStorage.getItem(ATTEMPTS)).toBe("2");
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
    expect(window.localStorage.getItem(DONE)).toBeNull();
  });

  it("marks the run done, with nothing failed, when every game was checked", async () => {
    env.reads = [null, { host_id: "u1" }, { host_id: "someone-else" }];
    const result = await runLegacyHostMigration("u1", { force: true });
    expect(result).toMatchObject({ claimed: 2, scanned: 3, failed: [] });
    expect(window.localStorage.getItem(DONE)).toBe("1");
  });
});

describe("runLegacyHostMigration, run on its own each session", () => {
  it("stores the done flag once every game is handled, claimed or skipped as another host's, and stops", async () => {
    env.games = [
      { id: "g1", title: "Old run", price: 5 },
      { id: "g2", title: "Their run", price: 3 },
    ];
    env.reads = [null, { host_id: "someone-else" }];
    const result = await (await newSession())("u1");
    expect(env.claimed).toEqual([["g1", "u1"]]);
    expect(result.plan.map((p) => p.action)).toEqual(["claim-new-settings", "skip-other-host"]);
    expect(window.localStorage.getItem(DONE)).toBe("1");

    // g2 is still unclaimed, but a done device does not look at it again.
    env.readIds = [];
    await (
      await newSession()
    )("u1");
    expect(env.readIds).toEqual([]);
    expect(env.write).toHaveBeenCalledTimes(1);
  });

  it("leaves a device the old code already marked done as it was: no run and no count", async () => {
    window.localStorage.setItem(DONE, "1");
    for (let i = 0; i < 6; i++) {
      await (
        await newSession()
      )("u1");
    }
    expect(env.readIds).toEqual([]);
    expect(env.write).not.toHaveBeenCalled();
    expect(env.claimed).toEqual([]);
    expect(window.localStorage.getItem(ATTEMPTS)).toBeNull();
    expect(window.localStorage.getItem(DONE)).toBe("1");
    expect(window.localStorage.length).toBe(1);
  });

  it("stores the done flag when the read finds this user's row and the game is claimed", async () => {
    env.reads = [{ host_id: "u1" }];
    const result = await (await newSession())("u1");
    expect(env.write).not.toHaveBeenCalled();
    expect(env.claimed).toEqual([["g1", "u1"]]);
    expect(result.plan[0]).toMatchObject({ action: "claim-matching-settings" });
    expect(window.localStorage.getItem(DONE)).toBe("1");
  });

  it("stores the done flag when a row made since the read is this user's and the game is claimed", async () => {
    env.write.mockResolvedValueOnce({ kind: "changed" });
    env.reads = [null, { host_id: "u1" }];
    const result = await (await newSession())("u1");
    expect(env.claimed).toEqual([["g1", "u1"]]);
    expect(result.plan[0]).toMatchObject({ action: "claim-matching-settings" });
    expect(window.localStorage.getItem(DONE)).toBe("1");
  });

  it("counts a game skipped because a row made since the read is another host's (or unreadable) as handled", async () => {
    env.games = [
      { id: "g1", title: "Old run", price: 5 },
      { id: "g2", title: "Hidden run", price: 3 },
    ];
    env.write.mockResolvedValue({ kind: "changed" });
    env.reads = [null, { host_id: "someone-else" }, null, null];
    const result = await (await newSession())("u1");
    expect(env.claimed).toEqual([]);
    expect(result.plan.map((p) => p.action)).toEqual(["skip-other-host", "skip-other-host"]);
    expect(window.localStorage.getItem(DONE)).toBe("1");
  });

  it("a failed read stores no done flag and counts the attempt; the next session tries again", async () => {
    env.reads = [new Error("offline")];
    const first = await (await newSession())("u1");
    expect(first).toMatchObject({ claimed: 0, scanned: 1 });
    expect(env.write).not.toHaveBeenCalled();
    expect(window.localStorage.getItem(DONE)).toBeNull();
    expect(window.localStorage.getItem(ATTEMPTS)).toBe("1");

    await (
      await newSession()
    )("u1");
    expect(env.claimed).toEqual([["g1", "u1"]]);
    expect(window.localStorage.getItem(DONE)).toBe("1");
    expect(window.localStorage.getItem(ATTEMPTS)).toBe("2");
  });

  it("a failed read after a row was made since the first read stores no done flag; the next session claims", async () => {
    env.write.mockResolvedValueOnce({ kind: "changed" });
    env.reads = [null, new Error("offline")];
    const first = await (await newSession())("u1");
    expect(first.claimed).toBe(0);
    expect(env.claimed).toEqual([]);
    expect(window.localStorage.getItem(DONE)).toBeNull();
    expect(window.localStorage.getItem(ATTEMPTS)).toBe("1");

    await (
      await newSession()
    )("u1");
    expect(env.claimed).toEqual([["g1", "u1"]]);
    expect(window.localStorage.getItem(DONE)).toBe("1");
    expect(window.localStorage.getItem(ATTEMPTS)).toBe("2");
  });

  it("a failed game does not stop the run: the games after it are still claimed that session", async () => {
    env.games = [
      { id: "g1", title: "Old run", price: 5 },
      { id: "g2", title: "Other run", price: 3 },
    ];
    env.reads = [new Error("offline"), null];
    const first = await (await newSession())("u1");
    expect(env.readIds).toEqual(["g1", "g2"]);
    expect(env.claimed).toEqual([["g2", "u1"]]);
    expect(first).toMatchObject({ claimed: 1, scanned: 2 });
    expect(window.localStorage.getItem(DONE)).toBeNull();

    await (
      await newSession()
    )("u1");
    expect(env.claimed).toEqual([
      ["g2", "u1"],
      ["g1", "u1"],
    ]);
    expect(window.localStorage.getItem(DONE)).toBe("1");
  });

  it("a failed claim of one game stores no done flag; the next session claims what is left", async () => {
    env.games = [
      { id: "g1", title: "Old run", price: 5 },
      { id: "g2", title: "Other run", price: 3 },
    ];
    env.write
      .mockResolvedValueOnce({ kind: "written", row: { host_id: "u1" } })
      .mockRejectedValueOnce(new Error("network"));
    await (
      await newSession()
    )("u1");
    expect(env.claimed).toEqual([["g1", "u1"]]);
    expect(window.localStorage.getItem(DONE)).toBeNull();

    await (
      await newSession()
    )("u1");
    expect(env.write.mock.calls.map((c) => (c[0] as { game_id: string }).game_id)).toEqual([
      "g1",
      "g2",
      "g2",
    ]);
    expect(env.claimed).toEqual([
      ["g1", "u1"],
      ["g2", "u1"],
    ]);
    expect(window.localStorage.getItem(DONE)).toBe("1");
  });

  it("starts one run per session: after a failure, a later sign-in event waits for the next session", async () => {
    const run = await newSession();
    env.reads = [new Error("offline")];
    await run("u1");
    await run("u1");
    expect(env.readIds).toEqual(["g1"]);
    expect(window.localStorage.getItem(ATTEMPTS)).toBe("1");

    // Another account signing in on the same page load still gets its own run.
    await run("u2");
    expect(env.readIds).toEqual(["g1", "g1"]);
    expect(window.localStorage.getItem("openrun.legacyHostMigration.v1:u2:attempts")).toBe("1");
    expect(window.localStorage.getItem(ATTEMPTS)).toBe("1");
  });

  it("an automatic call while the admin's force run is in flight waits for it, and neither counts nor runs", async () => {
    const run = await newSession();
    let release!: (row: unknown) => void;
    env.reads = [
      new Promise((resolve) => {
        release = resolve;
      }),
    ];
    const forced = run("u1", { force: true });
    const automatic = run("u1");
    let automaticSettled = false;
    void automatic.then(() => {
      automaticSettled = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(automaticSettled).toBe(false);
    expect(env.readIds).toEqual(["g1"]);
    expect(window.localStorage.getItem(ATTEMPTS)).toBeNull();

    release(null);
    await forced;
    expect(await automatic).toMatchObject({ claimed: 0, scanned: 0 });
    expect(env.readIds).toEqual(["g1"]);
    expect(env.write).toHaveBeenCalledTimes(1);
    expect(env.claimed).toEqual([["g1", "u1"]]);
    expect(window.localStorage.getItem(ATTEMPTS)).toBeNull();
  });

  it("an automatic call waiting on a force run that fails part way neither counts nor runs again", async () => {
    const run = await newSession();
    let fail!: (err: Error) => void;
    env.reads = [
      new Promise((_resolve, reject) => {
        fail = reject;
      }),
    ];
    const forced = run("u1", { force: true });
    const automatic = run("u1");
    expect(env.readIds).toEqual(["g1"]);

    fail(new Error("offline"));
    expect(await forced).toMatchObject({ claimed: 0, scanned: 1 });
    expect(await automatic).toMatchObject({ claimed: 0, scanned: 0 });
    expect(env.readIds).toEqual(["g1"]);
    expect(env.write).not.toHaveBeenCalled();
    expect(env.claimed).toEqual([]);
    expect(window.localStorage.getItem(ATTEMPTS)).toBeNull();
    expect(window.localStorage.getItem(DONE)).toBeNull();
  });

  it("a run that ends while the admin's force run is still in flight leaves that run in flight", async () => {
    const run = await newSession();
    const pending: ((row: unknown) => void)[] = [];
    env.reads = [0, 1].map(() => new Promise((resolve) => pending.push(resolve)));
    const automatic = run("u1");
    const forced = run("u1", { force: true });
    pending[0]!(null);
    expect(await automatic).toMatchObject({ claimed: 1, scanned: 1 });

    // The force run is still reading: another account's automatic call waits for it, and then does nothing.
    const other = run("u2");
    let otherSettled = false;
    void other.then(() => {
      otherSettled = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(otherSettled).toBe(false);
    pending[1]!({ host_id: "u1" });
    await forced;
    expect(await other).toMatchObject({ claimed: 0, scanned: 0 });
    expect(env.readIds).toEqual(["g1", "g1"]);
    expect(window.localStorage.getItem("openrun.legacyHostMigration.v1:u2:attempts")).toBeNull();
  });

  it("a run with no game to check does not hold up another account's run on the same page load", async () => {
    const run = await newSession();
    env.games = [];
    expect(await run("u1")).toMatchObject({ claimed: 0, scanned: 0, failed: [] });
    expect(await run("u1", { force: true })).toMatchObject({ scanned: 0 });

    env.games = [{ id: "g1", title: "Old run", price: 5 }];
    expect(await run("u2")).toMatchObject({ claimed: 1, scanned: 1, failed: [] });
    expect(env.readIds).toEqual(["g1"]);
    expect(env.claimed).toEqual([["g1", "u2"]]);
  });

  it("an automatic call made while the admin's preview is in flight runs: a dry run writes nothing", async () => {
    const run = await newSession();
    let release!: (row: unknown) => void;
    env.reads = [
      new Promise((resolve) => {
        release = resolve;
      }),
      null,
    ];
    const preview = run("u1", { force: true, dryRun: true });
    expect(await run("u1")).toMatchObject({ claimed: 1, scanned: 1, failed: [] });
    expect(env.claimed).toEqual([["g1", "u1"]]);
    expect(window.localStorage.getItem(ATTEMPTS)).toBe("1");

    release(null);
    expect(await preview).toMatchObject({ dryRun: true, scanned: 1 });
    expect(env.write).toHaveBeenCalledTimes(1);
  });

  it("after the admin's force run fails on this page load, the automatic run still starts and counts", async () => {
    const run = await newSession();
    env.reads = [new Error("offline")];
    expect(await run("u1", { force: true })).toMatchObject({
      claimed: 0,
      failed: [{ gameId: "g1" }],
    });
    expect(window.localStorage.getItem(ATTEMPTS)).toBeNull();

    expect(await run("u1")).toMatchObject({ claimed: 1, scanned: 1, failed: [] });
    expect(window.localStorage.getItem(ATTEMPTS)).toBe("1");
    expect(window.localStorage.getItem(DONE)).toBe("1");
  });

  it("a force run that fails part way leaves a done flag already stored as it was", async () => {
    window.localStorage.setItem(DONE, "1");
    env.reads = [new Error("offline")];
    const result = await (await newSession())("u1", { force: true });
    expect(result.failed).toEqual([{ gameId: "g1", title: "Old run" }]);
    expect(window.localStorage.getItem(DONE)).toBe("1");
    expect(window.localStorage.getItem(ATTEMPTS)).toBeNull();
  });

  it("stops trying on its own after 5 attempts", async () => {
    expect(LEGACY_HOST_MIGRATION_MAX_ATTEMPTS).toBe(5);
    for (let i = 0; i < 5; i++) {
      env.reads = [new Error("offline")];
      await (
        await newSession()
      )("u1");
    }
    expect(env.readIds).toHaveLength(5);
    expect(window.localStorage.getItem(ATTEMPTS)).toBe("5");

    const result = await (await newSession())("u1");
    expect(result).toMatchObject({ claimed: 0, scanned: 0 });
    expect(env.readIds).toHaveLength(5);
    expect(window.localStorage.getItem(ATTEMPTS)).toBe("5");
    expect(window.localStorage.getItem(DONE)).toBeNull();
  });

  it("counts from 0 when the stored count is not a number, so the limit still holds", async () => {
    window.localStorage.setItem(ATTEMPTS, "abc");
    for (let i = 0; i < 6; i++) {
      env.reads = [new Error("offline")];
      await (
        await newSession()
      )("u1");
    }
    expect(env.readIds).toHaveLength(5);
    expect(window.localStorage.getItem(ATTEMPTS)).toBe("5");
    expect(window.localStorage.getItem(DONE)).toBeNull();
  });

  it("force runs past the done flag, and stores it again only when every game is handled", async () => {
    window.localStorage.setItem(DONE, "1");
    const run = await newSession();
    await run("u1", { force: true });
    expect(env.claimed).toEqual([["g1", "u1"]]);
    expect(window.localStorage.getItem(ATTEMPTS)).toBeNull();

    window.localStorage.clear();
    env.games = [{ id: "g3", title: "Another", price: 1 }];
    env.reads = [new Error("offline")];
    await run("u1", { force: true });
    expect(window.localStorage.getItem(DONE)).toBeNull();
  });

  it("force runs past a used-up attempt count and this session's run, and leaves the count alone", async () => {
    window.localStorage.setItem(ATTEMPTS, String(LEGACY_HOST_MIGRATION_MAX_ATTEMPTS));
    const run = await newSession();
    await run("u1");
    expect(env.readIds).toEqual([]);

    await run("u1", { force: true });
    expect(env.claimed).toEqual([["g1", "u1"]]);
    expect(window.localStorage.getItem(ATTEMPTS)).toBe(String(LEGACY_HOST_MIGRATION_MAX_ATTEMPTS));
    expect(window.localStorage.getItem(DONE)).toBe("1");

    // A run this session already started does not hold force back either.
    window.localStorage.clear();
    const fresh = await newSession();
    env.games = [{ id: "g4", title: "Later", price: 2 }];
    env.reads = [new Error("offline")];
    await fresh("u1");
    await fresh("u1", { force: true });
    expect(env.claimed).toEqual([
      ["g1", "u1"],
      ["g4", "u1"],
    ]);
  });

  it("a dry run writes nothing to storage, plans past the done flag, and leaves the session's run", async () => {
    const run = await newSession();
    env.reads = [new Error("offline")];
    await run("u1", { dryRun: true });
    await run("u1", { dryRun: true });
    expect(window.localStorage.length).toBe(0);

    // The admin page's preview passes force with dryRun: a plan in which every game is handled still writes nothing.
    const preview = await run("u1", { force: true, dryRun: true });
    expect(preview).toMatchObject({ claimed: 1, scanned: 1, dryRun: true });
    expect(window.localStorage.length).toBe(0);
    expect(env.write).not.toHaveBeenCalled();
    expect(env.claimed).toEqual([]);

    await run("u1");
    expect(env.claimed).toEqual([["g1", "u1"]]);
    expect(window.localStorage.getItem(DONE)).toBe("1");

    env.claimed = [];
    env.write.mockClear();
    const plan = await run("u1", { dryRun: true });
    expect(plan.plan[0]).toMatchObject({ action: "claim-new-settings" });
    expect(env.write).not.toHaveBeenCalled();
    expect(window.localStorage.getItem(DONE)).toBe("1");
    expect(window.localStorage.getItem(ATTEMPTS)).toBe("1");
    expect(window.localStorage.length).toBe(2);
  });

  it("does not run on its own when storage refuses the count, and does not throw", async () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("QuotaExceededError");
    });
    const result = await (await newSession())("u1");
    expect(result).toMatchObject({ claimed: 0, scanned: 0 });
    expect(env.readIds).toEqual([]);
    expect(env.write).not.toHaveBeenCalled();
  });

  it("a done flag storage refuses does not throw; the counted run still holds the device to the limit", async () => {
    const setItem = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (
      this: Storage,
      key: string,
      value: string,
    ) {
      if (key === DONE) throw new Error("QuotaExceededError");
      setItem.call(this, key, value);
    });
    const result = await (await newSession())("u1");
    expect(result).toMatchObject({ claimed: 1, scanned: 1 });
    expect(window.localStorage.getItem(DONE)).toBeNull();
    expect(window.localStorage.getItem(ATTEMPTS)).toBe("1");
  });
});
