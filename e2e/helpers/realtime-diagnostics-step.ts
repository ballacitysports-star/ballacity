/**
 * Running one step of the realtime roster-count specs under its failure-only diagnostics: the
 * database poller started at B's flip, the bounded work when the step fails, and the wiring the
 * Playwright side (./realtime-diagnostics.ts) supplies its reads to. What may be printed and how it
 * is formatted is ./realtime-diagnostics-core.ts: this file prints only formatStepReport's output
 * or UNREADABLE_REPORT.
 *
 * Bounds. Everything that runs when a step fails is bounded by failureBudgetMs (at most
 * FAILURE_WORK_MS, and never more than the test has left beyond the spec's reserve), the poller
 * stops at once when the step ends, and runDiagnosedStep rethrows the step's own error object,
 * unchanged. Nothing else here throws.
 *
 * No Playwright import, so src/lib/e2e-realtime-diagnostics-step.test.ts can test it in Node.
 */
import {
  DB_INTERVAL_MS,
  DB_TICK_MS,
  DIAGNOSED_SPECS,
  FAILURE_WORK_MS,
  MAX_DB_READS,
  MIN_ASYNC_MS,
  OBSERVER_READ_MS,
  PROBE_MS,
  UNREADABLE_REPORT,
  WRITE_CODE_MS,
  WriteLog,
  failureBudgetMs,
  formatStepReport,
  observerMeta,
  phaseOf,
  requestError,
  wholeNumber,
  type Change,
  type DbTick,
  type HttpRead,
  type JoinedValue,
  type ObserverKey,
  type ObserverReading,
  type ObserverSpec,
  type ObserverValue,
  type PhaseName,
  type ProbeRead,
  type SkipReason,
  type SpecName,
  type StepName,
  type StepReport,
  type TabFrames,
  type WriteRecord,
} from "./realtime-diagnostics-core";

/** `work`, or `fallback` once `limitMs` have passed. A rejection of `work` also gives `fallback`. */
export async function within<T>(work: Promise<T>, limitMs: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work.then(
        (v) => v,
        () => fallback,
      ),
      new Promise<T>((resolve) => {
        timer = setTimeout(() => resolve(fallback), Math.max(0, limitMs));
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * At most one database read in flight, across every step of a test: a read the poller stopped
 * waiting for (its step ended) still counts until it settles, and no new one starts until then.
 */
export class SingleFlight {
  private busy = false;

  get idle(): boolean {
    return !this.busy;
  }

  /** Run `work` as the one read in flight. Never rejects: a rejection gives `fallback`. */
  run<T>(work: () => Promise<T>, fallback: T): Promise<T> {
    this.busy = true;
    let p: Promise<T>;
    try {
      p = work();
    } catch {
      this.busy = false;
      return Promise.resolve(fallback);
    }
    return p.then(
      (v) => {
        this.busy = false;
        return v;
      },
      () => {
        this.busy = false;
        return fallback;
      },
    );
  }
}

/** What a step's recorder uses: the clock, the reads, the snapshots, and where it prints. */
export type StepDeps = {
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  /** One read of the database truth; `stopped()` turns true once the step has ended. */
  readDb: (stopped: () => boolean) => Promise<Pick<DbTick, "joined" | "row">>;
  /** The latency probe's two reads, each bounded on its own at failure. */
  probeGame: () => Promise<HttpRead<null>>;
  probeAuth: () => Promise<HttpRead<null>>;
  writes: () => { records: WriteRecord[]; dropped: number };
  settleWrites: () => Promise<void>;
  /** The followed tabs' frames: during [stepStart, failedAt], after it until now. */
  frames: (stepStart: number, failedAt: number) => TabFrames[];
  /** Remove the step's listeners (B's writes). */
  detach: () => void;
  print: (text: string) => void;
  /** How much of the test's time is left. */
  remainingMs: () => number;
  flight: SingleFlight;
};

const STOPPED = Symbol("stopped");

const skipped = (reason: SkipReason): { outcome: "skipped"; reason: SkipReason } => ({
  outcome: "skipped",
  reason,
});

/** A step as its report names it. */
export type StepInfo = { spec: SpecName; step: StepName; change: Change };

/**
 * One step's diagnostics: started when the step starts (B's write listeners attached before its
 * action), the poller from B's flip, the subject named before each wait, and on failure one bounded
 * report. Nothing here throws.
 */
export class StepRecorder {
  readonly startedAt: number;
  private flipAt: number | null = null;
  private subject: ObserverKey | null = null;
  private phaseName: PhaseName | null = null;
  private phaseAt: number | null = null;
  private readonly ticks: DbTick[] = [];
  private limitReached = false;
  private stopped = false;
  private readonly stopSignal: Promise<typeof STOPPED>;
  private signalStop: () => void = () => undefined;
  private loop: Promise<void> | null = null;
  private detached = false;

  constructor(
    private readonly info: StepInfo,
    private readonly observers: ObserverSpec[],
    private readonly deps: StepDeps,
  ) {
    this.startedAt = deps.now();
    this.stopSignal = new Promise((resolve) => {
      this.signalStop = () => resolve(STOPPED);
    });
  }

  /** B's optimistic flip was seen: start reading the database truth in the background. */
  flipped(): void {
    try {
      if (this.flipAt !== null || this.stopped) return;
      this.flipAt = this.deps.now();
      this.loop = this.poll().catch(() => undefined);
    } catch {
      /* the step goes on without the poller */
    }
  }

  /** The wait that follows is on this observer (it names the failure and its tab's frames). */
  waitingOn(key: ObserverKey): void {
    if (observerMeta(key)) this.subject = key;
  }

  /** The part of the step that follows (PHASES): a failure from here on is judged as that part. */
  phase(name: PhaseName): void {
    try {
      if (!phaseOf(name)) return;
      this.phaseName = name;
      this.phaseAt = this.deps.now();
    } catch {
      /* the step goes on unnamed */
    }
  }

  private until<T>(p: Promise<T>): Promise<T | typeof STOPPED> {
    return Promise.race([p, this.stopSignal]);
  }

  private async poll(): Promise<void> {
    const flipAt = this.flipAt!;
    const fallback: Pick<DbTick, "joined" | "row"> = {
      joined: requestError<JoinedValue>("", false, 0),
      row: skipped("stopped"),
    };
    const timedOut: Pick<DbTick, "joined" | "row"> = {
      joined: { outcome: "timeout", ms: DB_TICK_MS },
      row: skipped("stopped"),
    };
    for (let n = 0; n < MAX_DB_READS; n++) {
      if (this.stopped) return;
      const at = this.deps.now();
      if (!this.deps.flight.idle) {
        this.ticks.push({
          atMs: at - flipAt,
          joined: skipped("previous read in flight"),
          row: skipped("previous read in flight"),
        });
      } else {
        const read = this.deps.flight.run(() => this.deps.readDb(() => this.stopped), fallback);
        const result = await this.until(within(read, DB_TICK_MS, timedOut));
        if (result === STOPPED) return;
        this.ticks.push({ atMs: at - flipAt, joined: result.joined, row: result.row });
      }
      if ((await this.until(this.deps.sleep(DB_INTERVAL_MS))) === STOPPED) return;
    }
    this.limitReached = true;
  }

  /** Stop the poller and remove the step's listeners. Waits for no read in flight; never throws. */
  async stop(): Promise<void> {
    this.stopped = true;
    this.signalStop();
    try {
      await this.loop;
    } catch {
      /* the loop never rejects */
    }
    if (this.detached) return;
    this.detached = true;
    try {
      this.deps.detach();
    } catch {
      /* listeners on a closed page are gone already */
    }
  }

  private readObservers(limitMs: number): Promise<ObserverReading[]> {
    return Promise.all(
      this.observers.map(async (o) => {
        const read = (async () => o.read())().then(
          (v): ObserverValue | "unreadable" =>
            v === null || typeof v === "boolean" || wholeNumber(v) !== null ? v : "unreadable",
          () => "unreadable" as const,
        );
        const value = await within(read, limitMs, "unreadable" as const);
        return {
          key: o.key,
          value,
          before: o.before,
          expected: o.expected,
          capacity: o.capacity ?? null,
        };
      }),
    );
  }

  /**
   * One read of the latency probe, bounded on its own at `limitMs`: a read that has not answered by
   * then is a timeout after `limitMs` when that is its own bound (PROBE_MS), and "cut" (not answered,
   * possibly not yet sent, within a bound the budget cut below PROBE_MS) otherwise; one that throws
   * is "failed". Never rejects.
   */
  private probeRead(read: () => Promise<HttpRead<null>>, limitMs: number): Promise<ProbeRead> {
    const started = this.deps.now();
    const answered = (async () => read())().then(
      (r): ProbeRead => r,
      (): ProbeRead => ({ outcome: "failed", ms: this.deps.now() - started, error: "failed" }),
    );
    const unanswered: ProbeRead =
      limitMs < PROBE_MS ? { outcome: "cut", ms: limitMs } : { outcome: "timeout", ms: limitMs };
    return within<ProbeRead>(answered, limitMs, unanswered);
  }

  /**
   * The step failed: stop collecting, read the observers and the probe within the budget
   * (failureBudgetMs with the spec's reserve), and print the report. Never throws: prints
   * UNREADABLE_REPORT when the report cannot be put together.
   */
  async reportFailure(): Promise<void> {
    const deps = this.deps;
    try {
      const failedAt = deps.now();
      this.stopped = true;
      this.signalStop();
      const reserve = DIAGNOSED_SPECS[this.info.spec]?.reserveMs ?? FAILURE_WORK_MS * 3;
      const budget = failureBudgetMs(Number(deps.remainingMs()), reserve);
      let observers: ObserverReading[] = this.observers.map((o) => ({
        key: o.key,
        value: "skipped",
        before: o.before,
        expected: o.expected,
        capacity: o.capacity ?? null,
      }));
      let probe: StepReport["probe"] = "skipped";
      let finished = true;
      if (budget >= MIN_ASYNC_MS) {
        probe = "unreadable";
        finished = false;
        const probeLimit = Math.min(PROBE_MS, budget);
        const work = Promise.all([
          this.readObservers(Math.min(OBSERVER_READ_MS, budget)),
          Promise.all([
            this.probeRead(deps.probeGame, probeLimit),
            this.probeRead(deps.probeAuth, probeLimit),
          ]),
          within((async () => deps.settleWrites())(), Math.min(WRITE_CODE_MS, budget), undefined),
          this.loop,
        ]).then(([o, [game, auth]]) => {
          observers = o;
          probe = { game, auth };
          finished = true;
        });
        await within(work, budget, undefined);
      }
      const collectedAt = deps.now();
      let writes: StepReport["writes"] = "unreadable";
      try {
        writes = deps.writes();
      } catch {
        /* printed as unreadable */
      }
      let frames: StepReport["frames"] = "unreadable";
      try {
        frames = deps.frames(this.startedAt, failedAt);
      } catch {
        /* printed as unreadable */
      }
      deps.print(
        formatStepReport({
          ...this.info,
          subject: this.subject,
          phase: this.phaseName,
          phaseMs: this.phaseAt === null ? null : this.phaseAt - this.startedAt,
          flipMs: this.flipAt === null ? null : this.flipAt - this.startedAt,
          failedMs: failedAt - this.startedAt,
          db: { ticks: [...this.ticks], limitReached: this.limitReached },
          writes,
          frames,
          observers,
          probe,
          budgetMs: budget,
          collectedMs: collectedAt - failedAt,
          cutShort: !finished,
        }),
      );
    } catch {
      try {
        deps.print(UNREADABLE_REPORT);
      } catch {
        /* nowhere left to print */
      }
    }
  }
}

/**
 * Run one step under its recorder: on failure print the report (bounded, never throws) and rethrow
 * the step's own error object, unchanged; pass or fail, stop the poller and remove the listeners.
 */
export async function runDiagnosedStep<T>(
  recorder: StepRecorder,
  body: () => Promise<T>,
): Promise<T> {
  try {
    return await body();
  } catch (e) {
    await recorder.reportFailure();
    throw e;
  } finally {
    await recorder.stop();
  }
}

/** What the body of a diagnosed step gets. */
export type StepHandle = {
  /** B's optimistic flip was seen: the database poller starts. */
  flipped: () => void;
  /** The next wait is on this observer. */
  waitingOn: (key: ObserverKey) => void;
  /** The part of the step that follows (PHASES). */
  phase: (name: PhaseName) => void;
};

/** A step's dependencies, with how to follow B's writes in place of the write snapshots. */
export type StepWiring = Omit<StepDeps, "writes" | "settleWrites" | "detach"> & {
  /** Start following B's game_participants writes into `log`; returns the remover. */
  followWrites: (log: WriteLog) => () => void;
};

/**
 * One diagnosed step, wired (the Playwright side, ./realtime-diagnostics.ts, only supplies `wiring`):
 * B's writes are followed from before `body` runs, `body` gets the step's handle, and the step runs
 * through runDiagnosedStep, which prints on failure, rethrows the step's own error and, pass or
 * fail, stops the poller and removes the write listeners.
 */
export function diagnoseStep<T>(
  info: StepInfo,
  observers: ObserverSpec[],
  wiring: StepWiring,
  body: (step: StepHandle) => Promise<T>,
): Promise<T> {
  let writes: WriteLog | null = null;
  let detachWrites: () => void = () => undefined;
  const recorder = new StepRecorder(info, observers, {
    now: wiring.now,
    sleep: wiring.sleep,
    readDb: wiring.readDb,
    probeGame: wiring.probeGame,
    probeAuth: wiring.probeAuth,
    writes: () => writes?.snapshot() ?? { records: [], dropped: 0 },
    settleWrites: async () => writes?.settle(),
    frames: wiring.frames,
    detach: () => detachWrites(),
    print: wiring.print,
    remainingMs: wiring.remainingMs,
    flight: wiring.flight,
  });
  try {
    writes = new WriteLog(wiring.now, recorder.startedAt);
    detachWrites = wiring.followWrites(writes);
  } catch {
    /* the step goes on without B's write summary */
  }
  const handle: StepHandle = {
    flipped: () => recorder.flipped(),
    waitingOn: (key) => recorder.waitingOn(key),
    phase: (name) => recorder.phase(name),
  };
  return runDiagnosedStep(recorder, () => body(handle));
}
