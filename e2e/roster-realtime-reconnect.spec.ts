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
import { RealtimeDiagnostics, beforeAfter } from "./helpers/realtime-diagnostics";
import type { Change, ObserverSpec } from "./helpers/realtime-diagnostics-core";
import { trackRequests } from "./helpers/surface-load";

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

// Each device's first load of the game page may take up to 30 s on the shared sandbox; the config's 60 s would
// leave the INSERT, DELETE and reconnect polls little room after two slow loads (as invite-accept-roster does).
const TEST_TIMEOUT_MS = 90_000;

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
  test.setTimeout(TEST_TIMEOUT_MS);
  // Each step that waits on Device A runs as a diagnosed step (helpers/realtime-diagnostics.ts): from
  // B's action until A's wait ends it follows B's game_participants writes, the database's own count
  // and the realtime frames on A's game page, and prints them, classified, only if the step fails. It
  // changes no wait and no timeout, and rethrows the step's own error.
  const diag = new RealtimeDiagnostics({
    spec: "roster-realtime-reconnect",
    gameId: GAME_ID,
    testTimeoutMs: TEST_TIMEOUT_MS,
  });
  // --- Device A: passive observer ---
  const deviceA = await browser.newContext();
  const bootA = await deviceA.newPage();
  await restoreSession(deviceA, bootA);
  await bootA.close();
  const aDetail = await deviceA.newPage();
  await answerSessionChecks(aDetail);
  // Which sockets A's game page has open, for a failure (and its requests, for a CTA wait that fails).
  await trackRequests(aDetail, { name: "Device A detail" });
  diag.followFrames(aDetail, "aDetail");

  // --- Device B: actor ---
  const deviceB = await browser.newContext();
  const bootB = await deviceB.newPage();
  await restoreSession(deviceB, bootB);
  await bootB.close();
  const bDetail = await deviceB.newPage();
  await answerSessionChecks(bDetail);
  await stubRiskAcknowledged(bDetail);
  await trackRequests(bDetail, { name: "Device B detail" });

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

    // What a failed step reads off both game pages, with what each showed before a join and should
    // show after it (the other way round for a leave). Read only if the step fails.
    const observers = (change: Change): ObserverSpec[] => [
      {
        key: "aDetail",
        read: async () => joinedFromHeader(await readRosterHeader(aDetail)),
        ...beforeAfter(change, baseline!, baseline! + 1),
      },
      {
        key: "bDetail",
        read: async () => joinedFromHeader(await readRosterHeader(bDetail)),
        ...beforeAfter(change, baseline!, baseline! + 1),
      },
    ];

    // ============ Step 1: INSERT propagates A ←— B ============
    await diag.step(
      { step: "INSERT", change: "join", actor: bDetail, observers: observers("join") },
      async (step) => {
        await joinFreeRun(bDetail);
        step.flipped();

        step.waitingOn("aDetail");
        await expect
          .poll(async () => joinedFromHeader(await readRosterHeader(aDetail)), {
            timeout: 20_000,
            message: "INSERT: roster count on Device A did not increase after Device B joined",
          })
          .toBe((baseline ?? 0) + 1);
      },
    );

    // ============ Step 2: DELETE propagates A ←— B (both online) ============
    await diag.step(
      { step: "DELETE", change: "leave", actor: bDetail, observers: observers("leave") },
      async (step) => {
        await leaveFreeRun(bDetail);
        step.flipped();

        step.waitingOn("aDetail");
        await expect
          .poll(async () => joinedFromHeader(await readRosterHeader(aDetail)), {
            timeout: 20_000,
            message: "DELETE: roster count on Device A did not decrease after Device B left",
          })
          .toBe(baseline!);
      },
    );

    // ============ Step 3: reconnect resync (A offline during a change) ============
    // Take Device A offline → its Realtime websocket drops. Any events fired
    // while offline are unreachable. When A comes back online, the channel
    // reconnects and our SUBSCRIBED-callback triggers a full snapshot
    // reload, so the roster must reflect the change that happened during
    // the outage.
    await deviceA.setOffline(true);

    await diag.step(
      { step: "reconnect", change: "join", actor: bDetail, observers: observers("join") },
      async (step) => {
        // Verify A truly lost its websocket by making B change state; A must NOT
        // see the update while offline.
        await joinFreeRun(bDetail);
        step.flipped();

        // Give the realtime event time to arrive (or not) on A. A failure of this check is A
        // showing the change while offline, not a change A missed: the "offline" phase names it so.
        step.phase("offline");
        await aDetail.waitForTimeout(2_500);
        expect(
          joinedFromHeader(await readRosterHeader(aDetail)),
          "Device A should still show baseline while offline",
        ).toBe(baseline!);

        // Bring A back online → channel reconnects → SUBSCRIBED reload runs. Chromium's setOffline
        // may instead keep the socket open and hold its frames, delivering them (B's change
        // included) the moment A is back online, with no rejoin. The "resync" phase judges a
        // failure from this point on by both: a held UPDATE frame first, then A's channel rejoining.
        step.phase("resync");
        await deviceA.setOffline(false);
        step.waitingOn("aDetail");

        await expect
          .poll(async () => joinedFromHeader(await readRosterHeader(aDetail)), {
            timeout: 25_000,
            message:
              "RECONNECT: Device A did not resync roster after coming back online " +
              "(SUBSCRIBED-triggered reload missing?)",
          })
          .toBe((baseline ?? 0) + 1);
      },
    );

    // Cleanup: leave from B while both online, and confirm A tracks it too.
    await diag.step(
      { step: "cleanup leave", change: "leave", actor: bDetail, observers: observers("leave") },
      async (step) => {
        await leaveFreeRun(bDetail);
        step.flipped();

        step.waitingOn("aDetail");
        await expect
          .poll(async () => joinedFromHeader(await readRosterHeader(aDetail)), {
            timeout: 20_000,
          })
          .toBe(baseline!);
      },
    );
  } finally {
    diag.dispose();
    await leaveIfJoinedViaApi(bDetail);
    await deviceA.close();
    await deviceB.close();
  }
});
