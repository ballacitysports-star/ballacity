// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, renderHook } from "@testing-library/react";
import { useAppDay } from "./use-app-day";
import { dayNumber } from "@/lib/format";

// Half a minute to midnight in New York.
const EVENING = Date.parse("2026-07-10T23:59:30-04:00");

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(EVENING);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("the calendar day of the app", () => {
  it("is New York's, and moves on at its midnight on a page that stays open", () => {
    const { result } = renderHook(() => useAppDay());
    const friday = result.current;
    expect(friday).toBe(dayNumber(EVENING));
    act(() => void vi.advanceTimersByTime(60_000));
    expect(result.current).toBe(friday + 1);
  });

  it("is looked at again when someone comes back to the page", () => {
    const { result } = renderHook(() => useAppDay());
    const friday = result.current;
    // A page in the background runs no timers.
    vi.setSystemTime(EVENING + 9 * 60 * 60_000);
    act(() => void document.dispatchEvent(new Event("visibilitychange")));
    expect(result.current).toBe(friday + 1);
  });

  it("stops looking when the page is left", () => {
    const { unmount } = renderHook(() => useAppDay());
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });
});
