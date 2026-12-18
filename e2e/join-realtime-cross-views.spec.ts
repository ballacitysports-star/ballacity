import { test, expect, type BrowserContext, type Page } from "@playwright/test";
import { stubRiskAcknowledged } from "./helpers/risk-ack";
import { answerSessionChecks } from "./helpers/signed-in";
import {
  ensureNotJoined,
  joinCta,
  joinFreeRun,
  leaveFreeRun,
  leaveIfJoinedViaApi,
} from "./helpers/realtime-join";
import { profileGamesHeading, readCardJoinedCount } from "./helpers/realtime-counters";
import { crossDeviceTestTimeoutMs, surfacesBudgetMs } from "./helpers/surface-load-core";
import { RealtimeDiagnostics, beforeAfter, linkToGameShown } from "./helpers/realtime-diagnostics";
import type { Change, ObserverSpec } from "./helpers/realtime-diagnostics-core";
import {
  FirstLoadLog,
  describeSurfaces,
  feedFacts,
  openSurface,
  profileFacts,
  trackRequests,
  watchNavigations,
} from "./helpers/surface-load";

/**
 * E2E: joining a game from the game-detail view must propagate in real time
 * to every other open surface for the same user — feed card ("Joined"
 * badge), discover map bottom sheet (spots counter), profile "Upcoming"
 * list, and the game-detail sticky CTA itself.
 *
 * Uses one Supabase-authenticated browser context with multiple tabs so
 * we exercise the `game_participants` postgres_changes subscription in
 * `src/lib/games-store.ts`, not just local `useSyncExternalStore` updates.
 *
 * Auto-skips without a restored Supabase session.
 */

const SESSION_JSON = process.env.LOVABLE_BROWSER_SUPABASE_SESSION_JSON;
const STORAGE_KEY = process.env.LOVABLE_BROWSER_SUPABASE_STORAGE_KEY;
const COOKIES_JSON = process.env.LOVABLE_BROWSER_SUPABASE_COOKIES_JSON;

test.skip(
  !SESSION_JSON || !STORAGE_KEY,
  "Requires a signed-in Supabase session (LOVABLE_BROWSER_SUPABASE_* env vars).",
);

// Free, no-approval game seeded by e2e/global-setup.ts (g1).
const GAME_ID = "g1";

async function restoreSession(ctx: BrowserContext, page: Page) {
  // Answer the session checks every load starts (GET /auth/v1/user and the root gate's age, onboarding and
  // child-status server functions) from the injected session, as the other signed-in game-page specs do
  // (helpers/signed-in.ts): they are not what this spec is about, and on a cold boot they wait on the shared
  // sandbox's auth server before the page reads anything.
  await answerSessionChecks(page);
  if (COOKIES_JSON) {
    try {
      const saved = JSON.parse(COOKIES_JSON) as Parameters<BrowserContext["addCookies"]>[0];
      const cookies = saved.map((c) => ({
        ...c,
        url: "http://localhost:8080",
      }));
      await ctx.addCookies(cookies);
    } catch {
      /* ignore malformed */
    }
  }
  await page.goto("/", { waitUntil: "domcontentloaded" });
  await page.evaluate(
    ([key, value]) => window.localStorage.setItem(key!, value!),
    [STORAGE_KEY!, SESSION_JSON!],
  );
}

async function clearJoinedState(page: Page) {
  // Ensure the viewer starts un-joined for this game on every tab.
  await page.evaluate(() => window.localStorage.removeItem("openrun.joinedGameIds.v1"));
}

test("joining from game detail updates feed, profile, and detail CTA in real time", async ({
  browser,
}) => {
  // The feed's and the profile's first loads share surfacesBudgetMs(2) (see below).
  test.setTimeout(crossDeviceTestTimeoutMs(2));
  // The join and the leave each run as a diagnosed step (helpers/realtime-diagnostics.ts): from the
  // game page's action until the other tabs' waits end it follows the page's game_participants
  // writes, the database's own count and the realtime frames on the feed and the profile, and prints
  // them, classified, only if the step fails. It changes no wait and no timeout, and rethrows the
  // step's own error.
  const diag = new RealtimeDiagnostics({
    spec: "join-realtime-cross-views",
    gameId: GAME_ID,
    testTimeoutMs: crossDeviceTestTimeoutMs(2),
  });
  const ctx = await browser.newContext();

  // Seed session on a bootstrap page so every subsequent tab inherits it.
  const boot = await ctx.newPage();
  await restoreSession(ctx, boot);
  await clearJoinedState(boot);
  await boot.close();

  const detailPage = await ctx.newPage();

  await answerSessionChecks(detailPage);
  await stubRiskAcknowledged(detailPage);
  await trackRequests(detailPage, { name: "detail" });
  const feedPage = await ctx.newPage();
  await answerSessionChecks(feedPage);
  await trackRequests(feedPage, { name: "feed" });
  diag.followFrames(feedPage, "feed");
  const profilePage = await ctx.newPage();
  await answerSessionChecks(profilePage);
  await trackRequests(profilePage, { name: "profile" });
  diag.followFrames(profilePage, "profile");

  // After the join, what changes on the feed and the profile has to arrive over realtime: neither
  // tab may reload or navigate from then on.
  const afterJoin = watchNavigations({ feed: feedPage, profile: profilePage });
  const firstLoads = new FirstLoadLog();

  try {
    // Start un-joined: if a prior run left this account on the roster, leave
    // first, before the other surfaces load their baselines.
    await detailPage.goto(`/games/${GAME_ID}`, { waitUntil: "domcontentloaded" });
    await ensureNotJoined(detailPage);

    // Land each other surface BEFORE the join, so realtime is the mechanism
    // under test (not a fresh page load).
    // The feed is filtered to this game's title so its card is on screen.
    const title = (
      await detailPage.getByRole("heading", { level: 1 }).first().textContent()
    )?.trim();
    expect(title, "game page should name the game").toBeTruthy();

    // --- Baseline: viewer is NOT joined on any surface ---
    await expect(joinCta(detailPage)).toBeVisible({ timeout: 15_000 });

    // The feed, then the profile, each opened once the one before has drawn.
    // Opened together, the two app boots share the dev server with each other
    // (and with the game page, which reloads its data when they sign in), and
    // on CI (PR run 1334) the feed had not drawn its card 15 s later while the
    // backend answered every request in milliseconds. See the same change in
    // join-cross-device-roster.spec.ts. As there, the two share one first-load
    // budget, and each is reloaded at most once, only while it was still
    // booting or waiting on a request (helpers/surface-load-core.ts).
    //
    // Feed card for this game shouldn't show a "Joined" pill yet. Cards link
    // to /games/<id> and carry the title as a heading; the "Needs you now"
    // row that appears once joined links there too, but has no heading.
    const deadline = Date.now() + surfacesBudgetMs(2);
    const feedCard = feedPage
      .locator(`a[href="/games/${GAME_ID}"]`)
      .filter({ has: feedPage.getByRole("heading", { level: 3 }) })
      .first();
    await openSurface(feedPage, {
      name: "The feed's card for the game",
      short: "feed",
      url: `/feed?q=${encodeURIComponent(title!)}`,
      deadline,
      log: firstLoads,
      facts: (page) => feedFacts(page, GAME_ID),
      ready: () => feedCard.isVisible(),
    });
    // The badge is its own element reading exactly "Joined".
    await expect(feedCard.getByText(/^Joined$/)).toHaveCount(0);

    // Profile "Upcoming" list shouldn't include the game yet. Counted once the
    // member page has drawn its lists, so an empty count means something.
    await openSurface(profilePage, {
      name: "The profile's games heading",
      short: "profile",
      url: "/profile",
      deadline,
      log: firstLoads,
      facts: profileFacts,
      ready: () => profileGamesHeading(profilePage).isVisible(),
    });
    const profileCardBefore = profilePage.locator(`a[href*="/games/${GAME_ID}"]`);
    expect(await profileCardBefore.count()).toBe(0);

    // What a failed step reads off the other tabs, with what each showed before the join and should
    // show after it (the other way round for the leave); the feed card's count is only printed.
    // Read only if the step fails.
    const observers = (change: Change): ObserverSpec[] => [
      {
        key: "feedBadge",
        read: async () => (await feedCard.getByText(/^Joined$/).count()) > 0,
        ...beforeAfter(change, false, true),
      },
      {
        key: "profileLink",
        read: () => linkToGameShown(profilePage, GAME_ID),
        ...beforeAfter(change, false, true),
      },
      {
        key: "feedCount",
        read: () => readCardJoinedCount(feedPage, GAME_ID),
        before: null,
        expected: null,
      },
    ];

    // --- Action: join from the detail page (through "Join this game?") ---
    await diag.step(
      { step: "join", change: "join", actor: detailPage, observers: observers("join") },
      async (step) => {
        // Detail page flips locally (same tab, sync store update).
        afterJoin.arm();
        await joinFreeRun(detailPage);
        step.flipped();

        // --- Realtime propagation to other tabs ---
        // Feed: the "Joined" badge is rendered inside the card image overlay.
        step.waitingOn("feedBadge");
        await expect(feedCard.getByText(/^Joined$/).first()).toBeVisible({ timeout: 15_000 });

        // Profile: the game must appear in the upcoming list via realtime.
        step.waitingOn("profileLink");
        await expect(profilePage.locator(`a[href*="/games/${GAME_ID}"]`).first()).toBeVisible({
          timeout: 15_000,
        });
      },
    );

    expect(
      afterJoin.navigations(),
      "neither the feed nor the profile may reload or navigate after the join",
    ).toEqual([]);

    // --- Reverse: leave and confirm state clears everywhere ---
    await diag.step(
      { step: "leave", change: "leave", actor: detailPage, observers: observers("leave") },
      async (step) => {
        await leaveFreeRun(detailPage);
        step.flipped();

        step.waitingOn("profileLink");
        await expect
          .poll(async () => await profilePage.locator(`a[href*="/games/${GAME_ID}"]`).count(), {
            timeout: 15_000,
            message: "profile still shows joined game after leaving",
          })
          .toBe(0);

        step.waitingOn("feedBadge");
        await expect(feedCard.getByText(/^Joined$/)).toHaveCount(0, { timeout: 15_000 });
      },
    );
    expect(
      afterJoin.navigations(),
      "neither the feed nor the profile may reload or navigate after the join",
    ).toEqual([]);
  } catch (e) {
    // A check after the join failed: add what the feed and the profile showed and their requests
    // (whether their realtime socket was open among them), and whether either tab navigated.
    if (afterJoin.armed && e instanceof Error)
      e.message += `\n\nThe other tabs:\n${await describeSurfaces({
        feed: { page: feedPage, facts: (page) => feedFacts(page, GAME_ID) },
        profile: { page: profilePage, facts: profileFacts },
      })}\n${afterJoin.summary()}`;
    throw e;
  } finally {
    diag.dispose();
    firstLoads.print();
    await leaveIfJoinedViaApi(detailPage);
    await ctx.close();
  }
});
