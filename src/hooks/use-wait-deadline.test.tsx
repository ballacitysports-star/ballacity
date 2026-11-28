// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { useWaitDeadline, useWindowClosed } from "./use-wait-deadline";

/**
 * Contract: a wait runs out once it has lasted `ms` under one key; a new key, or a wait that starts again after one
 * ended, is a new wait. A window (useWindowClosed) is one stretch per key: closed `ms` after it first opened or as soon
 * as it ended, and never open again under that key.
 */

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

describe("useWaitDeadline: a wait that ran out and ended", () => {
  it("starts the next wait under the same key with its own full deadline", () => {
    const { result, rerender } = render({ waiting: true, waitKey: "a" });
    advance(1000);
    expect(result.current).toBe(true);
    // What it waited for came late, then is waited for again.
    rerender({ waiting: false, waitKey: "a" });
    advance(60_000);
    rerender({ waiting: true, waitKey: "a" });
    expect(result.current).toBe(false);
    advance(999);
    expect(result.current).toBe(false);
    advance(1);
    expect(result.current).toBe(true);
  });
});

type WindowProps = { open: boolean; windowKey: string };
const renderWindow = (initial: WindowProps, ms = 1000) =>
  renderHook((p: WindowProps) => useWindowClosed(p.open, p.windowKey, ms), {
    initialProps: initial,
  });

describe("useWindowClosed", () => {
  it("is open from when it first opens until `ms` later, then closed for good", () => {
    const { result, rerender } = renderWindow({ open: false, windowKey: "a" });
    advance(5000);
    expect(result.current).toBe(false);
    rerender({ open: true, windowKey: "a" });
    advance(999);
    expect(result.current).toBe(false);
    advance(1);
    expect(result.current).toBe(true);
    advance(60_000);
    expect(result.current).toBe(true);
  });

  it("closes for good as soon as it ends early: starting again gives it no more time", () => {
    const { result, rerender } = renderWindow({ open: true, windowKey: "a" });
    advance(300);
    expect(result.current).toBe(false);
    rerender({ open: false, windowKey: "a" });
    expect(result.current).toBe(true);
    rerender({ open: true, windowKey: "a" });
    expect(result.current).toBe(true);
    advance(60_000);
    expect(result.current).toBe(true);
  });

  it("counts a key's time once: leaving it for another key and coming back gives it no more", () => {
    const { result, rerender } = renderWindow({ open: true, windowKey: "a" });
    advance(600);
    rerender({ open: true, windowKey: "b" });
    // Another key: a window of its own.
    expect(result.current).toBe(false);
    advance(600);
    rerender({ open: true, windowKey: "a" });
    // Back on a, 1200 ms after it opened: closed at once.
    expect(result.current).toBe(true);
    rerender({ open: true, windowKey: "b" });
    expect(result.current).toBe(false);
    advance(400);
    expect(result.current).toBe(true);
  });
});
