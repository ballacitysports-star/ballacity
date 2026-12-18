/**
 * The Playwright side of ./realtime-diagnostics-core.ts: failure-only diagnostics for the realtime
 * roster-count specs. For each step (B joins or leaves, then A waits), it follows B's
 * game_participants writes from before the action, reads the database truth in the background from
 * B's optimistic flip, and counts the Realtime frames each of A's tabs receives; when the step fails
 * it reads the other observers and a latency probe, prints one report and rethrows the step's own
 * error. A passing step prints nothing and waits for nothing.
 *
 * It only reads. The database reads and the probe go through `page.request` with the page's own
 * session, the way onRosterInDb (./realtime-join.ts) reads the roster; frames and response bodies are
 * read in memory down to typed values (classifyFrame, answeredRead, parseJoinedBody, parseRowBody)
 * and never printed, and a request's error message only ever goes to requestError, which keeps a
 * fixed word. What a failure prints is decided by formatStepReport; it prints only through the one
 * `print` below. How a step is wired (writes followed before the action, the rethrow, the cleanup)
 * is diagnoseStep's, in the core, where it is unit-tested; this file only supplies the reads.
 */
import {
  errors,
  type APIResponse,
  type Page,
  type Request,
  type Response,
  type WebSocket,
} from "@playwright/test";
import { readPageSession } from "./realtime-join";
import {
  DB_REQUEST_MS,
  FrameLog,
  PROBE_REQUEST_MS,
  SESSION_READ_MS,
  WRITE_CODE_MS,
  WriteLog,
  answeredRead,
  isRealtimeSocketUrl,
  parseJoinedBody,
  parseRowBody,
  participantWrite,
  pgCodeFromBody,
  requestError,
  type Change,
  type DbTick,
  type HttpRead,
  type ObserverSpec,
  type ObserverValue,
  type SkipReason,
  type SpecName,
  type StepName,
  type TabFrames,
  type TabKey,
} from "./realtime-diagnostics-core";
import { SingleFlight, diagnoseStep, within, type StepHandle } from "./realtime-diagnostics-step";
import { ledgerFor } from "./surface-load";

/** The backend and its publishable key, as onRosterInDb (./realtime-join.ts) reads them. */
function backend(): { base: string; key: string } | null {
  const base = process.env.VITE_SUPABASE_URL ?? process.env.SUPABASE_URL;
  const key = process.env.VITE_SUPABASE_PUBLISHABLE_KEY ?? process.env.SUPABASE_PUBLISHABLE_KEY;
  return base && key ? { base: base.replace(/\/+$/, ""), key } : null;
}

type Session = { accessToken: string; userId: string };

/** The page's session, read once (again after a read that found none), bounded. Never rejects. */
function sessionReader(page: Page): () => Promise<Session | null> {
  let cached: Promise<Session | null> | null = null;
  return () => {
    cached ??= within(readPageSession(page), SESSION_READ_MS, null).then((s) => {
      if (!s) cached = null;
      return s;
    });
    return cached;
  };
}

/**
 * One request: its status and time, its body parsed in memory by `parse` (or its code). Never
 * rejects. A request's error message, which carries Playwright's call log (the URL with its query,
 * the apikey and the session token), goes only to requestError, which keeps a fixed word.
 */
async function httpRead<T>(
  send: () => Promise<APIResponse>,
  parse: (body: string) => T,
): Promise<HttpRead<T>> {
  const started = Date.now();
  let res: APIResponse;
  try {
    res = await send();
  } catch (e) {
    return requestError<T>(
      e instanceof Error ? e.message : "",
      e instanceof errors.TimeoutError,
      Date.now() - started,
    );
  }
  try {
    const elapsed = Date.now() - started;
    const body = await res.text().catch(() => "");
    return answeredRead(res.status(), res.ok(), body, elapsed, parse);
  } catch (e) {
    return requestError<T>(e instanceof Error ? e.message : "", false, Date.now() - started);
  } finally {
    await res.dispose().catch(() => undefined);
  }
}

const skip = (reason: SkipReason) => ({ outcome: "skipped", reason }) as const;

/**
 * One read of the database truth as the actor's own user: hosted_games.joined for the game, then
 * whether the user's game_participants row for it is there. The second request is not sent once the
 * step has ended. Never rejects.
 */
async function readDbTruth(
  actor: Page,
  gameId: string,
  session: () => Promise<Session | null>,
  stopped: () => boolean,
): Promise<Pick<DbTick, "joined" | "row">> {
  const be = backend();
  if (!be) return { joined: skip("no backend configured"), row: skip("no backend configured") };
  const s = await session();
  if (!s) return { joined: skip("no session"), row: skip("no session") };
  const headers = { apikey: be.key, authorization: `Bearer ${s.accessToken}` };
  const game = encodeURIComponent(gameId);
  const joined = await httpRead(
    () =>
      actor.request.get(`${be.base}/rest/v1/hosted_games?select=joined&id=eq.${game}`, {
        headers,
        timeout: DB_REQUEST_MS,
      }),
    parseJoinedBody,
  );
  if (stopped()) return { joined, row: skip("stopped") };
  const row = await httpRead(
    () =>
      actor.request.get(
        `${be.base}/rest/v1/game_participants?select=id&game_id=eq.${game}` +
          `&user_id=eq.${encodeURIComponent(s.userId)}`,
        { headers, timeout: DB_REQUEST_MS },
      ),
    parseRowBody,
  );
  return { joined, row };
}

const none = () => null;

/**
 * The latency probe's game read at failure: the game's row (id only) through PostgREST. Its
 * Playwright timeout (PROBE_REQUEST_MS) is below the core's bound on the read, so a slow answer
 * reports its own timeout.
 */
async function probeGameRow(
  actor: Page,
  gameId: string,
  session: () => Promise<Session | null>,
): Promise<HttpRead<null>> {
  const be = backend();
  if (!be) return skip("no backend configured");
  const s = await session();
  const headers: Record<string, string> = { apikey: be.key };
  if (s) headers.authorization = `Bearer ${s.accessToken}`;
  return httpRead(
    () =>
      actor.request.get(
        `${be.base}/rest/v1/hosted_games?select=id&id=eq.${encodeURIComponent(gameId)}`,
        { headers, timeout: PROBE_REQUEST_MS },
      ),
    none,
  );
}

/** The latency probe's auth read at failure: auth's health endpoint. */
async function probeAuthHealth(actor: Page): Promise<HttpRead<null>> {
  const be = backend();
  if (!be) return skip("no backend configured");
  return httpRead(
    () =>
      actor.request.get(`${be.base}/auth/v1/health`, {
        headers: { apikey: be.key },
        timeout: PROBE_REQUEST_MS,
      }),
    none,
  );
}

/** Follow `page`'s game_participants POST and DELETE requests into `log`; returns the remover. */
function followWrites(page: Page, log: WriteLog): () => void {
  const base = backend()?.base ?? null;
  const onRequest = (r: Request) => {
    const method = participantWrite(r.url(), r.method(), base);
    if (method) log.start(r, method);
  };
  const onResponse = (res: Response) => {
    const r = res.request();
    if (!log.has(r)) return;
    const status = res.status();
    log.answer(r, status);
    if (status >= 400)
      log.code(r, within(res.text().then(pgCodeFromBody), WRITE_CODE_MS, "unreadable"));
  };
  const onFinished = (r: Request) => log.finish(r);
  const onFailed = (r: Request) => log.fail(r, r.failure()?.errorText ?? "");
  page.on("request", onRequest);
  page.on("response", onResponse);
  page.on("requestfinished", onFinished);
  page.on("requestfailed", onFailed);
  return () => {
    page.off("request", onRequest);
    page.off("response", onResponse);
    page.off("requestfinished", onFinished);
    page.off("requestfailed", onFailed);
  };
}

export type { StepHandle };

/** `{ before, expected }` for an observer that shows `off` without the change and `on` with it. */
export function beforeAfter<T extends ObserverValue>(
  change: Change,
  off: T,
  on: T,
): { before: T; expected: T } {
  return change === "join" ? { before: off, expected: on } : { before: on, expected: off };
}

/** Does the page show a link to the game (the profile's upcoming list)? The same locator as the specs'. */
export async function linkToGameShown(page: Page, gameId: string): Promise<boolean> {
  return (await page.locator(`a[href*="/games/${gameId}"]`).count()) > 0;
}

/**
 * One spec's diagnostics. Make it right after test.setTimeout (it counts the test's time from then),
 * call followFrames for each of A's tabs before that tab's first navigation, run each step through
 * step(), and call dispose() in the spec's finally.
 */
export class RealtimeDiagnostics {
  private readonly deadline: number;
  private readonly tabs = new Map<TabKey, { page: Page; log: FrameLog; detach: () => void }>();
  private readonly flight = new SingleFlight();

  constructor(private readonly options: { spec: SpecName; gameId: string; testTimeoutMs: number }) {
    this.deadline = Date.now() + options.testTimeoutMs;
  }

  /**
   * Count the Realtime frames `page` receives (classifyFrame), as `tab`. Call before the tab's first
   * navigation, so its first socket is followed. Socket opens and closes are trackRequests'
   * (./surface-load.ts); this only reads frames.
   */
  followFrames(page: Page, tab: TabKey): void {
    if (this.tabs.has(tab)) return;
    try {
      const log = new FrameLog(this.options.gameId);
      const sockets: { ws: WebSocket; onFrame: (frame: { payload: string | Buffer }) => void }[] =
        [];
      const onSocket = (ws: WebSocket) => {
        if (!isRealtimeSocketUrl(ws.url())) return;
        const onFrame = (frame: { payload: string | Buffer }) => {
          try {
            log.received(typeof frame.payload === "string" ? frame.payload : null);
          } catch {
            /* a frame that cannot be read is not counted */
          }
        };
        ws.on("framereceived", onFrame);
        sockets.push({ ws, onFrame });
      };
      page.on("websocket", onSocket);
      const detach = () => {
        page.off("websocket", onSocket);
        for (const { ws, onFrame } of sockets.splice(0)) ws.off("framereceived", onFrame);
      };
      this.tabs.set(tab, { page, log, detach });
    } catch {
      /* the spec goes on without this tab's frames */
    }
  }

  private framesFor(stepStart: number, failedAt: number): TabFrames[] {
    const now = Date.now();
    return [...this.tabs].map(([tab, { page, log }]) => {
      let socketsOpen: string[] | null = null;
      try {
        socketsOpen = ledgerFor(page)?.openSockets() ?? null;
      } catch {
        /* printed without the sockets */
      }
      return {
        tab,
        during: log.window(stepStart, failedAt, stepStart),
        after: log.window(failedAt + 1, now, stepStart),
        totals: log.totalsNow(),
        channels: log.channels(failedAt, stepStart),
        socketsOpen,
      };
    });
  }

  /**
   * Run one step: `body` does B's action, calls `step.flipped()` once B's optimistic flip is seen,
   * names each wait with `step.waitingOn(...)` (and a part of the step with `step.phase(...)`), and
   * waits on A. diagnoseStep (the core) attaches B's write listeners before `body` runs; on failure
   * it prints the report (bounded, see DIAGNOSED_SPECS) and rethrows the step's own error unchanged;
   * pass or fail, the poller and the listeners stop.
   */
  async step<T>(
    options: { step: StepName; change: Change; actor: Page; observers?: ObserverSpec[] },
    body: (step: StepHandle) => Promise<T>,
  ): Promise<T> {
    const { actor } = options;
    const session = sessionReader(actor);
    return diagnoseStep(
      { spec: this.options.spec, step: options.step, change: options.change },
      options.observers ?? [],
      {
        now: () => Date.now(),
        sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
        readDb: (stopped) => readDbTruth(actor, this.options.gameId, session, stopped),
        probeGame: () => probeGameRow(actor, this.options.gameId, session),
        probeAuth: () => probeAuthHealth(actor),
        frames: (stepStart, failedAt) => this.framesFor(stepStart, failedAt),
        print: (text) => console.log(text),
        remainingMs: () => this.deadline - Date.now(),
        flight: this.flight,
        followWrites: (log) => followWrites(actor, log),
      },
      body,
    );
  }

  /** Stop following frames on every tab. Never throws. */
  dispose(): void {
    for (const { detach } of this.tabs.values()) {
      try {
        detach();
      } catch {
        /* a closed page has no listeners left */
      }
    }
    this.tabs.clear();
  }
}
