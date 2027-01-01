// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, renderHook } from "@testing-library/react";
import { useWaitedTooLong } from "./use-waited-too-long";

const LIMIT = 10_000;
const advance = (ms: number) =>
  act(() => {
    vi.advanceTimersByTime(ms);
  });

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("useWaitedTooLong", () => {
  it("turns true once the wait has lasted the whole limit, not before", () => {
    const { result } = renderHook(() => useWaitedTooLong(true, LIMIT));
    expect(result.current).toBe(false);
    advance(LIMIT - 1);
    expect(result.current).toBe(false);
    advance(1);
    expect(result.current).toBe(true);
  });

  it("stays false when nothing is being waited for", () => {
    const { result } = renderHook(() => useWaitedTooLong(false, LIMIT));
    advance(LIMIT * 3);
    expect(result.current).toBe(false);
  });

  it("is false again the moment the wait ends, and a later wait starts from nothing", () => {
    const { result, rerender } = renderHook(({ waiting }) => useWaitedTooLong(waiting, LIMIT), {
      initialProps: { waiting: true },
    });
    advance(LIMIT);
    expect(result.current).toBe(true);
    rerender({ waiting: false });
    expect(result.current).toBe(false);
    rerender({ waiting: true });
    expect(result.current).toBe(false);
    advance(LIMIT - 1);
    expect(result.current).toBe(false);
    advance(1);
    expect(result.current).toBe(true);
  });

  it("is not reported for a single render once the wait has ended", () => {
    // The render that learns the wait ended comes before the timer's state is cleared: it must already say no.
    const seen: { waiting: boolean; over: boolean }[] = [];
    const { rerender } = renderHook(
      ({ waiting }) => {
        const over = useWaitedTooLong(waiting, LIMIT);
        seen.push({ waiting, over });
        return over;
      },
      { initialProps: { waiting: true } },
    );
    advance(LIMIT);
    expect(seen.at(-1)).toEqual({ waiting: true, over: true });
    rerender({ waiting: false });
    expect(seen.filter((r) => !r.waiting && r.over)).toEqual([]);
    expect(seen.some((r) => !r.waiting)).toBe(true);
  });

  it("does not add up two waits that each ended in time", () => {
    const { result, rerender } = renderHook(({ waiting }) => useWaitedTooLong(waiting, LIMIT), {
      initialProps: { waiting: true },
    });
    advance(LIMIT - 1);
    rerender({ waiting: false });
    rerender({ waiting: true });
    advance(LIMIT - 1);
    expect(result.current).toBe(false);
  });

  it("starts the count again when the read is sent once more", () => {
    const { result, rerender } = renderHook(({ again }) => useWaitedTooLong(true, LIMIT, again), {
      initialProps: { again: 0 },
    });
    advance(LIMIT);
    expect(result.current).toBe(true);
    rerender({ again: 1 });
    expect(result.current).toBe(false);
    advance(LIMIT - 1);
    expect(result.current).toBe(false);
    advance(1);
    expect(result.current).toBe(true);
  });
});
