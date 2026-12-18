// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  nextReadRetryPause,
  nextReadTryDeadline,
  readUntilAnswered as startReading,
  READ_RETRY_FIRST_MS,
  READ_RETRY_MAX_MS,
  READ_TRIES_IN_FLIGHT,
  READ_TRY_FIRST_DEADLINE_MS,
  READ_TRY_LOST_MS,
  READ_TRY_MAX_DEADLINE_MS,
} from "@/lib/read-retry";

/** The stop function of every read a test starts. */
const stops: (() => void)[] = [];
/** readUntilAnswered, with its stop function kept so that each read is stopped after its test. */
function readUntilAnswered<T>(
  read: (signal: AbortSignal) => Promise<T>,
  onAnswer: (value: T) => void,
  onFailure?: () => void,
): () => void {
  const stop = startReading(read, onAnswer, onFailure);
  stops.push(stop);
  return stop;
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  // A read left running would still listen for online and tab-shown events, and a later test's events would start its
  // tries on that test's clock. Stopped, it leaves no timer.
  for (const stop of stops.splice(0)) stop();
  const timersLeft = vi.getTimerCount();
  vi.useRealTimers();
  vi.restoreAllMocks();
  expect(timersLeft).toBe(0);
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

/**
 * A read that answers each try as `outcome` says for the time it is sent, and records when each try was sent and when
 * it was cancelled.
 */
function scriptedRead(outcome: (sentAt: number) => "fail" | "hang" | "answer") {
  const t0 = Date.now();
  const starts: number[] = [];
  const signals: AbortSignal[] = [];
  const abortedAt: (number | undefined)[] = [];
  const read = vi.fn((signal: AbortSignal) => {
    const sentAt = Date.now() - t0;
    const i = starts.length;
    starts.push(sentAt);
    signals.push(signal);
    abortedAt.push(undefined);
    signal.addEventListener("abort", () => (abortedAt[i] = Date.now() - t0));
    const o = outcome(sentAt);
    if (o === "fail") return Promise.reject(new Error("503"));
    if (o === "hang") return new Promise<string>(() => {});
    return Promise.resolve("answer");
  });
  return { read, starts, signals, abortedAt, t0 };
}

/**
 * A read whose first `lost` requests never settle. Every later one answers `takes` ms after it is sent, with the time it
 * was sent, unless its try is cancelled first.
 */
function lostThenAnswers(lost: number, takes: number) {
  const t0 = Date.now();
  let n = 0;
  const signals: AbortSignal[] = [];
  const read = vi.fn((signal: AbortSignal) => {
    const sentAt = Date.now() - t0;
    signals.push(signal);
    return new Promise<number>((resolve, reject) => {
      if (++n <= lost) return;
      const timer = setTimeout(() => resolve(sentAt), takes);
      signal.addEventListener("abort", () => {
        clearTimeout(timer);
        reject(new Error("AbortError"));
      });
    });
  });
  return { read, signals, t0 };
}

describe("read-retry timing", () => {
  it("doubles the pause up to its longest, 8 s, and the deadline up to its longest, 16 s; the second try keeps its slot for 60 s", () => {
    const pauses = [READ_RETRY_FIRST_MS];
    const deadlines = [READ_TRY_FIRST_DEADLINE_MS];
    for (let i = 0; i < 7; i++) {
      pauses.push(nextReadRetryPause(pauses.at(-1)!));
      deadlines.push(nextReadTryDeadline(deadlines.at(-1)!));
    }
    expect(pauses).toEqual([1_000, 2_000, 4_000, 8_000, 8_000, 8_000, 8_000, 8_000]);
    expect(deadlines).toEqual([8_000, 16_000, 16_000, 16_000, 16_000, 16_000, 16_000, 16_000]);
    expect(READ_RETRY_MAX_MS).toBe(8_000);
    expect(READ_TRY_MAX_DEADLINE_MS).toBe(16_000);
    expect(READ_TRY_LOST_MS).toBe(60_000);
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

  it("gives the try after one that ran out of time a longer deadline, and keeps at most three out: within the first minute a fourth cancels the third, not the first two", async () => {
    const { read, tries } = manualRead();
    readUntilAnswered(read, vi.fn());
    await vi.advanceTimersByTimeAsync(READ_TRY_FIRST_DEADLINE_MS);
    expect(read).toHaveBeenCalledTimes(2);
    // The second try's deadline is twice the first's.
    await vi.advanceTimersByTimeAsync(READ_TRY_FIRST_DEADLINE_MS * 2 - 1);
    expect(read).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(read).toHaveBeenCalledTimes(3);
    expect(READ_TRIES_IN_FLIGHT).toBe(3);
    expect(tries.map((t) => t.signal.aborted)).toEqual([false, false, false]);
    // Only the third slot rotates: each newer try cancels the one before it there (the second has been out 32 s, then
    // 48 s, under 60 s).
    await vi.advanceTimersByTimeAsync(READ_TRY_MAX_DEADLINE_MS);
    expect(read).toHaveBeenCalledTimes(4);
    expect(tries.map((t) => t.signal.aborted)).toEqual([false, false, true, false]);
    await vi.advanceTimersByTimeAsync(READ_TRY_MAX_DEADLINE_MS);
    expect(read).toHaveBeenCalledTimes(5);
    expect(tries.map((t) => t.signal.aborted)).toEqual([false, false, true, true, false]);
  });

  it.each([
    { step: 3_600_000, clock: "steps forward an hour" },
    { step: -3_600_000, clock: "steps back an hour" },
  ])(
    "the wall clock $clock with three out: the next try lets the second go, never the first",
    async ({ step }) => {
      const { read, tries } = manualRead();
      readUntilAnswered(read, vi.fn());
      // Tries at 0, 8 and 24 s, none answering.
      await vi.advanceTimersByTimeAsync(24_000);
      expect(read).toHaveBeenCalledTimes(3);
      vi.setSystemTime(Date.now() + step);
      // At 40 s the second has been out 32 s of real time, but its age reads as over an hour, or below zero: either way
      // it is let go, not the third. Without the step the third would go (the test above).
      await vi.advanceTimersByTimeAsync(READ_TRY_MAX_DEADLINE_MS);
      expect(read).toHaveBeenCalledTimes(4);
      expect(tries.map((t) => t.signal.aborted)).toEqual([false, true, false, false]);
      // The try sent at 24 s, before the step, is now second and goes the same way at 56 s. The one sent at 40 s, after
      // the step, has a true age: at 72 s it has been out 32 s and keeps its slot, so the third rotates again.
      await vi.advanceTimersByTimeAsync(READ_TRY_MAX_DEADLINE_MS);
      expect(tries.map((t) => t.signal.aborted)).toEqual([false, true, true, false, false]);
      await vi.advanceTimersByTimeAsync(READ_TRY_MAX_DEADLINE_MS);
      expect(tries.map((t) => t.signal.aborted)).toEqual([false, true, true, false, true, false]);
    },
  );

  it("the first request is lost for good and every later one takes 20 s: the try kept beside it answers", async () => {
    const { read, t0 } = lostThenAnswers(1, 20_000);
    let answer: { sentAt: number; at: number } | null = null;
    readUntilAnswered(read, (sentAt) => (answer = { sentAt, at: Date.now() - t0 }));
    // Tries at 0 s (lost) and 8 s, then 24 s, when the one sent at 8 s runs out of its 16 s deadline. That one keeps
    // its slot beside the lost one, and answers at 28 s.
    await vi.advanceTimersByTimeAsync(28_000 - 1);
    expect(answer).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    expect(answer).toEqual({ sentAt: 8_000, at: 28_000 });
    expect(read).toHaveBeenCalledTimes(3);
  });

  it("the first two requests are lost for good: a later try still answers if it takes less than its 16 s deadline", async () => {
    const { read, t0 } = lostThenAnswers(2, 15_000);
    let answer: { sentAt: number; at: number } | null = null;
    readUntilAnswered(read, (sentAt) => (answer = { sentAt, at: Date.now() - t0 }));
    // Tries at 0 s and 8 s (both lost, both kept), then 24 s in the third slot, which answers at 39 s. Had it taken
    // 16 s or more, the try at 40 s would have cancelled it, and so on for each try in that slot until the second has
    // been out 60 s (the next test).
    await vi.advanceTimersByTimeAsync(39_000);
    expect(answer).toEqual({ sentAt: 24_000, at: 39_000 });
    expect(read).toHaveBeenCalledTimes(3);
  });

  it("the first two requests are lost for good and every later one takes 20 s: the second is let go at 72 s, the first never, and the try sent at 56 s answers", async () => {
    const { read, signals, t0 } = lostThenAnswers(2, 20_000);
    let answer: { sentAt: number; at: number } | null = null;
    readUntilAnswered(read, (sentAt) => (answer = { sentAt, at: Date.now() - t0 }));
    // Tries at 0 s and 8 s (lost), then 24 s and 40 s in the third slot, each cancelled at its 16 s deadline by the
    // next.
    await vi.advanceTimersByTimeAsync(72_000 - 1);
    expect(read).toHaveBeenCalledTimes(5);
    expect(signals.map((s) => s.aborted)).toEqual([false, false, true, true, false]);
    // The try at 72 s starts when the second has been out 64 s, over 60 s: the second is let go, and the one sent at
    // 56 s moves up to its slot. The first keeps its slot.
    await vi.advanceTimersByTimeAsync(1);
    expect(read).toHaveBeenCalledTimes(6);
    expect(signals.map((s) => s.aborted)).toEqual([false, true, true, true, false, false]);
    expect(answer).toBeNull();
    // The try sent at 56 s answers 20 s later; the first was never cancelled before then.
    await vi.advanceTimersByTimeAsync(76_000 - 72_000 - 1);
    expect(answer).toBeNull();
    expect(signals[0]!.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(answer).toEqual({ sentAt: 56_000, at: 76_000 });
    expect(read).toHaveBeenCalledTimes(6);
  });

  it("the first request answers after 90 s and every later one is lost: the first try's answer arrives at 90 s", async () => {
    const t0 = Date.now();
    const signals: AbortSignal[] = [];
    const read = vi.fn((signal: AbortSignal) => {
      const sentAt = Date.now() - t0;
      signals.push(signal);
      return new Promise<number>((resolve, reject) => {
        if (signals.length > 1) return;
        const timer = setTimeout(() => resolve(sentAt), 90_000);
        signal.addEventListener("abort", () => {
          clearTimeout(timer);
          reject(new Error("AbortError"));
        });
      });
    });
    let answer: { sentAt: number; at: number } | null = null;
    readUntilAnswered(read, (sentAt) => (answer = { sentAt, at: Date.now() - t0 }));
    // Tries at 0, 8 and 24 s, then every 16 s. The second is let go at 72 s; the first never is.
    await vi.advanceTimersByTimeAsync(90_000 - 1);
    expect(answer).toBeNull();
    expect(read).toHaveBeenCalledTimes(7);
    expect(signals.map((s) => s.aborted)).toEqual([false, true, true, true, false, true, false]);
    await vi.advanceTimersByTimeAsync(1);
    expect(answer).toEqual({ sentAt: 0, at: 90_000 });
  });

  it("every answer takes 50 s and none is lost: the first try answers at 50 s, and is not cancelled before then", async () => {
    const { read, signals, t0 } = lostThenAnswers(0, 50_000);
    let answer: { sentAt: number; at: number } | null = null;
    readUntilAnswered(read, (sentAt) => (answer = { sentAt, at: Date.now() - t0 }));
    // Tries at 0, 8, 24 and 40 s. The one at 40 s cancels the one at 24 s: the second has been out 32 s, under 60 s.
    await vi.advanceTimersByTimeAsync(50_000 - 1);
    expect(answer).toBeNull();
    expect(read).toHaveBeenCalledTimes(4);
    expect(signals.map((s) => s.aborted)).toEqual([false, false, true, false]);
    await vi.advanceTimersByTimeAsync(1);
    expect(answer).toEqual({ sentAt: 0, at: 50_000 });
    expect(read).toHaveBeenCalledTimes(4);
  });

  it.each([
    { age: 59_999, lost: false, outcome: "keeps it, and cancels the newest of the older tries" },
    { age: 60_000, lost: true, outcome: "lets it go, and the third moves up to its slot" },
  ])(
    "a new try that starts when the second has been out $age ms $outcome; the first keeps its slot",
    async ({ age, lost }) => {
      const { read, tries } = manualRead();
      const t0 = Date.now();
      const sentAt: number[] = [];
      readUntilAnswered((signal) => {
        sentAt.push(Date.now() - t0);
        return read(signal);
      }, vi.fn());
      // Tries at 0 s and 8 s, both lost, and at 24 s, which fails 33 s before the sixth try. After the first pause,
      // 1 s, the fourth starts with a 16 s deadline; the fifth starts at that deadline and cancels the fourth (the
      // second has been out less than 60 s); the sixth starts at the fifth's deadline, when the second has been out
      // `age` ms.
      await vi.advanceTimersByTimeAsync(age - 25_000);
      expect(read).toHaveBeenCalledTimes(3);
      tries[2]!.reject(new Error("503"));
      await vi.advanceTimersByTimeAsync(READ_RETRY_FIRST_MS);
      expect(read).toHaveBeenCalledTimes(4);
      await vi.advanceTimersByTimeAsync(READ_TRY_MAX_DEADLINE_MS);
      expect(read).toHaveBeenCalledTimes(5);
      expect(tries.map((t) => t.signal.aborted)).toEqual([false, false, false, true, false]);
      await vi.advanceTimersByTimeAsync(READ_TRY_MAX_DEADLINE_MS - 1);
      expect(read).toHaveBeenCalledTimes(5);
      await vi.advanceTimersByTimeAsync(1);
      expect(read).toHaveBeenCalledTimes(6);
      expect(sentAt).toEqual([0, 8_000, 24_000, age - 24_000, age - 8_000, age + 8_000]);
      expect(Date.now() - t0 - sentAt[1]!).toBe(age);
      expect(tries.map((t) => t.signal.aborted)).toEqual(
        lost ? [false, true, false, true, false, false] : [false, false, false, true, true, false],
      );
    },
  );

  it.each([7_000, 30_000, 59_000, 130_000, 600_000])(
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

  it("adds no pause when an older try past its deadline fails while the newest is within its own", async () => {
    const { read, tries } = manualRead();
    readUntilAnswered(read, vi.fn());
    await vi.advanceTimersByTimeAsync(READ_TRY_FIRST_DEADLINE_MS);
    expect(read).toHaveBeenCalledTimes(2);
    // The first try, past its deadline, fails. The second will start the next try if it runs out of time, so no pause
    // is added: the only timer is the second try's deadline, twice the first's.
    tries[0]!.reject(new Error("504"));
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(READ_TRY_FIRST_DEADLINE_MS * 2 - 1);
    expect(read).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(read).toHaveBeenCalledTimes(3);
  });

  it("never uses an answer from a try that was let go: neither the second, let go at 72 s, nor one cancelled in the third slot", async () => {
    const { read, tries } = manualRead();
    const onAnswer = vi.fn();
    readUntilAnswered(read, onAnswer);
    await vi.advanceTimersByTimeAsync(72_000);
    expect(tries.map((t) => t.signal.aborted)).toEqual([false, true, true, true, false, false]);
    tries[1]!.resolve("let go from the second slot");
    tries[2]!.resolve("cancelled in the third slot");
    await vi.advanceTimersByTimeAsync(0);
    expect(onAnswer).not.toHaveBeenCalled();
    tries[4]!.resolve("still out");
    await vi.advanceTimersByTimeAsync(0);
    expect(onAnswer).toHaveBeenCalledExactlyOnceWith("still out");
  });

  it("never reports the failure of a try that was let go, from the second slot or the third", async () => {
    const { read, tries } = manualRead();
    const onFailure = vi.fn();
    readUntilAnswered(read, vi.fn(), onFailure);
    await vi.advanceTimersByTimeAsync(72_000);
    expect(tries.map((t) => t.signal.aborted)).toEqual([false, true, true, true, false, false]);
    // One report for each deadline reached: at 8, 24, 40, 56 and 72 s.
    expect(onFailure).toHaveBeenCalledTimes(5);
    tries[1]!.reject(new Error("AbortError"));
    tries[2]!.reject(new Error("AbortError"));
    tries[3]!.reject(new Error("AbortError"));
    await vi.advanceTimersByTimeAsync(0);
    expect(onFailure).toHaveBeenCalledTimes(5);
    // The tries still out are unchanged: the newest's deadline is the only timer.
    expect(vi.getTimerCount()).toBe(1);
  });

  it("has aborted every try and cleared every timer by the time onAnswer runs", async () => {
    const { read, tries } = manualRead();
    let seen: { aborted: boolean[]; timers: number } | null = null;
    readUntilAnswered(read, () => {
      seen = { aborted: tries.map((t) => t.signal.aborted), timers: vi.getTimerCount() };
    });
    await vi.advanceTimersByTimeAsync(READ_TRY_FIRST_DEADLINE_MS + READ_TRY_MAX_DEADLINE_MS);
    expect(read).toHaveBeenCalledTimes(3);
    tries[1]!.resolve("b");
    await vi.advanceTimersByTimeAsync(0);
    expect(seen).toEqual({ aborted: [true, true, true], timers: 0 });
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

  it("stops: aborts every try out, the slow ones kept past their deadlines too, and leaves no timer", async () => {
    const { read, tries } = manualRead();
    const onAnswer = vi.fn();
    const stop = readUntilAnswered(read, onAnswer);
    await vi.advanceTimersByTimeAsync(READ_TRY_FIRST_DEADLINE_MS + READ_TRY_MAX_DEADLINE_MS);
    expect(read).toHaveBeenCalledTimes(3);
    stop();
    expect(tries.map((t) => t.signal.aborted)).toEqual([true, true, true]);
    expect(vi.getTimerCount()).toBe(0);
    for (const t of tries) t.resolve("after stop");
    await vi.advanceTimersByTimeAsync(READ_TRY_MAX_DEADLINE_MS * 3);
    expect(onAnswer).not.toHaveBeenCalled();
    expect(read).toHaveBeenCalledTimes(3);
  });

  it("stops while the next try waits out its pause: the pause is cleared, and no timer is left", async () => {
    const { read, tries } = manualRead();
    const onFailure = vi.fn();
    const stop = readUntilAnswered(read, vi.fn(), onFailure);
    tries[0]!.reject(new Error("503"));
    await vi.advanceTimersByTimeAsync(0);
    expect(onFailure).toHaveBeenCalledTimes(1);
    // The pause before the next try is the only timer.
    expect(vi.getTimerCount()).toBe(1);
    stop();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(READ_RETRY_MAX_MS * 3);
    expect(read).toHaveBeenCalledTimes(1);
  });
});

describe("readUntilAnswered after a short outage", () => {
  it("three quick failures, then a lost request: the next try starts one first deadline after the lost one", async () => {
    let n = 0;
    const { read, starts } = scriptedRead(() => (++n <= 3 ? "fail" : "hang"));
    readUntilAnswered(read, vi.fn());
    await vi.advanceTimersByTimeAsync(7_000);
    // Failed at 0, 1 and 3 s; the fourth, sent at 7 s, is lost. A failure did not lengthen its deadline.
    expect(starts).toEqual([0, 1_000, 3_000, 7_000]);
    await vi.advanceTimersByTimeAsync(READ_TRY_FIRST_DEADLINE_MS - 1);
    expect(read).toHaveBeenCalledTimes(4);
    await vi.advanceTimersByTimeAsync(1);
    expect(read).toHaveBeenCalledTimes(5);
    expect(starts[4]! - starts[3]!).toBe(READ_TRY_FIRST_DEADLINE_MS);
  });

  it("a try sent after a failure keeps the deadline as it is: it is lengthened only by a try that ran out of time", async () => {
    let n = 0;
    // Fails at once, then lost from then on.
    const { read, starts } = scriptedRead(() => (++n === 1 ? "fail" : "hang"));
    readUntilAnswered(read, vi.fn());
    await vi.advanceTimersByTimeAsync(60_000);
    // 0: fails at once. 1 s, after the first pause: lost, with the first deadline, 8 s, as the failure left it. 9 s: that
    // one ran out of time, so this one gets 16 s, and from then on a new try every 16 s. Had the failure lengthened the
    // deadline, the try sent at 1 s would have run out at 17 s.
    expect(starts).toEqual([0, 1_000, 9_000, 25_000, 41_000, 57_000]);
    expect(starts[2]! - starts[1]!).toBe(READ_TRY_FIRST_DEADLINE_MS);
  });

  it("repeated failures: the gap between tries is never more than the longest pause, 8 s", async () => {
    const { read, starts } = scriptedRead(() => "fail");
    readUntilAnswered(read, vi.fn());
    await vi.advanceTimersByTimeAsync(120_000);
    const gaps = starts.slice(1).map((s, i) => s - starts[i]!);
    expect(gaps.slice(0, 6)).toEqual([1_000, 2_000, 4_000, 8_000, 8_000, 8_000]);
    expect(Math.max(...gaps)).toBe(8_000);
    // The worst case for a long outage: tries at 0, 1, 3, 7 and 15 s, then one every 8 s.
    expect(read).toHaveBeenCalledTimes(18);
  });

  it.each([0, 300])(
    "failures (each after %i ms) for the first 20 s, then an answer: answered by 28 s (20 s and the longest pause)",
    async (failsAfter) => {
      const t0 = Date.now();
      const read = vi.fn(async () => {
        const sentAt = Date.now() - t0;
        await new Promise((r) => setTimeout(r, failsAfter));
        if (sentAt < 20_000) throw new Error("503");
        return "answer";
      });
      let answeredAt: number | null = null;
      readUntilAnswered(read, () => (answeredAt = Date.now() - t0));
      await vi.advanceTimersByTimeAsync(20_000 + 8_000);
      expect(answeredAt).not.toBeNull();
      expect(answeredAt!).toBeLessThanOrEqual(28_000);
    },
  );

  it("tries that run out of time lengthen the next deadline, doubling up to 16 s", async () => {
    const { read, starts } = scriptedRead(() => "hang");
    readUntilAnswered(read, vi.fn());
    await vi.advanceTimersByTimeAsync(72_000);
    // Deadlines 8, 16, then 16 s from then on.
    expect(starts).toEqual([0, 8_000, 24_000, 40_000, 56_000, 72_000]);
  });

  it("in a long outage of lost requests keeps at most three out, never lets the first go, lets each try in the second slot go once it has been out 60 s, and starts one try per 16 s", async () => {
    const { read, starts, signals, abortedAt } = scriptedRead(() => "hang");
    readUntilAnswered(read, vi.fn());
    let most = 0;
    for (let t = 1_000; t <= 600_000; t += 1_000) {
      await vi.advanceTimersByTimeAsync(1_000);
      const outNow = signals.filter((s) => !s.aborted).length;
      most = Math.max(most, outNow);
      expect(outNow).toBeLessThanOrEqual(READ_TRIES_IN_FLIGHT);
      expect(signals[0]!.aborted).toBe(false);
      if (t >= 8_000) expect(signals[1]!.aborted).toBe(t >= 72_000);
    }
    expect(most).toBe(3);
    const gaps = starts.slice(1).map((s, i) => s - starts[i]!);
    expect(gaps[0]).toBe(8_000);
    expect(new Set(gaps.slice(1))).toEqual(new Set([16_000]));
    expect(starts).toHaveLength(39);
    // How long each try was out before it was cancelled. The first never is. The second is let go at 72 s, by the
    // first try to start once it has been out 60 s, and the one sent at 56 s moves up to its slot. So the tries sent at
    // 8 s and every 48 s after it keep the second slot for 64 s each, and every other try is cancelled in the third
    // slot at its 16 s deadline. At 600 s the tries sent at 0, 584 and 600 s are out.
    const outFor = starts.map((s, i) =>
      abortedAt[i] === undefined ? undefined : abortedAt[i]! - s,
    );
    expect(outFor.slice(0, 11)).toEqual([
      undefined,
      64_000,
      16_000,
      16_000,
      64_000,
      16_000,
      16_000,
      64_000,
      16_000,
      16_000,
      64_000,
    ]);
    expect(outFor).toEqual(
      starts.map((s) =>
        s === 0 || s >= 584_000 ? undefined : (s - 8_000) % 48_000 === 0 ? 64_000 : 16_000,
      ),
    );
  });

  it("a late answer from the try kept past its deadline still counts during an outage of failures", async () => {
    const { read, tries } = manualRead();
    const onAnswer = vi.fn();
    readUntilAnswered(read, onAnswer);
    await vi.advanceTimersByTimeAsync(READ_TRY_FIRST_DEADLINE_MS);
    // Every newer try fails at once, for a minute.
    for (let t = 0; t < 60_000; t += 1_000) {
      for (const tr of tries.slice(1)) tr.reject(new Error("503"));
      await vi.advanceTimersByTimeAsync(1_000);
    }
    expect(tries[0]!.signal.aborted).toBe(false);
    tries[0]!.resolve("late");
    await vi.advanceTimersByTimeAsync(0);
    expect(onAnswer).toHaveBeenCalledExactlyOnceWith("late");
  });
});

describe("readUntilAnswered when the browser comes back online or the tab is shown again", () => {
  let visibility: DocumentVisibilityState = "visible";
  beforeEach(() => {
    visibility = "visible";
    vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visibility);
  });
  const goOnline = () => window.dispatchEvent(new Event("online"));
  const setVisibility = (v: DocumentVisibilityState) => {
    visibility = v;
    document.dispatchEvent(new Event("visibilitychange"));
  };

  it("starts the try waiting out its pause at once when the browser comes back online", async () => {
    const { read, starts } = scriptedRead(() => "fail");
    readUntilAnswered(read, vi.fn());
    // Failed at 0, 1, 3 and 7 s: the next try waits 8 s, until 15 s.
    await vi.advanceTimersByTimeAsync(9_000);
    expect(read).toHaveBeenCalledTimes(4);
    goOnline();
    expect(read).toHaveBeenCalledTimes(5);
    expect(starts.at(-1)).toBe(9_000);
    // That try fails too: the next one waits its pause, and the timer it replaced does not also start one.
    await vi.advanceTimersByTimeAsync(8_000 - 1);
    expect(read).toHaveBeenCalledTimes(5);
    await vi.advanceTimersByTimeAsync(1);
    expect(read).toHaveBeenCalledTimes(6);
  });

  it("starts the try waiting out its pause at once when the tab is shown again, not when it is hidden", async () => {
    const { read } = scriptedRead(() => "fail");
    readUntilAnswered(read, vi.fn());
    await vi.advanceTimersByTimeAsync(0);
    expect(read).toHaveBeenCalledTimes(1);
    setVisibility("hidden");
    expect(read).toHaveBeenCalledTimes(1);
    setVisibility("visible");
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("adds no try while one is out within its deadline", async () => {
    const { read } = manualRead();
    readUntilAnswered(read, vi.fn());
    goOnline();
    setVisibility("visible");
    expect(read).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(READ_TRY_FIRST_DEADLINE_MS);
    // Past the first one's deadline a second is out (within its own), so still nothing is added.
    expect(read).toHaveBeenCalledTimes(2);
    goOnline();
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("stop removes the listeners: nothing is tried once stopped or answered", async () => {
    const add = vi.spyOn(window, "addEventListener");
    const remove = vi.spyOn(window, "removeEventListener");
    const addDoc = vi.spyOn(document, "addEventListener");
    const removeDoc = vi.spyOn(document, "removeEventListener");
    const { read, tries } = manualRead();
    const stop = readUntilAnswered(read, vi.fn());
    tries[0]!.reject(new Error("503"));
    await vi.advanceTimersByTimeAsync(0);
    stop();
    const online = add.mock.calls.find(([type]) => type === "online")![1];
    const shown = addDoc.mock.calls.find(([type]) => type === "visibilitychange")![1];
    expect(remove).toHaveBeenCalledWith("online", online);
    expect(removeDoc).toHaveBeenCalledWith("visibilitychange", shown);
    goOnline();
    setVisibility("visible");
    await vi.advanceTimersByTimeAsync(READ_TRY_MAX_DEADLINE_MS * 3);
    expect(read).toHaveBeenCalledTimes(1);

    // An answer stops it the same way.
    remove.mockClear();
    const second = manualRead();
    readUntilAnswered(second.read, vi.fn());
    second.tries[0]!.resolve("a");
    await vi.advanceTimersByTimeAsync(0);
    expect(remove).toHaveBeenCalledWith("online", expect.any(Function));
    goOnline();
    expect(second.read).toHaveBeenCalledTimes(1);
  });
});
