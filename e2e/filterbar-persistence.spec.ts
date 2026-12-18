import { test, expect, type Page, type Route } from "@playwright/test";

/**
 * E2E: applying the FilterBar sport chip on Feed, Players, Teams, and Trainers writes the filter to the URL, and the
 * selection is restored when returning with a clean URL after full page loads ("/", then the tab).
 *
 * Players, Teams and Trainers restore it from localStorage (usePersistedSearch). The feed keeps it in its preferences
 * copy, and its save to the account waits FEED_PREFS_SAVE_DEBOUNCE_MS after the tap. On /feed, from the tap until the
 * next page load, the stand-in below refuses every save, so the tapped sport never reaches the account before the
 * reload, however long the page takes: its save is either never sent (the page went away during the wait, which runs
 * no cleanup) or sent and refused. On the reload the account's first read answers with the saved row, which has no
 * sport, and the feed must keep the tapped sport and save it (src/hooks/use-feed-prefs-sync.ts). So on /feed, once
 * that read has answered, the spec checks that it answered with a row without the sport, that the URL still has the
 * sport, that the chip shows as selected, that the count matches the filtered count, and that the reloaded page saved
 * the sport to the account.
 *
 * Every request to the account's feed_preferences table, on every route, is answered by a stand-in kept per test in
 * this process (serveFeedPreferences), so the spec neither depends on nor writes the shared fixture account's saved
 * row. It starts as a saved row holding no sport, the state the CI run hit. Players, Teams and Trainers make no such
 * request themselves; the stand-in is installed for them too because a signed-in load of "/" can open the feed.
 *
 * These tabs are behind AuthGate, so the test requires the fixture Supabase session env vars and skips otherwise.
 */

const SESSION_JSON = process.env.LOVABLE_BROWSER_SUPABASE_SESSION_JSON;
const STORAGE_KEY = process.env.LOVABLE_BROWSER_SUPABASE_STORAGE_KEY;

test.skip(
  !SESSION_JSON || !STORAGE_KEY,
  "Requires a signed-in Supabase session (LOVABLE_BROWSER_SUPABASE_* env vars).",
);

const SPORT = "Basketball";

/** Every request to the account's saved feed preferences (PostgREST), whatever its method or query. */
const FEED_PREFERENCES_URL = /\/rest\/v1\/feed_preferences(?:[?#]|$)/;

/** The table's columns, as the app reads and writes them. */
type FeedPreferencesRow = {
  user_id: string | null;
  prefs: Record<string, unknown>;
  saved_views: unknown[];
  updated_at: string;
};
const COLUMNS = ["user_id", "prefs", "saved_views", "updated_at"] as const;

/** The row the app's upsert carries: one object with every column. */
function isSentRow(value: unknown): value is FeedPreferencesRow & { user_id: string } {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  return (
    typeof row.user_id === "string" &&
    !!row.prefs &&
    typeof row.prefs === "object" &&
    !Array.isArray(row.prefs) &&
    Array.isArray(row.saved_views) &&
    typeof row.updated_at === "string"
  );
}

/**
 * A stand-in for the account's feed_preferences row, kept in this process for one test. It answers every request the
 * page makes to that table, so none reaches the real one:
 * - a GET for one account's row (`user_id=eq.<id>`) with the Accept header postgrest-js sends for maybeSingle on a GET
 *   (none of its own: maybeSingle sets no object media type there): the selected columns as a JSON array, `[row]`, or
 *   `[]` with no row, which postgrest-js turns into the row or null;
 * - the app's upsert (POST with `on_conflict=user_id`, `resolution=merge-duplicates`, no returned representation):
 *   stores the row it carries and answers 201 with an empty body, as PostgREST answers an insert that returns nothing;
 *   while saves are refused (`refuseSavesUntilNextPageLoad`), it stores nothing and answers 503 instead, counted in
 *   `savesRefused()`;
 * - anything else: an error status, counted in `unexpected()`, which each test asserts is zero at its end.
 * Only one account is served per test: the first one a request names.
 * Each request is taken as made by the page `loadPage` loaded last when the request reached the stand-in
 * (`pageLoaded`). A read counts for that page once its answer reached the page, and only while that page is still the
 * last one loaded. route.fulfill also resolves for a request the page had already cancelled, so the read's own
 * response decides: a cancelled request has none. Nothing here prints a user id, a token or a row.
 */
async function serveFeedPreferences(page: Page) {
  let row: FeedPreferencesRow | null = {
    user_id: null,
    prefs: {},
    saved_views: [],
    updated_at: "2026-01-01T00:00:00.000Z",
  };
  let account: string | null = null;
  /** How many pages `loadPage` has loaded so far. */
  let pageLoads = 0;
  /** Reads answered to the page loaded last, and the row the first of them answered with. */
  let readsOnThisPage = 0;
  let firstAnswerOnThisPage: FeedPreferencesRow | null = null;
  /** The page load whose saves are refused, or null while every save is stored. */
  let refusingSavesFrom: number | null = null;
  let savesRefused = 0;
  let unexpected = 0;

  const isAccount = (id: string) => {
    if (!id) return false;
    account ??= id;
    return id === account;
  };
  const refuse = async (route: Route) => {
    unexpected += 1;
    await route
      .fulfill({
        status: 400,
        contentType: "application/json",
        body: JSON.stringify({
          code: "E2E01",
          message: "Not served by this spec's feed preferences stand-in",
          details: null,
          hint: null,
        }),
      })
      .catch(() => {});
  };

  await page.route(FEED_PREFERENCES_URL, async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const headers = request.headers();
    const method = request.method();

    if (method === "GET") {
      const fromPage = pageLoads;
      const filter = url.searchParams.get("user_id") ?? "";
      const accept = headers["accept"] ?? "*/*";
      const columns = (url.searchParams.get("select") ?? "*").split(",");
      const known = columns.every((c) => c === "*" || (COLUMNS as readonly string[]).includes(c));
      if (
        !filter.startsWith("eq.") ||
        !isAccount(filter.slice(3)) ||
        !(accept === "*/*" || accept === "application/json") ||
        !known
      ) {
        return refuse(route);
      }
      const stored = row;
      const body = stored
        ? [
            Object.fromEntries(
              COLUMNS.filter((c) => columns.includes("*") || columns.includes(c)).map((c) => [
                c,
                c === "user_id" ? account : stored[c],
              ]),
            ),
          ]
        : [];
      const delivered = await route
        .fulfill({
          status: 200,
          contentType: "application/json; charset=utf-8",
          headers: { "content-range": body.length ? "0-0/*" : "*/*" },
          body: JSON.stringify(body),
        })
        .then(() => request.response())
        .then(
          (response) => response !== null,
          () => false,
        );
      if (delivered && fromPage === pageLoads) {
        readsOnThisPage += 1;
        if (readsOnThisPage === 1) firstAnswerOnThisPage = stored;
      }
      return;
    }

    if (method === "POST" && url.searchParams.get("on_conflict") === "user_id") {
      const fromPage = pageLoads;
      const prefer = headers["prefer"] ?? "";
      let sent: unknown;
      try {
        sent = request.postDataJSON();
      } catch {
        sent = undefined;
      }
      if (
        !prefer.includes("resolution=merge-duplicates") ||
        prefer.includes("return=representation") ||
        !isSentRow(sent) ||
        !isAccount(sent.user_id)
      ) {
        return refuse(route);
      }
      if (fromPage === refusingSavesFrom) {
        savesRefused += 1;
        await route
          .fulfill({
            status: 503,
            contentType: "application/json",
            body: JSON.stringify({
              code: "E2E02",
              message: "Saves are refused by this spec's feed preferences stand-in",
              details: null,
              hint: null,
            }),
          })
          .catch(() => {});
        return;
      }
      row = {
        user_id: sent.user_id,
        prefs: sent.prefs,
        saved_views: sent.saved_views,
        updated_at: sent.updated_at,
      };
      await route
        .fulfill({ status: 201, headers: { "content-range": "*/*" }, body: "" })
        .catch(() => {});
      return;
    }

    return refuse(route);
  });

  const includes = (stored: FeedPreferencesRow | null, sport: string) => {
    const sports = stored?.prefs.preferredSports;
    return Array.isArray(sports) && sports.includes(sport);
  };

  return {
    /** Called by `loadPage` once a new page has replaced the previous one: what comes next is that page's. */
    pageLoaded: () => {
      pageLoads += 1;
      readsOnThisPage = 0;
      firstAnswerOnThisPage = null;
    },
    /** How many reads of the row have reached the page loaded last. */
    readsAnsweredOnThisPage: () => readsOnThisPage,
    /** Whether the first read answered to the page loaded last held a row whose preferred sports include `sport`. */
    firstAnswerOnThisPageIncludes: (sport: string) => includes(firstAnswerOnThisPage, sport),
    /** Refuses every save made by the page loaded last, and by pages opened from it, until `loadPage` loads the next. */
    refuseSavesUntilNextPageLoad: () => {
      refusingSavesFrom = pageLoads;
    },
    /** How many saves it refused. */
    savesRefused: () => savesRefused,
    /** How many requests to the table it did not serve. */
    unexpected: () => unexpected,
    /** Whether the stored row's preferred sports include `sport`. */
    savedSportsInclude: (sport: string) => includes(row, sport),
  };
}
type FeedPreferencesStandIn = Awaited<ReturnType<typeof serveFeedPreferences>>;

/**
 * A full page load of `url`. The stand-in is told once the new document has replaced the previous one (the navigation
 * has committed), so every request that reaches it from then on is taken as the new page's. The previous page, which
 * can be a signed-in "/" that opened the feed, can send nothing after that. The new page's first read of the account's
 * saved preferences waits for its scripts, sign-in and the root gate's checks, so it reaches the stand-in later.
 */
async function loadPage(page: Page, feedPrefs: FeedPreferencesStandIn, url: string) {
  await page.goto(url, { waitUntil: "commit" });
  feedPrefs.pageLoaded();
  await page.waitForLoadState("domcontentloaded");
}

/**
 * Wait until the stand-in's answer to a read from the page loaded last (`loadPage`) has reached that page: the feed's
 * first read of the account's saved preferences on this page. The read waits for sign-in, so it is allowed the same
 * 15 s as the mount wait.
 */
async function waitForFeedPrefsRead(feedPrefs: FeedPreferencesStandIn) {
  await expect
    .poll(() => feedPrefs.readsAnsweredOnThisPage() > 0, {
      message: "the feed's first read of the account's saved preferences was answered",
      timeout: 15_000,
    })
    .toBe(true);
}

async function restoreSession(page: Page) {
  await page.goto("/", { waitUntil: "domcontentloaded" });
  await page.evaluate(
    ([k, v]) => window.localStorage.setItem(k!, v!),
    [STORAGE_KEY!, SESSION_JSON!],
  );
  // Clear any leftover persisted filter selections from earlier runs.
  await page.evaluate(() => {
    for (const k of [
      "openrun:teams-search",
      "openrun:trainers-search",
      "openrun:players-search",
      "openrun.feedPrefs.v1",
    ]) {
      try {
        window.localStorage.removeItem(k);
      } catch {
        /* ignore */
      }
    }
  });
}

async function countCards(page: Page): Promise<number> {
  // Feed/Players/Teams/Trainers render each result as an anchor link. This
  // covers grid, list, and map-off density variants without depending on
  // internal CSS class names.
  return await page
    .locator(
      'a[href^="/games/"], a[href^="/players/"], a[href^="/teams/"], a[href^="/trainers/"], a[href^="/u/"]',
    )
    .count();
}

/**
 * Wait until the tab's member page has mounted. PreviewGate keeps it unmounted
 * until a signed-in user is known, and the root AuthGate holds it behind a
 * loader until its age and account-type checks answer (each allowed up to
 * 5 s). usePersistedSearch only restores once the page mounts, so this is the
 * earliest moment a restored filter can be in the URL. The signed-out preview
 * draws its chips and buttons as inert spans, so a button role here means the
 * real page.
 */
async function waitForTabMounted(page: Page, route: string) {
  if (route === "/feed" || route === "/players") {
    // Feed and Players render SportChips inline.
    await page
      .getByRole("button", { name: new RegExp(`\\b${SPORT}\\b`) })
      .first()
      .waitFor({ state: "visible", timeout: 15_000 });
  } else {
    await page
      .getByRole("button", { name: "Filters", exact: true })
      .waitFor({ state: "visible", timeout: 15_000 });
  }
}

/** The sport's chip in the feed's inline SportChips row, which sets aria-pressed on the selected chip. */
function feedSportChip(page: Page) {
  return page
    .getByRole("group", { name: "Filter by sport" })
    .getByRole("button", { name: new RegExp(`\\b${SPORT}\\b`) })
    .first();
}

async function pickSport(page: Page, route: string) {
  // Feed and Players render SportChips inline; Teams and Trainers house
  // them inside the Filters bottom sheet — open it first.
  if (route === "/teams" || route === "/trainers") {
    await page.getByRole("button", { name: "Filters" }).click();
  }
  const chip = page.getByRole("button", { name: new RegExp(`\\b${SPORT}\\b`) }).first();
  await chip.waitFor({ state: "visible", timeout: 15_000 });
  await chip.click();
  await expect(page).toHaveURL(/[?&]sport=Basketball/, { timeout: 5_000 });
  // Close the sheet if it's still open so it doesn't cover cards.
  await page.keyboard.press("Escape").catch(() => {});
}

for (const route of ["/feed", "/players", "/teams", "/trainers"] as const) {
  test(`FilterBar sport filter updates results and persists on ${route}`, async ({ page }) => {
    // Installed before the first page load, on every route, so no request from this spec reaches the real table.
    const feedPrefs = await serveFeedPreferences(page);
    await restoreSession(page);
    await loadPage(page, feedPrefs, route);
    await page.waitForLoadState("networkidle").catch(() => {});
    await waitForTabMounted(page, route);
    // The feed shows the account's saved preferences only once its first read has answered.
    if (route === "/feed") await waitForFeedPrefsRead(feedPrefs);

    const baseline = await countCards(page);

    // On /feed, the tapped sport must not reach the account before the reload, whatever the timing: the reloaded
    // feed's first read then answers with a row without it, and that page must keep it and save it itself.
    if (route === "/feed") feedPrefs.refuseSavesUntilNextPageLoad();
    await pickSport(page, route);
    await page.waitForTimeout(500);
    const filtered = await countCards(page);
    expect(filtered, `${route}: filtered <= baseline`).toBeLessThanOrEqual(baseline);

    // Navigate away and back with a *clean* URL. usePersistedSearch must
    // restore the sport param from localStorage. These are full page loads,
    // which run no React cleanup: on /feed a save still in its wait is never
    // sent, and one already sent was refused.
    await page.goto("/", { waitUntil: "domcontentloaded" });
    await loadPage(page, feedPrefs, route);
    // The member page (and with it the restore) only mounts once sign-in and
    // the root gate's age and account-type checks have answered — the same
    // wait the first visit gets. Asserting on the URL before that measured
    // how fast those checks were, not whether the filter was restored.
    await waitForTabMounted(page, route);
    await expect(page).toHaveURL(/[?&]sport=Basketball/, { timeout: 5_000 });
    // On /feed the URL above can come from this device's copy before the account's first read answers. What
    // follows checks the page after that read has answered with the saved row, which has no sport.
    if (route === "/feed") {
      await waitForFeedPrefsRead(feedPrefs);
      expect(
        feedPrefs.firstAnswerOnThisPageIncludes(SPORT),
        "/feed: the reloaded feed's first read answered with a saved row without the sport",
      ).toBe(false);
      // The restored change is saved to the account, by the reloaded page: saves from before the reload were refused.
      // The page saves only after it has applied that answer, so once the stand-in holds the sport, the checks below
      // see the page as it is after the answer, not this device's copy from before it.
      await expect
        .poll(() => feedPrefs.savedSportsInclude(SPORT), {
          message: "/feed: the restored sport was saved to the account",
          timeout: 10_000,
        })
        .toBe(true);
    }
    await page.waitForTimeout(400);
    if (route === "/feed") {
      await expect(page, "/feed: sport still in the URL after the read").toHaveURL(
        /[?&]sport=Basketball/,
        { timeout: 5_000 },
      );
      await expect(feedSportChip(page), "/feed: chip shows as selected").toHaveAttribute(
        "aria-pressed",
        "true",
      );
    }
    const restored = await countCards(page);
    expect(restored, `${route}: restored count matches filtered count`).toBe(filtered);
    expect(feedPrefs.unexpected(), "requests to feed_preferences the stand-in did not serve").toBe(
      0,
    );
  });
}
