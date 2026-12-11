import { fulfillRows } from "./helpers/invite-postgrest";
import { stubRiskAcknowledged } from "./helpers/risk-ack";
import { test, expect, type Page, type Route as PWRoute } from "@playwright/test";
import { answerSessionChecks } from "./helpers/signed-in";
import { PAY_FIXTURE_HOST_ID, payFixtureGameRow, serveFixtureGame } from "./helpers/pay-fixtures";
import { answerEmptyRosters } from "./helpers/invite-fixtures";

/**
 * E2E: the first "Request to join" POST fails with a network error, the
 * user retries, and the app lands on the pending UI with the original
 * invite params (`invite`, `from`, `exp`) preserved in the URL.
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

test("failed first join request can be retried and lands on pending UI with invite params preserved", async ({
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
  const joinPosts: Array<{ attempt: number; body: any }> = [];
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
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify(retrySucceeded ? [pendingRow()] : []),
        });
        return;
      }
      if (method === "POST") {
        postAttempt += 1;
        let parsed: any = null;
        try {
          parsed = JSON.parse(req.postData() ?? "null");
        } catch {
          /* ignore */
        }
        joinPosts.push({ attempt: postAttempt, body: parsed });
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

  // g2 is not a sample game (src/lib/sample-data.ts ships none): the page reads it from
  // hosted_games and shows "Loading…" in place of the banner and the CTA until that read
  // answers. Serve it, hosted by FAKE_HOST_ID, with the viewer on no roster, as global-setup
  // leaves them (the CTA of a viewer on the roster reads "You're in", not "Request Spot").
  await serveFixtureGame(page, payFixtureGameRow(GAME_ID));
  await answerEmptyRosters(page);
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

  // First tap — fails.
  await cta.click({ force: true });

  await expect
    .poll(() => joinPosts.length, { timeout: 10_000, message: "first POST never fired" })
    .toBeGreaterThanOrEqual(1);

  // Error surfaces + CTA returns to "Request to join", still enabled.
  await expect(
    page
      .getByText(/we couldn't connect\. check your internet connection|couldn't send your request/i)
      .first(),
  ).toBeVisible({
    timeout: 5_000,
  });
  // WP 4.0: the member sees plain words, never the raw fetch error.
  await expect(page.getByText(/failed to fetch|net::err|typeerror/i)).toHaveCount(0);
  await expect(page.getByText(/request pending · tap to cancel/i)).toHaveCount(0);

  const retryCta = page.getByRole("button", { name: /request spot/i }).first();
  await expect(retryCta).toBeVisible();
  await expect(retryCta).toBeEnabled();

  // Retry — succeeds.
  await retryCta.click({ force: true });

  await expect(page.getByText(/request pending · tap to cancel/i).first()).toBeVisible({
    timeout: 10_000,
  });
  await expect(page.getByRole("button", { name: /^request spot/i })).toHaveCount(0);

  // Pending status banner also visible.
  await expect(page.getByText(/waiting for host approval/i).first()).toBeVisible({
    timeout: 5_000,
  });

  // Exactly 2 POSTs: 1 failed + 1 successful retry. The pending UI above is
  // optimistic, so the retry's POST may still be on its way (createJoinRequest
  // asks the auth server who is signed in first): wait for it, then for strays.
  await expect
    .poll(() => joinPosts.length, { timeout: 10_000, message: "the retry's POST was never sent" })
    .toBeGreaterThanOrEqual(2);
  await page.waitForTimeout(400);
  expect(joinPosts.length, `expected exactly 2 join_requests POSTs, saw ${joinPosts.length}`).toBe(
    2,
  );

  // Both POSTs carried the right identifiers, and no status: the server sets
  // every new request to 'pending' whatever is sent (validate_join_request on
  // INSERT), and createJoinRequest in src/lib/payments.ts sends none. Pinning
  // that here catches the client starting to send one again.
  //
  // Both attempts use the per-game idempotency key `join:<game_id>`, which is
  // what makes the retry safe: had the first insert reached the database, the
  // retry would hit the (player_id, idempotency_key) unique index and get the
  // existing row back instead of a second request. A key built per attempt
  // (a random id, a timestamp) would break that and fail here.
  for (const p of joinPosts) {
    expect(p.body?.game_id).toBe(GAME_ID);
    expect(p.body?.host_id).toBe(FAKE_HOST_ID);
    expect(p.body?.player_id).toBe(userId);
    expect(p.body?.status, "the client must not send a join request status").toBeUndefined();
    expect(p.body?.idempotency_key).toBe(`join:${GAME_ID}`);
  }

  // Invite params preserved on the final URL.
  const finalUrl = new URL(page.url());
  expect(finalUrl.pathname).toBe(`/games/${GAME_ID}`);
  expect(["1", "true"]).toContain(finalUrl.searchParams.get("invite"));
  expect(finalUrl.searchParams.get("from")).toBe(FAKE_HOST_ID);
  expect(finalUrl.searchParams.get("exp")).toBe(String(FUTURE_MS));

  await ctx.close();
});
