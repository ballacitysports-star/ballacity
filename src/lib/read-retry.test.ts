import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  nextReadRetryPause,
  nextReadTryDeadline,
  readUntilAnswered,
  READ_RETRY_FIRST_MS,
  READ_RETRY_MAX_MS,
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

  it("aborts a try at its deadline, ignores its late answer, and gives the next try a longer deadline", async () => {
    const { read, tries } = manualRead();
    const onAnswer = vi.fn();
    readUntilAnswered(read, onAnswer);
    await vi.advanceTimersByTimeAsync(READ_TRY_FIRST_DEADLINE_MS);
    expect(tries[0]!.signal.aborted).toBe(true);
    tries[0]!.resolve("late");
    await vi.advanceTimersByTimeAsync(READ_RETRY_FIRST_MS);
    expect(onAnswer).not.toHaveBeenCalled();
    expect(read).toHaveBeenCalledTimes(2);
    // The second try is still open after the first deadline has passed again.
    await vi.advanceTimersByTimeAsync(READ_TRY_FIRST_DEADLINE_MS + 1);
    expect(tries[1]!.signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(READ_TRY_FIRST_DEADLINE_MS);
    expect(tries[1]!.signal.aborted).toBe(true);
  });

  it("retries a read whose fetcher ignores the signal and never settles", async () => {
    const read = vi.fn(() => new Promise<string>(() => {}));
    readUntilAnswered(read, vi.fn());
    await vi.advanceTimersByTimeAsync(READ_TRY_FIRST_DEADLINE_MS + READ_RETRY_FIRST_MS);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("treats a read that throws at once as a failure", async () => {
    const read = vi.fn((): Promise<string> => {
      throw new Error("sync");
    });
    const onFailure = vi.fn();
    readUntilAnswered(read, vi.fn(), onFailure);
    expect(onFailure).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(READ_RETRY_FIRST_MS);
    expect(read).toHaveBeenCalledTimes(2);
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
