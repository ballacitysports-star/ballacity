/**
 * First loads of the surfaces an observing device keeps open in the cross-device realtime specs
 * (join-cross-device-roster, join-realtime-cross-views, join-cross-device-discover-spots): open a
 * surface, wait until it shows the game, reload at most once and only when the page was still
 * booting or still waiting on requests, and say in the failure what the page showed.
 *
 * Why. Each surface is a cold boot of the unbundled `vite dev` app: about 550 module requests with
 * the HTTP cache off (every page that answers its session checks with page.route turns it off), on
 * the six connections the context's tabs share with the dev server, on a runner that also hosts that
 * server and the browser. In a slow window one boot can take several times its usual 2 s, and a fixed
 * 15 or 20 s wait per surface then failed with nothing but "never rendered". The realtime checks
 * after the join were never what failed, and they stay as they are: no surface is reloaded or
 * navigated after the join.
 *
 * What a failure says. The path only (never a query or fragment), whether the app had booted and
 * when, the loading and empty states it showed, its status labels and headings (each only from a
 * fixed list of the surfaces' own texts, counts keeping their digits; any other text is only
 * counted), a few facts about the surface (flags, counts and words from a fixed list), for the
 * game page of ./realtime-join.ts its CTA labels and dialog titles (fixed lists too), and the
 * requests still open, by a label (`module /src/routes/_tabs.feed.tsx`,
 * `server fn getMyAgeStatus`, `rest guardian_links`) and age. No query, fragment, header, body or
 * backend host. A token-shaped run of 16 or more characters is replaced, at the rates readsLikeName
 * gives; a shorter one is not checked, so outside the link-token routes (TOKEN_ROUTES) it prints as
 * it is.
 *
 * No Playwright import, so src/lib/e2e-surface-load.test.ts can test it in Node. The Playwright side
 * is ./surface-load.ts.
 */
import { devServerFnTarget } from "./server-fn-warmup";

/** One try at a surface: the navigation and the wait for it to show the game. */
export const SURFACE_ATTEMPT_MS = 30_000;

/** A reload is tried only with at least this much of the shared budget left. */
export const SURFACE_MIN_RELOAD_MS = 15_000;

/** What all of a spec's first loads share (four surfaces: one reload for each of two of them). */
export const SURFACES_BUDGET_MS = 150_000;

/** How often a surface is checked while it loads. */
export const SURFACE_POLL_MS = 250;

/** A request open longer than this means the page is waiting on it, not idle. */
export const STALLED_REQUEST_MS = 2_000;

/**
 * Everything in a cross-device spec but the observer's first loads, so that a check after the leave
 * that fails at its full timeout ends with its own message rather than the test's timeout. What it
 * counts, from the specs' and ./realtime-join.ts's timeouts: about 10 s of setup; 75 s for
 * ensureNotJoined (a 30 s CTA wait, a 35 s leave, a 10 s roster poll); up to 20 s of baseline
 * checks around the first loads (join-realtime-cross-views: a 15 s CTA check and a 5 s badge
 * check); 10 s past the shared first-load deadline (a 5 s ready check, then a 5 s description or
 * boot read); 35 s for the join (15 + 5 + 5 + 10 s); about 5 s in all for the checks between the
 * join and the leave, which pass promptly, not at their timeouts; 35 s for the leave
 * (10 + 5 + 5 + 5 + 10 s); one check after the leave that fails at its full timeout (at most 20 s,
 * the longest any spec uses), any check before it passing at once (join-realtime-cross-views' first
 * revert check, when its second one fails); 5 s to describe the surfaces and 5 s for the finally's
 * cleanup request. That is 220 s; 10 s more is slack. Waits with no timeout of their own are not
 * counted: page.goto, clicks and ensureNotJoined's first roster read (playwright.config.ts sets no
 * actionTimeout or navigationTimeout).
 */
export const CROSS_DEVICE_FIXED_STEPS_MS = 230_000;

/** The shared first-load budget for `surfaces` surfaces: two full tries each, at most SURFACES_BUDGET_MS. */
export function surfacesBudgetMs(surfaces: number): number {
  return Math.min(SURFACES_BUDGET_MS, surfaces * 2 * SURFACE_ATTEMPT_MS);
}

/** The test timeout of a cross-device spec whose observer opens `surfaces` surfaces. */
export function crossDeviceTestTimeoutMs(surfaces: number): number {
  return CROSS_DEVICE_FIXED_STEPS_MS + surfacesBudgetMs(surfaces);
}

/** join-cross-device-roster's timeout (380 s): its four surfaces. A normal pass still takes about 14 s. */
export const ROSTER_TEST_TIMEOUT_MS = crossDeviceTestTimeoutMs(4);

export const seconds = (ms: number) => `${(Math.max(0, ms) / 1000).toFixed(1)} s`;

/** What stands in for anything that may not be printed. */
export const REDACTED = "(…)";

const SEGMENT = /^[A-Za-z0-9_.$-]{1,64}$/;
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const SECRET_WORD = /apikey|api_key|access_token|refresh_token|secret|password|bearer|jwt/i;

/** A run of letters, digits, `-` and `_` long enough to be a base64url or hex token. */
const TOKEN_RUN = /[A-Za-z0-9_-]{16,}/g;

/** One word of a name: `games`, `Status`, `getMyAgeStatus`, `v2`, `e2e`. */
const NAME_WORD = /^(?:[A-Za-z][a-z]+(?:[A-Z][a-z]+)*\d{0,2}|[a-z]+\d[a-z]+|[a-z]\d{1,2})$/;

/** 20 or more letters in a row: in a name, only words joined by camelCase humps (`getMyAgeStatus`). */
const LONG_LETTERS = /[A-Za-z]{20,}/g;

/** Where a run of letters splits into camelCase words: between a lowercase letter and a capital. */
const HUMP = /(?<=[a-z])(?=[A-Z])/;

/**
 * Whether a run of 16 or more letters, digits, `-` and `_` reads like a name
 * (`game_participants`, `getOnboardingStatus`, `use-feed-prefs-sync`) rather than a token: words
 * joined by `-`, `_` or camelCase, at most two digits, at most one capital in four characters, and
 * no 20 letters in a row without a camelCase hump (a lowercase letter, then a capital): each word
 * between the humps is under 20 letters, so `getMyOrganizationMembership` reads like a name and a
 * 20-letter lowercase run with a capitalized word before or after it does not.
 *
 * Not every token is caught. In two runs of 1,000,000 random tokens of each size, these read like
 * a name and print: as base64url, 895 and 890 of 12 bytes (16 characters, about 1 in 1,100),
 * 68 and 71 of 16 bytes, 46 and 36 of 18 bytes, and 1 and 1 of 24 bytes (the size of the app's
 * family invites), with 9 more in 5,000,000 (about 1 in 640,000 in all); none of 32 bytes did in
 * those samples. As hex, 4 and 4 of 8 bytes printed, and none of 16 or 32 bytes in those samples.
 * As lowercase letters only, every run of 16 to 19 reads like a name, and none of 20 or more does
 * (the 20-letter rule). A run under 16 characters is not checked at all.
 *
 * A host name is not checked this way: URL parsing lowercases it, so the capitals check has
 * nothing to work with. A third-party host prints only as its last two labels, each of at most
 * 15 characters (describeRequest), so a token as a subdomain, or of 16 characters or more as
 * either of the last two labels, is never printed. A shorter label is not checked, as above.
 */
export function readsLikeName(run: string): boolean {
  return (
    run.split(/[-_]/).every((word) => NAME_WORD.test(word)) &&
    (run.match(/\d/g) ?? []).length <= 2 &&
    (run.match(/[A-Z]/g) ?? []).length * 4 <= run.length &&
    [...run.matchAll(LONG_LETTERS)].every(([letters]) =>
      letters.split(HUMP).every((word) => word.length < 20),
    )
  );
}

/** Does `text` hold a run of 16 or more letters, digits, `-` and `_` that does not read like a name? */
function hasTokenRun(text: string): boolean {
  return [...text.matchAll(TOKEN_RUN)].some(([run]) => !readsLikeName(run));
}

/** A Supabase project's host, with whatever is attached to it. */
const SUPABASE_HOST = /\S*\.supabase\.(?:co|in)\b\S*/gi;

/** The backend the run targets, as the specs configure it (surface-load.ts reads the same). */
export function configuredBackend(): string | null {
  const env = typeof process === "undefined" ? undefined : process.env;
  return env?.VITE_SUPABASE_URL || env?.SUPABASE_URL || null;
}

/** A URL's host name without its port, lowercase and without a trailing dot, or null. */
function hostnameOf(origin: string | null | undefined): string | null {
  if (!origin) return null;
  try {
    return new URL(origin).hostname.toLowerCase().replace(/\.$/, "") || null;
  } catch {
    return null;
  }
}

/** The configured backend's host name, lowercase and without a trailing dot, or null. */
function backendHostname(): string | null {
  return hostnameOf(configuredBackend());
}

/** `text` with the configured backend's host, and whatever is attached to it, replaced. */
function withoutBackendHost(text: string): string {
  const backend = backendHostname();
  if (backend === null) return text;
  const escaped = backend.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return text.replace(new RegExp(`\\S*${escaped}\\S*`, "gi"), REDACTED);
}

/** Does `text` name a backend host: any Supabase project's, or the configured backend's? */
function namesBackendHost(text: string): boolean {
  const backend = backendHostname();
  return (
    /\.supabase\.(?:co|in)\b/i.test(text) ||
    (backend !== null && text.toLowerCase().includes(backend))
  );
}

/**
 * One path segment, or REDACTED. Letters, digits and `_ . $ -` only (`$` for the router's file
 * names, `games.$gameId.index.tsx`; never `%`), at most 64 characters, and nothing shaped like a
 * token or a backend host: no `eyJ` (a JWT), no UUID, no word like "apikey", no Supabase or
 * configured backend host, and no run of 16 or more letters, digits, `-` and `_` that does not read
 * like a name (readsLikeName), so a base64url or hex token of 16 or more characters is caught, at
 * the rates readsLikeName gives, whether or not a `-` or `_` breaks it up.
 */
export function safeSegment(segment: string | undefined): string {
  if (
    segment === undefined ||
    !SEGMENT.test(segment) ||
    segment.includes("eyJ") ||
    UUID.test(segment) ||
    SECRET_WORD.test(segment) ||
    namesBackendHost(segment) ||
    hasTokenRun(segment)
  )
    return REDACTED;
  return segment;
}

/**
 * The app's routes whose last segment is a link's secret token (src/routes/family.join.$token.tsx,
 * family-share.$token.tsx, handover.$token.tsx, parent.consent.$token.tsx). That segment is never
 * printed, whatever its shape. src/lib/e2e-surface-load.test.ts fails when a `$token` route is
 * added to src/routes without being added here.
 */
export const TOKEN_ROUTES: readonly string[] = [
  "family/join",
  "family-share",
  "handover",
  "parent/consent",
];

/** Is `segs[i]` the token of one of TOKEN_ROUTES (the segment right after the route's words)? */
function isTokenParam(segs: readonly string[], i: number): boolean {
  return TOKEN_ROUTES.some((route) => {
    const words = route.split("/");
    return i >= words.length && words.every((w, j) => segs[i - words.length + j] === w);
  });
}

/**
 * A URL's or path's path, each segment through safeSegment and a TOKEN_ROUTES token as REDACTED,
 * never its query or fragment.
 */
export function safePath(urlOrPath: string): string {
  let pathname: string;
  try {
    pathname = new URL(urlOrPath, "http://path.invalid").pathname;
  } catch {
    return REDACTED;
  }
  const segs = pathname.split("/").filter(Boolean);
  const safe = segs.map((seg, i) => (isTokenParam(segs, i) ? REDACTED : safeSegment(seg)));
  const shown = safe.length > 6 ? ["…", ...safe.slice(-5)] : safe;
  return `/${shown.join("/")}`;
}

function hostOf(origin: string | null | undefined): string | null {
  if (!origin) return null;
  try {
    return new URL(origin).host.toLowerCase();
  } catch {
    return null;
  }
}

/** The longest host label a third-party label keeps: no run of 16 or more is printed in a host. */
const HOST_LABEL_MAX = 15;

/**
 * A third-party host name as its last two labels (`fonts.gstatic.com` prints `gstatic.com`), or
 * REDACTED. URL parsing lowercases a host name, so readsLikeName's check on capitals cannot tell a
 * token from a name there. Instead no label before the last two is printed, so a token as a
 * subdomain never is, and each of the two must pass safeSegment and have at most HOST_LABEL_MAX
 * characters. The last must start with a letter, so an IP address is not printed. A name that
 * names a backend host (namesBackendHost), or whose last two labels are the configured backend's
 * host or a domain above it, is not printed either.
 */
function thirdPartyHost(hostname: string): string {
  if (!/^[a-z0-9.-]{1,253}$/.test(hostname) || namesBackendHost(hostname)) return REDACTED;
  const labels = hostname.split(".").slice(-2);
  if (
    !/^[a-z]/.test(labels[labels.length - 1]!) ||
    !labels.every((label) => label.length <= HOST_LABEL_MAX && safeSegment(label) === label)
  )
    return REDACTED;
  const shown = labels.join(".");
  const backend = backendHostname();
  if (backend !== null && (backend === shown || backend.endsWith(`.${shown}`))) return REDACTED;
  return shown;
}

/** Where the E2E app runs and which backend it talks to (whose host is never printed). */
export type Origins = { app: string; backend?: string | null };

export type RequestInfo = {
  label: string;
  /** Requests to the dev server share the context's six connections with every other tab. */
  where: "dev-server" | "backend" | "third-party";
  /** A module the dev server serves for the app's boot: these are counted, not listed. */
  module: boolean;
};

const STORAGE_VERBS = new Set([
  "sign",
  "public",
  "authenticated",
  "info",
  "upload",
  "list",
  "move",
  "copy",
  "render",
  "image",
]);

function devServerInfo(segs: string[], resourceType: string): RequestInfo {
  const dev = (label: string, module = false): RequestInfo => ({
    label,
    where: "dev-server",
    module,
  });
  if (resourceType === "websocket") return dev("dev server socket");
  if (segs[0] === "_serverFn") {
    let id = segs[1] ?? "";
    try {
      id = decodeURIComponent(id);
    } catch {
      id = "";
    }
    const target = devServerFnTarget(id);
    if (!target) return dev("server fn (unknown)");
    return dev(`server fn ${safeSegment(target.export.replace(/_createServerFn_handler$/, ""))}`);
  }
  if (resourceType === "document") return dev(`document ${safePath(`/${segs.join("/")}`)}`);
  if (segs[0] === "node_modules" && segs[1] === ".vite" && segs[2] === "deps")
    return dev(`dep ${safeSegment(segs[segs.length - 1])}`, true);
  if (segs[0] === "@fs") return dev(`fs ${safeSegment(segs[segs.length - 1])}`, true);
  if (segs[0]?.startsWith("@")) {
    const name = segs[0].slice(1);
    return dev(`vite ${safeSegment(name === "vite" && segs[1] ? segs[1] : name)}`, true);
  }
  if (segs[0] === "src" || segs[0] === "node_modules" || resourceType === "script")
    return dev(`module ${safePath(`/${segs.join("/")}`)}`, true);
  return dev(`${safeSegment(resourceType)} ${safePath(`/${segs.join("/")}`)}`);
}

function backendInfo(segs: string[], resourceType: string): RequestInfo {
  const backend = (label: string): RequestInfo => ({ label, where: "backend", module: false });
  const [service, version, ...rest] = segs;
  if (service === "realtime") return backend("realtime socket");
  if (version !== "v1") return backend("backend (…)");
  if (service === "rest") {
    return rest[0] === "rpc"
      ? backend(`rpc ${safeSegment(rest[1])}`)
      : backend(`rest ${safeSegment(rest[0])}`);
  }
  if (service === "auth") return backend(`auth ${safeSegment(rest[0])}`);
  if (service === "functions") return backend(`function ${safeSegment(rest[0])}`);
  if (service === "storage") {
    if (rest[0] !== "object" && rest[0] !== "bucket") return backend("storage");
    let i = 1;
    while (i < rest.length && STORAGE_VERBS.has(rest[i]!)) i += 1;
    return backend(rest[i] === undefined ? "storage" : `storage ${safeSegment(rest[i])}`);
  }
  return backend(resourceType === "websocket" ? "realtime socket" : "backend (…)");
}

/**
 * What a request is, for a failure message: a label, where it went, and whether it is one of the
 * boot's modules. Labels never carry a query, fragment, header, body or the backend's host:
 *
 * - the dev server: `module /src/x.tsx`, `dep react-dom_client.js`, `document /feed`,
 *   `server fn getMyAgeStatus` (decoded from the dev id), `dev server socket`;
 * - the backend: `rest <table>`, `rpc <fn>`, `auth user|token`, `storage <bucket>`,
 *   `function <name>`, `realtime socket`;
 * - anything else: its host name's last two labels (`onesignal.com` for `cdn.onesignal.com`),
 *   each of at most 15 characters (thirdPartyHost).
 *
 * The dev server is matched by host and port. The backend is matched by host name alone, whatever
 * the port or case, so a request to its host on another port is still a backend request.
 */
export function describeRequest(url: string, resourceType: string, origins: Origins): RequestInfo {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return { label: REDACTED, where: "third-party", module: false };
  }
  const protocol = u.protocol.replace(/:$/, "");
  if (protocol === "data" || protocol === "blob" || protocol === "about")
    return { label: protocol, where: "third-party", module: false };
  const host = u.host.toLowerCase();
  const hostname = u.hostname.toLowerCase().replace(/\.$/, "");
  const segs = u.pathname.split("/").filter(Boolean);
  if (host === hostOf(origins.app)) return devServerInfo(segs, resourceType);
  if (hostname === hostnameOf(origins.backend) || /\.supabase\.(co|in)$/i.test(hostname))
    return backendInfo(segs, resourceType);
  return { label: thirdPartyHost(hostname), where: "third-party", module: false };
}

/** The label alone (describeRequest). */
export function requestLabel(url: string, resourceType: string, origins: Origins): string {
  return describeRequest(url, resourceType, origins).label;
}

/** A request still open: its label and how long it has been open. */
export type OpenRequest = RequestInfo & { ageMs: number };

type LedgerEntry = RequestInfo & {
  startedAt: number;
  attempt: number;
  endedAt?: number;
  outcome?: string;
};

/**
 * The requests one page made, by label and timing, keyed by the object the page's events hand over
 * (Playwright passes the same Request to each event of one request). `mark(2)` starts the second
 * try: from then on only the requests sent since are listed. Answers keep only a status of 400 or
 * more; failures only their `net::ERR_*` code.
 */
export class RequestLedger {
  private readonly entries = new Map<unknown, LedgerEntry>();
  private readonly sockets = new Map<unknown, string>();
  private attempt = 1;

  constructor(private readonly now: () => number = () => Date.now()) {}

  /** Requests from now on belong to try `attempt`. */
  mark(attempt: number): void {
    this.attempt = attempt;
  }

  start(key: unknown, info: RequestInfo): void {
    this.entries.set(key, { ...info, startedAt: this.now(), attempt: this.attempt });
  }

  finish(key: unknown, status?: number): void {
    const e = this.entries.get(key);
    if (!e || e.endedAt !== undefined) return;
    e.endedAt = this.now();
    if (typeof status === "number" && status >= 400) e.outcome = `HTTP ${status}`;
  }

  fail(key: unknown, errorText: string): void {
    const e = this.entries.get(key);
    if (!e || e.endedAt !== undefined) return;
    e.endedAt = this.now();
    e.outcome = /net::ERR_[A-Z0-9_]+/.exec(errorText)?.[0] ?? "failed";
  }

  socketOpened(key: unknown, label: string): void {
    this.sockets.set(key, label);
  }

  socketClosed(key: unknown): void {
    this.sockets.delete(key);
  }

  /** This try's requests still open, the oldest first. */
  unfinished(at: number = this.now()): OpenRequest[] {
    return [...this.entries.values()]
      .filter((e) => e.attempt === this.attempt && e.endedAt === undefined)
      .map((e) => ({ label: e.label, where: e.where, module: e.module, ageMs: at - e.startedAt }))
      .sort((a, b) => b.ageMs - a.ageMs);
  }

  /** This try's requests that failed or were answered with 400 or more. */
  failures(): { label: string; outcome: string }[] {
    return [...this.entries.values()]
      .filter((e) => e.attempt === this.attempt && e.outcome !== undefined)
      .map((e) => ({ label: e.label, outcome: e.outcome! }));
  }

  /** The page's websockets that are open now. */
  openSockets(): string[] {
    return [...new Set(this.sockets.values())];
  }

  /**
   * One line: the named requests still open with their ages (at most `limit`, then "+N more"), the
   * boot's modules still open as a count and the oldest, what failed, and which sockets are open.
   */
  summary(at: number = this.now(), limit = 6): string {
    const open = this.unfinished(at);
    const named = open.filter((o) => !o.module);
    const modules = open.filter((o) => o.module);
    const parts: string[] = [];
    if (named.length === 0) parts.push("unfinished: none");
    else {
      const shown = named.slice(0, limit).map((o) => `${o.label} ${seconds(o.ageMs)}`);
      if (named.length > limit) shown.push(`+${named.length - limit} more`);
      parts.push(`unfinished: ${shown.join(", ")}`);
    }
    if (modules.length > 0) {
      const oldest = modules[0]!;
      parts.push(
        `${modules.length} ${modules.length === 1 ? "module" : "modules"} unfinished, oldest ` +
          `${oldest.label.replace(/^module /, "")} ${seconds(oldest.ageMs)}`,
      );
    }
    const failed = this.failures();
    if (failed.length > 0) {
      const shown = failed.slice(0, limit).map((f) => `${f.label} ${f.outcome}`);
      if (failed.length > limit) shown.push(`+${failed.length - limit} more`);
      parts.push(`failed: ${shown.join(", ")}`);
    }
    const sockets = this.openSockets();
    parts.push(`sockets open: ${sockets.length ? sockets.join(", ") : "none"}`);
    return parts.join("; ");
  }
}

/**
 * The app's loading, empty and gate states a failure may name, as [what the page shows, what is
 * printed]. Anything else the page shows is not printed. A search's empty state carries the search
 * ("No games match \"Friday…\""), so only that it was one is printed.
 */
export const LOADER_TEXTS: ReadonlyArray<readonly [RegExp, string]> = [
  [/^Loading…$/, "Loading…"],
  [/^Loading your account…$/, "Loading your account…"],
  [/^Setting up your account…$/, "Setting up your account…"],
  [/^Signing you in…$/, "Signing you in…"],
  [/^This is taking longer than expected\./, "taking longer than expected"],
  [/^Loading game…$/, "Loading game…"],
  [/^Couldn't load this game yet\./, "Couldn't load this game yet"],
  [/^Game not found$/, "Game not found"],
  [/^Something went wrong$/, "Something went wrong"],
  [/^Couldn't load games$/, "Couldn't load games"],
  [/^You're offline$/, "You're offline"],
  [/^No games match your filters$/, "No games match your filters"],
  [/^You haven't joined a game yet$/, "You haven't joined a game yet"],
  [/^You aren't hosting a game yet$/, "You aren't hosting a game yet"],
  [/^Couldn't load the games you joined$/, "Couldn't load the games you joined"],
  [/^No games match "/, "No games match the search"],
  [/^No games (?:today|tomorrow|this weekend)/, "No games on the chosen day"],
  [/^No games listed yet$/, "No games listed yet"],
  [/^Your date of birth$/, "age gate"],
  [/^Where do you want to start\?$/, "account type gate"],
  [/^We'll be right back$/, "maintenance screen"],
  [/^signed-out preview$/, "signed-out preview"],
];

/** One pattern for the page to pick candidate texts with; each is printed only through LOADER_TEXTS. */
export const LOADER_SOURCE = LOADER_TEXTS.map(([re]) => `(?:${re.source})`).join("|");

/** A fixed text of the app and what is printed for it; `$1`, `$2` stand for the text's counts. */
export type FixedText = readonly [RegExp, string];

/**
 * The h1 and h2 headings of the four surfaces (the feed, its map view, the game page and the
 * profile) and of the screens drawn in their place, as [what the page shows, what is printed]. A
 * count keeps its digits ("Roster (3/10)"); a search is not printed ("2 results for the search").
 * Any other heading, such as a game's title or a person's name, is only counted.
 */
export const HEADING_TEXTS: readonly FixedText[] = [
  // The feed and its map view (src/routes/_tabs.feed.tsx and the sections it draws).
  [/^Pickup games$/, "Pickup games"],
  [/^Finished games$/, "Finished games"],
  [/^Games near you$/, "Games near you"],
  [/^Upcoming games$/, "Upcoming games"],
  [/^Games you host$/, "Games you host"],
  [/^Games you joined$/, "Games you joined"],
  [/^More games$/, "More games"],
  [/^1 result for "/, "1 result for the search"],
  [/^(\d+) results for "/, "$1 results for the search"],
  [/^Needs you now$/, "Needs you now"],
  [/^Your kids' next games$/, "Your kids' next games"],
  [/^Coming up$/, "Coming up"],
  [/^Tryouts & clinics$/, "Tryouts & clinics"],
  [/^Posts$/, "Posts"],
  // The game page (src/routes/games.$gameId.index.tsx and src/components/game-detail).
  [/^Game not found$/, "Game not found"],
  [/^Roster \((\d+)\/(\d+)\)/, "Roster ($1/$2)"],
  [/^Roster · (\d+) \/ (\d+)$/, "Roster · $1 / $2"],
  [/^Pickup requests · (\d+) pending$/, "Pickup requests · $1 pending"],
  [/^Awaiting payment · (\d+)$/, "Awaiting payment · $1"],
  [/^About the game$/, "About the game"],
  [/^Discussion$/, "Discussion"],
  [/^Positions needed$/, "Positions needed"],
  [/^Payment settings$/, "Payment settings"],
  [/^Invite players$/, "Invite players"],
  [/^This game is for BallaCity members$/, "This game is for BallaCity members"],
  // The profile (src/routes/_tabs.profile.tsx and the sections it draws).
  [/^Sign in to view your profile$/, "Sign in to view your profile"],
  [/^Pending approvals$/, "Pending approvals"],
  [/^Hosting$/, "Hosting"],
  [/^Upcoming$/, "Upcoming"],
  [/^Hosted$/, "Hosted"],
  [/^Joined$/, "Joined"],
  [/^Sports$/, "Sports"],
  [/^Highlight reels$/, "Highlight reels"],
  [/^My waitlist$/, "My waitlist"],
  [/^Family$/, "Family"],
  [/^Tryouts, camps & sessions$/, "Tryouts, camps & sessions"],
  [/^Reviews$/, "Reviews"],
  [/^Skill rating$/, "Skill rating"],
  // What is drawn in a surface's place (src/routes/__root.tsx, the error screens and the gates).
  [/^404$/, "404"],
  [/^Page not found$/, "Page not found"],
  [/^Something went wrong$/, "Something went wrong"],
  [/^BallaCity was updated$/, "BallaCity was updated"],
  [/^We'll be right back$/, "We'll be right back"],
  [/^Your date of birth$/, "Your date of birth"],
  [/^Where do you want to start\?$/, "Where do you want to start?"],
];

/**
 * The `role="status"` labels of the four surfaces, as HEADING_TEXTS. Any other status, such as a
 * toast's text, is only counted.
 */
export const STATUS_TEXTS: readonly FixedText[] = [
  [/^Loading…$/, "Loading…"],
  [/^Loading avatar$/, "Loading avatar"],
  [/^Taking you back to where you were…/, "Taking you back to where you were…"],
  [/^Couldn't load this game yet\./, "Couldn't load this game yet"],
  // The spots pill (src/components/SpotsPill.tsx): its label, or what it shows.
  [/^1 spot left$/, "1 spot left"],
  [/^(\d+) spots left$/, "$1 spots left"],
  [/^Only 1 spot left — filling fast$/, "Only 1 spot left — filling fast"],
  [/^Only (\d+) spots left — filling fast$/, "Only $1 spots left — filling fast"],
  [/^Game is full — no spots remaining$/, "Game is full — no spots remaining"],
  [/^Full$/, "Full"],
  [/^1 spot$/, "1 spot"],
  [/^(\d+) spots$/, "$1 spots"],
  // The feed's notice when it shows its saved copy (src/routes/_tabs.feed.tsx).
  [
    /^You're offline\. Showing the games saved on this device\./,
    "You're offline. Showing the games saved on this device.",
  ],
  [
    /^Couldn't refresh games\. Showing what's saved\./,
    "Couldn't refresh games. Showing what's saved.",
  ],
  // The game page's banners, by their first words (src/routes/games.$gameId.index.tsx).
  [/^Cancelled(?![a-z])/, "Cancelled"],
  [/^Ended(?![a-z])/, "Ended"],
  [/^Invite expired/, "Invite expired"],
  [/^You're invited to this game/, "You're invited to this game"],
  [/^Your status/, "Your status"],
];

/** A sticky CTA label followed by the spots left, as the CTA draws them ("Join Game · 5spots left"). */
function withSpotsLeft(label: string): FixedText[] {
  return [
    [new RegExp(`^${label} · 1 ?spot left$`), `${label} · 1 spot left`],
    [new RegExp(`^${label} · (\\d+) ?spots left$`), `${label} · $1 spots left`],
  ];
}

/**
 * The game page's sticky CTA labels (src/routes/games.$gameId.index.tsx), and what the bar says in
 * the button's place to a player who is in (src/lib/game-summary.ts), as HEADING_TEXTS: the spots
 * left keep their digits, the fee is not printed. Any other button or link is only counted.
 */
export const CTA_TEXTS: readonly FixedText[] = [
  ...withSpotsLeft("Join Game"),
  ...withSpotsLeft("Request Spot"),
  ...withSpotsLeft("Ask your parent"),
  ...withSpotsLeft("Ask your parent again"),
  [/^You're in$/, "You're in"],
  [/^Approved$/, "Approved"],
  [/^Approved · Not on the roster$/, "Approved · Not on the roster"],
  [/^Paid$/, "Paid"],
  [/^Paid · Not on the roster$/, "Paid · Not on the roster"],
  [/^Request pending · Tap to cancel$/, "Request pending · Tap to cancel"],
  [/^Payment pending · Tap to withdraw$/, "Payment pending · Tap to withdraw"],
  [/^Payment pending · View status$/, "Payment pending · View status"],
  [/^Payment rejected · Pay again$/, "Payment rejected · Pay again"],
  [/^Pay Host · \$[\d.,]+$/, "Pay Host"],
  [/^Parent approval needed$/, "Parent approval needed"],
  [/^Waiting for your parent$/, "Waiting for your parent"],
  [/^Ask the host to let you back in$/, "Ask the host to let you back in"],
  [/^In progress$/, "In progress"],
  [/^Game ended$/, "Game ended"],
  [/^Cancelled$/, "Cancelled"],
  [/^Signup closed$/, "Signup closed"],
  [/^Join Waitlist$/, "Join Waitlist"],
  [/^Checking…$/, "Checking…"],
];

/**
 * The titles of the game page's dialogs that have a fixed one, as HEADING_TEXTS: joining
 * (src/lib/join-dialog.ts), the risk acknowledgment (src/lib/safety.ts), leaving
 * (src/routes/games.$gameId.index.tsx, src/components/LeaveFlowButton.tsx), the roster by position
 * and sharing. A title that carries a game's or a person's name is only counted.
 */
export const DIALOG_TEXTS: readonly FixedText[] = [
  [/^Join this game\?$/, "Join this game?"],
  [/^Request a spot\?$/, "Request a spot?"],
  [/^Ask your parent\?$/, "Ask your parent?"],
  [/^Before you join$/, "Before you join"],
  [/^Leave this game\?$/, "Leave this game?"],
  [/^Cancel your request\?$/, "Cancel your request?"],
  [/^Withdraw from this game\?$/, "Withdraw from this game?"],
  [/^Roster by position$/, "Roster by position"],
  [/^Share$/, "Share"],
];

/**
 * What `list` prints for `text`, or null when it is none of them. Only the list's own words are
 * printed: `$1`, `$2` take the text's digits, and anything but digits stays out.
 */
export function fixedText(text: string, list: readonly FixedText[]): string | null {
  const flat = text.replace(/\s+/g, " ").trim();
  for (const [re, label] of list) {
    const m = re.exec(flat);
    if (!m) continue;
    return label.replace(/\$(\d)/g, (_, i: string) => {
      const count = m[Number(i)];
      return count !== undefined && /^\d{1,6}$/.test(count) ? count : "N";
    });
  }
  return null;
}

/** What LOADER_TEXTS prints for `text`, or null when it is not one of them. */
export function canonicalLoader(text: string): string | null {
  return fixedText(text, LOADER_TEXTS);
}

/**
 * How much of a heading, status or fact readSurface and feedFacts take off the page: enough that a
 * token is whole when cleanText or a fixed list sees it, which cuts only afterwards.
 */
export const PAGE_TEXT_MAX = 400;

/**
 * Text read off the page, made safe to print: control characters out, one line, URLs, backend
 * hosts (any Supabase project's and the configured backend's), e-mail addresses, JWTs, UUIDs,
 * `key=value` pairs and runs that read like a token (readsLikeName) replaced, then cut to at most
 * `max` characters.
 */
export function cleanText(text: string, max = 60): string {
  const flat = withoutBackendHost(
    text
      // eslint-disable-next-line no-control-regex
      .replace(/[\u0000-\u001f\u007f-\u009f]/g, " ")
      .replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, REDACTED)
      .replace(SUPABASE_HOST, REDACTED),
  )
    .replace(/\S+@\S+/g, REDACTED)
    .replace(/eyJ[\w-]*(?:\.[\w-]*)*/g, REDACTED)
    .replace(new RegExp(UUID.source, "gi"), REDACTED)
    .replace(/\S*=\S*/g, REDACTED)
    .replace(TOKEN_RUN, (run) => (readsLikeName(run) ? run : REDACTED))
    .replace(/\s+/g, " ")
    .trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/**
 * A fact about one surface (feedFacts, profileFacts): a flag, a count, or a word from a fixed list
 * (feedFilterFacts), alone or in a list.
 */
export type FactValue = boolean | number | string | string[] | null;
export type SurfaceFacts = Record<string, FactValue>;

/** What describeSurface reads off a page. Only these fields are printed; anything else is dropped. */
export type SurfaceState = {
  /** The page is closed. */
  closed?: boolean;
  /** The page could not be read (it was navigating, or its target went away). */
  unreadable?: string;
  path?: string;
  booted?: boolean;
  /** When the app set its boot flag, in ms since the navigation started. */
  bootedMs?: number | null;
  sinceNavigationMs?: number;
  /** The `role="status"` elements' labels, printed only through STATUS_TEXTS. */
  statuses?: string[];
  /** Texts that may be one of LOADER_TEXTS. */
  loaders?: string[];
  spinners?: number;
  /** The h1 and h2 texts, printed only through HEADING_TEXTS. */
  headings?: string[];
  facts?: SurfaceFacts;
};

const FACT_KEY = /^[a-z][a-z0-9 ]{0,39}$/i;

/**
 * The feed filters the app saves in `openrun.feedPrefs.v1` (src/lib/user-prefs-store.ts,
 * FeedMineFilter and FeedMoneyFilter) and the sports a player can pick (src/lib/sample-data.ts,
 * Sport). src/lib/e2e-surface-load-redaction.test.ts fails when the app's lists change without
 * these.
 */
export const FEED_MINE_FILTERS: readonly string[] = ["all", "hosting", "joined"];
export const FEED_MONEY_FILTERS: readonly string[] = ["all", "free", "paid"];
export const FEED_SPORTS: readonly string[] = [
  "Baseball",
  "Basketball",
  "Football",
  "Pickleball",
  "Running",
  "Soccer",
  "Softball",
  "Tennis",
  "Volleyball",
];

/** What feedFacts reads of the saved feed filters (a string cut to PAGE_TEXT_MAX in the page). */
export type SavedFeedFilters = {
  preferredSports?: unknown;
  mineFilter?: unknown;
  moneyFilter?: unknown;
  maxDistanceMi?: unknown;
};

/**
 * The saved feed filters as facts, each only from its fixed list. A filter that is not saved is
 * "all" (the app's default) and any other value "other"; the sports are those of FEED_SPORTS, then
 * how many saved entries are none of them ("1 other"), or "any" when none is saved.
 */
export function feedFilterFacts(saved: SavedFeedFilters): SurfaceFacts {
  const filter = (value: unknown, list: readonly string[]) =>
    value === undefined || value === null
      ? "all"
      : typeof value === "string" && list.includes(value)
        ? value
        : "other";
  const picked: unknown[] = Array.isArray(saved.preferredSports) ? saved.preferredSports : [];
  const isSport = (s: unknown): s is string => typeof s === "string" && FEED_SPORTS.includes(s);
  const sports = [...new Set(picked.filter(isSport))];
  const other = picked.filter((s) => !isSport(s)).length;
  if (other > 0) sports.push(`${other} other`);
  return {
    sports: sports.length ? sports : "any",
    "mine filter": filter(saved.mineFilter, FEED_MINE_FILTERS),
    "money filter": filter(saved.moneyFilter, FEED_MONEY_FILTERS),
    "max distance": typeof saved.maxDistanceMi === "number" ? saved.maxDistanceMi : null,
  };
}

/** The words a text fact may print (feedFilterFacts gives no others), and counts ("2 other"). */
const FACT_TEXTS: ReadonlySet<string> = new Set([
  "all",
  "any",
  "other",
  ...FEED_MINE_FILTERS,
  ...FEED_MONEY_FILTERS,
  ...FEED_SPORTS,
]);

function factText(value: unknown): string | null {
  return typeof value === "string" && (FACT_TEXTS.has(value) || /^\d{1,6} other$/.test(value))
    ? value
    : null;
}

/** A fact's value: a flag, a count, or a text from FACT_TEXTS; any other text prints as "other". */
function factValue(value: unknown): string | null {
  if (value === null) return "none";
  if (typeof value === "boolean") return value ? "yes" : "no";
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : null;
  if (typeof value === "string") return factText(value) ?? "other";
  if (Array.isArray(value)) {
    const known = value.map(factText).filter((v): v is string => v !== null);
    const other = value.length - known.length;
    const items = [...known.slice(0, 8), ...(other > 0 ? [`${other} other`] : [])];
    return items.length ? items.join("+") : "none";
  }
  return null;
}

/**
 * `values` through `list` (fixedText), each printed once and at most `limit` of them ("+N more");
 * a text that is none of them is never printed, only counted ("+N other").
 */
function fixedTexts(values: unknown, list: readonly FixedText[], limit: number): string[] {
  if (!Array.isArray(values)) return [];
  const shown: string[] = [];
  const other = new Set<string>();
  for (const v of values) {
    if (typeof v !== "string") continue;
    const flat = v.replace(/\s+/g, " ").trim();
    if (!flat) continue;
    const label = fixedText(flat, list);
    if (label === null) other.add(flat);
    else if (!shown.includes(label)) shown.push(label);
  }
  const out =
    shown.length > limit ? [...shown.slice(0, limit), `+${shown.length - limit} more`] : shown;
  if (other.size > 0) out.push(`+${other.size} other`);
  return out;
}

/** Why a page could not be read, as one of a few fixed phrases (an error's text is never printed). */
function unreadableReason(text: string): string {
  if (/closed/i.test(text)) return "its target was closed";
  if (/navigat|context was destroyed/i.test(text)) return "it was navigating";
  if (/timed out/i.test(text)) return "the read timed out";
  return "the read failed";
}

/** A surface's state on one line, from the allow-listed fields of `state` only. */
export function formatSurfaceState(state: SurfaceState): string {
  if (state.closed) return "the page is closed";
  if (typeof state.unreadable === "string")
    return `could not read the page (${unreadableReason(state.unreadable)})`;
  const parts: string[] = [];
  if (typeof state.path === "string") parts.push(`path ${safePath(state.path)}`);
  if (typeof state.booted === "boolean")
    parts.push(
      state.booted
        ? `booted yes${typeof state.bootedMs === "number" ? ` at ${seconds(state.bootedMs)}` : ""}`
        : "booted no",
    );
  if (typeof state.sinceNavigationMs === "number")
    parts.push(`${seconds(state.sinceNavigationMs)} since navigation`);
  const loaders: string[] = [];
  for (const t of Array.isArray(state.loaders) ? state.loaders : []) {
    const label = typeof t === "string" ? canonicalLoader(t) : null;
    if (label && !loaders.includes(label)) loaders.push(label);
  }
  parts.push(
    `showing ${loaders.length ? loaders.map((l) => JSON.stringify(l)).join(", ") : "no loader"}`,
  );
  const statuses = fixedTexts(state.statuses, STATUS_TEXTS, 6);
  if (statuses.length) parts.push(`status ${JSON.stringify(statuses)}`);
  if (typeof state.spinners === "number") parts.push(`spinners ${state.spinners}`);
  const headings = fixedTexts(state.headings, HEADING_TEXTS, 4);
  parts.push(`headings ${JSON.stringify(headings)}`);
  const facts = Object.entries(state.facts ?? {})
    .filter(([k]) => FACT_KEY.test(k))
    .map(([k, v]) => [k, factValue(v)] as const)
    .filter(([, v]) => v !== null)
    .map(([k, v]) => `${k} ${v}`);
  if (facts.length) parts.push(`facts: ${facts.join(", ")}`);
  return parts.join("; ");
}

/** A CTA-like button or link of the game page, and whether it sits inside aria-hidden content. */
export type GamePageControl = { label: string; hidden: boolean };

/** What describeGamePage reads: a surface's state, its CTA-like controls and its dialogs' titles. */
export type GamePageState = SurfaceState & { ctas?: GamePageControl[]; dialogs?: string[] };

/**
 * The game page's state on one line, for a CTA wait that failed (./realtime-join.ts): what
 * formatSurfaceState prints, the CTA labels from CTA_TEXTS (marked "(aria-hidden)" inside
 * aria-hidden content, which role locators skip, as when a modal dialog is open) and the open
 * dialogs' titles from DIALOG_TEXTS. Any other label or title is only counted.
 */
export function formatGamePage(state: GamePageState): string {
  const surface = formatSurfaceState(state);
  if (state.closed || typeof state.unreadable === "string") return surface;
  const ctas: string[] = [];
  const other = new Set<string>();
  for (const control of Array.isArray(state.ctas) ? state.ctas : []) {
    if (!control || typeof control.label !== "string") continue;
    const flat = control.label.replace(/\s+/g, " ").trim();
    if (!flat) continue;
    const label = fixedText(flat, CTA_TEXTS);
    if (label === null) other.add(flat);
    else {
      const shown = control.hidden === true ? `${label} (aria-hidden)` : label;
      if (!ctas.includes(shown)) ctas.push(shown);
    }
  }
  if (other.size > 0) ctas.push(`+${other.size} other`);
  const dialogs = fixedTexts(state.dialogs, DIALOG_TEXTS, 4);
  return `${surface}; CTA ${JSON.stringify(ctas)}; dialogs ${JSON.stringify(dialogs)}`;
}

export type MissKind = "not-booted" | "waiting-on-requests" | "idle";

/**
 * Why a surface was not ready: the app had not booted; it had, and a request has been open longer
 * than STALLED_REQUEST_MS; or neither (the page settled without the surface, which a reload would
 * only hide).
 */
export function classifyMiss(state: SurfaceState, unfinished: readonly OpenRequest[]): MissKind {
  if (state.booted !== true) return "not-booted";
  if (unfinished.some((r) => r.ageMs > STALLED_REQUEST_MS)) return "waiting-on-requests";
  return "idle";
}

/** How long a try may take: up to `cap`, never past `deadline`, and null when less than `min` is left. */
export function attemptBudget(
  now: number,
  deadline: number,
  cap: number,
  min: number,
): number | null {
  const left = deadline - now;
  if (left < min || left <= 0) return null;
  return Math.min(cap, left);
}

/** One try that did not show the surface. */
export type SurfaceMiss = {
  attempt: 1 | 2;
  kind: MissKind;
  ms: number;
  navigationTimedOut: boolean;
  /** formatSurfaceState plus the page's requests, safe to print. */
  text: string;
};

export type SurfaceLoadResult = {
  name: string;
  /** From the first navigation to ready. */
  ms: number;
  attempts: 1 | 2;
  firstMiss: SurfaceMiss | null;
};

const KIND_TEXT: Record<MissKind, string> = {
  "not-booted": "not booted",
  "waiting-on-requests": "waiting on requests",
  idle: "idle",
};

function missLine(label: string, miss: SurfaceMiss): string {
  const nav = miss.navigationTimedOut ? ", navigation timed out" : "";
  return `${label} (${seconds(miss.ms)}, ${KIND_TEXT[miss.kind]}${nav}): ${miss.text}`;
}

/** A surface that did not show the game within its tries; the message names it and each try's state. */
export class SurfaceNotReadyError extends Error {
  constructor(
    readonly surface: string,
    readonly misses: readonly SurfaceMiss[],
    readonly reason: string,
  ) {
    const lines = misses.map((m) =>
      missLine(m.attempt === 1 ? "first load" : "after one reload", m),
    );
    super(
      [`${surface} did not show within its first-load budget: ${reason}.`, ...lines].join("\n"),
    );
    this.name = "SurfaceNotReadyError";
  }
}

/**
 * Whether a ready check that threw means only "not ready yet": the page was between documents (its
 * execution context was destroyed, a frame was detached, a navigation got in the way) or a wait in
 * the check ran out of time. Anything else is a fault to report as it is, not a slow load, and is
 * thrown: the target closed, a strict-mode violation (the check matched more than one element), a
 * TypeError or any other error that is not Playwright's plain Error or TimeoutError, whatever its
 * message says.
 */
export function readyErrorMeansNotReady(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error.name !== "Error" && error.name !== "TimeoutError") return false;
  if (/has been closed|was closed|Target closed|strict mode violation/i.test(error.message))
    return false;
  if (error.name === "TimeoutError") return true;
  return /Execution context was destroyed|navigat|frame was detached/i.test(error.message);
}

/** What runSurfaceLoad needs from the page; ./surface-load.ts gives it a Playwright page. */
export type SurfaceLoadDeps = {
  name: string;
  /** The shared deadline of the spec's first loads (Date.now() + SURFACES_BUDGET_MS). */
  deadline: number;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  /**
   * Open the surface's URL (try 1), or open it again (try 2, the one reload), within `timeoutMs`.
   * "timed-out" when the navigation ran out of time, which counts as a miss; any rejection is
   * passed straight through.
   */
  open: (attempt: 1 | 2, timeoutMs: number) => Promise<"opened" | "timed-out">;
  /**
   * Does the surface show the game? A rejection (the target closed, or a fault in the check:
   * readyErrorMeansNotReady) is passed straight through.
   */
  ready: () => Promise<boolean>;
  /** What the page shows; must not throw. */
  describe: () => Promise<SurfaceState>;
  /** The page's own requests still open in this try. */
  unfinished: () => OpenRequest[];
  /** The page's requests (and its context's other tabs'), on one line, safe to print. */
  requests?: () => string;
  /** Called at the start of each try, before the navigation. */
  mark?: (attempt: 1 | 2) => void;
  /** Called once a first miss is going to be reloaded. */
  onFirstMiss?: (miss: SurfaceMiss) => void;
  attemptMs?: number;
  minReloadMs?: number;
  pollMs?: number;
};

/**
 * Open a surface and wait for it, at most twice. Each try gets up to `attemptMs` (never past the
 * deadline) and is checked every `pollMs`. A miss is described; it is reloaded once, and only when
 * the app had not booted or was still waiting on requests and at least `minReloadMs` of the budget
 * is left. An idle miss (booted, nothing pending, no surface) fails at once, so a reload never hides
 * a product bug. A second miss throws SurfaceNotReadyError with both states.
 */
export async function runSurfaceLoad(deps: SurfaceLoadDeps): Promise<SurfaceLoadResult> {
  const attemptMs = deps.attemptMs ?? SURFACE_ATTEMPT_MS;
  const minReloadMs = deps.minReloadMs ?? SURFACE_MIN_RELOAD_MS;
  const pollMs = deps.pollMs ?? SURFACE_POLL_MS;
  const started = deps.now();
  const misses: SurfaceMiss[] = [];

  let budget = attemptBudget(started, deps.deadline, attemptMs, 1);
  if (budget === null)
    throw new SurfaceNotReadyError(
      deps.name,
      [],
      "no time was left in the shared first-load budget",
    );

  for (const attempt of [1, 2] as const) {
    deps.mark?.(attempt);
    const tryStart = deps.now();
    const until = tryStart + budget;
    const opened = await deps.open(attempt, budget);
    for (;;) {
      if (await deps.ready()) {
        return {
          name: deps.name,
          ms: deps.now() - started,
          attempts: attempt,
          firstMiss: misses[0] ?? null,
        };
      }
      const left = until - deps.now();
      if (left <= 0) break;
      await deps.sleep(Math.min(pollMs, left));
    }

    let state: SurfaceState;
    try {
      state = await deps.describe();
    } catch (e) {
      state = { unreadable: e instanceof Error ? e.message : "" };
    }
    const open = deps.unfinished();
    let kind = classifyMiss(state, open);
    // DOMContentLoaded never came, so the page did not settle: never treated as idle.
    if (opened === "timed-out" && kind === "idle") kind = "not-booted";
    let requests = "";
    try {
      requests = deps.requests?.() ?? "";
    } catch {
      requests = "";
    }
    const text = [formatSurfaceState(state), requests].filter(Boolean).join("; ");
    const miss: SurfaceMiss = {
      attempt,
      kind,
      ms: deps.now() - tryStart,
      navigationTimedOut: opened === "timed-out",
      text,
    };
    misses.push(miss);

    if (attempt === 2)
      throw new SurfaceNotReadyError(deps.name, misses, "not ready after one reload");
    if (kind === "idle")
      throw new SurfaceNotReadyError(
        deps.name,
        misses,
        "idle (the app had booted and no request was pending, so a reload would only hide what " +
          "the page shows); not reloaded",
      );
    const now = deps.now();
    const next = attemptBudget(now, deps.deadline, attemptMs, minReloadMs);
    if (next === null)
      throw new SurfaceNotReadyError(
        deps.name,
        misses,
        `no time was left for a reload (${seconds(deps.deadline - now)} of the shared budget ` +
          `left, a reload needs ${seconds(minReloadMs)}); not reloaded`,
      );
    deps.onFirstMiss?.(miss);
    budget = next;
  }
  // Not reached: the second try returns or throws above.
  throw new SurfaceNotReadyError(deps.name, misses, "not ready after one reload");
}

/** One surface's first load, for the timing line. */
export type FirstLoadEntry = {
  name: string;
  ms: number;
  bootedMs: number | null;
  attempts: 1 | 2;
  failed?: boolean;
};

/**
 * The line every run prints, passing or not, so CI logs show how long each first load took:
 * "[first loads] detail 2.1 s (booted 1.4 s) · feed 1.8 s · map 2.0 s · profile 2.6 s · no reloads".
 */
export function formatFirstLoads(entries: readonly FirstLoadEntry[]): string {
  if (entries.length === 0) return "[first loads] none (the test stopped before the first loads)";
  const each = entries.map((e) => {
    const booted = e.bootedMs === null ? "" : ` (booted ${seconds(e.bootedMs)})`;
    return `${cleanText(e.name, 24)} ${e.failed ? "failed after " : ""}${seconds(e.ms)}${booted}`;
  });
  const reloaded = entries.filter((e) => e.attempts === 2).map((e) => cleanText(e.name, 24));
  const reloads = reloaded.length ? `reloaded: ${reloaded.join(", ")}` : "no reloads";
  return `[first loads] ${[...each, reloads].join(" · ")}`;
}
