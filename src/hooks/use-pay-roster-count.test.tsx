// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";

/**
 * Contract: the pay page's roster count has a bounded wait. While the store has no count for the game it is 'loading'
 * until ROSTER_COUNT_DEADLINE_MS after the page needs it, then 'error' (the "We couldn't check…" card with Retry), never
 * a number. A count that comes after the deadline is used. Retry reads the store again and starts a new wait. A failed
 * store read is 'error' at once, as before.
 */

const h = vi.hoisted(() => ({
  status: "loading" as "loading" | "ready" | "error",
  listeners: new Set<() => void>(),
  retries: 0,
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

beforeEach(() => {
  h.status = "loading";
  h.listeners.clear();
  h.retries = 0;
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
    // The store no longer holds the game's count (say a re-read dropped it): wait again, from now.
    rerender({ gameId: "g1", liveCount: undefined, needed: true });
    expect(result.current.count).toEqual({ state: "loading" });
    advance(DEADLINE - 1);
    expect(result.current.count).toEqual({ state: "loading" });
    advance(1);
    expect(result.current.count).toEqual({ state: "error" });
  });

  it("starts the wait only once the page needs the count (it has the game and the viewer)", () => {
    const { result, rerender } = render({ gameId: "g1", liveCount: undefined, needed: false });
    advance(DEADLINE * 2);
    expect(result.current.count).toEqual({ state: "loading" });
    rerender({ gameId: "g1", liveCount: undefined, needed: true });
    advance(DEADLINE - 1);
    expect(result.current.count).toEqual({ state: "loading" });
    advance(1);
    expect(result.current.count).toEqual({ state: "error" });
  });

  it("is an error at once when the store's read failed, as before", () => {
    h.status = "error";
    const { result } = render({ gameId: "g1", liveCount: undefined, needed: true });
    expect(result.current.count).toEqual({ state: "error" });
  });

  it("Retry reads the store again and starts a new wait with its own deadline", () => {
    const { result } = render({ gameId: "g1", liveCount: undefined, needed: true });
    advance(DEADLINE);
    expect(result.current.count).toEqual({ state: "error" });
    act(() => result.current.retry());
    expect(h.retries).toBe(1);
    expect(result.current.count).toEqual({ state: "loading" });
    advance(DEADLINE - 1);
    expect(result.current.count).toEqual({ state: "loading" });
    advance(1);
    expect(result.current.count).toEqual({ state: "error" });
  });

  it("Retry after a failed store read waits anew while the new read is out", () => {
    h.status = "error";
    const { result } = render({ gameId: "g1", liveCount: undefined, needed: true });
    act(() => result.current.retry());
    expect(h.retries).toBe(1);
    expect(result.current.count).toEqual({ state: "loading" });
    advance(DEADLINE);
    expect(result.current.count).toEqual({ state: "error" });
    setStore("ready");
    expect(result.current.count).toEqual({ state: "error" });
  });

  it("gives another game its own wait", () => {
    const { result, rerender } = render({ gameId: "g1", liveCount: undefined, needed: true });
    advance(DEADLINE);
    expect(result.current.count).toEqual({ state: "error" });
    rerender({ gameId: "g2", liveCount: undefined, needed: true });
    expect(result.current.count).toEqual({ state: "loading" });
    advance(DEADLINE);
    expect(result.current.count).toEqual({ state: "error" });
  });
});
