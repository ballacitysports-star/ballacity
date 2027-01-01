/**
 * The Playwright side of ./surface-load-core.ts: follow a page's requests, read what a surface
 * shows, open a surface with at most one reload, and watch that nothing reloads after a join.
 *
 * Everything here reads; nothing changes what the app does. The one addition to the page is an
 * init script that notes when the app sets its own boot flag (`window.__openrun_booted`, set once
 * React runs, src/routes/__root.tsx), so a failure can say when the app booted.
 */
import { errors, test, type Page, type Request } from "@playwright/test";
import {
  LOADER_SOURCE,
  PAGE_TEXT_MAX,
  RequestLedger,
  SurfaceNotReadyError,
  configuredBackend,
  describeRequest,
  feedFilterFacts,
  formatFirstLoads,
  formatSurfaceState,
  readyErrorMeansNotReady,
  runSurfaceLoad,
  safePath,
  seconds,
  type FirstLoadEntry,
  type GamePageState,
  type Origins,
  type SurfaceFacts,
  type SurfaceLoadResult,
  type SurfaceState,
} from "./surface-load-core";

/** The app (as playwright.config.ts sets baseURL) and the backend the run targets. */
export function surfaceOrigins(): Origins {
  return {
    app: process.env.E2E_BASE_URL ?? "http://localhost:8080",
    backend: configuredBackend(),
  };
}

const ledgers = new WeakMap<Page, RequestLedger>();
const tabNames = new WeakMap<Page, string>();

/** The page's ledger, when trackRequests was called for it. */
export function ledgerFor(page: Page): RequestLedger | undefined {
  return ledgers.get(page);
}

/** The page's requests on one line (RequestLedger.summary), or null when they are not tracked. */
export function ledgerSummaryFor(page: Page): string | null {
  return ledgers.get(page)?.summary() ?? null;
}

/** Runs in the page before its scripts: note when the app sets its boot flag. Changes nothing else. */
function noteBootTime() {
  try {
    const w = window as unknown as Record<string, unknown>;
    let value = w.__openrun_booted;
    Object.defineProperty(window, "__openrun_booted", {
      configurable: true,
      enumerable: true,
      get: () => value,
      set: (next: unknown) => {
        value = next;
        if (next && typeof w.__e2e_booted_ms !== "number") w.__e2e_booted_ms = performance.now();
      },
    });
  } catch {
    /* the flag stays as the app sets it */
  }
}

/**
 * Follow the page's requests and websockets in a ledger that ledgerFor/describeSurfaces can find.
 * Call before the page's first navigation. `name` names the tab when another tab's failure lists
 * this one's requests to the dev server (the context's tabs share its six connections).
 */
export async function trackRequests(
  page: Page,
  options: { name?: string; origins?: Origins } = {},
): Promise<RequestLedger> {
  const existing = ledgers.get(page);
  if (existing) return existing;
  const origins = options.origins ?? surfaceOrigins();
  const ledger = new RequestLedger();
  ledgers.set(page, ledger);
  if (options.name) tabNames.set(page, options.name);
  const statuses = new WeakMap<Request, number>();
  page.on("request", (r) => ledger.start(r, describeRequest(r.url(), r.resourceType(), origins)));
  page.on("response", (res) => statuses.set(res.request(), res.status()));
  page.on("requestfinished", (r) => ledger.finish(r, statuses.get(r)));
  page.on("requestfailed", (r) => ledger.fail(r, r.failure()?.errorText ?? ""));
  page.on("websocket", (ws) => {
    ledger.socketOpened(ws, describeRequest(ws.url(), "websocket", origins).label);
    ws.on("close", () => ledger.socketClosed(ws));
  });
  await page.addInitScript(noteBootTime);
  return ledger;
}

/** The context's other tabs' requests to the dev server still open, as one phrase, or "". */
function otherTabs(page: Page): string {
  let pages: Page[];
  try {
    pages = page.context().pages();
  } catch {
    return "";
  }
  const parts: string[] = [];
  for (const other of pages) {
    if (other === page) continue;
    const ledger = ledgers.get(other);
    if (!ledger) continue;
    const open = ledger.unfinished().filter((o) => o.where === "dev-server");
    if (open.length === 0) continue;
    parts.push(
      `${tabNames.get(other) ?? "another tab"} ${open.length} open, oldest ${open[0]!.label} ` +
        `${seconds(open[0]!.ageMs)}`,
    );
  }
  return parts.length ? `other tabs' dev-server requests: ${parts.join(", ")}` : "";
}

/** Facts about one surface, read inside the page. */
export type FactsReader = (page: Page) => Promise<SurfaceFacts>;

/** How long reading a page may take (a page busy in a long task does not answer). */
const READ_MS = 5_000;

/** `work`, or `fallback` once `ms` have passed. `work` must not reject. */
async function within<T>(work: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<T>((resolve) => {
        timer = setTimeout(() => resolve(fallback), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * What the page shows, for a failure: its path, whether and when the app booted, the loaders from
 * LOADER_TEXTS, its status labels, spinners and h1/h2 headings, and `facts`. Never throws.
 * formatSurfaceState decides what of it is printed.
 */
export async function describeSurface(page: Page, facts?: FactsReader): Promise<SurfaceState> {
  if (page.isClosed()) return { closed: true };
  return within(readSurface(page, facts), READ_MS, { unreadable: "the read timed out" });
}

/** readSurface's arguments: the loader pattern, and how much of a text to take (PAGE_TEXT_MAX). */
const READ_ARGS = { source: LOADER_SOURCE, max: PAGE_TEXT_MAX };

async function readSurface(page: Page, facts?: FactsReader): Promise<SurfaceState> {
  try {
    const shown = await page.evaluate(({ source, max }) => {
      const w = window as unknown as Record<string, unknown>;
      const loader = new RegExp(source);
      const text = (el: Element) => (el.textContent ?? "").replace(/\s+/g, " ").trim();
      const loaders = Array.from(
        document.querySelectorAll('p, span, h1, h2, h3, [role="status"], [role="alert"]'),
      )
        .map(text)
        .filter((t) => t.length > 0 && t.length <= 80 && loader.test(t));
      if (document.querySelector('[data-testid="signed-out-preview"]'))
        loaders.push("signed-out preview");
      return {
        path: location.pathname,
        booted: !!w.__openrun_booted,
        bootedMs: typeof w.__e2e_booted_ms === "number" ? w.__e2e_booted_ms : null,
        sinceNavigationMs: performance.now(),
        loaders: loaders.slice(0, 20),
        statuses: Array.from(document.querySelectorAll('[role="status"]'))
          .map((s) => (s.getAttribute("aria-label") || text(s)).slice(0, max))
          .filter((s) => s.length > 0)
          .slice(0, 20),
        spinners: document.querySelectorAll(".animate-spin").length,
        headings: Array.from(document.querySelectorAll("h1, h2"))
          .map((h) => text(h).slice(0, max))
          .filter((h) => h.length > 0)
          .slice(0, 8),
      };
    }, READ_ARGS);
    let read: SurfaceFacts = {};
    if (facts) {
      try {
        read = await facts(page);
      } catch {
        read = { "facts unreadable": true };
      }
    }
    return { ...shown, facts: read };
  } catch (e) {
    return page.isClosed()
      ? { closed: true }
      : { unreadable: e instanceof Error ? String(e.message) : "" };
  }
}

/**
 * The game page's state for describeGamePage (./realtime-join.ts): describeSurface, plus the
 * buttons and links whose text `ctaSource` matches and the open dialogs' titles (a dialog's first
 * h1, h2 or h3, else its whole text). formatGamePage decides what of it is printed. Never throws.
 */
export async function describeGamePageState(page: Page, ctaSource: string): Promise<GamePageState> {
  if (page.isClosed()) return { closed: true };
  const controls = page
    .evaluate(
      ({ source, max }) => {
        const cta = new RegExp(source, "i");
        const text = (el: Element) => (el.textContent ?? "").replace(/\s+/g, " ").trim();
        return {
          ctas: Array.from(
            document.querySelectorAll('button, a[href], [data-testid="viewer-spot"]'),
          )
            .map((b) => ({
              label: text(b).slice(0, max),
              hidden: !!b.closest('[aria-hidden="true"]'),
              // The line in the button's place, for a player who is in.
              spot: b.matches('[data-testid="viewer-spot"]'),
            }))
            .filter((b) => b.spot || cta.test(b.label))
            .map(({ label, hidden }) => ({ label, hidden }))
            .slice(0, 20),
          dialogs: Array.from(document.querySelectorAll('[role="dialog"], [role="alertdialog"]'))
            .map((d) => text(d.querySelector("h1, h2, h3") ?? d).slice(0, max))
            .slice(0, 8),
        };
      },
      { source: ctaSource, max: PAGE_TEXT_MAX },
    )
    .then(
      (read): Pick<GamePageState, "ctas" | "dialogs"> => read,
      () => ({}),
    );
  const [state, read] = await Promise.all([describeSurface(page), within(controls, READ_MS, {})]);
  return { ...state, ...read };
}

/**
 * The feed's and the map's facts: what the saved copy of the games list holds (the feed draws from
 * it as soon as the app boots), the saved feed filters that can hide the game (printed only from
 * the app's own values, feedFilterFacts), and how many game links the page has.
 */
export async function feedFacts(page: Page, gameId: string): Promise<SurfaceFacts> {
  const args = { id: gameId, max: PAGE_TEXT_MAX };
  const shown = await page.evaluate(({ id, max }) => {
    const read = (key: string): unknown => {
      try {
        return JSON.parse(window.localStorage.getItem(key) ?? "null");
      } catch {
        return "unreadable";
      }
    };
    const games = read("openrun.hostedGames.v1");
    const saved = Array.isArray(games) ? (games as Array<{ id?: unknown }>) : [];
    const prefs = (read("openrun.feedPrefs.v1") ?? {}) as Record<string, unknown>;
    // Only a string's first `max` characters, and no object, leave the page.
    const clip = (v: unknown) =>
      typeof v === "string" ? v.slice(0, max) : typeof v === "object" && v !== null ? {} : v;
    return {
      filters: {
        preferredSports: Array.isArray(prefs.preferredSports)
          ? prefs.preferredSports.slice(0, 20).map(clip)
          : clip(prefs.preferredSports),
        mineFilter: clip(prefs.mineFilter),
        moneyFilter: clip(prefs.moneyFilter),
        maxDistanceMi: clip(prefs.maxDistanceMi),
      },
      savedGames: saved.length,
      savedHoldsGame: saved.some((g) => g && g.id === id),
      sportChosen: prefs.sportsPicked === true,
      gameLinks: document.querySelectorAll('a[href^="/games/"]').length,
      linksToGame: document.querySelectorAll(`a[href="/games/${id}"]`).length,
    };
  }, args);
  return {
    "saved games": shown.savedGames,
    "saved copy holds the game": shown.savedHoldsGame,
    ...feedFilterFacts(shown.filters),
    "sport chosen on feed": shown.sportChosen,
    "game links": shown.gameLinks,
    "links to the game": shown.linksToGame,
  };
}

/**
 * The profile's facts: whether it went to /parent (a guardian account), whether the bare spinner
 * that holds the page while the guardian check reads is showing, and whether "Upcoming" is there.
 */
export const profileFacts: FactsReader = (page) =>
  page.evaluate(() => ({
    "on parent page": location.pathname === "/parent",
    "guardian check spinner": Array.from(document.querySelectorAll("svg.animate-spin")).some(
      (s) => !s.closest('[role="status"]') && (s.parentElement?.textContent ?? "").trim() === "",
    ),
    "upcoming heading": Array.from(document.querySelectorAll("h2")).some(
      (h) => (h.textContent ?? "").trim() === "Upcoming",
    ),
  }));

/** The first loads of one test, for the timing line it prints whether it passes or not. */
export class FirstLoadLog {
  readonly entries: FirstLoadEntry[] = [];

  /** Print "[first loads] …" to the test's output. */
  print(): void {
    console.log(formatFirstLoads(this.entries));
  }
}

/** How long one check of a surface may take (a locator read can wait on an element that just went). */
const READY_CHECK_MS = 5_000;

/**
 * `ready` bounded to READY_CHECK_MS. A check that fails because the page was navigating counts as
 * not ready, as it did inside expect.poll; any other failure (the page closed, a strict-mode
 * violation, a TypeError in the check) is thrown as it is (readyErrorMeansNotReady).
 */
async function boundedReady(page: Page, ready: () => Promise<boolean>): Promise<boolean> {
  const check = ready().then(
    (ok): { ok: boolean } | { error: unknown } => ({ ok }),
    (error: unknown) => ({ error }),
  );
  const out = await within(check, READY_CHECK_MS, { ok: false });
  if ("error" in out) {
    if (page.isClosed() || !readyErrorMeansNotReady(out.error)) throw out.error;
    return false;
  }
  return out.ok;
}

async function bootedMs(page: Page): Promise<number | null> {
  const read = page
    .evaluate(() => (window as unknown as Record<string, unknown>).__e2e_booted_ms)
    .then(
      (ms) => (typeof ms === "number" ? ms : null),
      () => null,
    );
  return within(read, READ_MS, null);
}

/**
 * Open one surface: go to `url`, wait until `ready`, reload at most once (runSurfaceLoad decides
 * when), and record the try in `log` and in a "first-load" annotation. `name` names the surface in
 * a failure ("Device A's feed card counter"); `short` in the timing line ("feed"). The reload goes
 * to `url` again rather than reloading whatever URL the page is on, so it re-opens exactly the
 * surface under test (the feed rewrites its own query with its saved filters).
 */
export async function openSurface(
  page: Page,
  options: {
    name: string;
    short: string;
    url: string;
    ready: () => Promise<boolean>;
    deadline: number;
    facts?: FactsReader;
    log?: FirstLoadLog;
  },
): Promise<SurfaceLoadResult> {
  const ledger = ledgers.get(page) ?? (await trackRequests(page, { name: options.short }));
  const started = Date.now();
  const annotate = (description: string) =>
    test.info().annotations.push({ type: "first-load", description });
  try {
    const result = await runSurfaceLoad({
      name: options.name,
      deadline: options.deadline,
      now: () => Date.now(),
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      mark: (attempt) => ledger.mark(attempt),
      open: async (_attempt, timeout) => {
        try {
          await page.goto(options.url, { waitUntil: "domcontentloaded", timeout });
          return "opened";
        } catch (e) {
          if (e instanceof errors.TimeoutError) return "timed-out";
          throw e;
        }
      },
      ready: () => boundedReady(page, options.ready),
      describe: () => describeSurface(page, options.facts),
      unfinished: () => ledger.unfinished(),
      requests: () => [ledger.summary(), otherTabs(page)].filter(Boolean).join("; "),
      onFirstMiss: (miss) =>
        annotate(
          `${options.short}: first load missed (${miss.kind}), reloading once: ${miss.text}`,
        ),
    });
    const booted = await bootedMs(page);
    options.log?.entries.push({
      name: options.short,
      ms: result.ms,
      bootedMs: booted,
      attempts: result.attempts,
    });
    annotate(
      `${options.short} ${seconds(result.ms)}${booted === null ? "" : ` (booted ${seconds(booted)})`}, ` +
        (result.attempts === 1 ? "no reload" : "after one reload"),
    );
    return result;
  } catch (e) {
    options.log?.entries.push({
      name: options.short,
      ms: Date.now() - started,
      bootedMs: null,
      attempts: e instanceof SurfaceNotReadyError && e.misses.length === 2 ? 2 : 1,
      failed: true,
    });
    throw e;
  }
}

/**
 * Watch `pages` for a main-frame navigation (a reload, a goto, a server redirect) once armed. Arm it
 * right before the join: from then on, what changes on those pages has to arrive over realtime.
 */
export function watchNavigations(pages: Record<string, Page>) {
  let armed = false;
  const seen: string[] = [];
  for (const [name, page] of Object.entries(pages)) {
    page.on("request", (r) => {
      if (!armed || !r.isNavigationRequest()) return;
      let mainFrame = false;
      try {
        mainFrame = r.frame() === page.mainFrame();
      } catch {
        return; // a service worker's request has no frame
      }
      if (mainFrame) seen.push(`${name} ${safePath(r.url())}`);
    });
  }
  return {
    arm: () => {
      armed = true;
    },
    get armed() {
      return armed;
    },
    /** The navigations seen since arm(), as "<tab> <path>". */
    navigations: () => [...seen],
    /** The same on one line, for a failure: "navigations since the join: none". */
    summary: () => `navigations since the join: ${seen.length ? seen.join(", ") : "none"}`,
  };
}

/**
 * Each surface's state and requests, for the error of a check after the join. Never throws. The
 * surfaces are read at once, so the whole description takes at most one read's 5 s.
 */
export async function describeSurfaces(
  surfaces: Record<string, { page: Page; facts?: FactsReader }>,
): Promise<string> {
  const lines = await Promise.all(
    Object.entries(surfaces).map(async ([name, { page, facts }]) => {
      const state = formatSurfaceState(await describeSurface(page, facts));
      const requests = ledgerSummaryFor(page);
      return `- ${name}: ${state}${requests ? `; ${requests}` : ""}`;
    }),
  );
  return lines.join("\n");
}
