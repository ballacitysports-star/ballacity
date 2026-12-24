import { test, expect, type BrowserContext, type Page } from "@playwright/test";
import { stubRiskAcknowledged } from "./helpers/risk-ack";
import { answerSessionChecks } from "./helpers/signed-in";
import {
  ensureNotJoined,
  joinFreeRun,
  leaveFreeRun,
  leaveIfJoinedViaApi,
} from "./helpers/realtime-join";
import {
  mapSpotsPill,
  mapViewUrlFor,
  profileGamesHeading,
  readCardJoinedCount,
  readMapSpotsLeft,
} from "./helpers/realtime-counters";
import { ROSTER_TEST_TIMEOUT_MS, SURFACES_BUDGET_MS } from "./helpers/surface-load-core";
import { RealtimeDiagnostics, beforeAfter, linkToGameShown } from "./helpers/realtime-diagnostics";
import {
  rosterHeaderCapacity,
  rosterHeaderCount,
  type Change,
  type ObserverSpec,
} from "./helpers/realtime-diagnostics-core";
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
 * E2E: when a participant joins from another device, the roster list and
 * "Joined X/Max" counter badges must update in real time on every open
 * surface of a second device without a refresh — game detail (roster list
 * + spots counter), feed card, discover map card, and profile upcoming.
 * (Discover is now the feed's Map view; `/discover` redirects to `/feed`.)
 *
 * Two independent BrowserContexts model two devices, each with its own
 * websocket. Auto-skips without a restored Supabase session. Since we only
 * have one authenticated identity available, both "devices" sign in as the
 * same user; realtime propagation is still exercised end-to-end because the
 * `game_participants` INSERT fans out over a distinct socket for context A.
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
  // Start un-joined for this game so the join action is meaningful.
  await page.evaluate(() => window.localStorage.removeItem("openrun.joinedGameIds.v1"));
}

async function readSpotsFromDetail(page: Page): Promise<string | null> {
  // Roster header on the detail page renders as "Roster (X/Y)".
  const header = page.getByText(/Roster \(\d+\/\d+\)/).first();
  if ((await header.count()) === 0) return null;
  return (await header.textContent())?.trim() ?? null;
}

test("another device joining updates roster + counters on feed, map, detail, profile", async ({
  browser,
}) => {
  // Device A's four first loads share SURFACES_BUDGET_MS (see below); a normal pass still takes ~14 s.
  test.setTimeout(ROSTER_TEST_TIMEOUT_MS);
  // The join and the leave each run as a diagnosed step (helpers/realtime-diagnostics.ts): from B's
  // action until A's waits end it follows B's game_participants writes, the database's own count and
  // the realtime frames on each of A's tabs, and prints them, classified, only if the step fails. It
  // changes no wait and no timeout, and rethrows the step's own error.
  const diag = new RealtimeDiagnostics({
    spec: "join-cross-device-roster",
    gameId: GAME_ID,
    testTimeoutMs: ROSTER_TEST_TIMEOUT_MS,
  });

  // --- Device A: passive observer with four surfaces open ---
  const deviceA = await browser.newContext();
  const bootA = await deviceA.newPage();
  await restoreSession(deviceA, bootA);
  await bootA.close();

  const aDetail = await deviceA.newPage();

  await answerSessionChecks(aDetail);
  await trackRequests(aDetail, { name: "detail" });
  diag.followFrames(aDetail, "aDetail");
  const aFeed = await deviceA.newPage();
  await answerSessionChecks(aFeed);
  await trackRequests(aFeed, { name: "feed" });
  diag.followFrames(aFeed, "aFeed");
  const aMap = await deviceA.newPage();
  await answerSessionChecks(aMap);
  await trackRequests(aMap, { name: "map" });
  diag.followFrames(aMap, "aMap");
  const aProfile = await deviceA.newPage();
  await answerSessionChecks(aProfile);
  await trackRequests(aProfile, { name: "profile" });
  diag.followFrames(aProfile, "aProfile");

  // --- Device B: joiner ---
  const deviceB = await browser.newContext();
  const bootB = await deviceB.newPage();
  await restoreSession(deviceB, bootB);
  await bootB.close();
  const bDetail = await deviceB.newPage();
  await answerSessionChecks(bDetail);
  await stubRiskAcknowledged(bDetail);
  await trackRequests(bDetail, { name: "Device B detail" });

  // After the join, what changes on Device A has to arrive over realtime: none of its tabs may
  // reload or navigate from then on.
  const afterJoin = watchNavigations({
    detail: aDetail,
    feed: aFeed,
    map: aMap,
    profile: aProfile,
  });
  const firstLoads = new FirstLoadLog();

  try {
    // Device B starts un-joined: if a prior run left this account on the
    // roster, leave first (before Device A reads its baselines) so the join
    // under test produces a real INSERT.
    await bDetail.goto(`/games/${GAME_ID}`, { waitUntil: "domcontentloaded" });
    await ensureNotJoined(bDetail);

    // The feed and the map are filtered to this game by its title, so its card
    // is on screen (and is the map's active bottom card) whatever else exists.
    const title = (await bDetail.getByRole("heading", { level: 1 }).first().textContent())?.trim();
    expect(title, "game page should name the game").toBeTruthy();

    // Open Device A's surfaces one at a time, each until it shows the game.
    //
    // Opened together, four boots shared the browser's six connections to the dev
    // server and its single thread (on CI, main run 1332, the game page had not
    // drawn its roster after 15 s while the sandbox answered in milliseconds), so
    // they open in turn. Each is still a cold boot of the dev app, about 550
    // module requests with the HTTP cache off (page.route turns it off), and in a
    // slow CI window one boot can take several times its usual 2 s: a fixed 15 or
    // 20 s per surface then failed with nothing but "never rendered" (runs 1462,
    // 1586, 1599), while everything after the join ran at its usual speed.
    //
    // So the four share SURFACES_BUDGET_MS, each try gets up to 30 s, and a
    // surface is reloaded at most once, and only when the app had not booted or
    // was still waiting on a request; a page that settled without the game fails
    // at once. A failure says what the page showed and which requests were open
    // (helpers/surface-load-core.ts). All four are open before the join, and none
    // is reloaded or navigated after it, so what changes on them afterwards still
    // arrives over realtime.
    const deadline = Date.now() + SURFACES_BUDGET_MS;
    await openSurface(aDetail, {
      name: "Device A's game page roster",
      short: "detail",
      url: `/games/${GAME_ID}`,
      deadline,
      log: firstLoads,
      ready: () =>
        aDetail
          .getByText(/Roster \(\d+\/\d+\)/)
          .first()
          .isVisible(),
    });
    await openSurface(aFeed, {
      name: "Device A's feed card counter for the game",
      short: "feed",
      url: `/feed?q=${encodeURIComponent(title!)}`,
      deadline,
      log: firstLoads,
      facts: (page) => feedFacts(page, GAME_ID),
      ready: async () => (await readCardJoinedCount(aFeed, GAME_ID)) !== null,
    });
    await openSurface(aMap, {
      name: "Device A's map spots pill for the game",
      short: "map",
      url: mapViewUrlFor(title!),
      deadline,
      log: firstLoads,
      facts: (page) => feedFacts(page, GAME_ID),
      ready: async () =>
        (await mapSpotsPill(aMap, GAME_ID).isVisible()) &&
        (await readMapSpotsLeft(aMap, GAME_ID)) !== null,
    });
    // The profile has drawn its lists before the join, so the game appearing
    // there afterwards is the realtime update, not its first load.
    await openSurface(aProfile, {
      name: "Device A's profile games heading",
      short: "profile",
      url: "/profile",
      deadline,
      log: firstLoads,
      facts: profileFacts,
      ready: () => profileGamesHeading(aProfile).isVisible(),
    });
    const beforeRoster = await readSpotsFromDetail(aDetail);
    const beforeJoined = rosterHeaderCount(beforeRoster);
    expect(beforeJoined, "the game page should show its roster count").not.toBeNull();
    const beforeFeed = (await readCardJoinedCount(aFeed, GAME_ID))!;
    const beforeMap = await readMapSpotsLeft(aMap, GAME_ID);
    expect(beforeMap, "map card should show a spots count").not.toBeNull();

    // What a failed step reads off every tab, with what each showed before the join and should
    // show after it (the other way round for the leave), and for the map's spots left the game's
    // capacity (the header's Y), so a failure can set it against the database's count. Read only if
    // the step fails.
    const observers = (change: Change): ObserverSpec[] => [
      {
        key: "aDetail",
        read: async () => rosterHeaderCount(await readSpotsFromDetail(aDetail)),
        ...beforeAfter(change, beforeJoined!, beforeJoined! + 1),
      },
      {
        key: "aFeed",
        read: () => readCardJoinedCount(aFeed, GAME_ID),
        ...beforeAfter(change, beforeFeed, beforeFeed + 1),
      },
      {
        key: "aMap",
        read: () => readMapSpotsLeft(aMap, GAME_ID),
        ...beforeAfter(change, beforeMap!, beforeMap! - 1),
        capacity: rosterHeaderCapacity(beforeRoster),
      },
      {
        key: "aProfile",
        read: () => linkToGameShown(aProfile, GAME_ID),
        ...beforeAfter(change, false, true),
      },
      {
        key: "bDetail",
        read: async () => rosterHeaderCount(await readSpotsFromDetail(bDetail)),
        ...beforeAfter(change, beforeJoined!, beforeJoined! + 1),
      },
    ];

    await diag.step(
      { step: "join", change: "join", actor: bDetail, observers: observers("join") },
      async (step) => {
        // Device B joins (through the "Join this game?" confirmation) and flips locally.
        afterJoin.arm();
        await joinFreeRun(bDetail);
        step.flipped();

        // --- Realtime propagation to Device A ---

        // 1. Detail: the roster header count goes up by exactly one (a count that went up by two,
        // or changed any other way, is not the join arriving).
        step.waitingOn("aDetail");
        await expect
          .poll(async () => rosterHeaderCount(await readSpotsFromDetail(aDetail)), {
            timeout: 20_000,
            message: "detail roster header did not go up by one on Device A",
          })
          .toBe(beforeJoined! + 1);

        // 2. Feed card: one more player joined.
        step.waitingOn("aFeed");
        await expect
          .poll(async () => await readCardJoinedCount(aFeed, GAME_ID), {
            timeout: 20_000,
            message: "feed card counter did not update on Device A",
          })
          .toBe(beforeFeed + 1);

        // 3. Map surface: the bottom card's spots pill has one spot fewer.
        step.waitingOn("aMap");
        await expect
          .poll(async () => await readMapSpotsLeft(aMap, GAME_ID), {
            timeout: 20_000,
            message: "map card counter did not update on Device A",
          })
          .toBe(beforeMap! - 1);

        // 4. Profile: because both devices are the same user, joining from B
        // also puts the game in this user's upcoming list on A via realtime.
        step.waitingOn("aProfile");
        await expect(aProfile.locator(`a[href*="/games/${GAME_ID}"]`).first()).toBeVisible({
          timeout: 20_000,
        });
      },
    );

    expect(
      afterJoin.navigations(),
      "no Device A surface may reload or navigate after the join",
    ).toEqual([]);

    // --- Reverse: leave from B and confirm Device A tears back down ---
    await diag.step(
      { step: "leave", change: "leave", actor: bDetail, observers: observers("leave") },
      async (step) => {
        await leaveFreeRun(bDetail);
        step.flipped();

        step.waitingOn("aDetail");
        await expect
          .poll(async () => await readSpotsFromDetail(aDetail), {
            timeout: 20_000,
            message: "detail roster header did not revert after leave on Device A",
          })
          .toBe(beforeRoster);
      },
    );
    expect(
      afterJoin.navigations(),
      "no Device A surface may reload or navigate after the join",
    ).toEqual([]);
  } catch (e) {
    // A check after the join failed: add what each Device A surface showed and its requests
    // (whether its realtime socket was open among them), and whether any of its tabs navigated.
    if (afterJoin.armed && e instanceof Error)
      e.message += `\n\nDevice A's surfaces:\n${await describeSurfaces({
        detail: { page: aDetail },
        feed: { page: aFeed, facts: (page) => feedFacts(page, GAME_ID) },
        map: { page: aMap, facts: (page) => feedFacts(page, GAME_ID) },
        profile: { page: aProfile, facts: profileFacts },
      })}\n${afterJoin.summary()}`;
    throw e;
  } finally {
    diag.dispose();
    firstLoads.print();
    await leaveIfJoinedViaApi(bDetail);
    await deviceA.close();
    await deviceB.close();
  }
});
