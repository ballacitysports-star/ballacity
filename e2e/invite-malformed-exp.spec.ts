import { expectOnDiscovery } from "./helpers/invite-discovery";
import { test, expect, type Page } from "@playwright/test";
import { answerSessionChecks } from "./helpers/signed-in";
import { serveFixtureGame } from "./helpers/pay-fixtures";
import { answerEmptyRosters, inviteG1GameRow } from "./helpers/invite-fixtures";
import { answerBackgroundServerFns } from "./helpers/background-server-fns";

/**
 * E2E: invite deep-links with a malformed `exp` param (non-numeric, negative,
 * zero, NaN) must be treated as expired invites — showing the "Invite
 * expired" banner and steering the viewer to the /discover fallback via the
 * banner CTA. No join / payment writes should fire.
 *
 * A completely missing `exp` remains a valid non-expiring invite and is
 * covered by other specs; this suite only exercises the malformed cases.
 */

const SESSION_JSON = process.env.LOVABLE_BROWSER_SUPABASE_SESSION_JSON;
const STORAGE_KEY = process.env.LOVABLE_BROWSER_SUPABASE_STORAGE_KEY;

test.skip(
  !SESSION_JSON || !STORAGE_KEY,
  "Requires a signed-in Supabase session (LOVABLE_BROWSER_SUPABASE_* env vars).",
);

const GAME_ID = "g1";
const FAKE_HOST_ID = "11111111-2222-3333-4444-555555555555";

async function restoreSession(page: Page) {
  // Answer the session checks every load starts (GET /auth/v1/user and the root gate's
  // age, onboarding and child-status server functions) from the injected session, as the
  // pay specs do. They are not what this spec is about, and each signed-in load
  // otherwise sends the shared sandbox 8-13 requests for them. See helpers/signed-in.ts.
  await answerSessionChecks(page);
  await page.goto("/", { waitUntil: "domcontentloaded" });
  await page.evaluate(
    ([key, value]) => window.localStorage.setItem(key!, value!),
    [STORAGE_KEY!, SESSION_JSON!],
  );
}

const MALFORMED_CASES: Array<{ label: string; expParam: string }> = [
  { label: "non-numeric string", expParam: "not-a-number" },
  { label: "negative timestamp", expParam: "-1" },
  { label: "zero", expParam: "0" },
  { label: "NaN literal", expParam: "NaN" },
];

for (const { label, expParam } of MALFORMED_CASES) {
  test(`malformed exp (${label}) → Invite expired banner, CTA routes to /discover`, async ({
    browser,
  }) => {
    const ctx = await browser.newContext();
    const page = await ctx.newPage();
    // g1 is not a sample game (src/lib/sample-data.ts ships none): the page reads it from
    // hosted_games and draws no invite banner, expired or not, until that read answers. Serve
    // it as global-setup seeds it, hosted by FAKE_HOST_ID, the host the invite names, with the
    // viewer on no roster, as global-setup leaves them (a viewer counted as joined sees no
    // invite banner).
    await serveFixtureGame(page, inviteG1GameRow(FAKE_HOST_ID));
    await answerEmptyRosters(page);
    // The game page's background server functions: unanswered, each holds one of the browser's
    // connections to the dev server, and the "Browse open games" tap's route chunk (/feed) waits
    // behind them, as the Pay Host tap's did (run 47692564763).
    await answerBackgroundServerFns(page);
    await restoreSession(page);

    // Any write to join_requests / payment_submissions is a bug in this flow.
    const writeAttempts: string[] = [];
    await page.route("**/rest/v1/join_requests**", (route) => {
      if (route.request().method() !== "GET") writeAttempts.push("join_requests");
      return route.fulfill({ status: 200, contentType: "application/json", body: "[]" });
    });
    await page.route("**/rest/v1/payment_submissions**", (route) => {
      if (route.request().method() !== "GET") writeAttempts.push("payment_submissions");
      return route.fulfill({ status: 200, contentType: "application/json", body: "[]" });
    });

    await page.goto(
      `/games/${GAME_ID}?invite=1&from=${FAKE_HOST_ID}&exp=${encodeURIComponent(expParam)}`,
      { waitUntil: "domcontentloaded" },
    );

    // Land on the game detail route — malformed exp does not throw.
    await page.waitForURL((u) => u.pathname === `/games/${GAME_ID}`, { timeout: 10_000 });

    // Expired banner renders instead of the normal "You're invited" one.
    const expired = page.getByTestId("invite-expired-banner");
    await expect(expired).toBeVisible({ timeout: 10_000 });
    await expect(expired).toContainText(/invite expired/i);

    const normalBanner = page
      .getByRole("status")
      .filter({ hasText: /you're invited to this game/i });
    await expect(normalBanner).toHaveCount(0);

    // Banner CTA links to the discovery fallback.
    const cta = expired.getByRole("link", { name: /browse open games/i });
    await expect(cta).toHaveAttribute("href", "/discover");

    // Following the CTA lands on /discover.
    await cta.click();
    // /discover redirects to /feed, where discovery lives now.
    await expectOnDiscovery(page);

    expect(writeAttempts, "malformed-exp invite must not trigger join/payment writes").toEqual([]);

    await ctx.close();
  });
}
