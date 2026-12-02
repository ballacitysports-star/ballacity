/**
 * Warms every server-function module on the E2E dev server, one module at a time, before any
 * spec runs. e2e/global-setup.ts imports this file dynamically, only after the target checks have
 * passed and the service role key has been removed from its environment, and calls it against the
 * server Playwright launched. Nothing in this file runs before that.
 *
 * Why. In `vite dev` a server-function call is resolved by importing the function's module
 * (`<file>?tss-serverfn-split`) and reading one export from it. Those modules import
 * @tanstack/react-start/server, which leads back to the resolver, so Vite 7's module runner
 * treats them as circular imports. While the first call into a module is still evaluating it, a
 * second call into the same module is handed the half-built module namespace, and the export it
 * wants reads as undefined. TanStack Start then fails with
 * `TypeError: Cannot read properties of undefined (reading 'method')` in handleServerAction, and
 * the app gets a 500 page instead of an answer. A spec that fires a query and a mutation into a
 * module nobody has called yet can hit that window: team-post-create did in CI (PR #487's
 * re-run). Once a module has been evaluated completely, every later lookup finds its exports. A
 * first call that is alone always succeeds.
 *
 * So this makes one call into each module, waits for it, then moves to the next. Never run the
 * calls in parallel: that is the race this avoids.
 *
 * What runs. Two requests per module, to the dev server only, with no credential:
 *   1. GET /<module>. Vite answers with the module as it transforms it for the browser (as a page
 *      load would fetch it). No app code runs for it. The transform carries the function ids.
 *   2. PUT /_serverFn/<id>, with the x-tsr-serverFn header and no body. This runs the app's
 *      request middleware (src/start.ts: serverFnDirectAccessMiddleware checks the header,
 *      errorMiddleware wraps the rest), then TanStack Start's lookup, which imports the module's
 *      server half and so, the first time, runs its top-level code and that of every module it
 *      imports statically. handleServerAction then rejects the method with
 *      `405 expected GET|POST method` before it reads a body. No server function accepts PUT, so
 *      the function middleware (attachSupabaseAuth, errorReportMiddleware, requireSupabaseAuth),
 *      the input validator and the handler never run.
 *   If loading the module throws (or the lookup finds no function), errorMiddleware logs the
 *   error, records it with reportServerError (an insert into app_error_events through the dev
 *   server's service-role client, so into the database the target checks verified) and answers
 *   the 500 page. The warm-up then fails.
 *
 * What it does not cover. Modules that a handler, a middleware or a server route loads with `await import()`
 * (client.server, most *.server.ts helpers) are loaded by the first spec call that runs that
 * code, not here, unless a warmed module also imports them statically. Loading them here would
 * mean running handlers. By a static reading of the imports, most of them are outside the import
 * cycle, so a second call waits for the first load to finish. Three are in it today (they import
 * @tanstack/react-start/server or a server-function module): src/lib/reel-visibility.server.ts,
 * src/lib/server-fn-report.server.ts and src/lib/city-sitemap.server.ts (the /sitemap.xml route,
 * which no spec requests). Two calls that reach one of those for the first time at the
 * same moment can still be handed it half-loaded. src/lib/e2e-server-fn-warmup.test.ts fails when
 * that reading finds another. See e2e/local-stack/README.md, "Server-function warm-up".
 *
 * It fails loudly. A module whose dev transform names no server function, an id that does not
 * name its own module, an answer other than that 405, or a request that fails stops global setup
 * with a list of what went wrong, because then the warm-up can no longer show that it did its job.
 * Three modules in a row whose request failed, or the whole warm-up running past its deadline,
 * stop it early, and the list then also names the modules it did not try.
 *
 * Only E2E global setup runs this, and it changes nothing in the app or its build. The race is in
 * the dev server's resolver only: the built server's resolver loads each module once and throws
 * if an export is missing.
 */
import { readdirSync } from "node:fs";
import { join, relative, sep } from "node:path";

/** Where the app keeps its server functions. A test checks every `createServerFn` call is in one. */
export const SERVER_FN_MODULE = /\.functions\.ts$/;

/** The route TanStack Start serves server functions on (src/start.ts checks the same base). */
export const SERVER_FN_BASE = "/_serverFn";

/** How long one request may take. The first call loads the module and everything it imports. */
export const WARMUP_REQUEST_TIMEOUT_MS = 60_000;

/**
 * How long the whole warm-up may take. Measured: 4.4 to 5.3 s for 76 modules on a cold local dev
 * server, slowest module 386 to 579 ms. The CI runner is about as fast at cold dev-server work (the
 * first a11y page, which compiles the app: 18.8 s in CI run 46172411476, 20.0 to 21.5 s locally),
 * so CI should take about 5 s too. Three minutes is 36 times that, an average of 2.4 s per module
 * (four times the slowest module measured), and 4% of the E2E job's 75-minute limit. Without it,
 * a server that accepts connections and never answers costs 60 s per module: 76 minutes, past the
 * job's limit, so the list of failures would never be printed.
 */
export const WARMUP_DEADLINE_MS = 180_000;

/** Stop after this many modules in a row whose request failed: the server is down or hung. */
export const WARMUP_MAX_CONSECUTIVE_FAILURES = 3;

/** Every server-function module under `<root>/src`, as repository paths with `/`, sorted. */
export function listServerFnModules(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile() && SERVER_FN_MODULE.test(entry.name))
        out.push(relative(root, path).split(sep).join("/"));
    }
  };
  walk(join(root, "src"));
  return out.sort();
}

const CLIENT_RPC = /createClientRpc\(\s*(["'])([A-Za-z0-9_-]+)\1\s*\)/g;

/** The server-function ids in the dev server's client transform of a module, in order. */
export function serverFnIdsIn(code: string): string[] {
  return [...new Set([...code.matchAll(CLIENT_RPC)].map((m) => m[2]))];
}

/**
 * What a dev server-function id names. In `vite dev` an id is base64url JSON
 * `{"file":"/src/x.functions.ts?tss-serverfn-split","export":"<name>_createServerFn_handler"}`.
 * Null when it is not that.
 */
export function devServerFnTarget(id: string): { file: string; export: string } | null {
  try {
    const value = JSON.parse(Buffer.from(id, "base64url").toString("utf8")) as unknown;
    if (value && typeof value === "object") {
      const { file, export: name } = value as Record<string, unknown>;
      if (typeof file === "string" && typeof name === "string") return { file, export: name };
    }
  } catch {
    /* not a dev id */
  }
  return null;
}

/** The answer that proves the lookup found the function and nothing else ran. */
const METHOD_REJECTED = /^expected [A-Z]+ method\b/;

export type WarmupFetch = (url: string, init: RequestInit) => Promise<Response>;

export type WarmupResult = {
  modules: number;
  ms: number;
  slowest: { module: string; ms: number } | null;
};

const seconds = (ms: number) => `${Math.round(ms / 100) / 10} s`;

export class ServerFnWarmupError extends Error {
  constructor(
    /** What went wrong, one entry per module (or one for the whole run), in the order tried. */
    readonly problems: string[],
    /** The modules it never got to, because it stopped early. */
    readonly notTried: string[] = [],
    /** Why it stopped early, when it did. */
    readonly stoppedBecause: string | null = null,
  ) {
    super(
      [
        "[e2e global-setup] The server-function warm-up failed, so specs could still race a module " +
          "that is being loaded for the first time (see e2e/helpers/server-fn-warmup.ts):",
        ...problems.map((p) => `  - ${p}`),
        ...(stoppedBecause
          ? [
              `Stopped early: ${stoppedBecause}. Not tried (${notTried.length}):`,
              ...notTried.map((m) => `  - ${m}`),
            ]
          : []),
      ].join("\n"),
    );
    this.name = "ServerFnWarmupError";
  }
}

/** A request that got no usable answer: refused, cut off, or no answer in time. */
class RequestFailed extends Error {
  constructor(
    message: string,
    readonly pastDeadline: boolean,
  ) {
    super(message);
  }
}

type Answer = { status: number; ok: boolean; contentType: string; text: string };

/**
 * One request, answer body included, within `ms`. The timer is the global setTimeout (not
 * AbortSignal.timeout) so that tests can drive it with fake timers, and it is cleared afterwards
 * so a finished warm-up leaves nothing pending.
 */
async function send(
  fetchFn: WarmupFetch,
  url: string,
  init: RequestInit,
  ms: number,
  pastDeadline: boolean,
  why: string,
): Promise<Answer> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(why)), ms);
  try {
    const res = await fetchFn(url, { ...init, signal: controller.signal });
    const text = await res.text();
    const contentType = (res.headers.get("content-type") ?? "").split(";")[0];
    return { status: res.status, ok: res.ok, contentType, text };
  } catch (err) {
    if (controller.signal.aborted) throw new RequestFailed(why, pastDeadline);
    throw new RequestFailed(err instanceof Error ? err.message : String(err), false);
  } finally {
    clearTimeout(timer);
  }
}

async function warmOne(
  base: string,
  module: string,
  request: (url: string, init: RequestInit) => Promise<Answer>,
): Promise<string | null> {
  // The module as the browser would fetch it: the client transform carries the ids.
  const source = await request(`${base}/${module}`, { method: "GET" });
  if (!source.ok) return `${module}: the dev server answered ${source.status} for the module.`;
  const ids = serverFnIdsIn(source.text);
  if (ids.length === 0)
    return `${module}: the dev server's transform of it names no server function (no createClientRpc id).`;
  const id = ids[0];
  const target = devServerFnTarget(id);
  if (!target || target.file.split("?")[0] !== `/${module}`)
    return `${module}: its first server-function id does not name the module (the dev id format changed?).`;

  const res = await request(`${base}${SERVER_FN_BASE}/${id}`, {
    method: "PUT",
    headers: { "x-tsr-serverFn": "true" },
  });
  if (res.status === 405 && METHOD_REJECTED.test(res.text.trim())) return null;
  return (
    `${module}: ${target.export} answered ${res.status} ${res.contentType || "(no content type)"} ` +
    `instead of 405 "expected <method> method". A 500 page means the lookup failed or the module ` +
    `threw while loading; the dev server's output has the error.`
  );
}

/**
 * Calls one server function of each module, strictly one request at a time. Resolves with
 * timings when every module answered the 405. Otherwise throws ServerFnWarmupError listing every
 * module that did not; when it stopped early (the deadline passed, or too many requests in a row
 * failed) the error also lists the modules it did not try.
 */
export async function warmServerFns(options: {
  baseUrl: string;
  modules: readonly string[];
  fetch: WarmupFetch;
  timeoutMs?: number;
  deadlineMs?: number;
  maxConsecutiveFailures?: number;
  now?: () => number;
}): Promise<WarmupResult> {
  const base = options.baseUrl.replace(/\/+$/, "");
  const timeoutMs = options.timeoutMs ?? WARMUP_REQUEST_TIMEOUT_MS;
  const deadlineMs = options.deadlineMs ?? WARMUP_DEADLINE_MS;
  const maxFailures = options.maxConsecutiveFailures ?? WARMUP_MAX_CONSECUTIVE_FAILURES;
  const now = options.now ?? (() => performance.now());
  if (options.modules.length === 0)
    throw new ServerFnWarmupError(["No server-function modules were found under src/."]);

  const problems: string[] = [];
  let slowest: WarmupResult["slowest"] = null;
  let failuresInARow = 0;
  let stoppedBecause: string | null = null;
  let notTried: string[] = [];
  const started = now();
  const deadline = started + deadlineMs;
  const deadlinePassed = `the warm-up's ${seconds(deadlineMs)} deadline passed`;

  // Each request gets the per-request timeout, cut short to what is left of the deadline.
  const request = (url: string, init: RequestInit) => {
    const left = Math.max(0, deadline - now());
    return left < timeoutMs
      ? send(options.fetch, url, init, left, true, deadlinePassed)
      : send(options.fetch, url, init, timeoutMs, false, `no answer within ${seconds(timeoutMs)}`);
  };

  for (const [i, module] of options.modules.entries()) {
    if (now() >= deadline) {
      stoppedBecause = deadlinePassed;
      notTried = options.modules.slice(i);
      break;
    }
    const t0 = now();
    let problem: string | null;
    let pastDeadline = false;
    try {
      problem = await warmOne(base, module, request);
      failuresInARow = 0;
    } catch (err) {
      problem = `${module}: the request failed (${err instanceof Error ? err.message : String(err)}).`;
      pastDeadline = err instanceof RequestFailed && err.pastDeadline;
      failuresInARow += 1;
    }
    const ms = Math.round(now() - t0);
    if (problem) problems.push(problem);
    if (!slowest || ms > slowest.ms) slowest = { module, ms };
    if (pastDeadline || failuresInARow >= maxFailures) {
      stoppedBecause = pastDeadline
        ? deadlinePassed
        : `${failuresInARow} requests in a row failed, so the dev server is down or not answering`;
      notTried = options.modules.slice(i + 1);
      break;
    }
  }
  if (problems.length > 0 || stoppedBecause)
    throw new ServerFnWarmupError(problems, notTried, stoppedBecause);
  return { modules: options.modules.length, ms: Math.round(now() - started), slowest };
}
