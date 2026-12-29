/**
 * A page's first load after `page.goto` in an E2E spec, without Playwright: the budget, the app's
 * states a failure may name, the in-page reader and the failure's wording. ./first-load.ts is the
 * Playwright side; src/lib/e2e-first-load-helper.test.ts tests both.
 *
 * Why. Each `page.goto` is a cold boot of the unbundled `vite dev` app: the document, a few hundred
 * module requests, hydration, the session check and the page's first reads against the shared
 * sandbox. That usually takes 2-3 s, but in a slow window it can take longer than the 5 s an
 * `expect` waits by default. The free-mode specs failed on CI twice with their first check after a
 * load running out at 5 s: the /plans heading, and the Monetization tab's Free Mode switch, were not
 * found. What the page showed was not recorded; a page not yet drawn is the likely cause, not a
 * seen one. So the page's own content after a goto gets FIRST_LOAD_MS, as the cross-device specs
 * give their first loads, and every check after it keeps the default.
 *
 * What a failure says. Fixed texts only: the path when it is one of KNOWN_PATHS ("another path"
 * otherwise, so never a query, a fragment or an id), whether the app had booted, the document's
 * ready state, which of FIRST_LOAD_STATES the page showed (the app's loading screens, its gates and
 * its error states) and whether the expected content was there. The page reports indices into
 * FIRST_LOAD_STATES, and only this file's own labels are printed, never the page's text.
 *
 * The monetization settings. A first load proves a page has drawn, not that its data is in. A page
 * that reads the monetization settings draws first with the app's defaults, in which the platform
 * is free, so a paywall check there could pass on the defaults. On such a page the specs also wait
 * for that read to answer, within the first load's FIRST_LOAD_MS, before they check anything.
 */

/** How long a page's first load may take after `page.goto`, before its content must be on screen. */
export const FIRST_LOAD_MS = 30_000;

/** How long reading the page for a failure may take (a page busy in a long task does not answer). */
export const DESCRIBE_MS = 5_000;

/**
 * What one first load can take of a test's time, the failure's reading included. The config's 60 s
 * test timeout keeps what it held before these waits (the sign-in and the test's own waits), and a
 * test adds this for each first load it makes, so a slow first load fails with its own message, not
 * the test's timeout.
 */
export const FIRST_LOAD_SLOT_MS = FIRST_LOAD_MS + DESCRIBE_MS;

/** The app's loading screens, the gates drawn in or over a page's place, and its error states. */
export type FirstLoadStateKind = "loading" | "gate" | "error";

/**
 * The states a failure may name, as [one text the page shows, its kind, what is printed]. Each
 * pattern is matched against one element's whole text, so it never matches part of a sentence.
 */
export const FIRST_LOAD_STATES: ReadonlyArray<readonly [RegExp, FirstLoadStateKind, string]> = [
  // The root gate's loader (src/routes/__root.tsx, AgeGateScreen), PreviewGate's and the pages' own.
  [/^Loading your account…$/, "loading", "Loading your account…"],
  [/^Signing you in…$/, "loading", "Signing you in…"],
  [/^Setting up your account…$/, "loading", "Setting up your account…"],
  [/^This is taking longer than expected\./, "loading", "taking longer than expected"],
  [/^Loading…$/, "loading", "Loading…"],
  // /onboarding/child while it reads the account's status (src/routes/onboarding.child.tsx).
  [/^Checking your account…$/, "loading", "Checking your account…"],
  // Gates: the onboarding steps drawn in the page's place, the legal re-acceptance and maintenance
  // screens, the parental-consent banner, and the toast /superadmin shows before sending a member home.
  [/^Your date of birth$/, "gate", "age gate"],
  [/^Where do you want to start\?$/, "gate", "account type gate"],
  [/^We've updated our legal documents$/, "gate", "legal documents gate"],
  [/^We'll be right back$/, "gate", "maintenance screen"],
  [/^Parent approval needed ·/, "gate", "parent approval banner"],
  [/^A parent or guardian turned this account off\./, "gate", "consent turned off banner"],
  [/^Superadmin access required$/, "gate", "Superadmin access required"],
  // Error states: the boot watchdog's panel, the route and app error screens, a failed staff access
  // check, the Monetization tab's failed settings read, /profile's failed guardian check
  // (ProfileGuardianGate) and /onboarding/child's failed status read.
  [/^We could not finish loading$/, "error", "We could not finish loading"],
  [/^This page didn't load$/, "error", "This page didn't load"],
  [/^Something went wrong$/, "error", "Something went wrong"],
  [/^BallaCity was updated$/, "error", "BallaCity was updated"],
  [/^Page not found$/, "error", "Page not found"],
  [/^We couldn't verify your access right now\.$/, "error", "access check failed"],
  [/^Couldn't load the monetization settings\.$/, "error", "monetization settings did not load"],
  [/^Couldn't load your profile\.$/, "error", "profile guardian check failed"],
  [/^Couldn't check your account\.$/, "error", "account status check failed"],
];

/** The paths a failure prints as they are; any other is "another path". */
export const KNOWN_PATHS: ReadonlySet<string> = new Set([
  "/",
  "/auth",
  "/feed",
  "/reels",
  "/plans",
  "/profile",
  "/settings",
  "/create",
  "/superadmin",
  "/parent",
  "/onboarding/account-type",
  "/onboarding/child",
]);

/**
 * The pages, of those the free-mode specs visit, that read the app's monetization settings
 * (useMonetizationConfig: src/routes/plans.tsx, and src/routes/_tabs.reels.tsx through
 * useSubscription too). Their paywall, price and free-mode copy comes from that read, and until it
 * answers they draw with DEFAULT_MONETIZATION_CONFIG, in which the platform is free. The other
 * pages the specs visit do not read the settings and draw no copy that depends on them.
 */
export const READS_MONETIZATION_SETTINGS: ReadonlySet<string> = new Set(["/plans", "/reels"]);

/**
 * Whether a response is that read: `GET …/rest/v1/app_settings?select=value&key=eq.monetization`
 * (fetchMonetizationConfig, src/hooks/useMonetizationConfig.ts).
 */
export function isMonetizationSettingsRead(method: string, url: string): boolean {
  if (method !== "GET") return false;
  try {
    const u = new URL(url);
    return (
      u.pathname.endsWith("/rest/v1/app_settings") &&
      u.searchParams.get("key") === "eq.monetization"
    );
  } catch {
    return false;
  }
}

/** How a page's monetization settings read went, from just before its goto. */
export type SettingsRead =
  "answered" | "not read on this page" | "answered only with an error status" | "did not answer";

/** A failure's text when the settings read did not answer, or null. Fixed texts only. */
export function settingsReadProblem(state: SettingsRead, what: string): string | null {
  if (state === "answered" || state === "not read on this page") return null;
  const where = KNOWN_PATHS.has(what) ? what : "another path";
  return (
    `The monetization settings read on ${where} ${state} within the first load's ` +
    `${FIRST_LOAD_MS / 1000} s, so its paywall and free-mode checks would run on the app's ` +
    "default settings."
  );
}

const READY_STATES: ReadonlySet<string> = new Set(["loading", "interactive", "complete"]);

/** What the page reports about itself. Only the path is a string, and it is printed through KNOWN_PATHS. */
export type RawFirstLoadFacts = {
  path: string;
  booted: boolean;
  readyState: string;
  /** Indices into FIRST_LOAD_STATES of the texts on the page. */
  states: number[];
};

/** Whether the content the first load waited for was on the page. */
export type ContentState = "visible" | "not visible" | "not on the page" | "unknown";

export type FirstLoadFacts =
  | { kind: "closed" }
  | { kind: "unreadable" }
  | ({ kind: "read"; content: ContentState | null } & RawFirstLoadFacts);

/**
 * Runs inside the page (page.evaluate), so it uses nothing from outside its body. `sources` are
 * FIRST_LOAD_STATES' pattern sources. Reports which of them some element's whole text matches
 * (scripts and styles left out), whether the app set its boot flag (`window.__openrun_booted`,
 * set once React runs, src/routes/__root.tsx), the ready state and the path. Never the page's text.
 */
export function readFirstLoadFacts(sources: readonly string[]): RawFirstLoadFacts {
  const patterns = sources.map((source) => new RegExp(source));
  const found = new Set<number>();
  const elements = document.body ? Array.from(document.body.querySelectorAll("*")) : [];
  for (const el of elements) {
    if (el.closest("script, style, noscript, template")) continue;
    const raw = el.textContent ?? "";
    if (raw.length === 0 || raw.length > 400) continue;
    const text = raw.replace(/\s+/g, " ").trim();
    patterns.forEach((re, i) => {
      if (re.test(text)) found.add(i);
    });
  }
  return {
    path: location.pathname,
    booted: (window as unknown as { __openrun_booted?: unknown }).__openrun_booted === true,
    readyState: document.readyState,
    states: Array.from(found).sort((a, b) => a - b),
  };
}

const KIND_NAMES: Record<FirstLoadStateKind, string> = {
  loading: "loading screen",
  gate: "gate",
  error: "error state",
};

/**
 * One line for a failure: where the page was, whether the app had booted (an unbooted page is the
 * app's boot screen), the loading screens, gates and error states it showed, and whether the
 * expected content was there. Only fixed texts.
 */
export function formatFirstLoad(facts: FirstLoadFacts): string {
  if (facts.kind === "closed") return "nothing: the page is closed";
  if (facts.kind === "unreadable") return "nothing readable: the page did not answer in time";
  const parts: string[] = [
    `path ${KNOWN_PATHS.has(facts.path) ? facts.path : "another path"}`,
    facts.booted ? "the app had booted" : "the app had not booted (its boot screen)",
    `document ${READY_STATES.has(facts.readyState) ? facts.readyState : "in an unknown state"}`,
  ];
  const seen = new Set<number>();
  const byKind: Record<FirstLoadStateKind, string[]> = { loading: [], gate: [], error: [] };
  for (const i of facts.states) {
    const state = Number.isInteger(i) && !seen.has(i) ? FIRST_LOAD_STATES[i] : undefined;
    if (!state) continue;
    seen.add(i);
    byKind[state[1]].push(state[2]);
  }
  const shown = (Object.keys(byKind) as FirstLoadStateKind[])
    .filter((kind) => byKind[kind].length > 0)
    .map((kind) => `${KIND_NAMES[kind]} ${byKind[kind].map((l) => `"${l}"`).join(", ")}`);
  parts.push(...(shown.length > 0 ? shown : ["no loading screen, gate or error state"]));
  if (facts.content) parts.push(`expected content ${facts.content}`);
  return parts.join("; ");
}
