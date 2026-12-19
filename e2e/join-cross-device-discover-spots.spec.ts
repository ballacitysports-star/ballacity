import { test, expect, type BrowserContext, type Page } from "@playwright/test";
import { stubRiskAcknowledged } from "./helpers/risk-ack";
import { answerSessionChecks } from "./helpers/signed-in";
import {
  ensureNotJoined,
  joinFreeRun,
  leaveFreeRun,
  leaveIfJoinedViaApi,
} from "./helpers/realtime-join";
import { mapSpotsPill, mapViewUrlFor, readMapSpotsLeft } from "./helpers/realtime-counters";
import { crossDeviceTestTimeoutMs, surfacesBudgetMs } from "./helpers/surface-load-core";
import {
  FirstLoadLog,
  describeSurfaces,
  feedFacts,
  openSurface,
  trackRequests,
  watchNavigations,
} from "./helpers/surface-load";

/**
 * E2E: joining a game from a second device must instantly refresh the
 * Discover map's bottom "N spots" pill on the observing device via realtime
 * (see `src/lib/game-participants-store.ts`, consumed by the map's bottom card
 * in `src/components/PlayMapView.tsx`). Discover is now the feed's Map view:
 * `/discover` redirects to `/feed`, so the observer opens `/feed?view=map`.
 *
 * Two BrowserContexts model two devices, each with its own websocket.
 * Auto-skips without a restored Supabase session. Both "devices" sign in
 * as the same identity — realtime is still exercised because context A's
 * socket receives the INSERT fanned out from context B's write.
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
  await page.evaluate(() => window.localStorage.removeItem("openrun.joinedGameIds.v1"));
}

test("Discover bottom card 'N spots' pill refreshes instantly when another device joins", async ({
  browser,
}) => {
  // The map's first load has surfacesBudgetMs(1) (see below).
  test.setTimeout(crossDeviceTestTimeoutMs(1));

  // --- Device A: observer on the Discover map ---
  const deviceA = await browser.newContext();
  const bootA = await deviceA.newPage();
  await restoreSession(deviceA, bootA);
  await bootA.close();
  const aDiscover = await deviceA.newPage();
  await answerSessionChecks(aDiscover);
  await trackRequests(aDiscover, { name: "map" });

  // --- Device B: joiner on the game detail page ---
  const deviceB = await browser.newContext();
  const bootB = await deviceB.newPage();
  await restoreSession(deviceB, bootB);
  await bootB.close();
  const bDetail = await deviceB.newPage();
  await answerSessionChecks(bDetail);
  await stubRiskAcknowledged(bDetail);
  await trackRequests(bDetail, { name: "Device B detail" });

  // After the join, the pill has to change over realtime: the map may not reload or navigate.
  const afterJoin = watchNavigations({ map: aDiscover });
  const firstLoads = new FirstLoadLog();

  try {
    // Device B starts un-joined: if a prior run left this account on the
    // roster, leave first (before Device A reads its baseline) so the join
    // under test produces a real INSERT.
    await bDetail.goto(`/games/${GAME_ID}`, { waitUntil: "domcontentloaded" });
    await ensureNotJoined(bDetail);

    // Device A: the map view, filtered to the target game so its pin is the
    // active one and the bottom card shows it. Its first load is a cold boot of
    // the dev app; as in join-cross-device-roster.spec.ts it is reloaded at most
    // once, only while still booting or waiting on a request, and a failure says
    // what the page showed (helpers/surface-load-core.ts).
    const title = (await bDetail.getByRole("heading", { level: 1 }).first().textContent())?.trim();
    expect(title, "game page should name the game").toBeTruthy();
    await openSurface(aDiscover, {
      name: "Device A's map spots pill for the game",
      short: "map",
      url: mapViewUrlFor(title!),
      deadline: Date.now() + surfacesBudgetMs(1),
      log: firstLoads,
      facts: (page) => feedFacts(page, GAME_ID),
      ready: async () =>
        (await mapSpotsPill(aDiscover, GAME_ID).isVisible()) &&
        (await readMapSpotsLeft(aDiscover, GAME_ID)) !== null,
    });

    const beforeCount = await readMapSpotsLeft(aDiscover, GAME_ID);
    expect(beforeCount, "should read a numeric spots count before join").not.toBeNull();

    // Device B joins (through the "Join this game?" confirmation) and flips locally.
    afterJoin.arm();
    await joinFreeRun(bDetail);

    // --- Realtime: Device A's spots pill decrements by exactly 1 ---
    await expect
      .poll(async () => readMapSpotsLeft(aDiscover, GAME_ID), {
        timeout: 20_000,
        message: "Discover 'N spots' pill did not decrement on Device A after remote join",
      })
      .toBe((beforeCount ?? 0) - 1);

    expect(afterJoin.navigations(), "the map may not reload or navigate after the join").toEqual(
      [],
    );

    // --- Reverse: leave from B and confirm pill increments back ---
    await leaveFreeRun(bDetail);

    await expect
      .poll(async () => readMapSpotsLeft(aDiscover, GAME_ID), {
        timeout: 20_000,
        message: "Discover 'N spots' pill did not revert on Device A after remote leave",
      })
      .toBe(beforeCount);
    expect(afterJoin.navigations(), "the map may not reload or navigate after the join").toEqual(
      [],
    );
  } catch (e) {
    // A check after the join failed: add what the map showed and its requests (whether its
    // realtime socket was open among them), and whether it navigated.
    if (afterJoin.armed && e instanceof Error)
      e.message += `\n\nDevice A's map:\n${await describeSurfaces({
        map: { page: aDiscover, facts: (page) => feedFacts(page, GAME_ID) },
      })}\n${afterJoin.summary()}`;
    throw e;
  } finally {
    firstLoads.print();
    await leaveIfJoinedViaApi(bDetail);
    await deviceA.close();
    await deviceB.close();
  }
});
