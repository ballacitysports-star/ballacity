import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DB_INTERVAL_MS,
  DB_REQUEST_MS,
  DB_TICK_MS,
  DIAGNOSED_SPECS,
  FAILURE_WORK_MS,
  MAX_DB_READS,
  MIN_ASYNC_MS,
  OBSERVER_READ_MS,
  PROBE_MS,
  PROBE_REQUEST_MS,
  SESSION_READ_MS,
  UNREADABLE_REPORT,
  WRITE_CODE_MS,
  WriteLog,
  failureBudgetMs,
  type DbTick,
  type HttpRead,
  type ObserverSpec,
} from "../../e2e/helpers/realtime-diagnostics-core";
import {
  SingleFlight,
  StepRecorder,
  diagnoseStep,
  runDiagnosedStep,
  within,
  type StepDeps,
  type StepWiring,
} from "../../e2e/helpers/realtime-diagnostics-step";

/**
 * Tests of the failure-only diagnostics of the realtime roster-count specs, part 3: a diagnosed step
 * on a fake clock. It prints nothing on a pass, rethrows the step's own error object, bounds the
 * work done at failure (and keeps the spec's reserve), never throws itself, polls the database from
 * B's flip with at most one read in flight, and stops its poller and listeners either way. Part 1 is
 * e2e-realtime-diagnostics.test.ts. No browser, no network, no Supabase project.
 */

const REF = "abcdefghijklmnopqrst";
const BACKEND = `https://${REF}.supabase.co`;
const UUID = "3f2b8c1e-9a4d-4e6f-8b2a-1c3d5e7f9a0b";
const JWT =
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIzZjJiOGMxZSIsInJvbGUiOiJhdXRoZW50aWNhdGVkIn0.c2lnbmF0dXJl";
const EMAIL = "fixture.player@example.com";
const TITLE = "Saturday Sunrise Hoops at Riverside";
/** Every way a forbidden value could show in printed text. */
function expectClean(text: string) {
  expect(text).not.toContain(UUID);
  expect(text).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-/i);
  expect(text).not.toContain("eyJ");
  expect(text).not.toContain("@");
  expect(text).not.toContain(EMAIL);
  expect(text).not.toContain("Sunrise");
  expect(text).not.toContain("Riverside");
  expect(text).not.toContain(REF);
  expect(text).not.toMatch(/supabase\.(co|in)/i);
  expect(text).not.toContain("://");
  expect(text).not.toMatch(/apikey|access_token|bearer/i);
  expect(text).not.toMatch(/\bg1\b/);
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const ok = <T>(value: T, msTaken = 80): HttpRead<T> => ({
  outcome: "ok",
  status: 200,
  ms: msTaken,
  value,
});

// ---------------------------------------------------------------------------------------------
// Running a step: bounds, cleanup and the rethrow.
// ---------------------------------------------------------------------------------------------

const INFO = { spec: "join-cross-device-roster", step: "leave", change: "leave" } as const;
const RESERVE = DIAGNOSED_SPECS["join-cross-device-roster"].reserveMs;
const never = <T>() => new Promise<T>(() => undefined);

function fakeStep(over: Partial<StepDeps> = {}, observers: ObserverSpec[] = []) {
  const printed: string[] = [];
  const detach = vi.fn();
  const readDb = vi.fn(async () => ({
    joined: ok<number | "no row" | "unreadable">(0),
    row: ok<"present" | "absent" | "unreadable">("absent"),
  }));
  const probeGame = vi.fn(async () => ok(null, 50));
  const probeAuth = vi.fn(async () => ok(null, 20));
  const deps: StepDeps = {
    now: () => Date.now(),
    sleep: (msToWait) => new Promise((resolve) => setTimeout(resolve, msToWait)),
    readDb,
    probeGame,
    probeAuth,
    writes: () => ({ records: [], dropped: 0 }),
    settleWrites: async () => undefined,
    frames: () => [],
    detach,
    print: (text) => printed.push(text),
    remainingMs: () => 120_000,
    flight: new SingleFlight(),
    ...over,
  };
  const recorder = new StepRecorder(INFO, observers, deps);
  return { recorder, deps, printed, detach, readDb, probeGame, probeAuth };
}

/** Whether `p` has settled, without waiting for it. */
function track<T>(p: Promise<T>) {
  const state = { settled: false, value: undefined as unknown };
  void p.then(
    (v) => Object.assign(state, { settled: true, value: v }),
    (e) => Object.assign(state, { settled: true, value: e }),
  );
  return state;
}

/** Let every queued microtask run, without moving the fake clock. */
async function flush() {
  for (let i = 0; i < 50; i++) await Promise.resolve();
}

/** A promise that resolves after `msToWait` on the (fake) clock. */
const after = (msToWait: number) => new Promise<void>((resolve) => setTimeout(resolve, msToWait));

describe("a diagnosed step", () => {
  it("prints nothing on a pass, and stops its poller and listeners", async () => {
    vi.useFakeTimers();
    const { recorder, printed, detach, readDb } = fakeStep();
    const result = await runDiagnosedStep(recorder, async () => {
      recorder.flipped();
      recorder.waitingOn("aDetail");
      await vi.advanceTimersByTimeAsync(3_500);
      return "passed";
    });
    expect(result).toBe("passed");
    expect(printed).toEqual([]);
    expect(detach).toHaveBeenCalledTimes(1);
    // A read at the flip and then about one a second.
    expect(readDb).toHaveBeenCalledTimes(4);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(readDb).toHaveBeenCalledTimes(4);
    // A second stop changes nothing.
    await recorder.stop();
    expect(detach).toHaveBeenCalledTimes(1);
  });

  it("rethrows the step's own error object, unchanged, after printing once", async () => {
    vi.useFakeTimers();
    for (const thrown of [
      new Error("detail roster header did not revert"),
      "a string",
      undefined,
      Object.freeze({ odd: true }),
    ]) {
      const { recorder, printed, detach } = fakeStep();
      const message = thrown instanceof Error ? thrown.message : null;
      const stack = thrown instanceof Error ? thrown.stack : null;
      const run = track(
        runDiagnosedStep(recorder, async () => {
          recorder.flipped();
          await after(1_500);
          throw thrown;
        }),
      );
      await vi.advanceTimersByTimeAsync(1_500);
      await flush();
      expect(run.settled).toBe(true);
      expect(run.value).toBe(thrown);
      if (thrown instanceof Error) {
        expect(thrown.message).toBe(message);
        expect(thrown.stack).toBe(stack);
      }
      expect(printed).toHaveLength(1);
      expect(printed[0]).toMatch(
        /^\[realtime diagnostics\] join-cross-device-roster: the leave step failed/,
      );
      expect(detach).toHaveBeenCalledTimes(1);
    }
  });

  it("bounds the failure work: hung reads, observers, probe and code reads end at their limits", async () => {
    vi.useFakeTimers();
    const hung = vi.fn(() => never<number>());
    const { recorder, printed, detach } = fakeStep(
      {
        readDb: () => never(),
        probeGame: () => never(),
        probeAuth: () => never(),
        settleWrites: () => never(),
      },
      [{ key: "aDetail", read: hung, before: 1, expected: 0 }],
    );
    const error = new Error("timed out");
    const run = track(
      runDiagnosedStep(recorder, async () => {
        recorder.flipped();
        recorder.waitingOn("aDetail");
        await after(20_000);
        throw error;
      }),
    );
    await vi.advanceTimersByTimeAsync(20_000);
    const failedAt = Date.now();
    // The observers and the probe have OBSERVER_READ_MS and PROBE_MS; the write codes less.
    const longest = Math.max(OBSERVER_READ_MS, PROBE_MS, WRITE_CODE_MS);
    expect(longest).toBeLessThanOrEqual(FAILURE_WORK_MS);
    await vi.advanceTimersByTimeAsync(longest - 1);
    await flush();
    expect(run.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await flush();
    expect(run.settled).toBe(true);
    expect(run.value).toBe(error);
    expect(Date.now() - failedAt).toBe(longest);
    expect(hung).toHaveBeenCalledTimes(1);
    expect(detach).toHaveBeenCalledTimes(1);
    const text = printed[0]!;
    expect(text).toContain("A's detail header unreadable (expected 0, before 1, unreadable)");
    // Each probe read is bounded on its own, so a hung one reports a timeout, and a slow probe.
    expect(text).toContain(
      `latency probe: game row read timed out after ${PROBE_MS} ms; auth health timed out after ${PROBE_MS} ms`,
    );
    expect(text).toContain("the latency probe was slow (over 2000 ms), timed out or failed");
    // The hung first read timed out at DB_TICK_MS, and the reads after it found it still in flight.
    expect(text).toContain(`joined at +0 ms timed out after ${DB_TICK_MS} ms`);
    expect(text).toContain("skipped (previous read in flight)");
    expect(text).toContain(`diagnostics took ${longest} ms of a ${FAILURE_WORK_MS} ms bound`);
  });

  it("bounds each probe read on its own: a hung one is a timeout, and does not hide the other", async () => {
    vi.useFakeTimers();
    // Playwright's own timeout on a probe request is below the bound, so a slow answer that comes
    // back as Playwright's timeout is printed as one.
    expect(PROBE_REQUEST_MS).toBeLessThan(PROBE_MS);
    const hungGame = fakeStep({
      probeGame: () => never(),
      probeAuth: async () => ok(null, 20),
    });
    const run = track(
      runDiagnosedStep(hungGame.recorder, async () => {
        hungGame.recorder.flipped();
        throw new Error("x");
      }),
    );
    await vi.advanceTimersByTimeAsync(PROBE_MS - 1);
    expect(run.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await flush();
    expect(run.settled).toBe(true);
    const text = hungGame.printed[0]!;
    expect(text).toContain(
      `latency probe: game row read timed out after ${PROBE_MS} ms; auth health HTTP 200 in 20 ms`,
    );
    expect(text).toContain("signals: no game_participants write by B was seen; the latency probe");
    expect(text).not.toContain("(cut short)");

    // A probe read that throws is "failed", and slow too; a short budget bounds both reads by it,
    // and a read it cuts short was not answered (possibly not yet sent) within that cut bound: not a
    // timeout, but too little test time, even with the other read failed.
    const thrown = fakeStep({
      remainingMs: () => RESERVE + 1_200,
      probeGame: async () => {
        throw new Error(`${BACKEND} ${JWT}`);
      },
      probeAuth: () => never(),
    });
    const short = track(
      runDiagnosedStep(thrown.recorder, async () => Promise.reject(new Error("y"))),
    );
    await vi.advanceTimersByTimeAsync(1_200);
    await flush();
    expect(short.settled).toBe(true);
    expect(thrown.printed[0]).toContain(
      "latency probe: game row read failed (failed) after 0 ms; auth health not answered within its cut bound of 1200 ms (cut short by the time bound)",
    );
    expect(thrown.printed[0]).toContain(
      "the latency probe was slow (over 2000 ms), timed out or failed; too little test time was left for the observers and the probe",
    );
    expect(thrown.printed[0]).not.toContain("skipped");
    expectClean(thrown.printed[0]!);
  });

  it("a probe whose bound the reserve cut is cut short by the time bound, not slow", async () => {
    vi.useFakeTimers();
    // 1.5 s of budget left beyond the reserve; both probe reads are healthy (1.6 s, under the
    // 2 s that counts as slow) but answer after the budget.
    const answersIn = (msTaken: number) => async () => {
      await after(msTaken);
      return ok(null, msTaken);
    };
    const short = fakeStep({
      remainingMs: () => RESERVE + 1_500,
      probeGame: answersIn(1_600),
      probeAuth: answersIn(1_600),
    });
    const run = track(runDiagnosedStep(short.recorder, async () => Promise.reject(new Error("x"))));
    await vi.advanceTimersByTimeAsync(1_500);
    await flush();
    expect(run.settled).toBe(true);
    const text = short.printed[0]!;
    expect(text).toContain(
      "latency probe: game row read not answered within its cut bound of 1500 ms (cut short by the time bound); auth health not answered within its cut bound of 1500 ms (cut short by the time bound)",
    );
    expect(text).not.toContain("skipped");
    expect(text).toContain("too little test time was left for the observers and the probe");
    expect(text).not.toContain("the latency probe was slow");
    expect(text).not.toContain("timed out after 1500 ms");
    expect(text).toContain("of a 1500 ms bound");
    // With the full PROBE_MS, a read that does not answer in it is still a timeout, and slow.
    const full = fakeStep({ probeGame: answersIn(PROBE_MS + 100), probeAuth: answersIn(20) });
    const fullRun = track(
      runDiagnosedStep(full.recorder, async () => Promise.reject(new Error("y"))),
    );
    await vi.advanceTimersByTimeAsync(PROBE_MS);
    await flush();
    expect(fullRun.settled).toBe(true);
    expect(full.printed[0]).toContain(`game row read timed out after ${PROBE_MS} ms`);
    expect(full.printed[0]).toContain("the latency probe was slow");
    expect(full.printed[0]).not.toContain("too little test time");
  });

  it("the failure work ends at its budget even when a part of it never would", async () => {
    vi.useFakeTimers();
    const { recorder, printed } = fakeStep();
    recorder.flipped();
    // A poll loop that hangs: every other part bounds itself, so only the budget can end this.
    (recorder as unknown as { loop: Promise<void> }).loop = never<void>();
    const report = track(recorder.reportFailure());
    await vi.advanceTimersByTimeAsync(FAILURE_WORK_MS - 1);
    await flush();
    expect(report.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await flush();
    expect(report.settled).toBe(true);
    expect(printed[0]).toContain(
      `diagnostics took ${FAILURE_WORK_MS} ms of a ${FAILURE_WORK_MS} ms bound (cut short)`,
    );
    expect(printed[0]).toContain("the diagnostics hit their time bound");
  });

  it("keeps the spec's reserve: less test time left means less work, none below MIN_ASYNC_MS", async () => {
    vi.useFakeTimers();
    const slow = vi.fn(() => never<number>());
    const short = fakeStep({ remainingMs: () => RESERVE + 1_500 }, [
      { key: "aDetail", read: slow, before: 1, expected: 0 },
    ]);
    const run = track(runDiagnosedStep(short.recorder, async () => Promise.reject(new Error("x"))));
    await vi.advanceTimersByTimeAsync(1_499);
    await flush();
    expect(run.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await flush();
    expect(run.settled).toBe(true);
    expect(short.printed[0]).toContain("of a 1500 ms bound");

    for (const remaining of [RESERVE + MIN_ASYNC_MS - 1, RESERVE, 0, -5_000, NaN]) {
      const read = vi.fn(async () => 1);
      const none = fakeStep({ remainingMs: () => remaining }, [
        { key: "aDetail", read, before: 1, expected: 0 },
      ]);
      const settled = track(
        runDiagnosedStep(none.recorder, async () => Promise.reject(new Error("y"))),
      );
      // Nothing to wait for: it ends without any timer firing.
      await flush();
      expect(settled.settled).toBe(true);
      expect(read).not.toHaveBeenCalled();
      expect(none.probeGame).not.toHaveBeenCalled();
      expect(none.probeAuth).not.toHaveBeenCalled();
      expect(none.printed[0]).toContain("latency probe: skipped (too little test time left)");
      expect(none.printed[0]).toContain("A's detail header skipped");
    }
    expect(failureBudgetMs(60_000, RESERVE)).toBe(FAILURE_WORK_MS);
    expect(failureBudgetMs(RESERVE + 2_500, RESERVE)).toBe(2_500);
    expect(failureBudgetMs(RESERVE - 1, RESERVE)).toBe(0);
    expect(failureBudgetMs(NaN, RESERVE)).toBe(0);
    for (const { reserveMs } of Object.values(DIAGNOSED_SPECS))
      expect(reserveMs).toBeGreaterThan(FAILURE_WORK_MS);
  });

  it("never throws from the diagnostics: a broken dependency prints 'unreadable'", async () => {
    vi.useFakeTimers();
    const boom = () => {
      throw new Error(`${BACKEND} ${JWT}`);
    };
    const a = fakeStep({ writes: boom, frames: boom, detach: boom });
    const err = new Error("original");
    await expect(runDiagnosedStep(a.recorder, async () => Promise.reject(err))).rejects.toBe(err);
    expect(a.printed[0]).toContain("B's game_participants writes: unreadable");
    expect(a.printed[0]).toContain("frames: unreadable");
    expectClean(a.printed[0]!);

    const b = fakeStep({ remainingMs: boom });
    await expect(runDiagnosedStep(b.recorder, async () => Promise.reject(err))).rejects.toBe(err);
    expect(b.printed).toEqual([UNREADABLE_REPORT]);

    const c = fakeStep({ print: boom, probeGame: async () => boom() });
    await expect(runDiagnosedStep(c.recorder, async () => Promise.reject(err))).rejects.toBe(err);

    const d = fakeStep({}, [
      { key: "aDetail", read: () => boom(), before: 1, expected: 0 },
      { key: "aFeed", read: async () => TITLE as never, before: 1, expected: 0 },
    ]);
    await expect(runDiagnosedStep(d.recorder, async () => Promise.reject(err))).rejects.toBe(err);
    expect(d.printed[0]).toContain("A's detail header unreadable");
    expect(d.printed[0]).toContain("A's feed card count unreadable");
  });

  it("waits out a first read that reads the session and sends both requests at their limits", async () => {
    vi.useFakeTimers();
    // The first read of a step's actor reads the page's session (bounded at SESSION_READ_MS), then
    // sends the two requests one after the other (each DB_REQUEST_MS at most).
    const longest = SESSION_READ_MS + 2 * DB_REQUEST_MS;
    expect(DB_TICK_MS).toBeGreaterThan(longest);
    const readDb = vi.fn(async () => {
      await after(longest);
      return {
        joined: ok<number | "no row" | "unreadable">(0, DB_REQUEST_MS),
        row: ok<"present" | "absent" | "unreadable">("absent", DB_REQUEST_MS),
      };
    });
    const { recorder, printed } = fakeStep({ readDb });
    const run = runDiagnosedStep(recorder, async () => {
      recorder.flipped();
      await vi.advanceTimersByTimeAsync(longest + 500);
      throw new Error("detail roster header did not revert");
    });
    await expect(run).rejects.toThrow("did not revert");
    const text = printed[0]!;
    // Its answer is kept, not a timeout of the whole read with its row "stopped".
    expect(text).toContain("own row absent (as expected) from +0 ms; joined 0 at +0 ms");
    expect(text).not.toContain("timed out");
    expect(text).not.toContain("skipped (stopped)");
  });

  it("reads the database from B's flip, about once a second, at most MAX_DB_READS times", async () => {
    vi.useFakeTimers();
    let n = 0;
    const readDb = vi.fn(async () => {
      n += 1;
      return n < 3
        ? {
            joined: ok<number | "no row" | "unreadable">(1),
            row: ok<"present" | "absent" | "unreadable">("present"),
          }
        : {
            joined: ok<number | "no row" | "unreadable">(0),
            row: ok<"present" | "absent" | "unreadable">("absent"),
          };
    });
    const { recorder, printed } = fakeStep({ readDb });
    const err = new Error("late");
    const run = runDiagnosedStep(recorder, async () => {
      await vi.advanceTimersByTimeAsync(700); // B's action
      expect(readDb).not.toHaveBeenCalled();
      recorder.flipped();
      recorder.flipped(); // a second flip starts no second poller
      await vi.advanceTimersByTimeAsync((MAX_DB_READS + 10) * DB_INTERVAL_MS);
      throw err;
    });
    await expect(run).rejects.toBe(err);
    expect(n).toBe(MAX_DB_READS);
    const text = printed[0]!;
    expect(text).toContain("B's flip at +700 ms");
    expect(text).toContain(`${MAX_DB_READS} reads`);
    expect(text).toContain(
      "own row absent (as expected) from +2000 ms; joined 1 at +0 ms, then joined 0 at +2000 ms",
    );
    expect(text).toContain(`the poller stopped after ${MAX_DB_READS} reads`);
    expect(text).toContain(
      "signals: no game_participants write by B was seen; the DB poller reached its read limit",
    );

    // A flip after the step ended starts nothing.
    const late = fakeStep();
    await late.recorder.stop();
    late.recorder.flipped();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(late.readDb).not.toHaveBeenCalled();
  });

  it("never has more than one read in flight, across steps, and stop() waits for none", async () => {
    vi.useFakeTimers();
    const flight = new SingleFlight();
    let release!: () => void;
    const first = vi.fn(
      () =>
        new Promise<Pick<DbTick, "joined" | "row">>((resolve) => {
          release = () => resolve({ joined: ok(1), row: ok("present") });
        }),
    );
    const one = fakeStep({ flight, readDb: first });
    one.recorder.flipped();
    expect(first).toHaveBeenCalledTimes(1);
    expect(flight.idle).toBe(false);
    const stopped = track(one.recorder.stop());
    await flush();
    expect(stopped.settled).toBe(true); // no timer had to fire
    expect(one.detach).toHaveBeenCalledTimes(1);

    const two = fakeStep({ flight });
    two.recorder.flipped();
    expect(two.readDb).not.toHaveBeenCalled(); // the first step's read is still in flight
    await vi.advanceTimersByTimeAsync(DB_INTERVAL_MS);
    expect(two.readDb).not.toHaveBeenCalled();
    release();
    await vi.advanceTimersByTimeAsync(DB_INTERVAL_MS);
    expect(two.readDb).toHaveBeenCalledTimes(1);
    await two.recorder.stop();

    expect(await within(Promise.resolve(1), 10, 2)).toBe(1);
    const late = track(within(never<number>(), 10, 2));
    await vi.advanceTimersByTimeAsync(10);
    await flush();
    expect(late.value).toBe(2);
    expect(await within(Promise.reject(new Error("x")), 10, 3)).toBe(3);
    expect(await flight.run(() => Promise.reject(new Error("x")), "fallback")).toBe("fallback");
    expect(
      await flight.run(() => {
        throw new Error("sync");
      }, "fallback"),
    ).toBe("fallback");
    expect(flight.idle).toBe(true);
  });

  it("names the wait it failed on, and ignores a name not in OBSERVERS", async () => {
    const { recorder, printed } = fakeStep();
    recorder.flipped();
    recorder.waitingOn("aFeed");
    recorder.waitingOn(UUID as never);
    recorder.phase(EMAIL as never);
    await recorder.reportFailure();
    await recorder.stop();
    expect(printed[0]).toContain("failed while waiting on A's feed card count.");
    expect(printed[0]).not.toContain("phase from");
    // Before B's flip, the failure was in B's own join or leave, not in a wait on A.
    const early = fakeStep();
    early.recorder.waitingOn("aFeed");
    await early.recorder.reportFailure();
    expect(early.printed[0]).toContain(
      "the leave step failed before B's flip was seen (in B's join or leave).",
    );
  });

  it("names the part of the step that failed, and when it began", async () => {
    vi.useFakeTimers();
    const { recorder, printed } = fakeStep({}, [
      { key: "aDetail", read: async () => 1, before: 0, expected: 1 },
    ]);
    const run = runDiagnosedStep(recorder, async () => {
      recorder.flipped();
      await vi.advanceTimersByTimeAsync(1_000);
      recorder.phase("offline");
      await vi.advanceTimersByTimeAsync(2_500);
      throw new Error("Device A should still show baseline while offline");
    });
    await expect(run).rejects.toThrow("baseline while offline");
    expect(printed[0]).toContain("offline phase from +1000 ms");
    expect(printed[0]).toContain("verdict: A showed the change while offline");
  });
});

// ---------------------------------------------------------------------------------------------
// diagnoseStep: how the Playwright side wires a step (./realtime-diagnostics.ts supplies only the reads).
// ---------------------------------------------------------------------------------------------

function fakeWiring(over: Partial<StepWiring> = {}) {
  const printed: string[] = [];
  const order: string[] = [];
  const remove = vi.fn(() => {
    order.push("listeners removed");
  });
  let log: WriteLog | null = null;
  const followWrites = vi.fn((l: WriteLog) => {
    order.push("listeners attached");
    log = l;
    return remove;
  });
  const wiring: StepWiring = {
    now: () => Date.now(),
    sleep: (msToWait) => new Promise((resolve) => setTimeout(resolve, msToWait)),
    readDb: async () => ({
      joined: ok<number | "no row" | "unreadable">(1),
      row: ok<"present" | "absent" | "unreadable">("present"),
    }),
    probeGame: async () => ok(null, 50),
    probeAuth: async () => ok(null, 20),
    frames: () => [],
    print: (text) => printed.push(text),
    remainingMs: () => 120_000,
    flight: new SingleFlight(),
    followWrites,
    ...over,
  };
  return { wiring, printed, order, remove, followWrites, log: () => log };
}

describe("diagnoseStep", () => {
  it("follows B's writes from before the body, prints them on failure, rethrows, and detaches once", async () => {
    const f = fakeWiring();
    const error = new Error("feed card counter did not update on Device A");
    const run = diagnoseStep(INFO, [], f.wiring, async (step) => {
      f.order.push("body");
      // B's DELETE, as the listeners see it.
      const log = f.log()!;
      const request = {};
      log.start(request, "DELETE");
      log.answer(request, 503);
      log.code(request, Promise.resolve("PGRST003"));
      log.finish(request);
      step.flipped();
      step.waitingOn("aFeed");
      throw error;
    });
    await expect(run).rejects.toBe(error);
    expect(f.order).toEqual(["listeners attached", "body", "listeners removed"]);
    expect(f.followWrites).toHaveBeenCalledTimes(1);
    expect(f.followWrites.mock.calls[0]![0]).toBeInstanceOf(WriteLog);
    expect(f.remove).toHaveBeenCalledTimes(1);
    expect(f.printed).toHaveLength(1);
    expect(f.printed[0]).toContain("failed while waiting on A's feed card count.");
    expect(f.printed[0]).toContain(
      "B's game_participants writes (1, times after the step started): DELETE HTTP 503 code PGRST003",
    );
    expect(f.printed[0]).toContain("a write by B was answered with an HTTP error");
  });

  it("on a pass returns the body's value, prints nothing, and detaches once", async () => {
    const f = fakeWiring();
    const value = await diagnoseStep(INFO, [], f.wiring, async (step) => {
      step.flipped();
      step.phase("resync");
      return 42;
    });
    expect(value).toBe(42);
    expect(f.printed).toEqual([]);
    expect(f.order).toEqual(["listeners attached", "listeners removed"]);
  });

  it("a write follower that throws leaves the step running, with no writes to print", async () => {
    const f = fakeWiring({
      followWrites: () => {
        throw new Error(BACKEND);
      },
    });
    const error = new Error("detail roster header did not revert");
    await expect(
      diagnoseStep(INFO, [], f.wiring, async (step) => {
        step.flipped();
        throw error;
      }),
    ).rejects.toBe(error);
    expect(f.printed[0]).toContain("B's game_participants writes: none seen");
    expectClean(f.printed[0]!);
  });

  it("hands the body a handle whose phase and wait name the failure", async () => {
    const f = fakeWiring();
    await expect(
      diagnoseStep(
        { spec: "roster-realtime-reconnect", step: "reconnect", change: "join" },
        [{ key: "aDetail", read: async () => 0, before: 0, expected: 1 }],
        f.wiring,
        async (step) => {
          step.flipped();
          step.phase("resync");
          step.waitingOn("aDetail");
          throw new Error("RECONNECT: Device A did not resync roster");
        },
      ),
    ).rejects.toThrow("RECONNECT");
    expect(f.printed[0]).toContain(
      "the reconnect step failed while waiting on A's detail header (the resync after A came back online).",
    );
  });
});
