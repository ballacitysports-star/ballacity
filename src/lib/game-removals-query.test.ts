import { describe, expect, it, vi } from "vitest";
import { QueryClient } from "@tanstack/react-query";
import { gameRemovalsKey, invalidateGameRemovals } from "@/lib/game-removals-query";

/**
 * The "Removed from this game" list is read under ["game-removals", gameId, roster]; a refresh after a change that
 * leaves the roster as it was goes to the ["game-removals", gameId] prefix, so every roster's read is marked stale and
 * another game's is left alone.
 */
describe("game removals query", () => {
  it("builds the full key with the roster and the prefix without it", () => {
    expect(gameRemovalsKey("g1", ["a", "b"])).toEqual(["game-removals", "g1", "a,b"]);
    expect(gameRemovalsKey("g1", [])).toEqual(["game-removals", "g1", ""]);
    expect(gameRemovalsKey("g1")).toEqual(["game-removals", "g1"]);
  });

  it("invalidates the game's prefix, every roster, and no other game", async () => {
    const qc = new QueryClient();
    qc.setQueryData(gameRemovalsKey("g1", []), 1);
    qc.setQueryData(gameRemovalsKey("g1", ["a"]), 2);
    qc.setQueryData(gameRemovalsKey("g2", []), 3);
    const spy = vi.spyOn(qc, "invalidateQueries");
    await invalidateGameRemovals(qc, "g1");
    expect(spy).toHaveBeenCalledWith({ queryKey: ["game-removals", "g1"] });
    expect(spy).toHaveBeenCalledWith({ queryKey: ["game-invites", "g1"] });
    expect(qc.getQueryState(gameRemovalsKey("g1", []))?.isInvalidated).toBe(true);
    expect(qc.getQueryState(gameRemovalsKey("g1", ["a"]))?.isInvalidated).toBe(true);
    expect(qc.getQueryState(gameRemovalsKey("g2", []))?.isInvalidated).toBe(false);
  });

  it("re-reads the game's invitations the list labels its rows from, and no other game's", async () => {
    const qc = new QueryClient();
    qc.setQueryData(["game-invites", "g1"], 1);
    qc.setQueryData(["game-invites", "g2"], 2);
    await invalidateGameRemovals(qc, "g1");
    expect(qc.getQueryState(["game-invites", "g1"])?.isInvalidated).toBe(true);
    expect(qc.getQueryState(["game-invites", "g2"])?.isInvalidated).toBe(false);
  });
});
