import { openAlertsAndTap } from "./helpers/invite-alerts";
import { expectOnDiscovery } from "./helpers/invite-discovery";
import { test, expect, type Page } from "@playwright/test";
import { answerSessionChecks } from "./helpers/signed-in";
import { serveFixtureGame } from "./helpers/pay-fixtures";
import { answerEmptyRosters, inviteG1GameRow } from "./helpers/invite-fixtures";
import { answerBackgroundServerFns } from "./helpers/background-server-fns";

/**
 * E2E: an expired invite deep-link (`invite=1&from=<hostId>&exp=<past-ms>`)
 * must render the "Invite expired" fallback state on the game detail page —
 * NOT the normal "You're invited" banner — and the primary CTA must route the
 * viewer safely to the /discover game-discovery page instead of firing any
 * join / request / payment flow.
 *
 * We seed a `game_invite` notification carrying the expired link so the whole
 * tap-through path is exercised (Alerts → game detail). Auto-skips without a
 * restored Supabase session.
 */

const SESSION_JSON = process.env.LOVABLE_BROWSER_SUPABASE_SESSION_JSON;
const STORAGE_KEY = process.env.LOVABLE_BROWSER_SUPABASE_STORAGE_KEY;

test.skip(
  !SESSION_JSON || !STORAGE_KEY,
  "Requires a signed-in Supabase session (LOVABLE_BROWSER_SUPABASE_* env vars).",
);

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

function sessionUserId(): string {
  const s = JSON.parse(SESSION_JSON!);
  const id: string | undefined = s?.user?.id;
  expect(id, "session must contain user.id").toBeTruthy();
  return id!;
}

const GAME_ID = "g1";
const FAKE_HOST_ID = "11111111-2222-3333-4444-555555555555";
const EXPIRED_MS = Date.now() - 60 * 60 * 1000; // 1 hour ago

test("expired invite → renders Invite expired banner, CTA routes to /discover fallback", async ({
  browser,
}) => {
  const userId = sessionUserId();
  const link = `/games/${GAME_ID}?invite=1&from=${FAKE_HOST_ID}&exp=${EXPIRED_MS}`;
  const title = `E2E expired invite ${Date.now()}`;

  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  // g1 is not a sample game (src/lib/sample-data.ts ships none): the page reads it from
  // hosted_games and draws no invite banner, expired or not, until that read answers. Serve it
  // as global-setup seeds it, hosted by FAKE_HOST_ID, the host the invite names, with the viewer
  // on no roster, as global-setup leaves them (a viewer counted as joined sees no invite banner).
  await serveFixtureGame(page, inviteG1GameRow(FAKE_HOST_ID));
  await answerEmptyRosters(page);
  // The Inbox's and the game page's background server functions: unanswered, each holds one of
  // the browser's connections to the dev server, and the route chunks of the alert tap (the game
  // page) and the "Browse open games" tap (/feed) wait behind them, as the Pay Host tap's did
  // (run 47692564763).
  await answerBackgroundServerFns(page);
  await restoreSession(page);

  // Seed the expired invite notification.
  const insertRes = await page.evaluate(
    async ({ userId, title, link }) => {
      const mod = await import("/src/integrations/supabase/client.ts");
      const { error } = await mod.supabase.from("notifications").insert({
        user_id: userId,
        type: "game_invite",
        title,
        body: "This invite has expired.",
        link,
      } as any);
      return error ? { ok: false, message: error.message } : { ok: true };
    },
    { userId, title, link },
  );
  expect(insertRes.ok, `seed insert failed: ${(insertRes as any).message ?? ""}`).toBe(true);

  // Track any join_requests / payment_submissions writes — must NOT fire.
  const writeAttempts: string[] = [];
  await page.route("**/rest/v1/join_requests**", (route) => {
    if (route.request().method() !== "GET") writeAttempts.push("join_requests");
    return route.fulfill({ status: 200, contentType: "application/json", body: "[]" });
  });
  await page.route("**/rest/v1/payment_submissions**", (route) => {
    if (route.request().method() !== "GET") writeAttempts.push("payment_submissions");
    return route.fulfill({ status: 200, contentType: "application/json", body: "[]" });
  });

  // Tap the seeded notification from Alerts.
  await openAlertsAndTap(page, title);

  // URL preserves the invite/from/exp params on the game detail page.
  await page.waitForURL(
    (u) =>
      u.pathname === `/games/${GAME_ID}` &&
      ["1", "true"].includes(u.searchParams.get("invite") ?? "") &&
      u.searchParams.get("from") === FAKE_HOST_ID &&
      u.searchParams.get("exp") === String(EXPIRED_MS),
    { timeout: 10_000 },
  );

  // Expired-state banner is shown (not the normal invite banner).
  const expired = page.getByTestId("invite-expired-banner");
  await expect(expired).toBeVisible({ timeout: 10_000 });
  await expect(expired).toContainText(/invite expired/i);
  await expect(expired).toContainText(/no longer valid/i);

  // The regular "You're invited" banner must NOT render.
  const normalBanner = page.getByRole("status").filter({ hasText: /you're invited to this game/i });
  await expect(normalBanner).toHaveCount(0);

  // The fallback CTA inside the banner points at /discover.
  const fallbackCta = expired.getByRole("link", { name: /browse open games/i });
  await expect(fallbackCta).toBeVisible();
  await expect(fallbackCta).toHaveAttribute("href", "/discover");

  // Following it lands on the discovery route — the safe fallback.
  await fallbackCta.click();
  // /discover redirects to /feed, where discovery lives now.
  await expectOnDiscovery(page);

  // No join / payment write ever fired from the expired-invite flow.
  expect(writeAttempts, "expired invite must not trigger join/payment writes").toEqual([]);

  await ctx.close();
});
