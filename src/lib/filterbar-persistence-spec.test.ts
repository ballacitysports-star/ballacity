import { readFileSync } from "node:fs";
import { runInThisContext } from "node:vm";
import { createClient } from "@supabase/supabase-js";
import ts from "typescript";
import { describe, expect, it } from "vitest";

/**
 * Pins e2e/filterbar-persistence.spec.ts, since the spec itself needs a browser and a signed-in fixture account. On
 * /feed the spec checks what the account's first read on a fresh page load keeps (src/hooks/use-feed-prefs-sync.ts),
 * so it must:
 * - install its stand-in for the account's feed_preferences table before its first page load, on every route, so the
 *   spec neither depends on nor writes the shared fixture account's saved row;
 * - answer every request to that table itself: none is passed on to the real table;
 * - refuse the saves made on /feed from the tap until the next page load, so the tapped sport cannot reach the account
 *   before the reload, whatever the timing;
 * - wait for the stand-in's answer to each /feed load's first read before the baseline count and before the restore
 *   assertions, which otherwise could pass on this device's copy before the read has answered.
 * The order of the test's steps is pinned from the spec's source. The stand-in itself is run: its code is taken from
 * the spec and given requests made by a real supabase-js client, the way the app makes them, through a fake page.
 * Nothing leaves the process.
 */

const SPEC = "e2e/filterbar-persistence.spec.ts";
const specText = readFileSync(SPEC, "utf8");

/**
 * The source with every comment blanked out (its line breaks and length kept), so a source assertion is never
 * satisfied by commented-out code. Comments are found by the TypeScript parser, so a string or a regular expression
 * that contains comment-like characters (the spec's "*\/*" media type) is left as it is.
 */
function withoutComments(text: string): string {
  const file = ts.createSourceFile(SPEC, text, ts.ScriptTarget.Latest, true);
  const ranges = new Map<number, number>();
  const visit = (node: ts.Node) => {
    for (const r of ts.getLeadingCommentRanges(text, node.getFullStart()) ?? [])
      ranges.set(r.pos, r.end);
    for (const r of ts.getTrailingCommentRanges(text, node.getEnd()) ?? [])
      ranges.set(r.pos, r.end);
    for (const child of node.getChildren(file)) visit(child);
  };
  visit(file);
  let out = "";
  let at = 0;
  for (const [pos, end] of [...ranges].sort((a, b) => a[0] - b[0])) {
    if (pos < at) continue;
    out += text.slice(at, pos) + text.slice(pos, end).replace(/[^\n]/g, " ");
    at = end;
  }
  return out + text.slice(at);
}
const source = withoutComments(specText);
const parsed = ts.createSourceFile(SPEC, source, ts.ScriptTarget.Latest, true);

/** The index of the first match of `needle` in `text` at or after `from`; the test fails when there is none. */
function indexOf(text: string, needle: string | RegExp, from = 0): number {
  const rest = text.slice(from);
  const i = typeof needle === "string" ? rest.indexOf(needle) : rest.search(needle);
  expect(i, `${SPEC} has ${String(needle)}`).toBeGreaterThanOrEqual(0);
  return from + i;
}

/** The source of a top-level function of the spec, from its signature to its closing brace at the start of a line. */
function specFunction(signature: string): string {
  const start = indexOf(source, signature);
  return source.slice(start, indexOf(source, /\n}\n/, start) + 2);
}

/** The conditions of the `if` statements whose branch holds the source position `at`, innermost first. */
function enclosingIfs(at: number): string[] {
  const conditions: string[] = [];
  const visit = (node: ts.Node) => {
    if (at < node.getStart(parsed) || at >= node.getEnd()) return;
    if (ts.isIfStatement(node)) {
      const branch = node.thenStatement;
      if (at >= branch.getStart(parsed) && at < branch.getEnd()) {
        conditions.unshift(node.expression.getText(parsed));
      }
    }
    node.forEachChild(visit);
  };
  visit(parsed);
  return conditions;
}

/** The test body, from the test's title to the end of the file. */
const TEST_TITLE = "test(`FilterBar sport filter updates results and persists on ${route}`";
const bodyStart = indexOf(source, TEST_TITLE);
const body = source.slice(bodyStart);

const INSTALL = "const feedPrefs = await serveFeedPreferences(page);";
const LOAD = "await loadPage(page, feedPrefs, route);";
const WAIT = "await waitForFeedPrefsRead(feedPrefs);";
const REFUSE = "feedPrefs.refuseSavesUntilNextPageLoad();";
const AWAY = 'await page.goto("/",';

/** The steps of the test, at their positions in the test body, each found after the one before it. */
function steps() {
  const install = indexOf(body, INSTALL);
  const restoreSession = indexOf(body, "await restoreSession(page);", install);
  const firstLoad = indexOf(body, LOAD, restoreSession);
  const firstWait = indexOf(body, WAIT, firstLoad);
  const baseline = indexOf(body, "const baseline = await countCards(page);", firstWait);
  const refuse = indexOf(body, REFUSE, baseline);
  const pick = indexOf(body, "await pickSport(page, route);", refuse);
  const away = indexOf(body, AWAY, pick);
  const reload = indexOf(body, LOAD, away);
  const urlFromCopy = indexOf(body, "await expect(page).toHaveURL(/[?&]sport=Basketball/", reload);
  const reloadWait = indexOf(body, WAIT, urlFromCopy);
  const readHadNoSport = indexOf(
    body,
    /expect\(\s*feedPrefs\.firstAnswerOnThisPageIncludes\(SPORT\),[^)]*\)\.toBe\(false\);/,
    reloadWait,
  );
  const savedPoll = indexOf(
    body,
    /\.poll\(\(\) => feedPrefs\.savedSportsInclude\(SPORT\), \{/,
    readHadNoSport,
  );
  const urlAfterRead = indexOf(body, '"/feed: sport still in the URL after the read"', savedPoll);
  const chipPressed = indexOf(
    body,
    /await expect\(feedSportChip\(page\), "[^"]*"\)\.toHaveAttribute\(\s*"aria-pressed",\s*"true",?\s*\)/,
    savedPoll,
  );
  const restoredCount = indexOf(body, "const restored = await countCards(page);", savedPoll);
  const countMatches = indexOf(
    body,
    "expect(restored, `${route}: restored count matches filtered count`).toBe(filtered);",
    restoredCount,
  );
  const noneUnexpected = indexOf(
    body,
    /expect\(feedPrefs\.unexpected\(\),[^)]*\)\.toBe\(\s*0,?\s*\);/,
    countMatches,
  );
  return {
    install,
    restoreSession,
    firstLoad,
    firstWait,
    baseline,
    refuse,
    pick,
    away,
    reload,
    urlFromCopy,
    reloadWait,
    readHadNoSport,
    urlAfterRead,
    chipPressed,
    restoredCount,
    countMatches,
    savedPoll,
    noneUnexpected,
  };
}

describe("filterbar-persistence spec: the order of the test's steps", () => {
  it("installs the stand-in as the test's first statement, on every route, before any page load", () => {
    expect(body).toMatch(
      /async \(\{ page \}\) => \{\s*const feedPrefs = await serveFeedPreferences\(page\);/,
    );
    const { install, restoreSession, firstLoad } = steps();
    expect(indexOf(body, /\bgoto\(/)).toBeGreaterThan(install);
    expect(restoreSession).toBeGreaterThan(install);
    expect(firstLoad).toBeGreaterThan(install);
    expect(enclosingIfs(bodyStart + install)).toEqual([]);
    // The route is registered, and awaited, before the stand-in is returned.
    const serve = specFunction("async function serveFeedPreferences(page: Page) {");
    expect(serve).toMatch(/\n {2}await page\.route\(FEED_PREFERENCES_URL, async \(route\) => \{/);
    expect(indexOf(serve, "await page.route(FEED_PREFERENCES_URL")).toBeLessThan(
      indexOf(serve, "\n  return {"),
    );
  });

  it("loads each tab with loadPage, which tells the stand-in once the new document has committed", () => {
    const load = specFunction("async function loadPage(");
    expect(load).toMatch(
      /\{\n {2}await page\.goto\(url, \{ waitUntil: "commit" \}\);\n {2}feedPrefs\.pageLoaded\(\);\n {2}await page\.waitForLoadState\("domcontentloaded"\);\n\}/,
    );
    // Both loads of the tab go through it; the page in between ("/") does not, so what it sends counts as the
    // previous page's.
    const { firstLoad, reload } = steps();
    expect(body.split(LOAD)).toHaveLength(3);
    expect(firstLoad).toBeLessThan(reload);
    expect(body.match(/\bgoto\(/g) ?? []).toHaveLength(1);
  });

  it("waits up to 15 s for a read answered to the page loaded last", () => {
    const wait = specFunction("async function waitForFeedPrefsRead(");
    expect(wait).toMatch(/\.poll\(\(\) => feedPrefs\.readsAnsweredOnThisPage\(\) > 0, \{/);
    expect(wait).toMatch(/timeout: 15_000,/);
    expect(wait).toMatch(/\.toBe\(true\);/);
  });

  it("waits for the feed's first read before the baseline count on the first load", () => {
    const { firstLoad, firstWait, baseline } = steps();
    expect(firstWait).toBeGreaterThan(firstLoad);
    expect(firstWait).toBeLessThan(baseline);
    expect(enclosingIfs(bodyStart + firstWait)).toEqual(['route === "/feed"']);
  });

  it("refuses saves on /feed from before the tap until the reload", () => {
    const { baseline, refuse, pick, away, reload } = steps();
    expect(refuse).toBeGreaterThan(baseline);
    expect(refuse).toBeLessThan(pick);
    expect(pick).toBeLessThan(away);
    expect(away).toBeLessThan(reload);
    expect(enclosingIfs(bodyStart + refuse)).toEqual(['route === "/feed"']);
    expect(body.split(REFUSE)).toHaveLength(2);
  });

  it("waits for the reloaded feed's first read before every restore assertion, all on /feed", () => {
    const s = steps();
    // The URL check that can pass on this device's copy alone stays, before the wait.
    expect(s.urlFromCopy).toBeLessThan(s.reloadWait);
    for (const [name, at] of Object.entries({
      readHadNoSport: s.readHadNoSport,
      urlAfterRead: s.urlAfterRead,
      chipPressed: s.chipPressed,
      restoredCount: s.restoredCount,
      countMatches: s.countMatches,
      savedPoll: s.savedPoll,
    })) {
      expect(at, name).toBeGreaterThan(s.reloadWait);
    }
    for (const [name, at] of Object.entries({
      reloadWait: s.reloadWait,
      readHadNoSport: s.readHadNoSport,
      urlAfterRead: s.urlAfterRead,
      chipPressed: s.chipPressed,
      savedPoll: s.savedPoll,
    })) {
      expect(enclosingIfs(bodyStart + at), name).toEqual(['route === "/feed"']);
    }
    // The saved-row check comes first: the page saves only after it has applied the answer, so the URL, chip and
    // count checks after it see the page after the answer, not this device's copy from before it.
    expect(s.savedPoll).toBeGreaterThan(s.readHadNoSport);
    for (const [name, at] of Object.entries({
      urlAfterRead: s.urlAfterRead,
      chipPressed: s.chipPressed,
      restoredCount: s.restoredCount,
    })) {
      expect(at, name).toBeGreaterThan(s.savedPoll);
    }
    // These hold on every route, and each test ends by asserting there was no request the stand-in did not serve.
    for (const at of [s.restoredCount, s.countMatches, s.noneUnexpected])
      expect(enclosingIfs(bodyStart + at)).toEqual([]);
    expect(s.noneUnexpected).toBeGreaterThan(s.countMatches);
  });

  it("checks the feed's own Basketball chip: in the Filter by sport group, by the sport's name", () => {
    const chip = specFunction("function feedSportChip(page: Page) {");
    expect(chip).toMatch(
      /return page\s*\.getByRole\("group", \{ name: "Filter by sport" \}\)\s*\.getByRole\("button", \{ name: new RegExp\(`\\\\b\$\{SPORT\}\\\\b`\) \}\)\s*\.first\(\);/,
    );
    expect(source).toMatch(/\nconst SPORT = "Basketball";\n/);
  });
});

describe("filterbar-persistence spec: nothing reaches the real table", () => {
  it("matches every request the app makes to the table, on any host", () => {
    const literal = /const FEED_PREFERENCES_URL = \/(.+)\/;\n/.exec(source);
    expect(literal, "FEED_PREFERENCES_URL is a regular expression literal").not.toBeNull();
    const pattern = new RegExp(literal![1]!);
    for (const url of [
      "https://project.supabase.co/rest/v1/feed_preferences?select=prefs%2Csaved_views%2Cupdated_at&user_id=eq.u1",
      "https://project.supabase.co/rest/v1/feed_preferences?select=prefs,saved_views,updated_at&user_id=eq.u1",
      "https://project.supabase.co/rest/v1/feed_preferences?on_conflict=user_id",
      "http://127.0.0.1:54321/rest/v1/feed_preferences",
      "http://localhost:54321/rest/v1/feed_preferences?user_id=eq.u1",
    ]) {
      expect(pattern.test(url), url).toBe(true);
    }
    for (const url of [
      "https://project.supabase.co/rest/v1/profiles?select=id",
      "https://project.supabase.co/rest/v1/feed_preferences_archive",
    ]) {
      expect(pattern.test(url), url).toBe(false);
    }
  });

  it("answers every request itself: no handler passes a request on", () => {
    expect(source.match(/\.route\(/g) ?? []).toHaveLength(1);
    expect(source).not.toMatch(/\.(continue|fallback|fetch)\(/);
    expect(source).not.toMatch(/\bunroute(All)?\(/);
    expect(source).not.toMatch(/routeFromHAR|routeWebSocket/);
    const serve = specFunction("async function serveFeedPreferences(page: Page) {");
    const handler = serve.slice(indexOf(serve, "await page.route(FEED_PREFERENCES_URL"));
    expect(handler).toMatch(/\n {4}return refuse\(route\);\n {2}\}\);/);
  });
});

// ---------- The stand-in, run ----------

type Fulfilled = {
  status: number;
  contentType?: string;
  headers?: Record<string, string>;
  body?: string;
};
type FakeRequest = {
  url: () => string;
  method: () => string;
  headers: () => Record<string, string>;
  postDataJSON: () => unknown;
  response: () => Promise<object | null>;
};
type FakeRoute = { request: () => FakeRequest; fulfill: (answer: Fulfilled) => Promise<void> };
type Handler = (route: FakeRoute) => Promise<void>;
type StandIn = {
  pageLoaded: () => void;
  readsAnsweredOnThisPage: () => number;
  firstAnswerOnThisPageIncludes: (sport: string) => boolean;
  refuseSavesUntilNextPageLoad: () => void;
  savesRefused: () => number;
  unexpected: () => number;
  savedSportsInclude: (sport: string) => boolean;
};
type SpecExports = {
  serveFeedPreferences: (page: object) => Promise<StandIn>;
  FEED_PREFERENCES_URL: RegExp;
};

/**
 * The spec's stand-in function and URL pattern, from the spec's own code: transpiled as it is, with an export added,
 * and run with a stub for @playwright/test (its tests are registered with the stub and skipped, as without a session).
 */
function loadStandIn(): SpecExports {
  const { outputText } = ts.transpileModule(
    `${specText}\nexport { serveFeedPreferences, FEED_PREFERENCES_URL };\n`,
    { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } },
  );
  const playwright = {
    test: Object.assign(() => {}, { skip: () => {} }),
    expect: () => {
      throw new Error("expect is not used by the stand-in");
    },
  };
  const requireStub = (name: string) => {
    if (name !== "@playwright/test") throw new Error(`the spec imports ${name}`);
    return playwright;
  };
  const module = { exports: {} as Record<string, unknown> };
  const run = runInThisContext(
    `(function (require, module, exports, process) {\n${outputText}\n})`,
    { filename: SPEC },
  ) as (...args: unknown[]) => void;
  run(requireStub, module, module.exports, { env: {} });
  return module.exports as unknown as SpecExports;
}

const ACCOUNT = "account-1";
const OTHER = "account-2";
const COLUMNS = "prefs, saved_views, updated_at";
const INITIAL_ROW = { prefs: {}, saved_views: [], updated_at: "2026-01-01T00:00:00.000Z" };

/**
 * A page with the stand-in installed, and a supabase-js client whose requests go through it as the page's would.
 * `setDelivery` decides whether, and when, an answer reaches the page: a request the page cancelled has no response.
 */
async function standInPage() {
  const { serveFeedPreferences, FEED_PREFERENCES_URL } = loadStandIn();
  let handler: Handler | null = null;
  const page = {
    route: async (pattern: RegExp, h: Handler) => {
      expect(pattern).toBe(FEED_PREFERENCES_URL);
      handler = h;
    },
  };
  const standIn = await serveFeedPreferences(page);
  expect(handler).not.toBeNull();
  const answered: Fulfilled[] = [];
  let deliver: () => Promise<object | null> = async () => ({});

  const viaStandIn = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    expect(FEED_PREFERENCES_URL.test(url), "the page's route matches the request").toBe(true);
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, name) => {
      headers[name] = value;
    });
    // What a browser sends when the request sets no Accept header.
    headers.accept ??= "*/*";
    const sentBody = typeof init?.body === "string" ? init.body : null;
    let answer: Fulfilled | null = null;
    const delivery = deliver;
    const request: FakeRequest = {
      url: () => url,
      method: () => init?.method ?? "GET",
      headers: () => headers,
      postDataJSON: () => (sentBody === null ? null : JSON.parse(sentBody)),
      response: () => delivery(),
    };
    await handler!({
      request: () => request,
      fulfill: async (a) => {
        expect(answer, "each request is answered once").toBeNull();
        answer = a;
      },
    });
    const a = answer as Fulfilled | null;
    expect(a, "each request is answered").not.toBeNull();
    answered.push(a!);
    const responseHeaders = new Headers(a!.headers ?? {});
    if (a!.contentType) responseHeaders.set("content-type", a!.contentType);
    return new Response(a!.body ? a!.body : null, { status: a!.status, headers: responseHeaders });
  };

  const client = createClient("https://project.supabase.co", "anon-key", {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    global: { fetch: viaStandIn as typeof fetch },
  });
  /** The feed's first read, as readRemotePrefs in src/hooks/use-feed-prefs-sync.ts makes it. */
  const read = (userId = ACCOUNT) =>
    client
      .from("feed_preferences")
      .select(COLUMNS)
      .eq("user_id", userId)
      .abortSignal(new AbortController().signal)
      .maybeSingle();
  /** A save, as writeRemotePrefs in src/hooks/use-feed-prefs-sync.ts makes it. */
  const save = (prefs: Record<string, unknown>, userId = ACCOUNT) =>
    client.from("feed_preferences").upsert(
      {
        user_id: userId,
        prefs,
        saved_views: [],
        updated_at: "2026-12-17T10:00:00.000Z",
      },
      { onConflict: "user_id" },
    );
  return {
    standIn,
    client,
    read,
    save,
    answered,
    setDelivery: (d: () => Promise<object | null>) => {
      deliver = d;
    },
  };
}

describe("filterbar-persistence spec: the stand-in, run against the app's requests", () => {
  it("starts as a saved row holding no sport, answered the way maybeSingle reads it", async () => {
    const { standIn, read, answered } = await standInPage();
    standIn.pageLoaded();
    const { data, error, status } = await read();
    expect(error).toBeNull();
    expect(status).toBe(200);
    // On the wire, PostgREST answers a GET with an array; maybeSingle takes its one element.
    expect(JSON.parse(answered.at(-1)!.body ?? "null")).toEqual([INITIAL_ROW]);
    expect(data).toEqual(INITIAL_ROW);
    expect(standIn.savedSportsInclude("Basketball")).toBe(false);
    expect(standIn.readsAnsweredOnThisPage()).toBe(1);
    expect(standIn.firstAnswerOnThisPageIncludes("Basketball")).toBe(false);
    expect(standIn.unexpected()).toBe(0);
  });

  it("stores the app's save and answers it as PostgREST answers an insert that returns nothing", async () => {
    const { standIn, read, save, answered } = await standInPage();
    const saved = await save({ preferredSports: ["Basketball"], sortBy: "soonest" });
    expect(saved.error).toBeNull();
    expect(saved.status).toBe(201);
    expect(answered.at(-1)!.body).toBe("");
    expect(standIn.savedSportsInclude("Basketball")).toBe(true);
    expect(standIn.savedSportsInclude("Soccer")).toBe(false);
    expect((await read()).data).toEqual({
      prefs: { preferredSports: ["Basketball"], sortBy: "soonest" },
      saved_views: [],
      updated_at: "2026-12-17T10:00:00.000Z",
    });
    await save({ preferredSports: ["Soccer"] });
    expect(standIn.savedSportsInclude("Basketball")).toBe(false);
    expect(standIn.unexpected()).toBe(0);
  });

  it("refuses the saves of the page loaded last, apart from unexpected requests, until the next page load", async () => {
    const { standIn, read, save } = await standInPage();
    standIn.pageLoaded();
    standIn.refuseSavesUntilNextPageLoad();
    const refused = await save({ preferredSports: ["Basketball"] });
    expect(refused.error).not.toBeNull();
    expect(refused.status).toBe(503);
    expect(standIn.savedSportsInclude("Basketball")).toBe(false);
    expect((await read()).data).toEqual(INITIAL_ROW);
    expect(standIn.savesRefused()).toBe(1);
    expect(standIn.unexpected()).toBe(0);
    // The next page's saves are stored.
    standIn.pageLoaded();
    const stored = await save({ preferredSports: ["Basketball"] });
    expect(stored.error).toBeNull();
    expect(standIn.savedSportsInclude("Basketball")).toBe(true);
    expect(standIn.savesRefused()).toBe(1);
  });

  it("counts a read only once its answer reached the page loaded last", async () => {
    const { standIn, read, save, setDelivery } = await standInPage();
    standIn.pageLoaded();
    // A read the page had cancelled: its answer is sent, but the request has no response.
    setDelivery(async () => null);
    await read();
    expect(standIn.readsAnsweredOnThisPage()).toBe(0);
    // A read from the previous page whose answer arrives once the next page has loaded.
    let arrive: ((response: object | null) => void) | null = null;
    setDelivery(() => new Promise((resolve) => (arrive = resolve)));
    // A query is sent once it is awaited or its then() is called.
    const late = read().then((result) => result);
    await expect.poll(() => arrive !== null).toBe(true);
    standIn.pageLoaded();
    arrive!({});
    await late;
    expect(standIn.readsAnsweredOnThisPage()).toBe(0);
    // This page's own read counts, and the row its first answer held is the one it answered with.
    setDelivery(async () => ({}));
    await save({ preferredSports: ["Basketball"] });
    await read();
    expect(standIn.readsAnsweredOnThisPage()).toBe(1);
    expect(standIn.firstAnswerOnThisPageIncludes("Basketball")).toBe(true);
    await save({ preferredSports: [] });
    await read();
    expect(standIn.readsAnsweredOnThisPage()).toBe(2);
    expect(standIn.firstAnswerOnThisPageIncludes("Basketball")).toBe(true);
    standIn.pageLoaded();
    expect(standIn.readsAnsweredOnThisPage()).toBe(0);
    expect(standIn.firstAnswerOnThisPageIncludes("Basketball")).toBe(false);
  });

  it("answers anything else with an error and counts it", async () => {
    const { standIn, client, read, save } = await standInPage();
    // The first account a request names is the one served.
    expect((await read()).error).toBeNull();
    const row = {
      user_id: ACCOUNT,
      prefs: {},
      saved_views: [],
      updated_at: "2026-12-17T10:00:00.000Z",
    };
    const others = [
      () => read(OTHER),
      () => save({}, OTHER),
      () => client.from("feed_preferences").select(COLUMNS).eq("user_id", ACCOUNT).single(),
      () => client.from("feed_preferences").select("prefs, secret").eq("user_id", ACCOUNT),
      () => client.from("feed_preferences").select(COLUMNS),
      () => client.from("feed_preferences").upsert(row, { onConflict: "user_id" }).select(),
      () => client.from("feed_preferences").insert(row),
      () => client.from("feed_preferences").update({ prefs: {} }).eq("user_id", ACCOUNT),
      () => client.from("feed_preferences").delete().eq("user_id", ACCOUNT),
    ];
    for (const [i, request] of others.entries()) {
      const { error, status } = await request();
      expect(error, String(i)).not.toBeNull();
      expect(status, String(i)).toBe(400);
      expect(standIn.unexpected(), String(i)).toBe(i + 1);
    }
    expect(standIn.savedSportsInclude("Basketball")).toBe(false);
    expect(standIn.savesRefused()).toBe(0);
  });
});
