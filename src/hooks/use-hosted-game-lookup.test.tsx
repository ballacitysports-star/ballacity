// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";

vi.mock("@/lib/hosted-games-store", () => ({ fetchHostedGame: vi.fn() }));

const { useHostedGameLookup } = await import("@/hooks/use-hosted-game-lookup");
const { READ_RETRY_FIRST_MS, READ_RETRY_MAX_MS, READ_TRY_FIRST_DEADLINE_MS } =
  await import("@/lib/read-retry");

const GAME = { id: "g1", title: "Friday Night Run" } as never;
const LOADING = { remoteGame: null, lookupComplete: false, retrying: false };
const RETRYING = { remoteGame: null, lookupComplete: false, retrying: true };

async function advance(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("useHostedGameLookup", () => {
  it("is complete at once, asking nothing, when the page already holds the game", async () => {
    const fetchGame = vi.fn();
    const { result } = renderHook(() => useHostedGameLookup("g1", true, fetchGame));
    await advance(0);
    expect(result.current).toEqual({ remoteGame: null, lookupComplete: true, retrying: false });
    expect(fetchGame).not.toHaveBeenCalled();
  });

  it("is incomplete until the lookup answers, then holds the game", async () => {
    let resolve!: (g: unknown) => void;
    const fetchGame = vi.fn(() => new Promise((r) => (resolve = r)));
    const { result } = renderHook(() => useHostedGameLookup("g1", false, fetchGame as never));
    expect(result.current).toEqual(LOADING);
    expect(fetchGame).toHaveBeenCalledWith("g1", expect.any(AbortSignal));
    await act(async () => resolve(GAME));
    expect(result.current).toEqual({ remoteGame: GAME, lookupComplete: true, retrying: false });
  });

  it("takes 'no such game' as an answer", async () => {
    const fetchGame = vi.fn().mockResolvedValue(null);
    const { result } = renderHook(() => useHostedGameLookup("g9", false, fetchGame));
    await advance(0);
    expect(result.current).toEqual({ remoteGame: null, lookupComplete: true, retrying: false });
    expect(fetchGame).toHaveBeenCalledTimes(1);
  });

  it("does not take a failed read as 'no such game': it says it is retrying and asks again", async () => {
    const fetchGame = vi
      .fn()
      .mockRejectedValueOnce(new Error("504 PGRST003"))
      .mockRejectedValueOnce(new Error("Failed to fetch"))
      .mockResolvedValueOnce(GAME);
    const { result } = renderHook(() => useHostedGameLookup("g1", false, fetchGame));
    await advance(0);
    expect(result.current).toEqual(RETRYING);
    await advance(READ_RETRY_FIRST_MS - 1);
    expect(fetchGame).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(fetchGame).toHaveBeenCalledTimes(2);
    expect(result.current).toEqual(RETRYING);
    await advance(READ_RETRY_FIRST_MS * 2);
    expect(fetchGame).toHaveBeenCalledTimes(3);
    expect(result.current).toEqual({ remoteGame: GAME, lookupComplete: true, retrying: false });
  });

  it("asks again alongside a hung lookup at its deadline, and says it is retrying", async () => {
    let resolveSecond!: (g: unknown) => void;
    const fetchGame = vi
      .fn()
      .mockReturnValueOnce(new Promise(() => {}))
      .mockReturnValueOnce(new Promise((r) => (resolveSecond = r)));
    const { result } = renderHook(() => useHostedGameLookup("g1", false, fetchGame));
    const firstSignal = fetchGame.mock.calls[0]![1] as AbortSignal;
    await advance(READ_TRY_FIRST_DEADLINE_MS - 1);
    expect(result.current).toEqual(LOADING);
    expect(fetchGame).toHaveBeenCalledTimes(1);
    await advance(1);
    // A second lookup is out beside the hung one (which is kept), and the page says it is trying again.
    expect(fetchGame).toHaveBeenCalledTimes(2);
    expect(firstSignal.aborted).toBe(false);
    expect(result.current).toEqual(RETRYING);
    await act(async () => resolveSecond(GAME));
    expect(result.current).toEqual({ remoteGame: GAME, lookupComplete: true, retrying: false });
    // The hung one is no longer wanted once the second answered.
    expect(firstSignal.aborted).toBe(true);
  });

  it("never waits longer than the longest pause between tries", async () => {
    const fetchGame = vi.fn().mockRejectedValue(new Error("down"));
    renderHook(() => useHostedGameLookup("g1", false, fetchGame));
    await advance(0);
    // 1 + 2 + 4 + 8 + 16 s, then every 30 s.
    await advance(31_000);
    expect(fetchGame).toHaveBeenCalledTimes(6);
    await advance(READ_RETRY_MAX_MS - 1);
    expect(fetchGame).toHaveBeenCalledTimes(6);
    await advance(1);
    expect(fetchGame).toHaveBeenCalledTimes(7);
  });

  it("stops asking once the game turns up in the live list", async () => {
    const fetchGame = vi.fn().mockRejectedValue(new Error("down"));
    const { result, rerender } = renderHook(
      ({ known }: { known: boolean }) => useHostedGameLookup("g1", known, fetchGame),
      { initialProps: { known: false } },
    );
    await advance(0);
    rerender({ known: true });
    expect(result.current.lookupComplete).toBe(true);
    expect(result.current.retrying).toBe(false);
    await advance(READ_RETRY_MAX_MS * 4);
    expect(fetchGame).toHaveBeenCalledTimes(1);
  });

  it("stops asking, and cancels the read in flight, when the page goes away", async () => {
    const fetchGame = vi.fn().mockReturnValueOnce(new Promise(() => {}));
    const { unmount } = renderHook(() => useHostedGameLookup("g1", false, fetchGame));
    const signal = fetchGame.mock.calls[0]![1] as AbortSignal;
    unmount();
    expect(signal.aborted).toBe(true);
    await advance(READ_TRY_FIRST_DEADLINE_MS * 10);
    expect(fetchGame).toHaveBeenCalledTimes(1);
  });

  it("never returns the last game's answer for a new game, on any render", async () => {
    const fetchGame = vi.fn().mockResolvedValueOnce(GAME);
    const seen: { id: string; value: unknown }[] = [];
    const { rerender } = renderHook(
      ({ id }: { id: string }) => {
        const value = useHostedGameLookup(id, false, fetchGame);
        seen.push({ id, value });
        return value;
      },
      { initialProps: { id: "g1" } },
    );
    await advance(0);
    expect(seen.at(-1)).toEqual({
      id: "g1",
      value: { remoteGame: GAME, lookupComplete: true, retrying: false },
    });
    fetchGame.mockReturnValueOnce(new Promise(() => {}));
    rerender({ id: "g2" });
    await advance(0);
    const forG2 = seen.filter((s) => s.id === "g2");
    expect(forG2.length).toBeGreaterThan(0);
    for (const s of forG2) expect(s.value).toEqual(LOADING);
    expect(fetchGame).toHaveBeenLastCalledWith("g2", expect.any(AbortSignal));
  });
});
