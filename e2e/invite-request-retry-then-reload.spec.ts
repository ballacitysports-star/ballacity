import { fulfillRows } from "./helpers/invite-postgrest";
import { stubRiskAcknowledged } from "./helpers/risk-ack";
import { test, expect, type Page, type Route as PWRoute } from "@playwright/test";
import { answerSessionChecks } from "./helpers/signed-in";
import { PAY_FIXTURE_HOST_ID, payFixtureGameRow, serveFixtureGame } from "./helpers/pay-fixtures";
import { answerEmptyRosters, answerNotRemoved } from "./helpers/invite-fixtures";
import { answerBackgroundServerFns } from "./helpers/background-server-fns";

/**
 * E2E: after a network-error retry on "Request to join" succeeds, reloading
 * the page must keep the pending UI (in place of the invite prompt) and
 * preserve the original invite params (`invite`, `from`, `exp`) in the URL. No additional POSTs should fire on
 * reload — the pending row is fetched via GET.
 *
 * Auto-skips without a restored Supabase session.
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
const FUTURE_MS = Date.now() + 24 * 60 * 60 * 1000;
const INVITE_URL = `/games/${GAME_ID}?invite=1&from=${FAKE_HOST_ID}&exp=${FUTURE_MS}`;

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

const isTable = (url: string, table: string) => String(url).includes(`/rest/v1/${table}`);

test("pending UI + invite params survive a reload after network-error retry", async ({
  browser,
}) => {
  const userId = sessionUserId();

  const ctx = await browser.newContext();
  const page = await ctx.newPage();

  await page.route(
    (u) => isTable(u, "game_payment_settings"),
    async (route: PWRoute) => {
      if (route.request().method() !== "GET") return route.fallback();
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify([
          {
            id: "mock-settings-id",
            game_id: GAME_ID,
            host_id: FAKE_HOST_ID,
            entry_fee: 0,
            accepted_method_ids: [],
            payment_deadline: null,
            refund_policy: null,
            payment_instructions: null,
            requires_approval: true,
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
          },
        ]),
      });
    },
  );

  await page.route(
    (u) => isTable(u, "payment_submissions"),
    async (route: PWRoute) => {
      if (route.request().method() !== "GET") return route.fallback();
      await route.fulfill({ status: 200, contentType: "application/json", body: "[]" });
    },
  );

  let postAttempt = 0;
  const joinPosts: Array<{ attempt: number; at: number }> = [];
  const joinGets: Array<{ at: number }> = [];
  let retrySucceeded = false;

  const pendingRow = () => ({
    id: "mock-join-id",
    game_id: GAME_ID,
    host_id: FAKE_HOST_ID,
    player_id: userId,
    status: "pending",
    message: null,
    reviewer_notes: null,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  });

  await page.route(
    (u) => isTable(u, "join_requests"),
    async (route: PWRoute) => {
      const req = route.request();
      const method = req.method();
      if (method === "GET") {
        joinGets.push({ at: Date.now() });
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify(retrySucceeded ? [pendingRow()] : []),
        });
        return;
      }
      if (method === "POST") {
        postAttempt += 1;
        joinPosts.push({ attempt: postAttempt, at: Date.now() });
        if (postAttempt === 1) {
          await route.abort("failed");
          return;
        }
        retrySucceeded = true;
        await fulfillRows(route, [pendingRow()], { status: 201 });
        return;
      }
      return route.fallback();
    },
  );

  // g2 is not a sample game (src/lib/sample-data.ts ships none): each load reads it from
  // hosted_games and shows "Loading…" in place of the banner and the CTA until that read
  // answers. Serve it, hosted by FAKE_HOST_ID, with the viewer on no roster, as global-setup
  // leaves them (the CTA of a viewer on the roster reads "You're in", not "Request Spot").
  // Page routes outlive page.reload, so the reload is served too.
  await serveFixtureGame(page, payFixtureGameRow(GAME_ID));
  await answerEmptyRosters(page);
  // The viewer's removal record (none): after the reload, the page shows the pending request
  // the join_requests GET above reads back only once this read has answered too.
  await answerNotRemoved(page);
  // The root layout's and the game page's background server functions: unanswered, each holds
  // one of the browser's connections to the dev server, and the reload waits behind them for
  // one (the reloaded page's requests stay open until the dev server answers them), as the Pay
  // Host tap's chunk did (run 47692564763).
  await answerBackgroundServerFns(page);
  await stubRiskAcknowledged(page);
  await restoreSession(page);
  await page.goto(INVITE_URL, { waitUntil: "domcontentloaded" });

  const banner = page
    .getByRole("status")
    .filter({ hasText: /you're invited to this game/i })
    .first();
  await expect(banner).toBeVisible({ timeout: 10_000 });

  const cta = page.getByRole("button", { name: /request spot/i }).first();
  await expect(cta).toBeVisible({ timeout: 10_000 });

  // First tap — network error.
  await cta.click({ force: true });
  await expect
    .poll(() => joinPosts.length, { timeout: 10_000, message: "first POST never fired" })
    .toBeGreaterThanOrEqual(1);

  await expect(
    page
      .getByText(/we couldn't connect\. check your internet connection|couldn't send your request/i)
      .first(),
  ).toBeVisible({
    timeout: 5_000,
  });
  // WP 4.0: the member sees plain words, never the raw fetch error.
  await expect(page.getByText(/failed to fetch|net::err|typeerror/i)).toHaveCount(0);

  const retryCta = page.getByRole("button", { name: /request spot/i }).first();
  await expect(retryCta).toBeEnabled();

  // Retry — succeeds.
  await retryCta.click({ force: true });
  await expect(page.getByText(/request pending · tap to cancel/i).first()).toBeVisible({
    timeout: 10_000,
  });
  await expect(page.getByRole("button", { name: /^request spot/i })).toHaveCount(0);

  // Sanity: exactly 2 POSTs so far (1 failed + 1 successful retry). The pending
  // UI above is optimistic, so the retry's POST may still be on its way (the
  // tap first settles the risk acknowledgment and reads the signed-in session):
  // wait for it, then give strays a moment, as retry-after-error does. Counting
  // only after the POST is out also keeps it from landing after the reload.
  await expect
    .poll(() => joinPosts.length, { timeout: 10_000, message: "the retry's POST was never sent" })
    .toBeGreaterThanOrEqual(2);
  await page.waitForTimeout(300);
  expect(joinPosts.length, `expected 2 POSTs pre-reload, saw ${joinPosts.length}`).toBe(2);

  const postsBeforeReload = joinPosts.length;

  // Reload — pending UI must be restored from server state, no new POSTs.
  await page.reload({ waitUntil: "domcontentloaded" });

  await expect(page.getByText(/request pending · tap to cancel/i).first()).toBeVisible({
    timeout: 10_000,
  });
  // The invitation has been answered: with a request pending, the page shows
  // that request instead of the "You're invited" prompt (the banner is hidden
  // while a request is pending). It used to be asserted visible here, which
  // only held while the page's own join-request read was still out.
  await expect(
    page.getByRole("status").filter({ hasText: /you're invited to this game/i }),
  ).toHaveCount(0);
  await expect(page.getByRole("button", { name: /^request spot/i })).toHaveCount(0);
  await expect(page.getByText(/waiting for host approval/i).first()).toBeVisible({
    timeout: 5_000,
  });

  // Give any stray POSTs a chance to fire, then confirm none did.
  await page.waitForTimeout(500);
  expect(
    joinPosts.length,
    `no new POSTs should fire on reload, saw ${joinPosts.length - postsBeforeReload} new`,
  ).toBe(postsBeforeReload);

  // Reload should have re-fetched pending state via GET at least once.
  expect(joinGets.length).toBeGreaterThanOrEqual(2);

  // Invite params preserved after reload.
  const finalUrl = new URL(page.url());
  expect(finalUrl.pathname).toBe(`/games/${GAME_ID}`);
  expect(["1", "true"]).toContain(finalUrl.searchParams.get("invite"));
  expect(finalUrl.searchParams.get("from")).toBe(FAKE_HOST_ID);
  expect(finalUrl.searchParams.get("exp")).toBe(String(FUTURE_MS));

  await ctx.close();
});
