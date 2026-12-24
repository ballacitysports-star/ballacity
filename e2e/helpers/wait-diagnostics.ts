/**
 * What a failed E2E wait was waiting on, for the error message of that wait.
 *
 * Two waits fail now and then while the shared sandbox is slow, and their call logs could not say why: signInAs
 * staying on /auth (fixture-auth.ts) and the managed-child cleanup's roster on /parent (managed-child.spec.ts). These
 * helpers describe the requests involved by status and timing only, and requests and the page by path only: no query
 * string, no fragment, no header, no body. Grant answers hold tokens, and the error message is what CI shows, while
 * screenshots and test-results stay out of the uploaded artifacts.
 */
import { devServerFnTarget } from "./server-fn-warmup";

export const seconds = (ms: number) => `${(Math.round(ms / 100) / 10).toFixed(1)} s`;

/** What came of the browser's password grant: an answer, a failed request, or nothing yet. */
export type GrantOutcome =
  | { kind: "response"; status: number; ms: number }
  | { kind: "failed"; ms: number; reason: string }
  | null;

/** One line on the browser's password grant, `elapsedMs` after the click when it has not answered. */
export function describeGrantOutcome(outcome: GrantOutcome, elapsedMs: number): string {
  if (!outcome) return `password grant: no response after ${seconds(elapsedMs)}`;
  if (outcome.kind === "failed")
    return `password grant: request failed after ${Math.round(outcome.ms)} ms (${oneLine(outcome.reason, 80)})`;
  return `password grant: ${outcome.status} after ${Math.round(outcome.ms)} ms`;
}

function oneLine(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** Texts read off the page (alerts, toasts, a button's label), each on one line and cut short, at most `limit`. */
export function pageTexts(texts: readonly string[], limit = 5, max = 160): string[] {
  const out = texts.map((t) => oneLine(t, max)).filter((t) => t.length > 0);
  return out.length > limit ? [...out.slice(0, limit), `(${out.length - limit} more)`] : out;
}

const SERVER_FN_PATH = "/_serverFn/";
const AUTH_PATH = "/auth/v1/";

/**
 * The name a request is logged under, or null when it is not one this log follows. A server function is named by its
 * export when its dev id says which (`listMyChildren`), else by its path; an auth call by its path
 * (`/auth/v1/user`). Never the query string: a GET server function carries its input there.
 */
export function requestName(url: string): string | null {
  let path: string;
  try {
    path = new URL(url).pathname;
  } catch {
    return null;
  }
  const fn = path.indexOf(SERVER_FN_PATH);
  if (fn >= 0) {
    const id = decodeURIComponent(path.slice(fn + SERVER_FN_PATH.length));
    const target = devServerFnTarget(id);
    return target ? target.export.replace(/_createServerFn_handler$/, "") : path;
  }
  return path.includes(AUTH_PATH) ? path.slice(path.indexOf(AUTH_PATH)) : null;
}

type Entry = {
  name: string;
  startedAt: number;
  status?: number;
  answeredAt?: number;
  endedAt?: number;
  failure?: string;
};

/**
 * The server-function and auth requests a page made while it was watched, with their timings. Keyed by the request
 * object the page's events hand over (Playwright passes the same object to each event of one request).
 */
export class RequestLog {
  private readonly entries = new Map<object, Entry>();

  constructor(private readonly now: () => number = () => Date.now()) {}

  started(request: object, url: string): void {
    const name = requestName(url);
    if (name) this.entries.set(request, { name, startedAt: this.now() });
  }

  answered(request: object, status: number): void {
    const e = this.entries.get(request);
    if (e && e.answeredAt === undefined) Object.assign(e, { status, answeredAt: this.now() });
  }

  ended(request: object, failure?: string): void {
    const e = this.entries.get(request);
    if (!e || e.endedAt !== undefined) return;
    e.endedAt = this.now();
    if (failure !== undefined) e.failure = failure;
  }

  /** Requests that have not finished, the longest-running first. */
  unfinished(): { name: string; ms: number }[] {
    const at = this.now();
    return [...this.entries.values()]
      .filter((e) => e.endedAt === undefined)
      .map((e) => ({ name: e.name, ms: at - e.startedAt }))
      .sort((a, b) => b.ms - a.ms);
  }

  /** Every request logged under `name`, in the order sent: its status and how long it took, or how long it has run. */
  history(name: string): string[] {
    const at = this.now();
    return [...this.entries.values()]
      .filter((e) => e.name === name)
      .map((e) => {
        if (e.failure !== undefined)
          return `failed after ${seconds((e.endedAt ?? at) - e.startedAt)} (${oneLine(e.failure, 60)})`;
        if (e.status !== undefined)
          return `${e.status} after ${seconds((e.answeredAt ?? at) - e.startedAt)}`;
        return `no answer after ${seconds(at - e.startedAt)}`;
      });
  }
}

/**
 * Where a page stood when a wait on it ran out: its URL (origin and path only, without query or fragment), which of
 * the named states it showed, the requests still running, and every answer of the request the wait depends on.
 */
export function describeStuckPage(options: {
  url: string;
  shown: Record<string, boolean>;
  log: RequestLog;
  watch: string;
}): string {
  const url = options.url.split(/[?#]/)[0];
  const on = Object.keys(options.shown).filter((k) => options.shown[k]);
  const off = Object.keys(options.shown).filter((k) => !options.shown[k]);
  const pending = options.log.unfinished();
  const history = options.log.history(options.watch);
  return [
    `page: ${url}`,
    `showing: ${on.length ? on.join(", ") : "none of these"}; not showing: ${off.length ? off.join(", ") : "none"}`,
    `unfinished requests: ${
      pending.length ? pending.map((p) => `${p.name} for ${seconds(p.ms)}`).join(", ") : "none"
    }`,
    `${options.watch}: ${history.length ? history.join(", ") : "not requested"}`,
  ].join("\n");
}
