/**
 * Warms every server-function module on the E2E dev server, one module at a time, before any
 * spec runs. Called from e2e/global-setup.ts, after the target checks, against the server
 * Playwright launched.
 *
 * Why. In `vite dev` a server-function call is resolved by importing the function's module
 * (`<file>?tss-serverfn-split`) and reading one export from it. Those modules import
 * @tanstack/react-start/server, which leads back to the resolver, so Vite 7's module runner
 * treats them as circular imports. While the first call into a module is still evaluating
 * it, a second call into the same module is handed the half-built module namespace, and the
 * export it wants reads as undefined. TanStack Start then fails with
 * `TypeError: Cannot read properties of undefined (reading 'method')` in handleServerAction,
 * and the app gets a 500 page instead of an answer. A spec that fires a query and a mutation
 * into a module nobody has called yet can hit that window: team-post-create did in CI (PR
 * #487's re-run). Once a module has been evaluated completely, every later call finds its
 * exports. A first call that is alone always succeeds.
 *
 * So this makes one call into each module, waits for it, then moves to the next. The call is
 * a PUT, which no server function accepts. The handler rejects the method with
 * `405 expected GET|POST method` straight after the lookup and before it reads a payload, so
 * no handler, middleware, auth check or database call runs. Only the module is loaded.
 *
 * Never run the calls in parallel: that is the race this avoids.
 *
 * It fails loudly. A module whose dev transform names no server function, an id that does
 * not name its own module, or any answer other than that 405 stops global setup with a list
 * of what went wrong, because then the warm-up can no longer show that it did its job.
 *
 * Only E2E global setup runs this, and it changes nothing in the app or its build. The race is
 * in the dev server's resolver only: the built server's resolver loads each module once and
 * throws if an export is missing.
 */
import { readdirSync } from "node:fs";
import { join, relative, sep } from "node:path";

/** Where the app keeps its server functions. A test checks every `createServerFn` call is in one. */
export const SERVER_FN_MODULE = /\.functions\.ts$/;

/** The route TanStack Start serves server functions on (src/start.ts checks the same base). */
export const SERVER_FN_BASE = "/_serverFn";

/** How long one request may take. The first call loads the module and everything it imports. */
export const WARMUP_REQUEST_TIMEOUT_MS = 60_000;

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

export class ServerFnWarmupError extends Error {
  constructor(readonly problems: string[]) {
    super(
      "[e2e global-setup] The server-function warm-up failed, so specs could still race a module " +
        "that is being loaded for the first time (see e2e/helpers/server-fn-warmup.ts):\n" +
        problems.map((p) => `  - ${p}`).join("\n"),
    );
    this.name = "ServerFnWarmupError";
  }
}

async function warmOne(
  base: string,
  module: string,
  fetchFn: WarmupFetch,
  timeoutMs: number,
): Promise<string | null> {
  // The module as the browser would fetch it: the client transform carries the ids.
  const source = await fetchFn(`${base}/${module}`, {
    method: "GET",
    signal: AbortSignal.timeout(timeoutMs),
  });
  const code = await source.text();
  if (!source.ok) return `${module}: the dev server answered ${source.status} for the module.`;
  const ids = serverFnIdsIn(code);
  if (ids.length === 0)
    return `${module}: the dev server's transform of it names no server function (no createClientRpc id).`;
  const id = ids[0];
  const target = devServerFnTarget(id);
  if (!target || target.file.split("?")[0] !== `/${module}`)
    return `${module}: its first server-function id does not name the module (the dev id format changed?).`;

  const res = await fetchFn(`${base}${SERVER_FN_BASE}/${id}`, {
    method: "PUT",
    headers: { "x-tsr-serverFn": "true" },
    signal: AbortSignal.timeout(timeoutMs),
  });
  const body = (await res.text()).trim();
  if (res.status === 405 && METHOD_REJECTED.test(body)) return null;
  const type = (res.headers.get("content-type") ?? "").split(";")[0];
  return (
    `${module}: ${target.export} answered ${res.status} ${type || "(no content type)"} ` +
    `instead of 405 "expected <method> method". A 500 page means the lookup failed or the module ` +
    `threw while loading; the dev server's output has the error.`
  );
}

/**
 * Calls one server function of each module, strictly one request at a time. Resolves with
 * timings when every module answered the 405; otherwise throws ServerFnWarmupError listing
 * every module that did not.
 */
export async function warmServerFns(options: {
  baseUrl: string;
  modules: readonly string[];
  fetch: WarmupFetch;
  timeoutMs?: number;
  now?: () => number;
}): Promise<WarmupResult> {
  const base = options.baseUrl.replace(/\/+$/, "");
  const timeoutMs = options.timeoutMs ?? WARMUP_REQUEST_TIMEOUT_MS;
  const now = options.now ?? (() => performance.now());
  if (options.modules.length === 0)
    throw new ServerFnWarmupError(["No server-function modules were found under src/."]);

  const problems: string[] = [];
  let slowest: WarmupResult["slowest"] = null;
  const started = now();
  for (const module of options.modules) {
    const t0 = now();
    let problem: string | null;
    try {
      problem = await warmOne(base, module, options.fetch, timeoutMs);
    } catch (err) {
      problem = `${module}: the request failed (${err instanceof Error ? err.message : String(err)}).`;
    }
    const ms = Math.round(now() - t0);
    if (problem) problems.push(problem);
    if (!slowest || ms > slowest.ms) slowest = { module, ms };
  }
  if (problems.length > 0) throw new ServerFnWarmupError(problems);
  return { modules: options.modules.length, ms: Math.round(now() - started), slowest };
}
