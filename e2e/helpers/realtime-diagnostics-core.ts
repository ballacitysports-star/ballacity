/**
 * Failure-only diagnostics for the realtime roster-count specs (join-cross-device-roster,
 * roster-realtime-reconnect, join-realtime-cross-views): while a step runs (B joins or leaves, then
 * A waits for its view to follow), collect in the background what the database said, what B's
 * game_participants writes got back, and which Realtime frames reached A's tabs; print it only when
 * the step fails, with a classification of what the evidence fits. Nothing here decides a pass or a
 * failure, changes a timeout, or moves the start of A's wait.
 *
 * What may be printed. The CI logs of this repository are public, so every printed value is one of:
 * a count, an HTTP status, a PostgREST or Postgres error code that matches PG_CODE (else "other"),
 * a duration or offset in ms, an ISO time, or a word or label from a fixed list in this file. No
 * request or response body, no frame payload, no id or UUID (the game's id included), no e-mail,
 * token, JWT, game title, user-entered text, URL or backend host. Frames and bodies are read in
 * memory only, down to those typed values, as soon as they arrive. Each printed line also goes
 * through cleanText (./surface-load-core.ts) as a last guard (guardLines), which replaces anything
 * shaped like a token, a UUID, an e-mail address, a URL or the backend host.
 *
 * Bounds. Everything that runs when a step fails is bounded by failureBudgetMs: at most
 * FAILURE_WORK_MS, and never more than the test has left beyond the spec's reserve
 * (DIAGNOSED_SPECS), so the original failure is never replaced by the test's timeout. The poller
 * stops at once when the step ends (a read in flight finishes on its own, and SingleFlight keeps a
 * new read from starting until it has), so a passing step waits for nothing. runDiagnosedStep
 * rethrows the step's own error object, unchanged. The poller, the failure-time work and
 * runDiagnosedStep are in ./realtime-diagnostics-step.ts.
 *
 * No Playwright import, so src/lib/e2e-realtime-diagnostics.test.ts can test it in Node. The
 * Playwright side is ./realtime-diagnostics.ts; diagnoseStep (./realtime-diagnostics-step.ts) holds
 * its wiring, so that is tested in Node too.
 */
import { cleanText } from "./surface-load-core";

/** How long the poller waits after one database read before the next. */
export const DB_INTERVAL_MS = 1_000;

/** Each of the two requests of one database read may take this long (Playwright's own timeout). */
export const DB_REQUEST_MS = 2_500;

/** Reading the session the page holds (for the database reads and the probe). */
export const SESSION_READ_MS = 2_000;

/**
 * One database read, however Playwright's timeouts behave: the first read of a step's actor reads
 * the page's session first (bounded at SESSION_READ_MS), then sends the two requests one after the
 * other (each DB_REQUEST_MS at most). A read that takes all of that still answers within this.
 */
export const DB_TICK_MS = SESSION_READ_MS + 2 * DB_REQUEST_MS + 500;

/** The poller reads at most this many times per step (about 50 s at one read a second). */
export const MAX_DB_READS = 40;

/** One observer read at failure (a locator read can wait on an element that just went). */
export const OBSERVER_READ_MS = 3_000;

/** Each read of the latency probe at failure, bounded on its own (a timeout is reported as one). */
export const PROBE_MS = 3_000;

/** Playwright's own timeout for a probe request: below PROBE_MS, so a slow answer reports its timeout. */
export const PROBE_REQUEST_MS = PROBE_MS - 500;

/** Reading the PostgREST code out of an error answer of one of B's writes. */
export const WRITE_CODE_MS = 2_000;

/** The most that runs when a step fails: observers, probe and the rest, all at once. */
export const FAILURE_WORK_MS = 5_000;

/** With less than this left, the observers and the probe are skipped; what is in memory is printed. */
export const MIN_ASYNC_MS = 1_000;

/**
 * B's writes kept per step; and per tab, the game's own frame events kept (its hosted_games UPDATEs
 * and the watched channels' participant changes for the game or with no game id), and as many of
 * its closes, errors, replies and system frames, each in a list of its own. Other games' changes are
 * only counted.
 */
export const MAX_WRITES = 10;
export const MAX_FRAME_EVENTS = 300;

/** Events kept per watched channel of a tab (system frames, closes, errors, replies). */
export const MAX_CHANNEL_EVENTS = 100;

/** A probe or database request slower than this is named in the signals. */
export const SLOW_REQUEST_MS = 2_000;

/**
 * A frame counts as having reached A in time only if it came at least this long before A's wait
 * ended: expect.poll checks at most once a second (its intervals are 100, 250, 500, then 1000 ms),
 * plus time for the page to draw it. A frame later than that may never have been checked.
 */
export const FRAME_SLACK_MS = 1_500;

/**
 * The specs that use these diagnostics, each with the time to keep for what runs after the
 * diagnostics when a step fails (the spec's catch and finally), so failureBudgetMs never eats into it:
 *
 * - join-cross-device-roster and join-realtime-cross-views: describeSurfaces (at most 5 s), the
 *   finally's cleanup request (5 s), the first-load line and the contexts closing: 15 s. Their
 *   budget (./surface-load-core.ts CROSS_DEVICE_FIXED_STEPS_MS) leaves 30 s and 15 s beyond their
 *   longest path, which already counts that 10 s of describing and cleanup, so at their last check
 *   at least 40 s and 25 s are left: FAILURE_WORK_MS (5 s) fits both with the reserve kept.
 * - roster-realtime-reconnect: the finally's cleanup request (5 s) and the contexts closing: 10 s.
 *   Its 90 s timeout gives each device's first load up to 30 s and leaves 30 s for the steps, which
 *   pass in seconds; a poll that fails at its full 20 or 25 s after two slow first loads leaves less
 *   than the reserve, and then only what is in memory is printed (no observers, no probe).
 */
export const DIAGNOSED_SPECS = {
  "join-cross-device-roster": { reserveMs: 15_000 },
  "join-realtime-cross-views": { reserveMs: 15_000 },
  "roster-realtime-reconnect": { reserveMs: 10_000 },
} as const;
export type SpecName = keyof typeof DIAGNOSED_SPECS;
const SPEC_NAMES = Object.keys(DIAGNOSED_SPECS) as SpecName[];

/** The steps a failure can name. */
export const STEP_NAMES = [
  "join",
  "leave",
  "INSERT",
  "DELETE",
  "reconnect",
  "cleanup leave",
] as const;
export type StepName = (typeof STEP_NAMES)[number];

/** What B's action does to the roster: join puts the fixture player's row there, leave takes it away. */
export type Change = "join" | "leave";

/** The tabs whose frames can be followed, as a failure names them. */
export const TAB_LABELS = {
  aDetail: "A's detail tab",
  aFeed: "A's feed tab",
  aMap: "A's map tab",
  aProfile: "A's profile tab",
  feed: "the feed tab",
  profile: "the profile tab",
} as const;
export type TabKey = keyof typeof TAB_LABELS;

/**
 * The Realtime channels whose own health a failure judges, each as channelKind names it: the
 * hosted_games store's channel (src/lib/hosted-games-store.ts), which feeds every count, and the
 * viewer's own game_participants channel (src/lib/games-store.ts), which feeds a link to the game or
 * a "Joined" badge.
 */
export const WATCHED_CHANNELS = ["hosted_games", "own participants"] as const;
export type WatchedChannel = (typeof WATCHED_CHANNELS)[number];

type ObserverMeta = {
  label: string;
  tab: TabKey | null;
  /** What it shows: hosted_games.joined, the spots left (capacity minus joined), or presence. */
  shows: "joined" | "spots left" | "presence";
  /** The channel its view is fed by, whose health a failure of its wait is judged on. */
  channel: WatchedChannel;
  header: boolean;
};

const COUNT = { channel: "hosted_games" } as const;
const PRESENCE = { shows: "presence", channel: "own participants", header: false } as const;

/**
 * What a failure can read off the open tabs, as it names them: a count ("Roster (X/Y)"'s X, a feed
 * card's "X of Y joined", the map pill's spots left) or whether something is shown (a link to the
 * game, the "Joined" badge). `tab` is the tab whose frames feed it; `channel` the channel on that
 * tab its view is fed by; `header` says it is a roster header ("frame on A, header unchanged").
 */
export const OBSERVERS = {
  aDetail: { label: "A's detail header", tab: "aDetail", shows: "joined", header: true, ...COUNT },
  aFeed: { label: "A's feed card count", tab: "aFeed", shows: "joined", header: false, ...COUNT },
  aMap: { label: "A's map spots left", tab: "aMap", shows: "spots left", header: false, ...COUNT },
  aProfile: { label: "A's profile link", tab: "aProfile", ...PRESENCE },
  bDetail: { label: "B's detail header", tab: null, shows: "joined", header: true, ...COUNT },
  feedBadge: { label: "the feed tab's Joined badge", tab: "feed", ...PRESENCE },
  feedCount: {
    label: "the feed tab's card count",
    tab: "feed",
    shows: "joined",
    header: false,
    ...COUNT,
  },
  profileLink: { label: "the profile tab's link", tab: "profile", ...PRESENCE },
} as const satisfies Record<string, ObserverMeta>;
export type ObserverKey = keyof typeof OBSERVERS;

export const observerMeta = (key: unknown): ObserverMeta | null =>
  typeof key === "string" && Object.prototype.hasOwnProperty.call(OBSERVERS, key)
    ? OBSERVERS[key as ObserverKey]
    : null;

/**
 * The parts of a step a failure can name, when the step checks more than "A follows the change":
 * roster-realtime-reconnect's reconnect step first checks that A, offline, does NOT show the change
 * (`observer` is what that check reads), then waits for A to resync once it is back online.
 */
export const PHASES = {
  offline: {
    text: "the check that A's detail header keeps its baseline while A is offline",
    observer: "aDetail",
  },
  resync: { text: "the resync after A came back online", observer: null },
} as const satisfies Record<string, { text: string; observer: ObserverKey | null }>;
export type PhaseName = keyof typeof PHASES;

export const phaseOf = (name: unknown): PhaseName | null =>
  typeof name === "string" && Object.prototype.hasOwnProperty.call(PHASES, name)
    ? (name as PhaseName)
    : null;

// ---------------------------------------------------------------------------------------------
// Values that may be printed.
// ---------------------------------------------------------------------------------------------

/**
 * A PostgREST code (PGRST000-PGRST999, or PT000-PT999 for a status a function raised) or a
 * Postgres SQLSTATE: five characters whose first two are one of Postgres's own classes (00-09, 0A,
 * 0B, 0F, 0L, 0P, 0Z, 20-29, 2B, 2D, 2F, 34, 38, 39, 3B, 3D, 3F, 40, 42, 44, 53-58, 72, F0, HV,
 * P0, XX) and whose last three are digits or capitals. Anything else prints as "other".
 */
export const PG_CODE =
  /^(?:PGRST\d{3}|PT\d{3}|(?:0[0-9ABFLPZ]|2[0-9BDF]|3[489BDF]|4[024]|5[3-8]|72|F0|HV|P0|XX)[0-9A-Z]{3})$/;

/** `code` if it matches PG_CODE, "none" when there is none, else "other". */
export function pgCode(code: unknown): string {
  if (code === undefined || code === null || code === "") return "none";
  return typeof code === "string" && PG_CODE.test(code) ? code : "other";
}

/** The words a code may print as when it is not a PG_CODE. */
const CODE_WORDS = ["none", "unreadable", "other", "not read"] as const;

/** A code as kept: a PG_CODE match or one of CODE_WORDS (anything else is "other"). */
export function codeText(code: unknown): string {
  return typeof code === "string" && (CODE_WORDS as readonly string[]).includes(code)
    ? code
    : pgCode(code);
}

/** The `code` field of a PostgREST error body, through pgCode. The body itself is never kept. */
export function pgCodeFromBody(body: unknown): string {
  if (typeof body !== "string" || body.length === 0) return "none";
  try {
    const parsed: unknown = JSON.parse(body);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed))
      return pgCode((parsed as Record<string, unknown>).code);
    return "none";
  } catch {
    return "unreadable";
  }
}

/** A whole number from 0 to 1,000,000, or null. */
export function wholeNumber(n: unknown): number | null {
  return typeof n === "number" && Number.isInteger(n) && n >= 0 && n <= 1_000_000 ? n : null;
}

/** A count as printed: digits, or "unreadable". */
export function count(n: unknown): string {
  const v = wholeNumber(n);
  return v === null ? "unreadable" : String(v);
}

/** A duration in ms as printed ("85 ms"), rounded, or "unreadable". */
export function ms(n: unknown): string {
  if (typeof n !== "number" || !Number.isFinite(n) || n < 0 || n > 86_400_000) return "unreadable";
  return `${Math.round(n)} ms`;
}

/** An offset in ms as printed ("+2140 ms"); a negative one prints as "+0 ms". */
export function offset(n: unknown): string {
  if (typeof n !== "number" || !Number.isFinite(n) || Math.abs(n) > 86_400_000) return "unreadable";
  return `+${Math.max(0, Math.round(n))} ms`;
}

/** An offset in ms that may be negative (before the step started): "-1200 ms", "+300 ms". */
export function signedOffset(n: unknown): string {
  if (typeof n !== "number" || !Number.isFinite(n) || Math.abs(n) > 86_400_000) return "unreadable";
  const r = Math.round(n);
  return r < 0 ? `-${-r} ms` : `+${r} ms`;
}

/** An HTTP status as printed ("HTTP 204"), or "HTTP unreadable". */
export function httpStatus(status: unknown): string {
  return typeof status === "number" && Number.isInteger(status) && status >= 100 && status <= 599
    ? `HTTP ${status}`
    : "HTTP unreadable";
}

const ISO_TIME =
  /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|[+-]\d{2}(?::?\d{2})?)$/;

/**
 * A timestamp as an ISO time in UTC ("2026-12-17T01:45:20.123Z"), or "unreadable". A date or time
 * that does not exist (30 February, 24:00, minute 60) is "unreadable", not rolled over into one that
 * does.
 */
export function isoTime(value: unknown): string {
  if (typeof value !== "string") return "unreadable";
  const m = ISO_TIME.exec(value.trim());
  if (!m) return "unreadable";
  const [year, month, day, hour, minute, second] = m.slice(1, 7).map(Number) as [
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  const fields = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  if (
    fields.getUTCFullYear() !== year ||
    fields.getUTCMonth() !== month - 1 ||
    fields.getUTCDate() !== day ||
    fields.getUTCHours() !== hour ||
    fields.getUTCMinutes() !== minute ||
    fields.getUTCSeconds() !== second
  )
    return "unreadable";
  const zone =
    m[8] === "Z"
      ? "Z"
      : m[8]!.replace(/^([+-]\d{2}):?(\d{2})?$/, (_, h, mm) => `${h}:${mm ?? "00"}`);
  const fraction = (m[7] ?? "").padEnd(3, "0").slice(0, 3);
  const t = Date.parse(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}.${fraction}${zone}`);
  return Number.isFinite(t) ? new Date(t).toISOString() : "unreadable";
}

/** `value` if it is one of `list`, else "other". */
export function word<T extends string>(value: unknown, list: readonly T[]): T | "other" {
  return typeof value === "string" && (list as readonly string[]).includes(value)
    ? (value as T)
    : "other";
}

/** Node's network error codes a failed request may name; anything else is "failed". */
const NODE_NET_ERRORS = [
  "ECONNRESET",
  "ECONNREFUSED",
  "ETIMEDOUT",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EPIPE",
  "ECONNABORTED",
  "EHOSTUNREACH",
  "ENETUNREACH",
] as const;

/** Chromium's network error codes (net::ERR_<code>) a failed request may name, as printed. */
export const CHROMIUM_NET_ERRORS = [
  "ABORTED",
  "FAILED",
  "TIMED_OUT",
  "CONNECTION_RESET",
  "CONNECTION_REFUSED",
  "CONNECTION_CLOSED",
  "CONNECTION_ABORTED",
  "CONNECTION_FAILED",
  "CONNECTION_TIMED_OUT",
  "NAME_NOT_RESOLVED",
  "INTERNET_DISCONNECTED",
  "NETWORK_CHANGED",
  "ADDRESS_UNREACHABLE",
  "EMPTY_RESPONSE",
  "HTTP2_PROTOCOL_ERROR",
  "HTTP2_PING_FAILED",
  "QUIC_PROTOCOL_ERROR",
  "SSL_PROTOCOL_ERROR",
  "PROXY_CONNECTION_FAILED",
  "TUNNEL_CONNECTION_FAILED",
  "NETWORK_IO_SUSPENDED",
  "BLOCKED_BY_CLIENT",
  "INSUFFICIENT_RESOURCES",
] as const;

/**
 * A failed request's error as one word from a fixed list: Chromium's code from CHROMIUM_NET_ERRORS
 * as `net::err_<code>` in lowercase (`net::err_connection_reset`), `net::err_other` for any other
 * Chromium code, one of Node's network error codes, or "failed". Chromium's upper case spelling and
 * this lowercase one are both read, so a word read again stays the same; a code in mixed case is
 * `net::err_other`. The message itself, which can carry the host, is never printed.
 */
export function requestErrorWord(message: unknown): string {
  if (typeof message !== "string") return "failed";
  const chromium = /\bnet::(?:ERR|err)_(\w{0,60})/.exec(message);
  if (chromium) {
    const code = chromium[1]!;
    const upper = code.toUpperCase();
    const known =
      (CHROMIUM_NET_ERRORS as readonly string[]).includes(upper) &&
      (code === upper || code === upper.toLowerCase());
    return `net::err_${known ? upper.toLowerCase() : "other"}`;
  }
  return NODE_NET_ERRORS.find((code) => new RegExp(`\\b${code}\\b`).test(message)) ?? "failed";
}

/**
 * Why a request was not sent, or, for "stopped", why a database read's answer was not waited for
 * (its step had ended, or the read ran past DB_TICK_MS). A probe read not answered (possibly not yet
 * sent) within a bound the budget cut below PROBE_MS is not a skip: it is a ProbeRead "cut".
 */
export const SKIP_REASONS = [
  "no session",
  "no backend configured",
  "stopped",
  "previous read in flight",
] as const;
export type SkipReason = (typeof SKIP_REASONS)[number];

/** A finished request of a database read or the probe: what came back, and how long it took. */
export type HttpRead<T> =
  | { outcome: "ok"; status: number; ms: number; value: T }
  | { outcome: "http-error"; status: number; ms: number; code: string }
  | { outcome: "timeout"; ms: number }
  | { outcome: "failed"; ms: number; error: string }
  | { outcome: "skipped"; reason: SkipReason };

/** A request that threw: "timeout" for a timeout, else "failed" with requestErrorWord. */
export function requestError<T>(
  message: unknown,
  timedOut: boolean,
  elapsedMs: number,
): HttpRead<T> {
  if (timedOut || (typeof message === "string" && /\btimed? ?out\b|Timeout \d+ ?ms/i.test(message)))
    return { outcome: "timeout", ms: elapsedMs };
  return { outcome: "failed", ms: elapsedMs, error: requestErrorWord(message) };
}

/**
 * A request that answered: a 2xx body parsed in memory by `parse` (to a number or a fixed word),
 * else its status and the PostgREST code of its body. The body itself is never kept.
 */
export function answeredRead<T>(
  status: number,
  ok: boolean,
  body: string,
  elapsedMs: number,
  parse: (body: string) => T,
): HttpRead<T> {
  return ok
    ? { outcome: "ok", status, ms: elapsedMs, value: parse(body) }
    : { outcome: "http-error", status, ms: elapsedMs, code: pgCodeFromBody(body) };
}

/**
 * One read of the latency probe: an HttpRead, or "cut": not answered (possibly not yet sent) within
 * `ms`, a bound the budget cut below PROBE_MS to keep the spec's reserve (too little time, not a
 * slow backend). The game-row read waits on the page's session (SESSION_READ_MS) before it sends.
 */
export type ProbeRead = HttpRead<null> | { outcome: "cut"; ms: number };

/** A probe read on one line: formatRead's, or a cut read as not answered within its cut bound. */
export function formatProbeRead(read: ProbeRead): string {
  return read?.outcome === "cut"
    ? `not answered within its cut bound of ${ms(read.ms)} (cut short by the time bound)`
    : formatRead(read);
}

/** One HttpRead on one line ("HTTP 200 in 85 ms"); `value` prints an ok answer's value. */
export function formatRead<T>(read: HttpRead<T>, value?: (v: T) => string): string {
  switch (read?.outcome) {
    case "ok":
      return `${httpStatus(read.status)} in ${ms(read.ms)}${value ? `, ${value(read.value)}` : ""}`;
    case "http-error":
      return `${httpStatus(read.status)} code ${codeText(read.code)} in ${ms(read.ms)}`;
    case "timeout":
      return `timed out after ${ms(read.ms)}`;
    case "failed":
      return `failed (${requestErrorWord(read.error)}) after ${ms(read.ms)}`;
    case "skipped":
      return `skipped (${word(read.reason, SKIP_REASONS)})`;
    default:
      return "unreadable";
  }
}

/** "Roster (X/Y)"'s X, or null. */
export function rosterHeaderCount(text: string | null | undefined): number | null {
  const m = typeof text === "string" ? /Roster \((\d{1,6})\/\d{1,6}\)/.exec(text) : null;
  return m ? Number(m[1]) : null;
}

/** "Roster (X/Y)"'s Y (the game's capacity), or null. */
export function rosterHeaderCapacity(text: string | null | undefined): number | null {
  const m = typeof text === "string" ? /Roster \(\d{1,6}\/(\d{1,6})\)/.exec(text) : null;
  return m ? Number(m[1]) : null;
}

// ---------------------------------------------------------------------------------------------
// The database truth: hosted_games.joined for the game, and whether the fixture player's row is there.
// ---------------------------------------------------------------------------------------------

export type JoinedValue = number | "no row" | "unreadable";
export type RowValue = "present" | "absent" | "unreadable";

/** hosted_games?select=joined's answer: the game's joined count, "no row", or "unreadable". */
export function parseJoinedBody(body: string): JoinedValue {
  try {
    const rows: unknown = JSON.parse(body);
    if (!Array.isArray(rows)) return "unreadable";
    if (rows.length === 0) return "no row";
    const joined = wholeNumber(asRecord(rows[0])?.joined);
    return joined === null ? "unreadable" : joined;
  } catch {
    return "unreadable";
  }
}

/** game_participants?select=id's answer for the fixture player and the game: is the row there? */
export function parseRowBody(body: string): RowValue {
  try {
    const rows: unknown = JSON.parse(body);
    if (!Array.isArray(rows)) return "unreadable";
    return rows.length > 0 ? "present" : "absent";
  } catch {
    return "unreadable";
  }
}

/**
 * For onRosterInDb (./realtime-join.ts): its read of the fixture player's roster row as fixed text
 * when it gave no answer (the status and PostgREST code, an unreadable body, a timeout or a network
 * error word), else null. Neither the body nor the request's error message is ever part of it.
 */
export function rosterReadFailure(read: HttpRead<RowValue>): string | null {
  switch (read?.outcome) {
    case "ok":
      return read.value === "present" || read.value === "absent"
        ? null
        : `roster read failed: ${httpStatus(read.status)}, body unreadable`;
    case "http-error":
      return `roster read failed: ${httpStatus(read.status)}, code ${codeText(read.code)}`;
    case "timeout":
      return `roster read failed: timed out after ${ms(read.ms)}`;
    case "failed":
      return `roster read failed: ${requestErrorWord(read.error)} after ${ms(read.ms)}`;
    default:
      return "roster read failed: unreadable";
  }
}

/** One read of the database truth, `atMs` after B's flip. */
export type DbTick = { atMs: number; joined: HttpRead<JoinedValue>; row: HttpRead<RowValue> };

// ---------------------------------------------------------------------------------------------
// B's game_participants writes.
// ---------------------------------------------------------------------------------------------

/** One of B's game_participants writes during a step; times in ms after the step started. */
export type WriteRecord = {
  method: "POST" | "DELETE";
  startMs: number;
  durationMs: number | null;
  status: number | null;
  /** The PostgREST code of an error answer (codeText), once read; null before or without one. */
  code: string | null;
  /** requestErrorWord of a request that failed. */
  error: string | null;
};

function hostOf(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    return new URL(url).host.toLowerCase();
  } catch {
    return null;
  }
}

/** "POST" or "DELETE" when `url` is a write of game_participants on the backend, else null. */
export function participantWrite(
  url: string,
  method: string,
  backend: string | null | undefined,
): "POST" | "DELETE" | null {
  if (method !== "POST" && method !== "DELETE") return null;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  const onBackend =
    u.host.toLowerCase() === hostOf(backend) || /\.supabase\.(?:co|in)$/i.test(u.hostname);
  return onBackend && u.pathname.replace(/\/+$/, "") === "/rest/v1/game_participants"
    ? method
    : null;
}

/**
 * B's writes in one step, keyed by the object Playwright hands each event of a request. Keeps only
 * the method, times, status, PostgREST code and error word; at most MAX_WRITES.
 */
export class WriteLog {
  private readonly records = new Map<unknown, WriteRecord & { startedAt: number }>();
  private readonly pending = new Set<Promise<void>>();
  private dropped = 0;

  constructor(
    private readonly now: () => number,
    private readonly origin: number,
  ) {}

  has(key: unknown): boolean {
    return this.records.has(key);
  }

  start(key: unknown, method: "POST" | "DELETE"): void {
    if (this.records.size >= MAX_WRITES) {
      this.dropped += 1;
      return;
    }
    const at = this.now();
    this.records.set(key, {
      method,
      startedAt: at,
      startMs: at - this.origin,
      durationMs: null,
      status: null,
      code: null,
      error: null,
    });
  }

  answer(key: unknown, status: number): void {
    const r = this.records.get(key);
    if (r) r.status = status;
  }

  /** The PostgREST code of an error answer, read in the background; settle() waits for it. */
  code(key: unknown, read: Promise<string>): void {
    const r = this.records.get(key);
    if (!r) return;
    const p: Promise<void> = read.then(
      (code) => {
        r.code = codeText(code);
      },
      () => {
        r.code = "unreadable";
      },
    );
    this.pending.add(p);
    void p.then(() => this.pending.delete(p));
  }

  finish(key: unknown): void {
    const r = this.records.get(key);
    if (r && r.durationMs === null) r.durationMs = this.now() - r.startedAt;
  }

  fail(key: unknown, errorText: string): void {
    const r = this.records.get(key);
    if (!r || r.durationMs !== null) return;
    r.durationMs = this.now() - r.startedAt;
    r.error = requestErrorWord(errorText);
  }

  /** Wait for the error codes still being read. Never rejects. */
  async settle(): Promise<void> {
    await Promise.all([...this.pending]);
  }

  snapshot(): { records: WriteRecord[]; dropped: number } {
    return {
      records: [...this.records.values()].map((r) => ({
        method: r.method,
        startMs: r.startMs,
        durationMs: r.durationMs,
        status: r.status,
        code: r.code,
        error: r.error,
      })),
      dropped: this.dropped,
    };
  }
}

// ---------------------------------------------------------------------------------------------
// Realtime frames on A's tabs.
// ---------------------------------------------------------------------------------------------

/** Is `url` a Realtime websocket (…/realtime/v1/websocket)? The URL itself is never printed. */
export function isRealtimeSocketUrl(url: string): boolean {
  try {
    return /\/realtime\/v1\/websocket\/?$/.test(new URL(url).pathname);
  } catch {
    return false;
  }
}

/** Which kind of channel a topic is, from a fixed list; the topic itself is never kept. */
export const CHANNEL_KINDS = [
  "hosted_games",
  "own participants",
  "roster participants",
  "socket",
  "other",
] as const;
export type ChannelKind = (typeof CHANNEL_KINDS)[number];

export function channelKind(topic: unknown): ChannelKind {
  if (typeof topic !== "string") return "other";
  if (/^realtime:hosted_games:all(?::\d+)?$/.test(topic)) return "hosted_games";
  if (topic.startsWith("realtime:game_participants:me:")) return "own participants";
  if (topic.startsWith("realtime:game_participants:roster:")) return "roster participants";
  if (topic === "phoenix") return "socket";
  return "other";
}

export const SYSTEM_STATUSES = ["ok", "error"] as const;
export const SYSTEM_EXTENSIONS = ["postgres_changes", "broadcast", "presence", "system"] as const;
export const REPLY_STATUSES = ["error", "timeout"] as const;
export const JOIN_REPLY_STATUSES = ["ok", "error", "timeout"] as const;
export const PARTICIPANT_TYPES = ["INSERT", "UPDATE", "DELETE"] as const;
export type ParticipantType = (typeof PARTICIPANT_TYPES)[number];

/**
 * Whether a game_participants change is for the game: its record's or old_record's game_id is the
 * game's ("game"), another game's ("other"), or neither carries one ("unknown": a DELETE whose
 * old_record has only the row's key, as Realtime sends it under RLS).
 */
export type ParticipantGame = "game" | "other" | "unknown";

/** A participant change's ParticipantGame, from its record and old_record (only compared). */
function participantGame(
  record: Record<string, unknown> | null,
  old: Record<string, unknown> | null,
  gameId: string,
): ParticipantGame {
  const ids = [record?.game_id, old?.game_id].filter((id) => id !== undefined && id !== null);
  if (ids.some((id) => id === gameId)) return "game";
  return ids.length > 0 ? "other" : "unknown";
}

/** What one received frame says, down to typed values only. */
export type FrameEvent =
  | { kind: "update"; commit: string; joined: number | null }
  | { kind: "other-hosted" }
  | {
      kind: "participant";
      type: ParticipantType | "other";
      channel: ChannelKind;
      /** Whether it is for the game: its game_id is the game's, another one, or not there. */
      game: ParticipantGame;
    }
  | { kind: "close"; channel: ChannelKind }
  | { kind: "error"; channel: ChannelKind }
  | { kind: "reply-error"; channel: ChannelKind; status: "error" | "timeout" | "other" }
  /** The reply to a channel's join (its ref is the join ref): realtime-js's SUBSCRIBED on "ok". */
  | { kind: "join-reply"; channel: ChannelKind; status: "ok" | "error" | "timeout" | "other" }
  | {
      kind: "system";
      channel: ChannelKind;
      status: "ok" | "error" | "other";
      extension: (typeof SYSTEM_EXTENSIONS)[number] | "other";
    }
  | { kind: "ignored" }
  | { kind: "unparsed" };

function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

/**
 * A Realtime frame (vsn 2.0.0's `[join_ref, ref, topic, event, payload]`, or vsn 1.0.0's object)
 * down to what the diagnostics count: an UPDATE of hosted_games for `gameId` (its commit_timestamp
 * as an ISO time, and its joined count), another hosted_games change, a game_participants change
 * (its type, and whether it is for the game: ParticipantGame), phx_close, phx_error, a join reply
 * (its status), another error reply, or a system frame (its status and extension, each from a fixed
 * list). Nothing else of the frame is kept, and `gameId`, the game_ids and the refs are only
 * compared.
 */
export function classifyFrame(text: string | null, gameId: string): FrameEvent {
  if (typeof text !== "string") return { kind: "unparsed" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { kind: "unparsed" };
  }
  let joinRef: unknown;
  let ref: unknown;
  let topic: unknown;
  let event: unknown;
  let payload: unknown;
  if (Array.isArray(parsed)) {
    if (parsed.length !== 5) return { kind: "unparsed" };
    [joinRef, ref, topic, event, payload] = parsed as unknown[];
  } else {
    const o = asRecord(parsed);
    if (!o) return { kind: "unparsed" };
    ({ join_ref: joinRef, ref, topic, event, payload } = o);
  }
  const channel = channelKind(topic);
  const body = asRecord(payload);
  switch (event) {
    case "postgres_changes": {
      const data = asRecord(body?.data);
      if (!data) return { kind: "unparsed" };
      const type = data.type ?? data.eventType;
      if (data.table === "hosted_games") {
        const record = asRecord(data.record);
        const old = asRecord(data.old_record);
        const forGame = record?.id === gameId || old?.id === gameId;
        if (type === "UPDATE" && forGame)
          return {
            kind: "update",
            commit: isoTime(data.commit_timestamp),
            joined: wholeNumber(record?.joined),
          };
        return { kind: "other-hosted" };
      }
      if (data.table === "game_participants")
        return {
          kind: "participant",
          type: word(type, PARTICIPANT_TYPES),
          channel,
          game: participantGame(asRecord(data.record), asRecord(data.old_record), gameId),
        };
      return { kind: "ignored" };
    }
    case "phx_close":
      return { kind: "close", channel };
    case "phx_error":
      return { kind: "error", channel };
    case "phx_reply": {
      const status = body?.status;
      const isJoin = typeof joinRef === "string" && joinRef !== "" && joinRef === ref;
      if (isJoin) return { kind: "join-reply", channel, status: word(status, JOIN_REPLY_STATUSES) };
      if (status === "ok") return { kind: "ignored" };
      return { kind: "reply-error", channel, status: word(status, REPLY_STATUSES) };
    }
    case "system":
      return {
        kind: "system",
        channel,
        status: word(body?.status, SYSTEM_STATUSES),
        extension: word(body?.extension, SYSTEM_EXTENSIONS),
      };
    default:
      return { kind: "ignored" };
  }
}

/**
 * A frame event the game's own list keeps: an UPDATE of the game, or a watched channel's participant
 * change for the game or with no game id (never one for another game).
 */
type GameFrame = Extract<FrameEvent, { kind: "update" } | { kind: "participant" }> & { t: number };

/** A frame event about a channel itself: a close, an error, a reply or a system frame. */
type ControlFrame = Exclude<
  FrameEvent,
  { kind: "update" | "other-hosted" | "participant" | "ignored" | "unparsed" }
> & { t: number };

/**
 * How many of a window's events a tab dropped (its list was full: the oldest go first). When the
 * tab dropped so many that it can no longer tell which came in the window, `sinceOpened` is true and
 * `count` is every event that list dropped since the tab opened.
 */
export type NotKept = { count: number; sinceOpened: boolean };

/** One span of a tab's frames, as kept; times in ms after the step started. */
export type FrameWindow = {
  /** Every kept UPDATE of hosted_games for the game, in order (the first LISTED are printed). */
  updates: { atMs: number; commit: string; joined: number | null }[];
  /**
   * Every kept participant change on a watched channel (the viewer's own one) for the game, or with
   * no game id (it may be for the game), in order. Those for another game are only counted.
   */
  participants: { atMs: number; type: ParticipantType | "other"; game: "game" | "unknown" }[];
  closes: { hosted: number; all: number };
  errors: { hosted: number; all: number };
  /** Error replies, join replies with an error status among them. */
  replyErrors: { hosted: number; all: number };
  system: { atMs: number; channel: ChannelKind; status: string; extension: string }[];
  systemCount: number;
  /**
   * The game's own events (its UPDATEs, the watched channels' participant changes for the game or with
   * no game id) that came in this window and were dropped: the window misses that many of them, 0
   * when it misses none; or, when sinceOpened, every drop of the list since the tab opened.
   */
  notKept: NotKept;
  /**
   * As many of the channels' closes, errors, replies and system frames, counted apart (and, when
   * sinceOpened, every drop of that list since the tab opened).
   */
  controlNotKept: NotKept;
};

export type FrameTotals = {
  frames: number;
  binary: number;
  unparsed: number;
  updates: number;
  /**
   * Counted only: other games' hosted_games changes, the watched channels' participant changes for
   * another game, and participant changes on channels not watched.
   */
  otherHosted: number;
  otherGameParticipants: number;
  otherParticipants: number;
  closes: number;
  errors: number;
  system: number;
  lastUpdate: { commit: string; joined: number | null } | null;
};

/** What a tab's watched channel (WATCHED_CHANNELS) said about itself, as printed. */
export const CHANNEL_EVENT_KINDS = [
  "system",
  "join reply",
  "error reply",
  "phx_close",
  "phx_error",
] as const;

/** One event of a tab's watched channel, `atMs` after the step started (negative: before). */
export type ChannelEvent = {
  atMs: number;
  what: (typeof CHANNEL_EVENT_KINDS)[number];
  /** A system frame's or a reply's status (fixed lists); "none" for phx_close and phx_error. */
  status: string;
  /** A system frame's extension (SYSTEM_EXTENSIONS or "other"); "none" for the rest. */
  extension: string;
};

/**
 * One of a tab's WATCHED_CHANNELS from the tab's first frame until A's wait ended: its system
 * frames, closes, errors and replies, in order (at most MAX_CHANNEL_EVENTS, the oldest dropped first).
 */
export type ChannelHealth = { events: ChannelEvent[]; dropped: number };

/** One tab's frames, for a failure: during the step, after the wait ended, and since the tab opened. */
export type TabFrames = {
  tab: TabKey;
  during: FrameWindow;
  after: FrameWindow;
  totals: FrameTotals;
  /** Each of the tab's WATCHED_CHANNELS until the wait ended. */
  channels: Record<WatchedChannel, ChannelHealth>;
  /** The tab's open websockets now (./surface-load.ts trackRequests), or null when not tracked. */
  socketsOpen: string[] | null;
};

const LISTED = 6;

const isWatched = (kind: unknown): kind is WatchedChannel =>
  (WATCHED_CHANNELS as readonly unknown[]).includes(kind);

/** A control frame as an event of one of the WATCHED_CHANNELS, or null when it is not one. */
function channelEventOf(
  e: ControlFrame,
): { channel: WatchedChannel; event: Omit<ChannelEvent, "atMs"> } | null {
  const channel = e.channel;
  if (!isWatched(channel)) return null;
  const at = (event: Omit<ChannelEvent, "atMs">) => ({ channel, event });
  switch (e.kind) {
    case "system":
      return at({ what: "system", status: e.status, extension: e.extension });
    case "join-reply":
      return at({ what: "join reply", status: e.status, extension: "none" });
    case "reply-error":
      return at({ what: "error reply", status: e.status, extension: "none" });
    case "close":
      return at({ what: "phx_close", status: "none", extension: "none" });
    case "error":
      return at({ what: "phx_error", status: "none", extension: "none" });
  }
}

/**
 * At most `max` items, each with when it came; the oldest is dropped first, and counted. Items come
 * in time order, so the dropped ones are always the oldest. When each dropped item came is kept too,
 * as runs of one time each (a burst within one ms is one run), at most `max` runs, the oldest
 * forgotten first: a window's count of dropped items is exact unless a run it may hold was forgotten.
 */
class CappedList<T extends { t: number }> {
  readonly items: T[] = [];
  private dropped = 0;
  /** When the dropped items came, in time order: `n` of them at `t`. */
  private readonly runs: { t: number; n: number }[] = [];
  /** When the newest forgotten run came; null while none was forgotten. */
  private forgottenUpTo: number | null = null;

  constructor(private readonly max: number) {}

  push(item: T): void {
    this.items.push(item);
    if (this.items.length <= this.max) return;
    const gone = this.items.shift()!;
    this.dropped += 1;
    const last = this.runs[this.runs.length - 1];
    if (last && last.t === gone.t) {
      last.n += 1;
      return;
    }
    this.runs.push({ t: gone.t, n: 1 });
    if (this.runs.length > this.max) this.forgottenUpTo = this.runs.shift()!.t;
  }

  /**
   * How many of the items that came from `from` to `to` (both included) were dropped. When a run
   * that may fall in that span was forgotten, every item dropped since the list began, so marked.
   */
  droppedIn(from: number, to: number): NotKept {
    if (this.forgottenUpTo !== null && this.forgottenUpTo >= from)
      return { count: this.dropped, sinceOpened: true };
    let count = 0;
    for (const run of this.runs) if (run.t >= from && run.t <= to) count += run.n;
    return { count, sinceOpened: false };
  }
}

/**
 * One tab's received Realtime frames, as typed events (classifyFrame) and counts, each kind in a
 * list of its own so a busy shared sandbox never pushes out what a failure is judged on: the game's
 * own events (its hosted_games UPDATEs and the watched channels' participant changes for the game or
 * with no game id, at most MAX_FRAME_EVENTS), the channels' closes, errors, replies and system
 * frames (as many), and each of the WATCHED_CHANNELS' own events (at most MAX_CHANNEL_EVENTS each),
 * the oldest dropped first and counted. A window says how many of the game's events and of the
 * channels' events that came in it were dropped, each apart. Other games' hosted_games changes, the
 * watched channels' participant changes for another game, and participant changes on channels not
 * watched are only counted.
 */
export class FrameLog {
  private readonly game = new CappedList<GameFrame>(MAX_FRAME_EVENTS);
  private readonly control = new CappedList<ControlFrame>(MAX_FRAME_EVENTS);
  private readonly channelEvents: Record<
    WatchedChannel,
    (Omit<ChannelEvent, "atMs"> & { t: number })[]
  > = { hosted_games: [], "own participants": [] };
  private readonly channelDropped: Record<WatchedChannel, number> = {
    hosted_games: 0,
    "own participants": 0,
  };
  private readonly totals: FrameTotals = {
    frames: 0,
    binary: 0,
    unparsed: 0,
    updates: 0,
    otherHosted: 0,
    otherGameParticipants: 0,
    otherParticipants: 0,
    closes: 0,
    errors: 0,
    system: 0,
    lastUpdate: null,
  };

  constructor(
    private readonly gameId: string,
    private readonly now: () => number = () => Date.now(),
  ) {}

  /** A received frame: its text, or null for a binary frame. The text is not kept. */
  received(text: string | null): void {
    this.totals.frames += 1;
    if (text === null) {
      this.totals.binary += 1;
      return;
    }
    this.add(classifyFrame(text, this.gameId));
  }

  private add(event: FrameEvent): void {
    switch (event.kind) {
      case "ignored":
        return;
      case "unparsed":
        this.totals.unparsed += 1;
        return;
      case "other-hosted":
        this.totals.otherHosted += 1;
        return;
      case "update":
        this.totals.updates += 1;
        this.totals.lastUpdate = { commit: event.commit, joined: event.joined };
        this.game.push({ ...event, t: this.now() });
        return;
      case "participant":
        if (!isWatched(event.channel)) this.totals.otherParticipants += 1;
        else if (event.game === "other") this.totals.otherGameParticipants += 1;
        else this.game.push({ ...event, t: this.now() });
        return;
    }
    if (event.kind === "close") this.totals.closes += 1;
    if (event.kind === "error") this.totals.errors += 1;
    if (event.kind === "system") this.totals.system += 1;
    const stored: ControlFrame = { ...event, t: this.now() };
    this.control.push(stored);
    const kept = channelEventOf(stored);
    if (kept) {
      const list = this.channelEvents[kept.channel];
      list.push({ ...kept.event, t: stored.t });
      if (list.length > MAX_CHANNEL_EVENTS) {
        list.shift();
        this.channelDropped[kept.channel] += 1;
      }
    }
  }

  /** The frames received from `from` to `to` (both included), times in ms after `origin`. */
  window(from: number, to: number, origin: number): FrameWindow {
    const w: FrameWindow = {
      updates: [],
      participants: [],
      closes: { hosted: 0, all: 0 },
      errors: { hosted: 0, all: 0 },
      replyErrors: { hosted: 0, all: 0 },
      system: [],
      systemCount: 0,
      notKept: this.game.droppedIn(from, to),
      controlNotKept: this.control.droppedIn(from, to),
    };
    const inSpan = (e: { t: number }) => e.t >= from && e.t <= to;
    for (const e of this.game.items.filter(inSpan)) {
      const atMs = e.t - origin;
      if (e.kind === "update") w.updates.push({ atMs, commit: e.commit, joined: e.joined });
      else
        w.participants.push({ atMs, type: e.type, game: e.game === "game" ? "game" : "unknown" });
    }
    for (const e of this.control.items.filter(inSpan)) {
      const atMs = e.t - origin;
      switch (e.kind) {
        case "join-reply":
          // An error answer to a join is an error reply too.
          if (e.status !== "ok") {
            w.replyErrors.all += 1;
            if (e.channel === "hosted_games") w.replyErrors.hosted += 1;
          }
          break;
        case "close":
        case "error":
        case "reply-error": {
          const bucket =
            e.kind === "close" ? w.closes : e.kind === "error" ? w.errors : w.replyErrors;
          bucket.all += 1;
          if (e.channel === "hosted_games") bucket.hosted += 1;
          break;
        }
        case "system":
          w.systemCount += 1;
          if (w.system.length < LISTED)
            w.system.push({ atMs, channel: e.channel, status: e.status, extension: e.extension });
          break;
      }
    }
    return w;
  }

  /** Each of the WATCHED_CHANNELS' events up to `until`, times in ms after `origin`. */
  channels(until: number, origin: number): Record<WatchedChannel, ChannelHealth> {
    const health = (channel: WatchedChannel): ChannelHealth => ({
      events: this.channelEvents[channel]
        .filter((e) => e.t <= until)
        .map(({ t, ...e }) => ({ ...e, atMs: t - origin })),
      dropped: this.channelDropped[channel],
    });
    return { hosted_games: health("hosted_games"), "own participants": health("own participants") };
  }

  totalsNow(): FrameTotals {
    return { ...this.totals, lastUpdate: this.totals.lastUpdate && { ...this.totals.lastUpdate } };
  }
}

/** A channel event that says the channel is in trouble: a system error, a close, an error or an error reply. */
function isTrouble(e: ChannelEvent): boolean {
  return (
    (e.what === "system" && e.status === "error") ||
    e.what === "phx_close" ||
    e.what === "phx_error" ||
    e.what === "error reply" ||
    (e.what === "join reply" && e.status !== "ok")
  );
}

/**
 * A channel event that confirms the subscription: a system "ok" for postgres_changes, or an "ok"
 * join reply (the channels use `postgres_changes_options: { wait: true }`, so the server holds that
 * reply until the changes are live).
 */
function isConfirmation(e: ChannelEvent): boolean {
  return (
    (e.what === "system" && e.status === "ok" && e.extension === "postgres_changes") ||
    (e.what === "join reply" && e.status === "ok")
  );
}

/**
 * One watched channel's events from `fromMs` to `toMs`, in brief: how many of each kind of
 * trouble, whether the last trouble had no confirmation after it ("joined but deaf", or closed and
 * never back), and when the first confirmation came.
 */
export function channelFacts(health: ChannelHealth | undefined, fromMs: number, toMs: number) {
  const facts = {
    closes: 0,
    errors: 0,
    errorReplies: 0,
    systemErrors: 0,
    troubleAtMs: null as number | null,
    unconfirmed: false,
    firstConfirmationMs: null as number | null,
  };
  let lastTrouble = -1;
  let lastConfirmation = -1;
  const events = Array.isArray(health?.events) ? health.events : [];
  events.forEach((e, i) => {
    if (e.atMs < fromMs || e.atMs > toMs) return;
    if (e.what === "phx_close") facts.closes += 1;
    if (e.what === "phx_error") facts.errors += 1;
    if (e.what === "error reply" || (e.what === "join reply" && e.status !== "ok"))
      facts.errorReplies += 1;
    if (e.what === "system" && e.status === "error") facts.systemErrors += 1;
    if (isTrouble(e)) {
      lastTrouble = i;
      facts.troubleAtMs = e.atMs;
    }
    if (isConfirmation(e)) {
      lastConfirmation = i;
      facts.firstConfirmationMs ??= e.atMs;
    }
  });
  facts.unconfirmed = lastTrouble >= 0 && lastConfirmation < lastTrouble;
  return facts;
}

// ---------------------------------------------------------------------------------------------
// Observers, the probe, the report and its classification.
// ---------------------------------------------------------------------------------------------

/** An observer's value: a count or whether it is shown; null when the page does not show it. */
export type ObserverValue = number | boolean | null;

/**
 * An observer for one step: how to read it, what it showed before and should show after, and for
 * one that shows the spots left, the game's capacity (to map it to hosted_games.joined).
 */
export type ObserverSpec = {
  key: ObserverKey;
  read: () => Promise<ObserverValue>;
  before: ObserverValue;
  expected: ObserverValue;
  capacity?: number | null;
};

export type ObserverReading = {
  key: ObserverKey;
  value: ObserverValue | "unreadable" | "skipped";
  before: ObserverValue;
  expected: ObserverValue;
  capacity?: number | null;
};

export type ObserverState =
  "current" | "stale" | "other" | "not shown" | "unreadable" | "skipped" | "no expectation";

/** Whether an observer shows the change ("current"), still the old value ("stale"), or neither. */
export function observerState(r: ObserverReading): ObserverState {
  if (r.value === "unreadable" || r.value === "skipped") return r.value;
  if (r.value === null) return "not shown";
  if (r.expected === null || typeof r.expected !== typeof r.value) return "no expectation";
  if (r.value === r.expected) return "current";
  if (r.before !== null && r.value === r.before) return "stale";
  return "other";
}

/**
 * The hosted_games.joined an observer's expected value stands for: the count itself for a header or
 * a feed card, the capacity minus the spots left for the map pill (not when it expects 0, which
 * "Full" also reads as), or null.
 */
export function expectedJoined(r: ObserverReading): number | null {
  const meta = observerMeta(r.key);
  const expected = wholeNumber(r.expected);
  if (!meta || expected === null) return null;
  if (meta.shows === "joined") return expected;
  if (meta.shows === "spots left") {
    const capacity = wholeNumber(r.capacity);
    return capacity === null || expected === 0 || expected > capacity ? null : capacity - expected;
  }
  return null;
}

function observerValueText(value: ObserverValue | "unreadable" | "skipped"): string {
  if (value === "unreadable" || value === "skipped") return value;
  if (value === null) return "not shown";
  if (typeof value === "boolean") return value ? "present" : "absent";
  return count(value);
}

export type Probe = { game: ProbeRead; auth: ProbeRead };

export type StepReport = {
  spec: SpecName;
  step: StepName;
  change: Change;
  /** The observer whose wait failed, when the step said which. */
  subject: ObserverKey | null;
  /** The part of the step that failed (PHASES), and when it began, in ms after the step started. */
  phase: PhaseName | null;
  phaseMs: number | null;
  /** When B's optimistic flip was seen and when the wait ended, in ms after the step started. */
  flipMs: number | null;
  failedMs: number;
  db: { ticks: DbTick[]; limitReached: boolean };
  writes: { records: WriteRecord[]; dropped: number } | "unreadable";
  frames: TabFrames[] | "unreadable";
  observers: ObserverReading[];
  probe: Probe | "skipped" | "unreadable";
  budgetMs: number;
  collectedMs: number;
  /** The failure work hit budgetMs before everything had answered. */
  cutShort: boolean;
};

/** What the evidence shows, from a fixed list. */
export const VERDICTS = {
  "flip-not-seen": "B's flip not seen, so no DB truth",
  "offline-leak": "A showed the change while offline",
  "offline-not-baseline": "A did not keep its baseline while offline",
  "db-unreadable": "DB truth unreadable",
  "write-not-visible": "write not visible in DB",
  "caught-up": "A caught up after the wait",
  "db-count-mismatch": "DB count is not the count A waited for",
  "no-frame-no-rejoin":
    "DB changed, no frame on A after it came back online, and its {channel} channel did not rejoin",
  "rejoined-no-resync": "A's channel rejoined but A did not resync",
  "frames-not-tracked": "DB changed, A's frames not followed",
  "frame-header-unchanged": "frame on A, header unchanged",
  "frame-view-unchanged": "frame on A, view unchanged",
  "frame-while-offline": "frame on A while it was offline, not shown after it came back online",
  "frame-at-end": "frame on A only at the end of the wait",
  "frame-after-wait": "frame on A only after the wait ended",
  "frames-not-kept": "DB changed, some of A's frames for the game or with no game id were not kept",
  "no-frame": "DB changed, no frame on A",
} as const;
export type Verdict = keyof typeof VERDICTS;

/** The observer verdict that leaves only the one waited on stale, beside B's own view alone. */
const BESIDE_B_ONLY = "(the only other view read is B's own)";

/**
 * What the observers show, from a fixed list ("only <label> stale" takes OBSERVERS' labels, and so
 * does its BESIDE_B_ONLY form).
 */
export const OBSERVER_VERDICTS = [
  "observers unreadable",
  "no other observer read",
  "all observers stale",
  "no observer stale",
  "some observers stale",
  ...Object.values(OBSERVERS).map((o) => `only ${o.label} stale`),
  ...Object.values(OBSERVERS).map((o) => `only ${o.label} stale ${BESIDE_B_ONLY}`),
] as const;

/** Which co-lead the evidence fits, from a fixed list. */
export const CO_LEADS = {
  write: "B's write failed or stalled",
  delivery: "Realtime delivered the change late or not at all",
  channel: "A's channel closed, errored or joined but deaf",
  app: "A received the change but did not show it in time",
  resync: "A rejoined but its resync reload did not show the change in time",
  none: "none of them (this check expects A to miss the change while offline)",
  undetermined: "undetermined",
} as const;
export type CoLead = keyof typeof CO_LEADS;

/** Extra facts a failure names, from a fixed list. */
export const SIGNALS = {
  "write-http-error": "a write by B was answered with an HTTP error",
  "write-failed": "a write by B failed in the network",
  "write-open": "a write by B had no answer when the wait ended",
  "no-write": "no game_participants write by B was seen",
  "db-reverted": "the last DB read no longer showed the write",
  "db-reads-failed": "some DB reads failed, timed out or were refused",
  "db-slow": "some DB reads took over 2000 ms",
  "db-limit": "the DB poller reached its read limit",
  "subject-close": "A's tab got phx_close on its {channel} channel",
  "subject-error": "A's tab got phx_error on its {channel} channel",
  "subject-reply-error": "A's tab got an error reply on its {channel} channel",
  "subject-system-error": "A's tab got a system frame with status error on its {channel} channel",
  "channel-unconfirmed":
    "A's {channel} channel reported an error or closed (since the tab opened) and did not confirm its subscription after it",
  "late-frame": "the change reached A's tab only after the wait ended",
  "probe-slow": "the latency probe was slow (over 2000 ms), timed out or failed",
  "no-time": "too little test time was left for the observers and the probe",
  "cut-short": "the diagnostics hit their time bound",
} as const;
export type Signal = keyof typeof SIGNALS;

/**
 * A verdict's or a signal's fixed text with its `{channel}` slot filled with a WATCHED_CHANNELS word:
 * the channel that feeds the view A waited on (hosted_games when the wait named none). The slot
 * never takes anything else.
 */
export function withChannel(text: string, subject: ObserverKey | null): string {
  const channel = word(observerMeta(subject)?.channel ?? "hosted_games", WATCHED_CHANNELS);
  return text.replaceAll("{channel}", channel);
}

export type Classification = {
  verdict: Verdict;
  observers: (typeof OBSERVER_VERDICTS)[number];
  fits: CoLead;
  signals: Signal[];
};

type OkTick = DbTick & {
  joined: Extract<HttpRead<JoinedValue>, { outcome: "ok" }>;
  row: Extract<HttpRead<RowValue>, { outcome: "ok" }>;
};

const okTicks = (ticks: DbTick[]): OkTick[] =>
  ticks.filter(
    (t): t is OkTick =>
      t.joined.outcome === "ok" && t.row.outcome === "ok" && t.row.value !== "unreadable",
  );

const expectedRow = (change: Change): RowValue => (change === "join" ? "present" : "absent");

/** The DB truth in brief: reads that answered, when the write first showed, the joined it showed. */
export function dbFacts(report: Pick<StepReport, "db" | "change">) {
  const ok = okTicks(report.db.ticks);
  const want = expectedRow(report.change);
  const visible = ok.find((t) => t.row.value === want) ?? null;
  const last = ok[ok.length - 1] ?? null;
  const joinedAfter =
    last && last.row.value === want && typeof last.joined.value === "number"
      ? last.joined.value
      : visible && typeof visible.joined.value === "number"
        ? visible.joined.value
        : null;
  return {
    okReads: ok.length,
    visibleMs: visible ? visible.atMs : null,
    reverted: visible !== null && last !== null && last.row.value !== want,
    joinedAfter,
  };
}

/**
 * The observers in brief (OBSERVER_VERDICTS): "all observers stale", "only <label> stale" (the
 * observer waited on is stale and every other one read shows the change), "some observers stale",
 * "no observer stale", "no other observer read" (only the one waited on could be judged) or
 * "observers unreadable". When the only other observer read is on B (no tab of A: B's own view,
 * which B's write updates itself), "only <label> stale" says so (BESIDE_B_ONLY): it tells nothing of
 * what reached A's other tabs.
 */
export function observerVerdict(
  observers: ObserverReading[],
  subject: ObserverKey | null,
): Classification["observers"] {
  const judged = observers
    .map((o) => ({ key: o.key, state: observerState(o) }))
    .filter((o) => o.state === "current" || o.state === "stale" || o.state === "other");
  if (judged.length === 0) return "observers unreadable";
  const others = judged.filter((o) => o.key !== subject);
  const stale = judged.filter((o) => o.state === "stale");
  if (others.length === 0) return "no other observer read";
  if (stale.length === judged.length) return "all observers stale";
  if (stale.length === 0) return "no observer stale";
  const meta = observerMeta(subject);
  if (
    meta &&
    stale.length === 1 &&
    stale[0]!.key === subject &&
    others.every((o) => o.state === "current")
  ) {
    const onA = others.some((o) => Boolean(observerMeta(o.key)?.tab));
    return (
      onA ? `only ${meta.label} stale` : `only ${meta.label} stale ${BESIDE_B_ONLY}`
    ) as Classification["observers"];
  }
  return "some observers stale";
}

/**
 * When the change first reached a tab in `w` at or after `fromMs` (ms after the step started), or
 * null: the UPDATE with the new joined count (any UPDATE when the DB's count is not known), or the
 * participant change of the change's type, for the game or with no game id (it may be for it: a
 * DELETE's old_record can carry only the row's key). The window never holds one for another game.
 */
function firstArrival(
  w: FrameWindow,
  meta: ObserverMeta,
  change: Change,
  joinedAfter: number | null,
  fromMs: number,
): number | null {
  if (meta.shows === "presence") {
    const type = change === "join" ? "INSERT" : "DELETE";
    return w.participants.find((p) => p.type === type && p.atMs >= fromMs)?.atMs ?? null;
  }
  return (
    w.updates.find((u) => u.atMs >= fromMs && (joinedAfter === null || u.joined === joinedAfter))
      ?.atMs ?? null
  );
}

const CHANNEL_SIGNALS: readonly Signal[] = [
  "subject-close",
  "subject-error",
  "subject-reply-error",
  "subject-system-error",
  "channel-unconfirmed",
];

/** What the evidence of a failed step fits, as fixed strings (VERDICTS, CO_LEADS, SIGNALS). */
export function classify(report: StepReport): Classification {
  const signals: Signal[] = [];
  if (report.writes !== "unreadable") {
    const writes = report.writes.records;
    if (writes.length === 0) signals.push("no-write");
    if (writes.some((w) => w.status !== null && w.status >= 400)) signals.push("write-http-error");
    if (writes.some((w) => w.error !== null)) signals.push("write-failed");
    if (writes.some((w) => w.durationMs === null && w.status === null)) signals.push("write-open");
  }
  const db = dbFacts(report);
  const ticks = report.db.ticks;
  const bad = (r: HttpRead<unknown>) => r.outcome !== "ok" && r.outcome !== "skipped";
  if (ticks.some((t) => bad(t.joined) || bad(t.row))) signals.push("db-reads-failed");
  const slow = (r: HttpRead<unknown>) => "ms" in r && r.ms > SLOW_REQUEST_MS;
  if (ticks.some((t) => slow(t.joined) || slow(t.row))) signals.push("db-slow");
  if (report.db.limitReached) signals.push("db-limit");
  if (db.reverted) signals.push("db-reverted");

  const phase = phaseOf(report.phase);
  const subject = report.subject;
  const meta = observerMeta(subject);
  const frames = report.frames === "unreadable" ? [] : report.frames;
  const tab = meta?.tab ? (frames.find((f) => f.tab === meta.tab) ?? null) : null;
  // The channel the subject's view is fed by: hosted_games for a count, the viewer's own
  // game_participants channel for a link or a badge. Its trouble of each kind is counted during the
  // step, in the resync from the phase's start (A's rejoin is judged from there too). Whether its
  // last trouble was left unconfirmed is judged since the tab opened, in every phase: Chromium's
  // setOffline keeps the socket open, so trouble from before A came back online is the channel's,
  // not the outage's, and a confirmation after it (a rejoin) still clears it.
  const health = tab && meta ? tab.channels?.[meta.channel] : undefined;
  const phaseMs = typeof report.phaseMs === "number" ? report.phaseMs : 0;
  const fromMs = phase === "resync" ? phaseMs : 0;
  const channel = tab && phase !== "offline" ? channelFacts(health, fromMs, report.failedMs) : null;
  if (tab && channel) {
    if (channel.closes > 0) signals.push("subject-close");
    if (channel.errors > 0) signals.push("subject-error");
    if (channel.errorReplies > 0) signals.push("subject-reply-error");
    if (channel.systemErrors > 0) signals.push("subject-system-error");
    if (channelFacts(health, -Infinity, report.failedMs).unconfirmed)
      signals.push("channel-unconfirmed");
  }
  if (report.probe === "skipped") signals.push("no-time");
  else if (report.probe === "unreadable") signals.push("probe-slow");
  else {
    const poor = (r: ProbeRead) =>
      r.outcome !== "skipped" &&
      r.outcome !== "cut" &&
      (r.outcome !== "ok" || r.ms > SLOW_REQUEST_MS);
    if (poor(report.probe.game) || poor(report.probe.auth)) signals.push("probe-slow");
    // A probe read whose bound was cut below PROBE_MS to keep the spec's reserve, unanswered by
    // then: too little time, not a slow backend.
    const cut = (r: ProbeRead) => r.outcome === "cut";
    if (cut(report.probe.game) || cut(report.probe.auth)) signals.push("no-time");
  }
  if (report.cutShort) signals.push("cut-short");

  const observers = observerVerdict(report.observers, subject);
  // When the change reached the subject's tab from `from` on (ms after the step started).
  const arrivalFrom = (w: FrameWindow, from: number) =>
    meta ? firstArrival(w, meta, report.change, db.joinedAfter, from) : null;
  // In the resync only from the phase's start: what came before A was back online is judged apart.
  const arrival = (w: FrameWindow) => arrivalFrom(w, fromMs);
  // The tab dropped some of the game's own events that came during the step: the change may have
  // been among them. (The channels' dropped events are counted apart, and say nothing of it.)
  const lost = tab !== null && (wholeNumber(asRecord(tab.during?.notKept)?.count) ?? 0) > 0;
  if (
    tab &&
    phase !== "offline" &&
    report.flipMs !== null &&
    !lost &&
    arrival(tab.after) !== null &&
    arrivalFrom(tab.during, 0) === null
  )
    signals.push("late-frame");
  const done = (verdict: Verdict, fits: CoLead): Classification => ({
    verdict,
    observers,
    fits,
    signals,
  });

  const writeTrouble = signals.some(
    (s) => s === "write-http-error" || s === "write-failed" || s === "write-open",
  );
  if (report.flipMs === null) return done("flip-not-seen", writeTrouble ? "write" : "undetermined");
  if (phase === "offline") {
    const checked = report.observers.find((o) => o.key === PHASES.offline.observer);
    const leaked = checked !== undefined && observerState(checked) === "current";
    return done(leaked ? "offline-leak" : "offline-not-baseline", "none");
  }
  if (db.okReads === 0) return done("db-unreadable", "undetermined");
  if (db.visibleMs === null) return done("write-not-visible", "write");

  const reading = report.observers.find((o) => o.key === subject);
  const current = reading !== undefined && observerState(reading) === "current";
  const want = reading ? expectedJoined(reading) : null;
  const mismatch = want !== null && db.joinedAfter !== null && db.joinedAfter !== want;
  const channelTrouble = signals.some((s) => CHANNEL_SIGNALS.includes(s));
  const arrivedMs = tab ? arrival(tab.during) : null;
  const inTime = arrivedMs !== null && arrivedMs <= report.failedMs - FRAME_SLACK_MS;
  // Frames of the game that were dropped leave "no frame" unknown: the channel, or undetermined.
  const notKept = (): Classification =>
    done("frames-not-kept", channelTrouble ? "channel" : "undetermined");

  if (phase === "resync") {
    // Two ways A can catch up here. Chromium's setOffline keeps an open websocket and holds its
    // frames, delivering them the moment A is back online: the held UPDATE then carries the change,
    // and no rejoin happens. A socket that did drop rejoins instead, and its SUBSCRIBED (the "ok"
    // join reply) runs the resync reload. So the frames are judged first, then the rejoin. Dropped
    // frames of the game leave a late frame unknown (it may have come during the wait too).
    const rejoined = channel !== null && channel.firstConfirmationMs !== null;
    const lateMs = tab ? arrival(tab.after) : null;
    // The change reached A before it was back online (A is offline from before the reconnect step
    // starts until this phase): A had the change, and did not show it.
    const offlineMs = tab ? arrivalFrom(tab.during, 0) : null;
    const whileOffline = offlineMs !== null && offlineMs < phaseMs;
    if (current) {
      if (!tab) return done("caught-up", "undetermined");
      if (inTime || whileOffline) return done("caught-up", "app");
      if (arrivedMs !== null || (lateMs !== null && !lost)) return done("caught-up", "delivery");
      if (rejoined) return done("caught-up", "resync");
      if (lost) return done("caught-up", "undetermined");
      return done("caught-up", channelTrouble ? "channel" : "delivery");
    }
    if (mismatch) return done("db-count-mismatch", "undetermined");
    if (!tab || !meta) return done("frames-not-tracked", "undetermined");
    if (inTime) return done(meta.header ? "frame-header-unchanged" : "frame-view-unchanged", "app");
    if (whileOffline) return done("frame-while-offline", "app");
    if (arrivedMs !== null) return done("frame-at-end", "delivery");
    if (lateMs !== null && !lost) return done("frame-after-wait", "delivery");
    if (rejoined) return done("rejoined-no-resync", channelTrouble ? "channel" : "resync");
    if (lost) return notKept();
    return done("no-frame-no-rejoin", channelTrouble ? "channel" : "delivery");
  }

  if (current)
    return done(
      "caught-up",
      inTime ? "app" : arrivedMs === null && lost ? "undetermined" : "delivery",
    );
  if (mismatch) return done("db-count-mismatch", "undetermined");
  // Only the subject stale, with another of A's views current (B's own view alone says nothing of
  // what reached A): the change reached A, but not the subject's view.
  const onlySubject = meta !== null && observers === `only ${meta.label} stale`;
  if (!tab || !meta) {
    if (observers === "all observers stale") return done("frames-not-tracked", "delivery");
    return done("frames-not-tracked", onlySubject ? "channel" : "undetermined");
  }
  if (inTime) return done(meta.header ? "frame-header-unchanged" : "frame-view-unchanged", "app");
  if (arrivedMs !== null) return done("frame-at-end", "delivery");
  if (lost) return notKept();
  return done("no-frame", channelTrouble || onlySubject ? "channel" : "delivery");
}

/** The budget of the failure work: at most FAILURE_WORK_MS, and never into the spec's reserve. */
export function failureBudgetMs(remainingMs: number, reserveMs: number): number {
  if (!Number.isFinite(remainingMs) || !Number.isFinite(reserveMs)) return 0;
  return Math.max(0, Math.min(FAILURE_WORK_MS, Math.floor(remainingMs - reserveMs)));
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor((sorted.length - 1) / 2)]!;
}

/** One kind of database read over the step: answers by status, then latency median and max. */
function readStats(reads: HttpRead<unknown>[]): string {
  const outcomes = new Map<string, number>();
  const times: number[] = [];
  for (const r of reads) {
    let key: string;
    if (r.outcome === "ok" || r.outcome === "http-error") key = httpStatus(r.status);
    else if (r.outcome === "failed") key = requestErrorWord(r.error);
    else if (r.outcome === "timeout") key = "timed out";
    else if (r.outcome === "skipped") key = `skipped (${word(r.reason, SKIP_REASONS)})`;
    else key = "unreadable";
    outcomes.set(key, (outcomes.get(key) ?? 0) + 1);
    if ("ms" in r && typeof r.ms === "number") times.push(r.ms);
  }
  const parts = [...outcomes].map(([k, n]) => `${count(n)} ${k}`);
  const mid = median(times);
  if (mid !== null) parts.push(`median ${ms(mid)}, max ${ms(Math.max(...times))}`);
  return parts.join(", ");
}

const joinedText = (v: JoinedValue) =>
  typeof v === "number"
    ? `joined ${count(v)}`
    : v === "no row"
      ? "game row not visible"
      : "joined unreadable";
const rowText = (v: RowValue) => `own row ${v === "present" || v === "absent" ? v : "unreadable"}`;

function formatDb(report: StepReport): string[] {
  const ticks = report.db.ticks;
  if (report.flipMs === null) return ["DB truth: not read (B's flip was not seen)"];
  if (ticks.length === 0) return ["DB truth: no read finished before the wait ended"];
  const lines = [
    `DB truth (B's session, about every ${ms(DB_INTERVAL_MS)} from B's flip; times after the ` +
      `flip): ${count(ticks.length)} reads; joined: ${readStats(ticks.map((t) => t.joined))}; ` +
      `own row: ${readStats(ticks.map((t) => t.row))}`,
  ];
  const facts = dbFacts(report);
  const want = expectedRow(report.change);
  const parts = [
    facts.visibleMs === null
      ? `own row never ${want} (expected ${want})`
      : `own row ${want} (as expected) from ${offset(facts.visibleMs)}`,
  ];
  // joined as it changed: each new value with the first read that showed it.
  const changes: string[] = [];
  let prev: JoinedValue | undefined;
  for (const t of okTicks(ticks)) {
    if (t.joined.value === prev) continue;
    prev = t.joined.value;
    if (changes.length < LISTED) changes.push(`${joinedText(t.joined.value)} at ${offset(t.atMs)}`);
  }
  if (changes.length) parts.push(changes.join(", then "));
  const last = ticks[ticks.length - 1]!;
  // An answered read prints its value; any other its outcome, named.
  const shown = <T>(label: string, read: HttpRead<T>, value: (v: T) => string) =>
    read.outcome === "ok" ? value(read.value) : `${label} ${formatRead(read)}`;
  parts.push(
    `last read at ${offset(last.atMs)}: ${shown("joined", last.joined, joinedText)}, ` +
      shown("own row", last.row, rowText),
  );
  // The count A waited for, as the DB's joined, next to the DB's joined after the change.
  const reading = report.observers.find((o) => o.key === report.subject);
  const waitedFor = reading ? expectedJoined(reading) : null;
  if (waitedFor !== null)
    parts.push(
      `A waited for joined ${count(waitedFor)}, the DB's joined after the change: ` +
        (facts.joinedAfter === null ? "not known" : count(facts.joinedAfter)),
    );
  lines.push(`  ${parts.join("; ")}`);
  const odd = ticks
    .flatMap((t) => [["joined", t.atMs, t.joined] as const, ["own row", t.atMs, t.row] as const])
    .filter(([, , r]) => r.outcome !== "ok" && r.outcome !== "skipped");
  if (odd.length)
    lines.push(
      `  reads that did not answer 2xx: ${odd
        .slice(0, LISTED)
        .map(([what, at, r]) => `${what} at ${offset(at)} ${formatRead(r as HttpRead<unknown>)}`)
        .join("; ")}${odd.length > LISTED ? `; +${count(odd.length - LISTED)} more` : ""}`,
    );
  if (report.db.limitReached) lines.push(`  the poller stopped after ${count(MAX_DB_READS)} reads`);
  return lines;
}

function formatWrites(report: StepReport): string {
  if (report.writes === "unreadable") return "B's game_participants writes: unreadable";
  const { records, dropped } = report.writes;
  if (records.length === 0) return "B's game_participants writes: none seen";
  const shown = records.map((w) => {
    const method = w.method === "POST" || w.method === "DELETE" ? w.method : "other";
    let answer: string;
    if (w.error !== null) answer = `failed (${requestErrorWord(w.error)})`;
    else if (w.status === null) answer = "no answer";
    else {
      const code = w.code !== null ? codeText(w.code) : w.status >= 400 ? "not read" : "none";
      answer = `${httpStatus(w.status)} code ${code}`;
    }
    const took = w.durationMs === null ? "still open" : ms(w.durationMs);
    return `${method} ${answer} at ${offset(w.startMs)}, ${took}`;
  });
  return (
    `B's game_participants writes (${count(records.length)}, times after the step started): ` +
    shown.join("; ") +
    (dropped > 0 ? `; +${count(dropped)} not kept` : "")
  );
}

const SOCKET_LABELS = ["realtime socket", "dev server socket"] as const;

function formatWindow(w: FrameWindow): string {
  const update = (u: FrameWindow["updates"][number]) =>
    `${offset(u.atMs)} commit ${isoTime(u.commit)} joined ` +
    (u.joined === null ? "unreadable" : count(u.joined));
  const system = (s: FrameWindow["system"][number]) =>
    `${offset(s.atMs)} ${word(s.channel, CHANNEL_KINDS)} ${word(s.extension, SYSTEM_EXTENSIONS)} ` +
    word(s.status, SYSTEM_STATUSES);
  const more = (shown: number, all: number) => (all > shown ? ", …" : "");
  const updates = Array.isArray(w.updates) ? w.updates : [];
  const participants = Array.isArray(w.participants) ? w.participants : [];
  const ofType = (type: ParticipantType) => participants.filter((p) => p.type === type).length;
  const noGameId = participants.filter((p) => p.game === "unknown").length;
  // A change of any other type is kept too, so the line shows it rather than leave it uncounted.
  const otherType = participants.length - ofType("INSERT") - ofType("DELETE") - ofType("UPDATE");
  // Dropped events, each list apart: "N of the events for the game or with no game id not kept" (its
  // UPDATEs and the participant changes that are or may be for it), "N channel events not kept",
  // each with " since the tab opened" when the tab can no longer tell which came in this window.
  const dropped = (
    value: unknown,
    what: "of the events for the game or with no game id" | "channel events",
  ) => {
    const n = wholeNumber(asRecord(value)?.count) ?? 0;
    const since = asRecord(value)?.sinceOpened === true ? " since the tab opened" : "";
    return n > 0 ? [`${count(n)} ${what} not kept${since}`] : [];
  };
  return [
    `hosted_games UPDATE for the game ${count(updates.length)}` +
      (updates.length
        ? ` [${updates.slice(0, LISTED).map(update).join(", ")}${more(LISTED, updates.length)}]`
        : ""),
    `own participants channel changes for the game or with no game id INSERT ` +
      `${count(ofType("INSERT"))}, DELETE ${count(ofType("DELETE"))}, UPDATE ` +
      `${count(ofType("UPDATE"))}` +
      (otherType ? `, other ${count(otherType)}` : "") +
      (noGameId ? `, ${count(noGameId)} with no game id` : "") +
      (participants.length ? ` (first at ${offset(participants[0]!.atMs)})` : ""),
    `phx_close ${count(w.closes.all)} (hosted_games ${count(w.closes.hosted)})`,
    `phx_error ${count(w.errors.all)} (hosted_games ${count(w.errors.hosted)})`,
    `error replies ${count(w.replyErrors.all)} (hosted_games ${count(w.replyErrors.hosted)})`,
    `system frames ${count(w.systemCount)}` +
      (w.system.length
        ? ` [${w.system.map(system).join(", ")}${more(w.system.length, w.systemCount)}]`
        : ""),
    ...dropped(w.notKept, "of the events for the game or with no game id"),
    ...dropped(w.controlNotKept, "channel events"),
  ].join("; ");
}

/**
 * One of a tab's WATCHED_CHANNELS until the wait ended, on one line: its system frames by extension
 * and status, its join replies by status, its closes, errors and error replies, the last system
 * frame and the last join reply (times after the step started; negative is before it), and whether
 * its subscription was confirmed after its last error or close.
 */
function formatChannel(channel: WatchedChannel, health: ChannelHealth | undefined): string {
  const events = Array.isArray(health?.events) ? health.events : [];
  const tally = (items: string[]) => {
    const counts = new Map<string, number>();
    for (const item of items) counts.set(item, (counts.get(item) ?? 0) + 1);
    return counts.size ? [...counts].map(([k, n]) => `${k} ${count(n)}`).join(", ") : "none";
  };
  const systems = events.filter((e) => e.what === "system");
  const joins = events.filter((e) => e.what === "join reply");
  const n = (what: ChannelEvent["what"]) => count(events.filter((e) => e.what === what).length);
  const lastSystem = systems[systems.length - 1];
  const lastJoin = joins[joins.length - 1];
  const facts = channelFacts({ events, dropped: 0 }, -Infinity, Infinity);
  const confirmed =
    facts.troubleAtMs === null
      ? "no error or close"
      : facts.unconfirmed
        ? "subscription not confirmed after its last error or close"
        : "subscription confirmed again after its last error or close";
  return (
    `${word(channel, WATCHED_CHANNELS)} channel until the wait ended (times after the step ` +
    `started): system frames ` +
    tally(
      systems.map(
        (e) => `${word(e.extension, SYSTEM_EXTENSIONS)} ${word(e.status, SYSTEM_STATUSES)}`,
      ),
    ) +
    `; join replies ${tally(joins.map((e) => word(e.status, JOIN_REPLY_STATUSES)))}` +
    `; phx_close ${n("phx_close")}, phx_error ${n("phx_error")}, error replies ${n("error reply")}` +
    `; last system frame ${
      lastSystem
        ? `${signedOffset(lastSystem.atMs)} ${word(lastSystem.extension, SYSTEM_EXTENSIONS)} ` +
          word(lastSystem.status, SYSTEM_STATUSES)
        : "none"
    }; last join reply ${
      lastJoin
        ? `${signedOffset(lastJoin.atMs)} ${word(lastJoin.status, JOIN_REPLY_STATUSES)}`
        : "none"
    }; ${confirmed}` +
    ((health?.dropped ?? 0) > 0 ? `; +${count(health?.dropped)} earlier events not kept` : "")
  );
}

function formatFrames(report: StepReport): string[] {
  if (report.frames === "unreadable") return ["frames: unreadable"];
  if (report.frames.length === 0) return ["frames: no tab followed"];
  const lines: string[] = [];
  for (const f of report.frames) {
    const label = Object.prototype.hasOwnProperty.call(TAB_LABELS, f.tab)
      ? TAB_LABELS[f.tab]
      : "a tab";
    lines.push(
      `${label} frames during the step (times after the step started): ${formatWindow(f.during)}`,
    );
    lines.push(`  after the wait ended: ${formatWindow(f.after)}`);
    const t = f.totals;
    const last = t.lastUpdate
      ? ` (last commit ${isoTime(t.lastUpdate.commit)}, joined ` +
        `${t.lastUpdate.joined === null ? "unreadable" : count(t.lastUpdate.joined)})`
      : "";
    const sockets =
      f.socketsOpen === null
        ? ""
        : `; sockets open now: ${
            f.socketsOpen.length
              ? [
                  ...new Set(
                    f.socketsOpen.map((s) =>
                      word(s, SOCKET_LABELS) === "other" ? "other socket" : s,
                    ),
                  ),
                ].join(", ")
              : "none"
          }`;
    lines.push(
      `  since the tab opened: ${count(t.frames)} frames (${count(t.binary)} binary, ` +
        `${count(t.unparsed)} unparsed), hosted_games UPDATE for the game ${count(t.updates)}` +
        `${last}, other hosted_games changes ${count(t.otherHosted)}, own participants channel ` +
        `changes for other games ${count(t.otherGameParticipants)}, participant changes on other ` +
        `channels ${count(t.otherParticipants)}, phx_close ${count(t.closes)}, phx_error ` +
        `${count(t.errors)}, system ${count(t.system)}${sockets}`,
    );
    for (const channel of WATCHED_CHANNELS)
      lines.push(`  ${formatChannel(channel, f.channels?.[channel])}`);
  }
  return lines;
}

function formatObservers(report: StepReport): string {
  if (report.observers.length === 0) return "observers at failure: none in this spec";
  const shown = report.observers.map((o) => {
    const meta = observerMeta(o.key);
    if (!meta) return "unreadable";
    const expect =
      o.expected === null
        ? ""
        : ` (expected ${observerValueText(o.expected)}` +
          (o.before === null ? "" : `, before ${observerValueText(o.before)}`) +
          `, ${observerState(o)})`;
    return `${meta.label} ${observerValueText(o.value)}${expect}`;
  });
  return `observers at failure: ${shown.join("; ")}`;
}

function formatProbe(report: StepReport): string {
  if (report.probe === "skipped") return "latency probe: skipped (too little test time left)";
  if (report.probe === "unreadable") return "latency probe: unreadable";
  return (
    `latency probe: game row read ${formatProbeRead(report.probe.game)}; ` +
    `auth health ${formatProbeRead(report.probe.auth)}`
  );
}

/**
 * The last guard over every printed line: cleanText (./surface-load-core.ts) replaces anything
 * shaped like a token, a UUID, an e-mail address, a URL or the backend host. cleanText trims a line,
 * so a sub-line's own indent is put back in front of it; every line but the first is indented.
 */
export function guardLines(lines: string[]): string {
  return lines
    .map((line, i) => (i === 0 ? "" : `  ${/^ */.exec(line)![0]}`) + cleanText(line, 4_000))
    .join("\n");
}

/**
 * A failed step's diagnostics, as the lines printed after the failure. Every value goes through the
 * formatters above (counts, statuses, codes, ms, ISO times, fixed words), and every line through
 * guardLines as a last guard.
 */
export function formatStepReport(report: StepReport): string {
  const c = classify(report);
  const spec = word(report.spec, SPEC_NAMES);
  const step = word(report.step, STEP_NAMES);
  const phase = phaseOf(report.phase);
  const waiting = observerMeta(report.subject)?.label ?? "A";
  const what =
    report.flipMs === null
      ? "before B's flip was seen (in B's join or leave)"
      : phase === "offline"
        ? `in ${PHASES.offline.text}`
        : `while waiting on ${waiting}` + (phase === "resync" ? ` (${PHASES.resync.text})` : "");
  const lines = [
    `[realtime diagnostics] ${spec === "other" ? "(spec)" : spec}: the ` +
      `${step === "other" ? "(step)" : step} step failed ${what}. A is the observing device or ` +
      `tab, B the one that joins or leaves; collected in the background, printed only on failure.`,
    `verdict: ${withChannel(VERDICTS[c.verdict], report.subject)}`,
    `observers: ${c.observers}`,
    `evidence fits: ${CO_LEADS[c.fits]}`,
    `signals: ${
      c.signals.length
        ? c.signals.map((s) => withChannel(SIGNALS[s], report.subject)).join("; ")
        : "none"
    }`,
    `timeline (ms after the step started): B's flip ` +
      `${report.flipMs === null ? "not seen" : `at ${offset(report.flipMs)}`}; ` +
      (phase !== null && report.phaseMs !== null
        ? `${phase} phase from ${offset(report.phaseMs)}; `
        : "") +
      `the wait ended at ${offset(report.failedMs)}`,
    formatWrites(report),
    ...formatDb(report),
    ...formatFrames(report),
    formatObservers(report),
    formatProbe(report),
    `diagnostics took ${ms(report.collectedMs)} of a ${ms(report.budgetMs)} bound` +
      (report.cutShort ? " (cut short)" : ""),
  ];
  return guardLines(lines);
}

/** What is printed when the diagnostics themselves could not be put together. */
export const UNREADABLE_REPORT = "[realtime diagnostics] unreadable";
