import { test, expect, type BrowserContext, type Page } from "@playwright/test";
import { stubRiskAcknowledged } from "./helpers/risk-ack";
import { answerSessionChecks } from "./helpers/signed-in";
import {
  ensureNotJoined,
  expectCtaVisible,
  joinFreeRun,
  leaveFreeRun,
  leaveIfJoinedViaApi,
} from "./helpers/realtime-join";

/**
 * E2E: roster + participant count stay in sync across two clients through
 * INSERT, DELETE, and reconnect scenarios.
 *
 * Reconnect coverage is what makes this spec distinct from the existing
 * `join-cross-device-roster` spec: we drop Device A's network while Device B
 * mutates the roster, then bring A back online and assert it resyncs via the
 * `SUBSCRIBED`-triggered reload wired into `useLiveParticipants` and
 * `useLiveParticipantCount`. Without the reload-on-resubscribe fix, A would
 * silently drift and keep the pre-outage count forever.
 *
 * Two independent BrowserContexts model two devices with independent
 * websockets. Auto-skips without a restored Supabase session. Both devices
 * sign in as the same fixture user; realtime still exercises the fanout
 * across sockets, and the count/roster hooks don't special-case the viewer.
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
  // child-status server functions) from the injected session, as the other g1 realtime specs do
  // (helpers/signed-in.ts): they are not what this spec is about, and on a cold boot they wait on the shared
  // sandbox's auth server before the page reads anything. The game, roster and participant reads, the join
  // and leave writes and the realtime sockets still reach the sandbox with the real session.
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
  // Start un-joined so join → leave transitions are meaningful.
  await page.evaluate(() => window.localStorage.removeItem("openrun.joinedGameIds.v1"));
}

/** "Roster (X/Y)" header text on the game detail page. */
async function readRosterHeader(page: Page): Promise<string | null> {
  const header = page.getByText(/Roster \(\d+\/\d+\)/).first();
  if ((await header.count()) === 0) return null;
  return (await header.textContent())?.trim() ?? null;
}

/** Parse the "X" out of "Roster (X/Y)". */
function joinedFromHeader(text: string | null): number | null {
  if (!text) return null;
  const m = text.match(/Roster \((\d+)\/\d+\)/);
  return m ? Number(m[1]) : null;
}

test("roster stays consistent across INSERT, DELETE, and reconnect", async ({ browser }) => {
  // Each device's first load of the game page may take up to 30 s on the shared sandbox; the config's 60 s would
  // leave the INSERT, DELETE and reconnect polls little room after two slow loads (as invite-accept-roster does).
  test.setTimeout(90_000);
  // --- Device A: passive observer ---
  const deviceA = await browser.newContext();
  const bootA = await deviceA.newPage();
  await restoreSession(deviceA, bootA);
  await bootA.close();
  const aDetail = await deviceA.newPage();
  await answerSessionChecks(aDetail);

  // --- Device B: actor ---
  const deviceB = await browser.newContext();
  const bootB = await deviceB.newPage();
  await restoreSession(deviceB, bootB);
  await bootB.close();
  const bDetail = await deviceB.newPage();
  await answerSessionChecks(bDetail);
  await stubRiskAcknowledged(bDetail);

  try {
    // Make sure B starts un-joined (a prior run may have left this account on
    // the roster) before A reads its baseline.
    await bDetail.goto(`/games/${GAME_ID}`, { waitUntil: "domcontentloaded" });
    await ensureNotJoined(bDetail);

    await aDetail.goto(`/games/${GAME_ID}`, { waitUntil: "domcontentloaded" });

    // Wait for A's roster header. This is A's first load of the game page, so it gets the 30 s that B's first
    // load gets (helpers/realtime-join.ts): it waits on the shared sandbox's game read. On failure the error
    // says what A showed instead.
    await expectCtaVisible(
      aDetail,
      aDetail.getByText(/Roster \(\d+\/\d+\)/).first(),
      30_000,
      "Device A's game page should draw its roster header",
    );
    const baselineHeader = await readRosterHeader(aDetail);
    const baseline = joinedFromHeader(baselineHeader);
    expect(baseline).not.toBeNull();

    // ============ Step 1: INSERT propagates A ←— B ============
    await joinFreeRun(bDetail);

    await expect
      .poll(async () => joinedFromHeader(await readRosterHeader(aDetail)), {
        timeout: 20_000,
        message: "INSERT: roster count on Device A did not increase after Device B joined",
      })
      .toBe((baseline ?? 0) + 1);

    // ============ Step 2: DELETE propagates A ←— B (both online) ============
    await leaveFreeRun(bDetail);

    await expect
      .poll(async () => joinedFromHeader(await readRosterHeader(aDetail)), {
        timeout: 20_000,
        message: "DELETE: roster count on Device A did not decrease after Device B left",
      })
      .toBe(baseline!);

    // ============ Step 3: reconnect resync (A offline during a change) ============
    // Take Device A offline → its Realtime websocket drops. Any events fired
    // while offline are unreachable. When A comes back online, the channel
    // reconnects and our SUBSCRIBED-callback triggers a full snapshot
    // reload, so the roster must reflect the change that happened during
    // the outage.
    await deviceA.setOffline(true);

    // Verify A truly lost its websocket by making B change state; A must NOT
    // see the update while offline.
    await joinFreeRun(bDetail);

    // Give the realtime event time to arrive (or not) on A.
    await aDetail.waitForTimeout(2_500);
    expect(
      joinedFromHeader(await readRosterHeader(aDetail)),
      "Device A should still show baseline while offline",
    ).toBe(baseline!);

    // Bring A back online → channel reconnects → SUBSCRIBED reload runs.
    await deviceA.setOffline(false);

    await expect
      .poll(async () => joinedFromHeader(await readRosterHeader(aDetail)), {
        timeout: 25_000,
        message:
          "RECONNECT: Device A did not resync roster after coming back online " +
          "(SUBSCRIBED-triggered reload missing?)",
      })
      .toBe((baseline ?? 0) + 1);

    // Cleanup: leave from B while both online, and confirm A tracks it too.
    await leaveFreeRun(bDetail);
    await expect
      .poll(async () => joinedFromHeader(await readRosterHeader(aDetail)), {
        timeout: 20_000,
      })
      .toBe(baseline!);
  } finally {
    await leaveIfJoinedViaApi(bDetail);
    await deviceA.close();
    await deviceB.close();
  }
});
