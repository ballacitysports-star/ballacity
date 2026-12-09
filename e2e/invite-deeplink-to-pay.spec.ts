import { test, expect, type Page } from "@playwright/test";
import { stubRiskAcknowledged } from "./helpers/risk-ack";
import { answerSessionChecks } from "./helpers/signed-in";
import { PAY_FIXTURE_HOST_ID, servePayEntryReads } from "./helpers/pay-fixtures";
import { answerBackgroundServerFns } from "./helpers/background-server-fns";

/**
 * E2E: opening an invite deeplink directly (as if tapped from email/SMS)
 * must (a) land on /games/$gameId with invite=1 + from=<hostId> preserved,
 * (b) render the game detail page for the correct game, and
 * (c) allow tapping the paid CTA to reach /games/$gameId/pay with both
 *     invite params still preserved in the URL.
 *
 * Mirrors the notification-tap flow in invite-pay-and-join.spec.ts but
 * exercises the raw deeplink entry point.
 */

const SESSION_JSON = process.env.LOVABLE_BROWSER_SUPABASE_SESSION_JSON;
const STORAGE_KEY = process.env.LOVABLE_BROWSER_SUPABASE_STORAGE_KEY;

test.skip(
  !SESSION_JSON || !STORAGE_KEY,
  "Requires a signed-in Supabase session (LOVABLE_BROWSER_SUPABASE_* env vars).",
);

const GAME_ID = "g2";
// The fixture game's host, so the served game, the invite and the mocked settings agree on the host.
const FAKE_HOST_ID = PAY_FIXTURE_HOST_ID;
const ENTRY_FEE = 15;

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

function tableUrl(url: string | URL, table: string) {
  return String(url).includes(`/rest/v1/${table}`);
}

test("opening an invite deeplink lands on the game and the pay CTA routes to checkout", async ({
  browser,
}) => {
  const deeplink = `/games/${GAME_ID}?invite=1&from=${FAKE_HOST_ID}`;

  const ctx = await browser.newContext();
  const page = await ctx.newPage();

  // g2 is not a sample game (src/lib/sample-data.ts ships none): the game and pay pages read
  // it from hosted_games, and the game page shows "Loading…" in place of the banner and the
  // CTA until that read answers. Serve it, hosted by FAKE_HOST_ID, with the roster and entry
  // reads the pages wait on (the viewer is on no roster). See helpers/pay-fixtures.ts.
  await servePayEntryReads(page, GAME_ID);
  // The game page's background server functions: unanswered, they held up the Pay Host tap's
  // route chunk (run 47692564763).
  await answerBackgroundServerFns(page);

  // Paid, no-approval settings owned by FAKE_HOST_ID.
  await page.route(
    (url) => tableUrl(url, "game_payment_settings"),
    async (route) => {
      if (route.request().method() !== "GET") return route.fallback();
      const settings = [
        {
          id: "mock-settings-id",
          game_id: GAME_ID,
          host_id: FAKE_HOST_ID,
          entry_fee: ENTRY_FEE,
          accepted_method_ids: [],
          payment_deadline: null,
          refund_policy: null,
          payment_instructions: null,
          requires_approval: false,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        },
      ];
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        headers: { "content-range": "0-0/1" },
        body: JSON.stringify(settings),
      });
    },
  );
  await page.route(
    (url) => tableUrl(url, "payment_submissions"),
    async (route) => {
      if (route.request().method() !== "GET") return route.fallback();
      await route.fulfill({ status: 200, contentType: "application/json", body: "[]" });
    },
  );
  await page.route(
    (url) => tableUrl(url, "join_requests"),
    async (route) => {
      if (route.request().method() !== "GET") return route.fallback();
      await route.fulfill({ status: 200, contentType: "application/json", body: "[]" });
    },
  );
  await page.route(
    (url) => tableUrl(url, "payment_methods"),
    async (route) => {
      if (route.request().method() !== "GET") return route.fallback();
      await route.fulfill({ status: 200, contentType: "application/json", body: "[]" });
    },
  );

  // Not a spec about "Before you join": the viewer has acknowledged it, so the pay page (which asks it
  // before any payment option, docs/paid-path-gates.md section 7) goes straight to the options.
  await stubRiskAcknowledged(page);
  await restoreSession(page);

  // Open the invite deeplink directly.
  await page.goto(deeplink, { waitUntil: "domcontentloaded" });

  // URL preserves both invite params on landing.
  await page.waitForURL(
    (u) => {
      const invite = u.searchParams.get("invite");
      return (
        u.pathname === `/games/${GAME_ID}` &&
        (invite === "1" || invite === "true") &&
        u.searchParams.get("from") === FAKE_HOST_ID
      );
    },
    { timeout: 10_000 },
  );

  // Correct game detail screen rendered with invite banner.
  const banner = page
    .getByRole("status")
    .filter({ hasText: /you're invited to this game/i })
    .first();
  await expect(banner).toBeVisible({ timeout: 10_000 });
  // The banner names the paid CTA by its label, "Pay Host".
  await expect(banner).toContainText(/tap\s+[“"']?Pay Host[”"']?\s+below/i);

  // Paid CTA — variant shows "Pay host · $X" (rendered as a link on paid games).
  const cta = page.getByRole("link", { name: /pay host/i }).first();
  await expect(cta).toBeVisible({ timeout: 10_000 });
  await expect(cta).toHaveAttribute("href", new RegExp(`/games/${GAME_ID}/pay`));
  await cta.click();

  // Should route to the checkout page with BOTH invite params preserved.
  await page.waitForURL(
    (u) => {
      const invite = u.searchParams.get("invite");
      return (
        u.pathname === `/games/${GAME_ID}/pay` &&
        (invite === "1" || invite === "true") &&
        u.searchParams.get("from") === FAKE_HOST_ID
      );
    },
    { timeout: 10_000 },
  );

  const finalUrl = new URL(page.url());
  expect(finalUrl.pathname).toBe(`/games/${GAME_ID}/pay`);
  expect(["1", "true"]).toContain(finalUrl.searchParams.get("invite"));
  expect(finalUrl.searchParams.get("from")).toBe(FAKE_HOST_ID);

  await ctx.close();
});
