// @vitest-environment jsdom
/**
 * The first-load helper the free-mode E2E specs use (e2e/helpers/first-load.ts and
 * first-load-core.ts), run against a fake page and a stand-in for Playwright's `expect`. Runs no
 * browser and contacts nothing. e2e-free-mode-first-load.test.ts pins the order the specs call it
 * in.
 *
 * Pinned: the helper waits with the 30 s budget in both forms, rethrows a failure with what the
 * page showed added, reads the page for at most DESCRIBE_MS, and prints fixed texts only. The
 * monetization settings wait matches only the app's settings read, waits only on the pages that
 * make it, with the 30 s budget from the goto's own document, counts only a successful answer,
 * and fails with fixed texts.
 */
import type { Locator, Page } from "@playwright/test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  describeFirstLoad,
  expectFirstLoad,
  expectMonetizationSettings,
  monetizationSettingsRead,
} from "../../e2e/helpers/first-load";
import {
  DESCRIBE_MS,
  FIRST_LOAD_MS,
  FIRST_LOAD_SLOT_MS,
  FIRST_LOAD_STATES,
  formatFirstLoad,
  isMonetizationSettingsRead,
  readFirstLoadFacts,
} from "../../e2e/helpers/first-load-core";

/** What the helper asked Playwright's `expect` for: the message and the timeout. */
const pw = vi.hoisted(() => ({ calls: [] as Array<{ message?: string; timeout?: number }> }));

/** Playwright's `expect(locator).toBeVisible`, against a fake locator that is visible or never. */
vi.mock("@playwright/test", () => ({
  expect: (target: { visible: boolean }, message?: string) => ({
    async toBeVisible(options?: { timeout?: number }) {
      pw.calls.push({ message, timeout: options?.timeout });
      if (!target.visible) {
        throw new Error(`${message}\nExpected: visible\nTimeout: ${options?.timeout}ms`);
      }
    },
  }),
}));

/** A fake Locator: visible from the start, on the page but never visible, or never there. */
function fakeLocator(state: "visible" | "hidden" | "absent"): Locator {
  const visible = state === "visible";
  const locator = {
    visible,
    count: async () => (state === "absent" ? 0 : 1),
    first: () => locator,
    isVisible: async () => visible,
  };
  return locator as unknown as Locator;
}

/**
 * A fake Page. `evaluate` runs the function as `page.evaluate` does: from its source text, in the
 * page (here jsdom's document), so a function that uses anything from outside its body fails.
 */
function fakePage(options: { closed?: boolean; hang?: boolean; reject?: boolean } = {}): Page {
  const page = {
    isClosed: () => !!options.closed,
    evaluate: async (fn: (arg: unknown) => unknown, arg: unknown) => {
      if (options.hang) return new Promise(() => {});
      if (options.reject) throw new Error("Execution context was destroyed");
      const inPage = new Function(`return (${fn.toString()});`)() as (arg: unknown) => unknown;
      return inPage(arg);
    },
  };
  return page as unknown as Page;
}

describe("the first-load helper", () => {
  beforeEach(() => {
    pw.calls.length = 0;
    // A path with a query and a fragment, and the root gate's loader beside a member's own text.
    window.history.replaceState(null, "", "/plans?token=sekret-123#jordan");
    document.body.innerHTML = `
      <div><div class="spinner"></div><p>Loading your account…</p></div>
      <p>Hi Jordan, jordan@example.com</p>`;
  });
  afterEach(() => {
    vi.useRealTimers();
    window.history.replaceState(null, "", "/");
    document.body.innerHTML = "";
  });

  it("gives a first load 30 s, and a test the failure's reading on top", () => {
    expect(FIRST_LOAD_MS).toBe(30_000);
    expect(FIRST_LOAD_SLOT_MS).toBe(FIRST_LOAD_MS + DESCRIBE_MS);
    expect(DESCRIBE_MS).toBeLessThanOrEqual(5_000);
  });

  it("waits up to 30 s for the content and passes once it is visible", async () => {
    await expect(
      expectFirstLoad(fakePage(), fakeLocator("visible"), "/plans"),
    ).resolves.toBeUndefined();
    expect(pw.calls).toEqual([{ message: "first load: /plans", timeout: FIRST_LOAD_MS }]);
  });

  it("rethrows a content that never shows, with what the page showed in fixed texts", async () => {
    const error = await expectFirstLoad(fakePage(), fakeLocator("absent"), "/plans").then(
      () => null,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(Error);
    const message = (error as Error).message;
    expect(message).toMatch(/^first load: \/plans\nExpected: visible\nTimeout: 30000ms\n\n/);
    expect(message).toContain(
      "First load of /plans (up to 30 s): the page showed path /plans; " +
        "the app had not booted (its boot screen); document ",
    );
    expect(message).toMatch(
      /; loading screen "Loading your account…"; expected content not on the page$/,
    );
    expect(message).not.toMatch(/jordan|example\.com|sekret|token|\?|#/i);
  });

  it("says when the content is on the page but not visible", async () => {
    const error = await expectFirstLoad(fakePage(), fakeLocator("hidden"), "/plans").then(
      () => null,
      (e: unknown) => e,
    );
    expect((error as Error).message).toMatch(
      /^first load: \/plans\n[\s\S]*; loading screen "Loading your account…"; expected content not visible$/,
    );
  });

  it("gives a redirect wait the 30 s and rethrows its own error, with what the page showed", async () => {
    const budgets: number[] = [];
    await expect(
      expectFirstLoad(
        fakePage(),
        async (timeout) => {
          budgets.push(timeout);
        },
        "/superadmin",
      ),
    ).resolves.toBeUndefined();
    const failure = new Error("page.waitForURL: Timeout 30000ms exceeded.");
    const error = await expectFirstLoad(
      fakePage(),
      async (timeout) => {
        budgets.push(timeout);
        throw failure;
      },
      "/superadmin, for a member",
    ).then(
      () => null,
      (e: unknown) => e,
    );
    expect(budgets).toEqual([FIRST_LOAD_MS, FIRST_LOAD_MS]);
    expect(error).toBe(failure);
    expect(failure.message).toMatch(
      /^page\.waitForURL: Timeout 30000ms exceeded\.\n\nFirst load of \/superadmin, for a member \(up to 30 s\): the page showed path \/plans; .*; loading screen "Loading your account…"$/,
    );
    expect(pw.calls).toEqual([]);
  });

  it("rethrows what is not an Error as it is", async () => {
    await expect(
      expectFirstLoad(
        fakePage(),
        async () => {
          throw "not an error";
        },
        "x",
      ),
    ).rejects.toBe("not an error");
  });

  it("reads the page for at most DESCRIBE_MS, and never throws", async () => {
    vi.useFakeTimers();
    let shown: string | undefined;
    void describeFirstLoad(fakePage({ hang: true }), fakeLocator("absent")).then((s) => {
      shown = s;
    });
    await vi.advanceTimersByTimeAsync(DESCRIBE_MS - 1);
    expect(shown).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(shown).toBe("nothing readable: the page did not answer in time");
    vi.useRealTimers();
    await expect(describeFirstLoad(fakePage({ reject: true }))).resolves.toBe(
      "nothing readable: the page did not answer in time",
    );
    await expect(describeFirstLoad(fakePage({ closed: true }))).resolves.toBe(
      "nothing: the page is closed",
    );
  });
});

describe("what a failure says (fixed texts only)", () => {
  afterEach(() => {
    document.body.innerHTML = "";
    delete (window as unknown as { __openrun_booted?: unknown }).__openrun_booted;
  });

  const sources = FIRST_LOAD_STATES.map(([re]) => re.source);
  const indexOf = (label: string) => FIRST_LOAD_STATES.findIndex(([, , l]) => l === label);

  it("every state is a whole text of the page, printed by its own fixed label", () => {
    for (const [re, , label] of FIRST_LOAD_STATES) {
      expect(re.source.startsWith("^"), label).toBe(true);
      expect(re.flags, label).toBe("");
      expect(label, label).toMatch(/^[\w '’…?.,-]+$/);
    }
  });

  it("reads the root gate's loader on an unbooted page, and nothing else of its text", () => {
    document.body.innerHTML = `
      <div><div class="spinner"></div><p>Loading your account…</p></div>
      <p>Hi Jordan, jordan@example.com, your code is 4f1c2e9a-0000-4000-8000-000000000000</p>
      <script type="text/plain">Loading…</script>
      <style>/* We'll be right back */</style>`;
    const raw = readFirstLoadFacts(sources);
    expect(raw.booted).toBe(false);
    expect(raw.states).toEqual([indexOf("Loading your account…")]);
    const line = formatFirstLoad({ kind: "read", content: "not on the page", ...raw });
    expect(line).toContain("the app had not booted (its boot screen)");
    expect(line).toContain('loading screen "Loading your account…"');
    expect(line).toContain("expected content not on the page");
    expect(line).not.toMatch(/jordan|example\.com|4f1c2e9a|maintenance/i);
  });

  it("names a booted page's gates and error states, never a sentence that only contains one", () => {
    (window as unknown as { __openrun_booted?: unknown }).__openrun_booted = true;
    document.body.innerHTML = `
      <h1>Your date of birth</h1>
      <p>Loading… please wait for Jordan</p>
      <div role="status"><span>Couldn't load the monetization settings.</span></div>`;
    const raw = readFirstLoadFacts(sources);
    expect(raw.booted).toBe(true);
    const line = formatFirstLoad({ kind: "read", content: null, ...raw });
    expect(line).toContain("the app had booted");
    expect(line).toContain('gate "age gate"');
    expect(line).toContain('error state "monetization settings did not load"');
    expect(line).not.toContain("loading screen");
    expect(line).not.toMatch(/jordan|expected content/i);
  });

  it("names /profile's failed guardian check and /onboarding/child's status read, loading or failed", () => {
    (window as unknown as { __openrun_booted?: unknown }).__openrun_booted = true;
    // As ErrorState draws them: the title in its own <p>, the description in another.
    document.body.innerHTML = `
      <div role="alert"><p>Couldn't load your profile.</p><p>It's usually temporary — try again in a moment.</p></div>
      <div role="alert"><p>Couldn't check your account.</p><p>It's usually temporary — try again in a moment.</p></div>
      <p>Checking your account…</p>
      <p>Couldn't load your profile. Jordan</p>`;
    const raw = readFirstLoadFacts(sources);
    expect(raw.states).toEqual([
      indexOf("Checking your account…"),
      indexOf("profile guardian check failed"),
      indexOf("account status check failed"),
    ]);
    const line = formatFirstLoad({ kind: "read", content: null, ...raw });
    expect(line).toContain('loading screen "Checking your account…"');
    expect(line).toContain(
      'error state "profile guardian check failed", "account status check failed"',
    );
    expect(line).not.toMatch(/jordan|temporary/i);
  });

  it("prints a known path only, a known ready state only, and ignores unknown state indices", () => {
    const line = formatFirstLoad({
      kind: "read",
      path: "/u/jordan@example.com",
      booted: true,
      readyState: "<b>odd</b>",
      states: [999, -1, 1.5, indexOf("Loading…"), indexOf("Loading…")],
      content: "visible",
    });
    expect(line).toBe(
      'path another path; the app had booted; document in an unknown state; loading screen "Loading…"; ' +
        "expected content visible",
    );
    expect(
      formatFirstLoad({
        kind: "read",
        path: "/plans",
        booted: true,
        readyState: "complete",
        states: [],
        content: null,
      }),
    ).toBe(
      "path /plans; the app had booted; document complete; no loading screen, gate or error state",
    );
  });

  it("says when the page could not be read", () => {
    expect(formatFirstLoad({ kind: "closed" })).toBe("nothing: the page is closed");
    expect(formatFirstLoad({ kind: "unreadable" })).toBe(
      "nothing readable: the page did not answer in time",
    );
  });
});

describe("the monetization settings wait", () => {
  const base = "https://sandbox.supabase.co/rest/v1";
  const read = `${base}/app_settings?select=value&key=eq.monetization`;
  type Offered = [method: string, url: string, status: number];
  const ok: Offered = ["GET", read, 200];
  afterEach(() => {
    vi.useRealTimers();
  });

  /** Documents loaded, as [ms in, path]: DOMContentLoaded fires for each at that time. */
  type Loads = Array<[ms: number, path: string]>;

  /**
   * A fake Page. A DOMContentLoaded fires for each of `loads`, and its waitForEvent resolves on the
   * first one its predicate accepts, as Playwright's does. `answerAfter` ms in, its waitForResponse
   * is offered `responses` in turn. With none matching either waits on, as Playwright's does with
   * no timeout; with the page closed (`closed`), both reject.
   */
  function settingsPage(
    responses: Offered[],
    options: { loads?: Loads; answerAfter?: number; closed?: boolean } = {},
  ) {
    const waits: Array<[string, number | undefined]> = [];
    const loads = options.loads ?? [
      [0, "/plans"],
      [0, "/reels"],
    ];
    const page = {
      waitForEvent: (event: string, o: { predicate: (p: Page) => boolean; timeout?: number }) => {
        waits.push([event, o.timeout]);
        return new Promise((resolve, reject) => {
          if (options.closed) setTimeout(() => reject(new Error("Target closed")), 0);
          else
            for (const [ms, path] of loads) {
              const loaded = { url: () => `http://localhost:8080${path}` } as unknown as Page;
              setTimeout(() => o.predicate(loaded) && resolve(loaded), ms);
            }
        });
      },
      waitForResponse: (predicate: (r: unknown) => boolean, o?: { timeout?: number }) => {
        waits.push(["response", o?.timeout]);
        return new Promise((resolve, reject) => {
          setTimeout(() => {
            for (const [method, url, status] of responses) {
              const response = {
                url: () => url,
                ok: () => status >= 200 && status < 300,
                request: () => ({ method: () => method }),
              };
              if (!options.closed && predicate(response)) return resolve(response);
            }
            if (options.closed) reject(new Error("Target closed"));
          }, options.answerAfter ?? 0);
        });
      },
    };
    return { page: page as unknown as Page, waits };
  }

  it("matches the app's GET of the monetization row, and nothing else", () => {
    expect(isMonetizationSettingsRead("GET", read)).toBe(true);
    expect(isMonetizationSettingsRead("GET", `${base}/app_settings?key=eq.monetization`)).toBe(
      true,
    );
    for (const [method, url] of [
      ["OPTIONS", read],
      ["HEAD", read],
      ["GET", `${base}/app_settings?select=value&key=eq.maintenance`],
      ["GET", `${base}/app_settings_history?key=eq.monetization`],
      ["GET", `${base}/subscriptions?key=eq.monetization`],
      ["GET", "not a url"],
    ]) {
      expect(isMonetizationSettingsRead(method!, url!), `${method} ${url}`).toBe(false);
    }
  });

  it("does not wait on a page that does not read the settings", async () => {
    const { page, waits } = settingsPage([]);
    for (const path of [
      "/feed",
      "/profile",
      "/settings",
      "/create",
      "/superadmin?tab=monetization",
    ]) {
      await expect(monetizationSettingsRead(page, path), path).resolves.toBe(
        "not read on this page",
      );
    }
    expect(waits).toEqual([]);
  });

  it("waits for a successful answer, past other reads and a failed attempt", async () => {
    const { page, waits } = settingsPage([
      ["GET", `${base}/app_settings?select=value&key=eq.maintenance`, 200],
      ["OPTIONS", read, 204],
      ["GET", read, 503],
      ["GET", read, 200],
    ]);
    await expect(monetizationSettingsRead(page, "/plans")).resolves.toBe("answered");
    await expect(monetizationSettingsRead(page, "/reels?child=1")).resolves.toBe("answered");
    // Playwright's own waits have no timeout: the helper's budget is the only one.
    expect(waits).toEqual([
      ["response", 0],
      ["domcontentloaded", 0],
      ["response", 0],
      ["domcontentloaded", 0],
    ]);
  });

  /** monetizationSettingsRead(page, "/plans")'s outcome, filled in once it resolves. */
  function outcome(options: { loads: Loads; answerAfter?: number }, responses = [ok]) {
    const state = { value: undefined as string | undefined };
    void monetizationSettingsRead(settingsPage(responses, options).page, "/plans").then((v) => {
      state.value = v;
    });
    return state;
  }

  it("gives the read the first load's 30 s from DOMContentLoaded, however long the goto took", async () => {
    vi.useFakeTimers();
    // A 25 s goto, then an answer 29 s later: in time.
    const slow = outcome({ loads: [[25_000, "/plans"]], answerAfter: 54_000 });
    // No answer: "did not answer" exactly 30 s after DOMContentLoaded, not before.
    const silent = outcome({ loads: [[25_000, "/plans"]] }, []);
    const failing = outcome({ loads: [[0, "/plans"]] }, [["GET", read, 503]]);
    await vi.advanceTimersByTimeAsync(FIRST_LOAD_MS - 1);
    expect(failing.value).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(failing.value).toBe("answered only with an error status");
    await vi.advanceTimersByTimeAsync(54_000 - FIRST_LOAD_MS);
    expect(slow.value).toBe("answered");
    expect(silent.value).toBeUndefined();
    await vi.advanceTimersByTimeAsync(25_000 + FIRST_LOAD_MS - 54_000 - 1);
    expect(silent.value).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(silent.value).toBe("did not answer");
  });

  it("starts the 30 s at the goto's own document, not an earlier one for another path", async () => {
    vi.useFakeTimers();
    // The sign-in's way off /auth lands on /feed 1 s in, the goto's /plans document 25 s in.
    const loads: Loads = [
      [1_000, "/feed"],
      [25_000, "/plans?ref=1"],
    ];
    const silent = outcome({ loads }, []);
    // Answered 39 s after /feed's DOMContentLoaded, 15 s after the goto's own: in time.
    const late = outcome({ loads, answerAfter: 40_000 });
    await vi.advanceTimersByTimeAsync(40_000);
    expect(late.value).toBe("answered");
    await vi.advanceTimersByTimeAsync(25_000 + FIRST_LOAD_MS - 40_000 - 1);
    expect(silent.value).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(silent.value).toBe("did not answer");
  });

  it("never rejects, even when the page closes", async () => {
    const closed = settingsPage([ok], { closed: true }).page;
    await expect(monetizationSettingsRead(closed, "/reels")).resolves.toBe("did not answer");
  });

  it("passes once answered, and otherwise fails with fixed texts only", async () => {
    await expect(
      expectMonetizationSettings(Promise.resolve("answered"), "/plans"),
    ).resolves.toBeUndefined();
    await expect(
      expectMonetizationSettings(Promise.resolve("not read on this page"), "/feed"),
    ).resolves.toBeUndefined();
    await expect(
      expectMonetizationSettings(Promise.resolve("did not answer"), "/plans"),
    ).rejects.toThrow(
      new Error(
        "The monetization settings read on /plans did not answer within the first load's 30 s, " +
          "so its paywall and free-mode checks would run on the app's default settings.",
      ),
    );
    const error = await expectMonetizationSettings(
      Promise.resolve("answered only with an error status"),
      "/reels?child=jordan@example.com",
    ).then(
      () => null,
      (e: unknown) => e as Error,
    );
    expect(error?.message).toMatch(
      /^The monetization settings read on another path answered only with an error status within the first load's 30 s/,
    );
    expect(error?.message).not.toMatch(/jordan|example|\?|rest\/v1/i);
  });
});
