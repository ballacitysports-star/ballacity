/**
 * readWithin: a read with a deadline, whose request is cancelled at the deadline or when the caller's own signal is
 * aborted (already aborted included), and which rejects when no answer came by the deadline.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readWithin } from "./read-within";

/** A read that answers only when its request is aborted (as PostgREST's client does), with an error result. */
function abortable() {
  const seen: AbortSignal[] = [];
  const read = (signal: AbortSignal) => {
    seen.push(signal);
    return new Promise<{ error: string | null }>((resolve) => {
      if (signal.aborted) resolve({ error: "aborted" });
      else signal.addEventListener("abort", () => resolve({ error: "aborted" }), { once: true });
    });
  };
  return { read, seen };
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("readWithin", () => {
  it("passes on an answer that comes in time, and leaves no timer or listener behind", async () => {
    const outer = new AbortController();
    const add = vi.spyOn(outer.signal, "addEventListener");
    const remove = vi.spyOn(outer.signal, "removeEventListener");
    let signal: AbortSignal | undefined;
    const answer = await readWithin(
      (s) => ((signal = s), Promise.resolve({ count: 2 })),
      outer.signal,
      1000,
    );
    expect(answer).toEqual({ count: 2 });
    expect(signal!.aborted).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    expect(remove).toHaveBeenCalledWith("abort", add.mock.calls[0]![1]);
  });

  it("cancels the request and rejects at the deadline, not before, and leaves no listener behind", async () => {
    const outer = new AbortController();
    const add = vi.spyOn(outer.signal, "addEventListener");
    const remove = vi.spyOn(outer.signal, "removeEventListener");
    let signal: AbortSignal | undefined;
    let settled: string | undefined;
    const p = readWithin((s) => ((signal = s), new Promise(() => {})), outer.signal, 1000).then(
      () => (settled = "answered"),
      (e: Error) => (settled = e.message),
    );
    await vi.advanceTimersByTimeAsync(999);
    expect(signal!.aborted).toBe(false);
    expect(settled).toBeUndefined();
    // Until the deadline, the caller's signal can still cancel the request.
    expect(add).toHaveBeenCalledTimes(1);
    expect(remove).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await p;
    expect(signal!.aborted).toBe(true);
    expect(settled).toBe("no answer within 1000 ms");
    expect(remove).toHaveBeenCalledWith("abort", add.mock.calls[0]![1]);
  });

  it("cancels the request as soon as the caller's signal is aborted", async () => {
    const outer = new AbortController();
    const { read, seen } = abortable();
    const p = readWithin(read, outer.signal, 1000);
    await vi.advanceTimersByTimeAsync(10);
    expect(seen[0]!.aborted).toBe(false);
    outer.abort();
    expect(seen[0]!.aborted).toBe(true);
    await expect(p).resolves.toEqual({ error: "aborted" });
  });

  it("hands the read a cancelled request when the caller's signal is already aborted", async () => {
    const outer = new AbortController();
    outer.abort();
    const { read, seen } = abortable();
    await expect(readWithin(read, outer.signal, 1000)).resolves.toEqual({ error: "aborted" });
    expect(seen[0]!.aborted).toBe(true);
  });

  it("rejects with what a read throws before it returns, and leaves no timer or listener behind", async () => {
    const outer = new AbortController();
    const add = vi.spyOn(outer.signal, "addEventListener");
    const remove = vi.spyOn(outer.signal, "removeEventListener");
    const boom = new Error("boom");
    await expect(
      readWithin(
        () => {
          throw boom;
        },
        outer.signal,
        1000,
      ),
    ).rejects.toBe(boom);
    expect(vi.getTimerCount()).toBe(0);
    expect(add).toHaveBeenCalledTimes(1);
    expect(remove).toHaveBeenCalledWith("abort", add.mock.calls[0]![1]);
  });

  it("rejects with what a read's request rejects with, and leaves no timer or listener behind", async () => {
    const outer = new AbortController();
    const add = vi.spyOn(outer.signal, "addEventListener");
    const remove = vi.spyOn(outer.signal, "removeEventListener");
    const boom = new Error("boom");
    await expect(readWithin(() => Promise.reject(boom), outer.signal, 1000)).rejects.toBe(boom);
    expect(vi.getTimerCount()).toBe(0);
    expect(add).toHaveBeenCalledTimes(1);
    expect(remove).toHaveBeenCalledWith("abort", add.mock.calls[0]![1]);
  });
});
