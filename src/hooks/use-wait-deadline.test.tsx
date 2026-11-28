// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { useWaitDeadline } from "./use-wait-deadline";

/** Contract: a wait runs out once it has lasted `ms` under one key; a new key is a new wait. */

type Props = { waiting: boolean; waitKey: string };
const render = (initial: Props, ms = 1000) =>
  renderHook((p: Props) => useWaitDeadline(p.waiting, p.waitKey, ms), { initialProps: initial });
const advance = (ms: number) =>
  act(() => {
    vi.advanceTimersByTime(ms);
  });

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("useWaitDeadline", () => {
  it("runs out after `ms` of waiting, not before", () => {
    const { result } = render({ waiting: true, waitKey: "a" });
    advance(999);
    expect(result.current).toBe(false);
    advance(1);
    expect(result.current).toBe(true);
  });

  it("never runs out while not waiting, and stops saying so once the wait ends", () => {
    const { result, rerender } = render({ waiting: false, waitKey: "a" });
    advance(5000);
    expect(result.current).toBe(false);
    rerender({ waiting: true, waitKey: "a" });
    advance(1000);
    expect(result.current).toBe(true);
    // The answer came: no longer waiting.
    rerender({ waiting: false, waitKey: "a" });
    expect(result.current).toBe(false);
  });

  it("starts a new wait under a new key (a Retry, another request)", () => {
    const { result, rerender } = render({ waiting: true, waitKey: "a" });
    advance(1000);
    expect(result.current).toBe(true);
    rerender({ waiting: true, waitKey: "b" });
    expect(result.current).toBe(false);
    advance(999);
    expect(result.current).toBe(false);
    advance(1);
    expect(result.current).toBe(true);
  });

  it("starts the clock again when a wait that ended in time starts again", () => {
    const { result, rerender } = render({ waiting: true, waitKey: "a" });
    advance(600);
    rerender({ waiting: false, waitKey: "a" });
    rerender({ waiting: true, waitKey: "a" });
    advance(600);
    expect(result.current).toBe(false);
    advance(400);
    expect(result.current).toBe(true);
  });
});
