import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  nextReadRetryPause,
  nextReadTryDeadline,
  readUntilAnswered,
  READ_RETRY_FIRST_MS,
  READ_RETRY_MAX_MS,
  READ_TRIES_IN_FLIGHT,
  READ_TRY_FIRST_DEADLINE_MS,
  READ_TRY_MAX_DEADLINE_MS,
} from "@/lib/read-retry";

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

/** A read whose tries are kept, each answerable by hand. */
function manualRead() {
  const tries: {
    signal: AbortSignal;
    resolve: (v: string) => void;
    reject: (e: unknown) => void;
  }[] = [];
  const read = vi.fn(
    (signal: AbortSignal) =>
      new Promise<string>((resolve, reject) => {
        tries.push({ signal, resolve, reject });
      }),
  );
  return { read, tries };
}

describe("read-retry timing", () => {
  it("doubles the pause up to its longest, and the deadline up to its longest", () => {
    const pauses = [READ_RETRY_FIRST_MS];
    const deadlines = [READ_TRY_FIRST_DEADLINE_MS];
    for (let i = 0; i < 7; i++) {
      pauses.push(nextReadRetryPause(pauses.at(-1)!));
      deadlines.push(nextReadTryDeadline(deadlines.at(-1)!));
    }
    expect(pauses).toEqual([1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000, 30_000]);
    expect(deadlines).toEqual([8_000, 16_000, 32_000, 60_000, 60_000, 60_000, 60_000, 60_000]);
    expect(READ_RETRY_MAX_MS).toBe(30_000);
    expect(READ_TRY_MAX_DEADLINE_MS).toBe(60_000);
  });
});

describe("readUntilAnswered", () => {
  it("answers once, with the first try that answers", async () => {
    const { read, tries } = manualRead();
    const onAnswer = vi.fn();
    readUntilAnswered(read, onAnswer);
    tries[0]!.resolve("a");
    await vi.advanceTimersByTimeAsync(0);
    expect(onAnswer).toHaveBeenCalledExactlyOnceWith("a");
    await vi.advanceTimersByTimeAsync(READ_TRY_MAX_DEADLINE_MS * 3);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("tries again after a failure, reporting each failure", async () => {
    const { read, tries } = manualRead();
    const onAnswer = vi.fn();
    const onFailure = vi.fn();
    readUntilAnswered(read, onAnswer, onFailure);
    tries[0]!.reject(new Error("504"));
    await vi.advanceTimersByTimeAsync(0);
    expect(onFailure).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(READ_RETRY_FIRST_MS);
    expect(read).toHaveBeenCalledTimes(2);
    tries[1]!.resolve("b");
    await vi.advanceTimersByTimeAsync(0);
    expect(onAnswer).toHaveBeenCalledExactlyOnceWith("b");
  });

  it("keeps a slow try past its deadline, starts another alongside, and takes whichever answers first", async () => {
    const { read, tries } = manualRead();
    const onAnswer = vi.fn();
    const onFailure = vi.fn();
    readUntilAnswered(read, onAnswer, onFailure);
    await vi.advanceTimersByTimeAsync(READ_TRY_FIRST_DEADLINE_MS);
    // The first try is still out (not aborted); a second has started at once, and the page may say it is retrying.
    expect(read).toHaveBeenCalledTimes(2);
    expect(tries[0]!.signal.aborted).toBe(false);
    expect(onFailure).toHaveBeenCalledTimes(1);
    // The slow first try answers: it is used, and the second is aborted.
    tries[0]!.resolve("slow but fine");
    await vi.advanceTimersByTimeAsync(0);
    expect(onAnswer).toHaveBeenCalledExactlyOnceWith("slow but fine");
    expect(tries[1]!.signal.aborted).toBe(true);
    tries[1]!.resolve("too late");
    await vi.advanceTimersByTimeAsync(READ_TRY_MAX_DEADLINE_MS * 3);
    expect(onAnswer).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("gives each new try a longer deadline, and keeps at most two out: a third cancels the newer one, never the first", async () => {
    const { read, tries } = manualRead();
    readUntilAnswered(read, vi.fn());
    await vi.advanceTimersByTimeAsync(READ_TRY_FIRST_DEADLINE_MS);
    expect(read).toHaveBeenCalledTimes(2);
    // The second try's deadline is twice the first's.
    await vi.advanceTimersByTimeAsync(READ_TRY_FIRST_DEADLINE_MS * 2 - 1);
    expect(read).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(read).toHaveBeenCalledTimes(3);
    expect(READ_TRIES_IN_FLIGHT).toBe(2);
    expect(tries[0]!.signal.aborted).toBe(false);
    expect(tries[1]!.signal.aborted).toBe(true);
    expect(tries[2]!.signal.aborted).toBe(false);
  });

  it.each([7_000, 30_000, 130_000, 600_000])(
    "a read that always takes %i ms answers then, never later than one try that waits",
    async (takes) => {
      const read = vi.fn(
        (signal: AbortSignal) =>
          new Promise<number>((resolve, reject) => {
            const started = Date.now();
            const t = setTimeout(() => resolve(started), takes);
            signal.addEventListener("abort", () => {
              clearTimeout(t);
              reject(new Error("AbortError"));
            });
          }),
      );
      const onAnswer = vi.fn();
      const t0 = Date.now();
      readUntilAnswered(read, onAnswer);
      await vi.advanceTimersByTimeAsync(takes - 1);
      expect(onAnswer).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      // The first try (started at once) is the one that answers.
      expect(onAnswer).toHaveBeenCalledExactlyOnceWith(t0);
    },
  );

  it("tries again after a failure even while an older try past its deadline is still out", async () => {
    const { read, tries } = manualRead();
    const onAnswer = vi.fn();
    readUntilAnswered(read, onAnswer);
    await vi.advanceTimersByTimeAsync(READ_TRY_FIRST_DEADLINE_MS);
    expect(read).toHaveBeenCalledTimes(2);
    // The second try fails; the first is past its deadline, so it is not counted on to start the next try.
    tries[1]!.reject(new Error("504"));
    await vi.advanceTimersByTimeAsync(READ_RETRY_FIRST_MS);
    expect(read).toHaveBeenCalledTimes(3);
    // The first one may still answer, and is used.
    tries[0]!.resolve("first");
    await vi.advanceTimersByTimeAsync(0);
    expect(onAnswer).toHaveBeenCalledExactlyOnceWith("first");
    expect(tries[2]!.signal.aborted).toBe(true);
  });

  it("starts another try for a read whose fetcher ignores the signal and never settles", async () => {
    const read = vi.fn(() => new Promise<string>(() => {}));
    readUntilAnswered(read, vi.fn());
    await vi.advanceTimersByTimeAsync(READ_TRY_FIRST_DEADLINE_MS);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("treats a read that throws at once as a failure", async () => {
    const read = vi.fn((): Promise<string> => {
      throw new Error("sync");
    });
    const onFailure = vi.fn();
    readUntilAnswered(read, vi.fn(), onFailure);
    await vi.advanceTimersByTimeAsync(0);
    expect(onFailure).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(READ_RETRY_FIRST_MS);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("leaves no retry behind when the failure callback itself stops the read", async () => {
    const { read, tries } = manualRead();
    const stop: () => void = readUntilAnswered(read, vi.fn(), () => stop());
    tries[0]!.reject(new Error("504"));
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(READ_TRY_MAX_DEADLINE_MS * 3);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("stops: aborts the try in flight, and neither answers nor tries again", async () => {
    const { read, tries } = manualRead();
    const onAnswer = vi.fn();
    const onFailure = vi.fn();
    const stop = readUntilAnswered(read, onAnswer, onFailure);
    stop();
    expect(tries[0]!.signal.aborted).toBe(true);
    tries[0]!.resolve("after stop");
    await vi.advanceTimersByTimeAsync(READ_TRY_MAX_DEADLINE_MS * 3);
    expect(onAnswer).not.toHaveBeenCalled();
    expect(onFailure).not.toHaveBeenCalled();
    expect(read).toHaveBeenCalledTimes(1);
  });
});
