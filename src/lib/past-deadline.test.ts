import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { noticePastDeadline } from "@/lib/past-deadline";

const D = 6000;

/** A read answered after `ms` (a failure when `fail` is set). */
function after<T>(ms: number, value: T, fail = false): Promise<T> {
  return new Promise<T>((resolve, reject) =>
    setTimeout(() => (fail ? reject(new Error("504 PGRST003")) : resolve(value)), ms),
  );
}

async function advance(ms: number) {
  await vi.advanceTimersByTimeAsync(ms);
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("noticePastDeadline", () => {
  it("is quiet for a read that answers in time, and leaves no timer behind", async () => {
    const onPast = vi.fn();
    const p = noticePastDeadline(after(D - 1, "ok"), D, onPast);
    await advance(D - 1);
    await expect(p).resolves.toBe("ok");
    expect(vi.getTimerCount()).toBe(0);
    await advance(D * 2);
    expect(onPast).not.toHaveBeenCalled();
  });

  it("calls once at the deadline and still settles with the late answer", async () => {
    const onPast = vi.fn();
    const p = noticePastDeadline(after(D + 5000, "late"), D, onPast);
    await advance(D - 1);
    expect(onPast).not.toHaveBeenCalled();
    await advance(1);
    expect(onPast).toHaveBeenCalledTimes(1);
    await advance(5000);
    await expect(p).resolves.toBe("late");
    expect(onPast).toHaveBeenCalledTimes(1);
  });

  it("passes a late failure on as a failure", async () => {
    const onPast = vi.fn();
    const p = noticePastDeadline(after(D + 1, null, true), D, onPast);
    const seen = p.catch((e: Error) => e.message);
    await advance(D + 1);
    expect(onPast).toHaveBeenCalledTimes(1);
    await expect(seen).resolves.toBe("504 PGRST003");
  });

  it("is quiet for a failure before the deadline", async () => {
    const onPast = vi.fn();
    const p = noticePastDeadline(after(10, null, true), D, onPast);
    const seen = p.catch(() => "failed");
    await advance(D * 2);
    await expect(seen).resolves.toBe("failed");
    expect(onPast).not.toHaveBeenCalled();
  });

  it("clears its timer when the signal aborts, and sets none for an aborted signal", async () => {
    const onPast = vi.fn();
    const controller = new AbortController();
    void noticePastDeadline(new Promise(() => {}), D, onPast, controller.signal);
    expect(vi.getTimerCount()).toBe(1);
    controller.abort();
    expect(vi.getTimerCount()).toBe(0);
    void noticePastDeadline(new Promise(() => {}), D, onPast, controller.signal);
    expect(vi.getTimerCount()).toBe(0);
    await advance(D * 2);
    expect(onPast).not.toHaveBeenCalled();
  });
});
