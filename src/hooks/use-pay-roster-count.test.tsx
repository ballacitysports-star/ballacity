// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";

/**
 * Contract: the pay page's roster count has a bounded wait. While the store has no count for the game it is 'loading'
 * until ROSTER_COUNT_DEADLINE_MS after the page needs it, then 'error' (the "We couldn't check…" card with Retry), never
 * a number. Each wait reads the game's row by id (readHostedGame, one row), so the count does not rest on the store's
 * full read of every game alone. A count that comes after the deadline is used; a count lost later is read and waited
 * for again. Retry reads the row again with a new wait, and the store only once its own read failed (never a second
 * full read beside one still out). Once nothing still out can bring the count it is 'error' at once.
 */

type ByIdRead = { id: string; resolve: (found: boolean) => void; reject: (e: Error) => void };

const h = vi.hoisted(() => ({
  status: "loading" as "loading" | "ready" | "error",
  listeners: new Set<() => void>(),
  retries: 0,
  byId: [] as ByIdRead[],
}));

vi.mock("@/lib/hosted-games-store", async () => {
  const { useSyncExternalStore } = await import("react");
  return {
    useHostedGamesStatus: () =>
      useSyncExternalStore(
        (cb: () => void) => {
          h.listeners.add(cb);
          return () => h.listeners.delete(cb);
        },
        () => h.status,
      ),
    retryHostedGames: () => {
      h.retries += 1;
      h.status = "loading";
      h.listeners.forEach((l) => l());
    },
    // Resolves to the game, or null (no such game for this viewer); the test hands the count to the hook as liveCount.
    readHostedGame: (id: string) =>
      new Promise((resolve, reject) => {
        h.byId.push({ id, resolve: (found) => resolve(found ? { id } : null), reject });
      }),
  };
});

const { usePayRosterCount } = await import("./use-pay-roster-count");
const { ROSTER_COUNT_DEADLINE_MS } = await import("@/lib/pay-entry-gate");
const DEADLINE = ROSTER_COUNT_DEADLINE_MS;

type Props = { gameId: string; liveCount: number | undefined; needed: boolean };
const render = (initial: Props) =>
  renderHook((p: Props) => usePayRosterCount(p), { initialProps: initial });
const advance = (ms: number) =>
  act(() => {
    vi.advanceTimersByTime(ms);
  });
const setStore = (status: "loading" | "ready" | "error") =>
  act(() => {
    h.status = status;
    h.listeners.forEach((l) => l());
  });
/** Settle a by-id read and let its promise callbacks run. */
const settle = async (read: ByIdRead | undefined, how: "found" | "none" | "failed") => {
  expect(read, "a read by id was sent").toBeDefined();
  await act(async () => {
    if (how === "failed") read!.reject(new Error("offline"));
    else read!.resolve(how === "found");
    await Promise.resolve();
  });
};

beforeEach(() => {
  h.status = "loading";
  h.listeners.clear();
  h.retries = 0;
  h.byId = [];
  vi.useFakeTimers();
});
afterEach(() => vi.useRealTimers());

describe("usePayRosterCount", () => {
  it("is loading until the deadline, then an error: an unknown count is never a number", () => {
    const { result } = render({ gameId: "g1", liveCount: undefined, needed: true });
    advance(DEADLINE - 1);
    expect(result.current.count).toEqual({ state: "loading" });
    advance(1);
    expect(result.current.count).toEqual({ state: "error" });
    advance(60_000);
    expect(result.current.count).toEqual({ state: "error" });
    // One read of this game's row went out for the wait, and nothing more by itself.
    expect(h.byId.map((r) => r.id)).toEqual(["g1"]);
    expect(h.retries).toBe(0);
  });

  it("times out also when the store loaded without this game's count", () => {
    h.status = "ready";
    const { result } = render({ gameId: "g1", liveCount: undefined, needed: true });
    advance(DEADLINE);
    expect(result.current.count).toEqual({ state: "error" });
  });

  it("uses a count that comes after the deadline", () => {
    const { result, rerender } = render({ gameId: "g1", liveCount: undefined, needed: true });
    advance(DEADLINE);
    expect(result.current.count).toEqual({ state: "error" });
    rerender({ gameId: "g1", liveCount: 4, needed: true });
    expect(result.current.count).toEqual({ state: "ready", value: 4 });
  });

  it("uses a count that comes in time, and an empty roster is a count", () => {
    const { result, rerender } = render({ gameId: "g1", liveCount: undefined, needed: true });
    advance(DEADLINE - 100);
    rerender({ gameId: "g1", liveCount: 0, needed: true });
    advance(DEADLINE);
    expect(result.current.count).toEqual({ state: "ready", value: 0 });
  });

  it("counts only the time with no count: a count lost later gets a full wait of its own", () => {
    h.status = "ready";
    const { result, rerender } = render({ gameId: "g1", liveCount: 5, needed: true });
    advance(DEADLINE * 2);
    expect(result.current.count).toEqual({ state: "ready", value: 5 });
    expect(h.byId).toHaveLength(0);
    // The store no longer holds the game's count (say a re-read dropped it): read it and wait again, from now.
    rerender({ gameId: "g1", liveCount: undefined, needed: true });
    expect(result.current.count).toEqual({ state: "loading" });
    expect(h.byId.map((r) => r.id)).toEqual(["g1"]);
    advance(DEADLINE - 1);
    expect(result.current.count).toEqual({ state: "loading" });
    advance(1);
    expect(result.current.count).toEqual({ state: "error" });
  });

  it("gives a count lost after it came late a full wait of its own too (and a new read)", () => {
    h.status = "ready";
    const { result, rerender } = render({ gameId: "g1", liveCount: undefined, needed: true });
    advance(DEADLINE);
    expect(result.current.count).toEqual({ state: "error" });
    // The count comes late, then the store loses it again (a full read that left the game out).
    rerender({ gameId: "g1", liveCount: 5, needed: true });
    expect(result.current.count).toEqual({ state: "ready", value: 5 });
    advance(60_000);
    rerender({ gameId: "g1", liveCount: undefined, needed: true });
    expect(result.current.count).toEqual({ state: "loading" });
    expect(h.byId.map((r) => r.id)).toEqual(["g1", "g1"]);
    advance(DEADLINE - 1);
    expect(result.current.count).toEqual({ state: "loading" });
    advance(1);
    expect(result.current.count).toEqual({ state: "error" });
  });

  it("starts the wait only once the page needs the count (it has the game and the viewer)", () => {
    const { result, rerender } = render({ gameId: "g1", liveCount: undefined, needed: false });
    advance(DEADLINE * 2);
    expect(result.current.count).toEqual({ state: "loading" });
    expect(h.byId).toHaveLength(0);
    rerender({ gameId: "g1", liveCount: undefined, needed: true });
    expect(h.byId).toHaveLength(1);
    advance(DEADLINE - 1);
    expect(result.current.count).toEqual({ state: "loading" });
    advance(1);
    expect(result.current.count).toEqual({ state: "error" });
  });

  it("is an error at once when the store's read failed and nothing else is out, as before", () => {
    h.status = "error";
    const { result } = render({ gameId: "g1", liveCount: undefined, needed: false });
    expect(result.current.count).toEqual({ state: "error" });
  });

  it("waits for the read by id after the store's read failed, then is an error once it settles without a count", async () => {
    for (const how of ["none", "failed"] as const) {
      h.status = "error";
      h.byId = [];
      const { result, unmount } = render({ gameId: "g1", liveCount: undefined, needed: true });
      // The read by id may still bring the count: not the failure card yet.
      expect(result.current.count).toEqual({ state: "loading" });
      await settle(h.byId[0], how);
      expect(result.current.count).toEqual({ state: "error" });
      unmount();
    }
  });

  it("takes the count from the read by id while the store's full read is out (no deadline reached)", async () => {
    const { result, rerender } = render({ gameId: "g1", liveCount: undefined, needed: true });
    advance(500);
    expect(h.byId.map((r) => r.id)).toEqual(["g1"]);
    // The read lands: the store now holds this game's count from the database (useHostedGameJoined).
    await settle(h.byId[0], "found");
    rerender({ gameId: "g1", liveCount: 3, needed: true });
    expect(result.current.count).toEqual({ state: "ready", value: 3 });
    advance(DEADLINE * 2);
    expect(result.current.count).toEqual({ state: "ready", value: 3 });
    expect(h.retries).toBe(0);
  });

  it("keeps waiting for the store's full read when the read by id settles without a count", async () => {
    for (const how of ["none", "failed"] as const) {
      h.byId = [];
      const { result, unmount } = render({ gameId: "g1", liveCount: undefined, needed: true });
      await settle(h.byId[0], how);
      expect(result.current.count).toEqual({ state: "loading" });
      advance(DEADLINE - 1);
      expect(result.current.count).toEqual({ state: "loading" });
      advance(1);
      expect(result.current.count).toEqual({ state: "error" });
      unmount();
    }
  });

  it("is an error at once when the store loaded without the count and the read by id found no game", async () => {
    h.status = "ready";
    const { result } = render({ gameId: "g1", liveCount: undefined, needed: true });
    expect(result.current.count).toEqual({ state: "loading" });
    await settle(h.byId[0], "none");
    expect(result.current.count).toEqual({ state: "error" });
  });

  it("Retry reads the game's row again and starts a new wait, without a second full read while one is out", () => {
    const { result } = render({ gameId: "g1", liveCount: undefined, needed: true });
    advance(DEADLINE);
    expect(result.current.count).toEqual({ state: "error" });
    act(() => result.current.retry());
    expect(h.byId.map((r) => r.id)).toEqual(["g1", "g1"]);
    expect(h.retries).toBe(0);
    expect(result.current.count).toEqual({ state: "loading" });
    advance(DEADLINE - 1);
    expect(result.current.count).toEqual({ state: "loading" });
    advance(1);
    expect(result.current.count).toEqual({ state: "error" });
  });

  it("Retry asks again when the store has loaded without this game's count", async () => {
    h.status = "ready";
    const { result, rerender } = render({ gameId: "g1", liveCount: undefined, needed: true });
    await settle(h.byId[0], "none");
    expect(result.current.count).toEqual({ state: "error" });
    act(() => result.current.retry());
    // A real read goes out (the store's own retry does nothing once it has loaded).
    expect(h.byId).toHaveLength(2);
    expect(result.current.count).toEqual({ state: "loading" });
    await settle(h.byId[1], "found");
    rerender({ gameId: "g1", liveCount: 6, needed: true });
    expect(result.current.count).toEqual({ state: "ready", value: 6 });
  });

  it("Retry after a failed store read reads the store and the row again, and waits anew while they are out", () => {
    h.status = "error";
    const { result } = render({ gameId: "g1", liveCount: undefined, needed: true });
    act(() => result.current.retry());
    expect(h.retries).toBe(1);
    expect(h.byId).toHaveLength(2);
    expect(result.current.count).toEqual({ state: "loading" });
    advance(DEADLINE);
    expect(result.current.count).toEqual({ state: "error" });
    setStore("ready");
    expect(result.current.count).toEqual({ state: "error" });
  });

  it("does not let an earlier wait's read settle the current one", async () => {
    const { result } = render({ gameId: "g1", liveCount: undefined, needed: true });
    act(() => result.current.retry());
    expect(h.byId).toHaveLength(2);
    setStore("error");
    // The first wait's read settles: the current wait's read is still out, so still loading.
    await settle(h.byId[0], "none");
    expect(result.current.count).toEqual({ state: "loading" });
    await settle(h.byId[1], "none");
    expect(result.current.count).toEqual({ state: "error" });
  });

  it("does not let the read of a wait that ended settle a later wait for the same game", async () => {
    const { result, rerender } = render({ gameId: "g1", liveCount: undefined, needed: true });
    // The count comes from elsewhere (the store's full read) while this wait's read is still out, then is lost.
    rerender({ gameId: "g1", liveCount: 4, needed: true });
    rerender({ gameId: "g1", liveCount: undefined, needed: true });
    expect(h.byId).toHaveLength(2);
    setStore("error");
    await settle(h.byId[0], "none");
    expect(result.current.count).toEqual({ state: "loading" });
    await settle(h.byId[1], "none");
    expect(result.current.count).toEqual({ state: "error" });
  });

  it("counts a new wait's read as out, though the last wait's read had settled without a count", async () => {
    const { result, rerender } = render({ gameId: "g1", liveCount: undefined, needed: true });
    await settle(h.byId[0], "none");
    // The store's full read brings the count, then a later one loses it, and the store's next load fails.
    rerender({ gameId: "g1", liveCount: 4, needed: true });
    setStore("error");
    rerender({ gameId: "g1", liveCount: undefined, needed: true });
    expect(h.byId).toHaveLength(2);
    // Its own read is out: not the failure card yet.
    expect(result.current.count).toEqual({ state: "loading" });
    await settle(h.byId[1], "none");
    expect(result.current.count).toEqual({ state: "error" });
  });

  it("gives another game its own wait and its own read", () => {
    const { result, rerender } = render({ gameId: "g1", liveCount: undefined, needed: true });
    advance(DEADLINE);
    expect(result.current.count).toEqual({ state: "error" });
    rerender({ gameId: "g2", liveCount: undefined, needed: true });
    expect(result.current.count).toEqual({ state: "loading" });
    expect(h.byId.map((r) => r.id)).toEqual(["g1", "g2"]);
    advance(DEADLINE);
    expect(result.current.count).toEqual({ state: "error" });
  });
});
