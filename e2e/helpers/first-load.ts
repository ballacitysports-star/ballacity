/**
 * Wait for a page's first load after `page.goto`, up to FIRST_LOAD_MS (30 s), and on failure say
 * what the page showed instead. ./first-load-core.ts has the why and what a failure may print.
 * On a page that reads the monetization settings, also wait for that read to answer.
 *
 * Everything here reads; nothing changes what the app does.
 */
import { expect, type Locator, type Page } from "@playwright/test";
import {
  DESCRIBE_MS,
  FIRST_LOAD_MS,
  FIRST_LOAD_STATES,
  READS_MONETIZATION_SETTINGS,
  formatFirstLoad,
  isMonetizationSettingsRead,
  readFirstLoadFacts,
  settingsReadProblem,
  type ContentState,
  type RawFirstLoadFacts,
  type SettingsRead,
} from "./first-load-core";

export { FIRST_LOAD_MS, FIRST_LOAD_SLOT_MS } from "./first-load-core";

const SOURCES = FIRST_LOAD_STATES.map(([re]) => re.source);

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

async function contentState(content: Locator): Promise<ContentState> {
  try {
    if ((await content.count()) === 0) return "not on the page";
    return (await content.first().isVisible()) ? "visible" : "not visible";
  } catch {
    return "unknown";
  }
}

/**
 * What the page shows, for a failure (formatFirstLoad): its path, whether the app booted, its
 * loading screens, gates and error states, and whether `content` is there. Takes at most
 * DESCRIBE_MS. Never throws.
 */
export async function describeFirstLoad(page: Page, content?: Locator): Promise<string> {
  if (page.isClosed()) return formatFirstLoad({ kind: "closed" });
  const read = (async () => {
    const raw: RawFirstLoadFacts = await page.evaluate(readFirstLoadFacts, SOURCES);
    return { raw, content: content ? await contentState(content) : null };
  })().catch(() => null);
  const facts = await within(read, DESCRIBE_MS, null);
  if (!facts) return formatFirstLoad({ kind: page.isClosed() ? "closed" : "unreadable" });
  return formatFirstLoad({ kind: "read", content: facts.content, ...facts.raw });
}

/**
 * The first load after `page.goto`: wait up to FIRST_LOAD_MS for `content`, the page's own content,
 * to be visible, or for `content(timeout)` to settle when the load ends elsewhere (a redirect).
 * Call it right after the goto, before any check: a check that something is absent proves nothing
 * on a page that has not drawn yet. On failure the error also says what the page showed.
 */
export async function expectFirstLoad(
  page: Page,
  content: Locator | ((timeout: number) => Promise<unknown>),
  what: string,
): Promise<void> {
  try {
    if (typeof content === "function") await content(FIRST_LOAD_MS);
    else await expect(content, `first load: ${what}`).toBeVisible({ timeout: FIRST_LOAD_MS });
  } catch (e) {
    const shown = await describeFirstLoad(
      page,
      typeof content === "function" ? undefined : content,
    );
    if (e instanceof Error) {
      e.message += `\n\nFirst load of ${what} (up to ${FIRST_LOAD_MS / 1000} s): the page showed ${shown}`;
    }
    throw e;
  }
}

/**
 * Start right before `page.goto(path, { waitUntil: "domcontentloaded" })`: the page's monetization
 * settings read. Resolves, never rejects, with how it went; at once on a page that does not read
 * the settings (READS_MONETIZATION_SETTINGS). The read gets the first load's FIRST_LOAD_MS, counted
 * from the same moment: the DOMContentLoaded of the goto's own document, the first one at `path`'s
 * pathname, when that goto returns. One for another path, such as the sign-in's way off /auth,
 * does not start it. So a slow goto does not use up its time, and it ends inside the first load's
 * slot. Only a successful answer counts; one with an error status leaves the page on its defaults.
 */
export function monetizationSettingsRead(page: Page, path: string): Promise<SettingsRead> {
  const pathname = path.split(/[?#]/)[0]!;
  if (!READS_MONETIZATION_SETTINGS.has(pathname)) {
    return Promise.resolve("not read on this page");
  }
  let failed = false;
  const answered = page
    .waitForResponse(
      (r) => {
        if (!isMonetizationSettingsRead(r.request().method(), r.url())) return false;
        if (!r.ok()) failed = true;
        return r.ok();
      },
      { timeout: 0 },
    )
    .then(
      () => true,
      () => false,
    );
  return page
    .waitForEvent("domcontentloaded", {
      predicate: (p) => new URL(p.url()).pathname === pathname,
      timeout: 0,
    })
    .then(
      () => within(answered, FIRST_LOAD_MS, false),
      () => answered,
    )
    .then((ok): SettingsRead => {
      if (ok) return "answered";
      return failed ? "answered only with an error status" : "did not answer";
    });
}

/**
 * After the page's first load, before any paywall or free-mode check: the settings read started
 * before the goto must have answered. Fails with fixed texts only.
 */
export async function expectMonetizationSettings(
  read: Promise<SettingsRead>,
  what: string,
): Promise<void> {
  const problem = settingsReadProblem(await read, what);
  if (problem) throw new Error(problem);
}
