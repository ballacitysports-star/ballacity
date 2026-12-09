import type { Page } from "@playwright/test";
import { toJSONAsync } from "seroval";
import { serverFnId } from "./server-fn";

/**
 * The Parent Center's display-only reads, each with what its handler returns for a guardian with nothing to show
 * there: the page's own lists (src/routes/parent.index.tsx: parent requests, the children's activity, minor invites)
 * and the open child's panels (ChildPanel: footprint, family posts, public XP, coach analytics, consent trail, family
 * activity). With family posts and coach analytics off, the panels that depend on them (getChildFamilySharing,
 * getChildFamilyView, listAnalyticsShares) are not asked at all.
 */
const PARENT_CENTER_PANEL_READS: Record<string, unknown> = {
  listMyParentRequests: [],
  listChildrenActivity: [],
  listMyMinorInvites: [],
  getChildFootprint: { reels: 0, hiddenReels: 0, games: 0, conversations: 0, availabilities: 0 },
  getFamilyPostsEnabled: { enabled: false },
  getChildPublicXp: { enabled: false },
  getCoachAnalyticsEnabled: { enabled: false },
  getChildConsentTrail: [],
  listFamilyActivity: [],
};

/**
 * Answer in the browser the Parent Center's display-only reads, for a spec that asserts none of them.
 *
 * Why: E2E runs against the Vite dev server over HTTP/1.1, and Chromium opens at most 6 connections to it. Each of
 * these reads holds one while the dev server waits on the sandbox, and with a child's panel open about a dozen of them
 * are in flight at once (with the root layout's background calls, see answerBackgroundServerFns). Whatever the page
 * asks for next waits behind them: the switch into a managed child's own startManagedSession call, and then, after
 * verifyOtp's SIGNED_IN has re-fetched every query, the dynamic import of three dev modules the Parent Center has not
 * loaded (resetPerUserClientState), which the switch awaits before it navigates.
 *
 * Only requests sent from /parent itself (by their Referer) are answered, and only these exports, matched by bounded
 * name. Never answered, because they are what a Parent Center spec proves: listMyChildren (the roster),
 * createManagedChild, startManagedSession, deleteManagedChild, any other write, the root gate's getMyAgeStatus,
 * getOnboardingStatus and getMyChildStatus, and listMyAgeChangeEvents. Nothing a child's own pages (/profile,
 * /settings) or /players/add read is answered either.
 *
 * Install before the page loads. Every other server function falls through to the dev server.
 */
export async function answerParentCenterPanels(page: Page): Promise<void> {
  const reads = Object.entries(PARENT_CENTER_PANEL_READS).map(
    ([name, result]) => [new RegExp(`(^|[^A-Za-z])${name}([^A-Za-z]|$)`), result] as const,
  );
  await page.route("**/_serverFn/**", async (route) => {
    const request = route.request();
    const read = reads.find(([name]) => name.test(serverFnId(request.url())));
    if (!read || !sentFromParentCenter(request.headers()["referer"])) {
      await route.fallback();
      return;
    }
    const payload = await toJSONAsync({ result: read[1], error: undefined, context: {} });
    await route.fulfill({
      status: 200,
      headers: { "content-type": "application/json", "x-tss-serialized": "true" },
      body: JSON.stringify(payload.t),
    });
  });
}

function sentFromParentCenter(referer: string | undefined): boolean {
  if (!referer) return false;
  try {
    return new URL(referer).pathname.replace(/\/$/, "") === "/parent";
  } catch {
    return false;
  }
}
