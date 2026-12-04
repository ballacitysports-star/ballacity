import { test, expect, type Page, type Route } from "@playwright/test";
import { PAY_FIXTURE_HOST_ID, servePayEntryReads } from "./helpers/pay-fixtures";
import { stubRiskAcknowledged } from "./helpers/risk-ack";
import { answerSessionChecks } from "./helpers/signed-in";

/**
 * E2E: end-to-end mocked payment that transitions to verified.
 *
 * Submits a mocked payment on the pay screen, then simulates the host
 * verifying it (mocked payment_submissions GET starts returning a
 * `verified` row). Asserts the pay screen updates to the approved /
 * confirmed state with the correct confirmation copy (the shared payment-state
 * vocabulary in src/lib/payment-states.ts):
 *   - status timeline data-status="verified", data-payment-state="confirmed"
 *   - "Confirmed by host" badge and final step
 *   - the host's note ("see you at the game") as that step's hint
 *
 * Auto-skips when no signed-in Supabase session is available.
 */

const SESSION_JSON = process.env.LOVABLE_BROWSER_SUPABASE_SESSION_JSON;
const STORAGE_KEY = process.env.LOVABLE_BROWSER_SUPABASE_STORAGE_KEY;

test.skip(
  !SESSION_JSON || !STORAGE_KEY,
  "Requires a signed-in Supabase session (LOVABLE_BROWSER_SUPABASE_* env vars).",
);

const GAME_ID = "g2";
const HOST_ID = PAY_FIXTURE_HOST_ID;
const METHOD_ID = "mock-method-venmo-1";

function tableUrl(url: string, table: string) {
  return String(url).includes(`/rest/v1/${table}`);
}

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

test("payment verified by host updates pay screen to confirmed state", async ({ browser }) => {
  const ctx = await browser.newContext();
  const page = await ctx.newPage();

  const userId = (JSON.parse(SESSION_JSON!) as { user?: { id?: string } })?.user?.id;
  expect(userId, "session must contain user.id").toBeTruthy();

  // ---- Mocks ----------------------------------------------------------

  await page.route(
    (url) => tableUrl(url, "game_payment_settings"),
    async (route) => {
      if (route.request().method() !== "GET") return route.fallback();
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        headers: { "content-range": "0-0/1" },
        body: JSON.stringify([
          {
            id: "mock-settings",
            game_id: GAME_ID,
            host_id: HOST_ID,
            entry_fee: 15,
            accepted_method_ids: [METHOD_ID],
            payment_deadline: null,
            refund_policy: null,
            payment_instructions: null,
            requires_approval: false,
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
          },
        ]),
      });
    },
  );

  await page.route(
    (url) =>
      tableUrl(url, "host_payment_methods") ||
      String(url).includes("/rest/v1/rpc/get_game_host_payment_methods"),
    async (route) => {
      if (!["GET", "POST"].includes(route.request().method())) return route.fallback();
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify([
          {
            id: METHOD_ID,
            host_id: HOST_ID,
            payment_type: "venmo",
            label: "Venmo",
            username: "e2e-host",
            payment_url: null,
            contact_info: null,
            instructions: null,
            is_enabled: true,
          },
        ]),
      });
    },
  );

  await page.route(
    (url) => tableUrl(url, "join_requests"),
    async (route) => {
      if (route.request().method() !== "GET") return route.fallback();
      await route.fulfill({ status: 200, contentType: "application/json", body: "[]" });
    },
  );

  // The game itself: src/lib/sample-data.ts ships no games any more, so the pay
  // page looks g2 up in hosted_games. Answering that with [] rendered "Game not
  // found."; serve the row instead, hosted by the same mocked host.
  // Entry reads too: a slow sandbox read passed the pay page's client deadline (PR #501, run 46971321660).
  await servePayEntryReads(page, GAME_ID);

  await page.route(
    (url) => tableUrl(url, "game_participants"),
    async (route) => {
      const method = route.request().method();
      if (method === "GET") {
        return route.fulfill({ status: 200, contentType: "application/json", body: "[]" });
      }
      if (method === "POST") {
        return route.fulfill({ status: 201, contentType: "application/json", body: "[]" });
      }
      return route.fallback();
    },
  );

  // Stateful submissions: POST adds a pending row; a test-controlled flag
  // flips subsequent GETs to return the same row as `verified`, mimicking
  // the host reviewing the submission out-of-band.
  const submissions: Array<Record<string, unknown>> = [];
  let hostHasVerified = false;

  await page.route(
    (url) => tableUrl(url, "payment_submissions"),
    async (route: Route) => {
      const req = route.request();
      const method = req.method();
      if (method === "GET") {
        const rows = hostHasVerified
          ? submissions.map((s) => ({
              ...s,
              status: "verified",
              reviewer_notes: "Thanks — see you at the game!",
              reviewed_at: new Date().toISOString(),
            }))
          : submissions;
        return route.fulfill({
          status: 200,
          contentType: "application/json",
          headers: { "content-range": `0-${Math.max(0, rows.length - 1)}/${rows.length}` },
          body: JSON.stringify(rows),
        });
      }
      if (method === "POST") {
        let payload: Record<string, unknown> = {};
        try {
          const raw = JSON.parse(req.postData() || "{}");
          payload = Array.isArray(raw) ? raw[0] : raw;
        } catch {
          /* ignore */
        }
        const now = new Date().toISOString();
        const row = {
          id: `sub-${Date.now()}`,
          player_id: userId,
          game_id: GAME_ID,
          host_id: HOST_ID,
          payment_method_id: METHOD_ID,
          payment_type: "venmo",
          screenshot_path: null,
          transaction_reference: null,
          paid_amount: 15,
          paid_at: now,
          notes: null,
          status: "pending",
          reviewer_notes: null,
          submitted_at: now,
          reviewed_at: null,
          ...payload,
        };
        submissions.unshift(row);
        return route.fulfill({
          status: 201,
          contentType: "application/json",
          body: JSON.stringify([row]),
        });
      }
      return route.fallback();
    },
  );

  // ---- Flow ----------------------------------------------------------

  // Not a spec about "Before you join": the viewer has acknowledged it, so the pay page (which asks it
  // before any payment option, docs/paid-path-gates.md section 7) goes straight to the options.
  await stubRiskAcknowledged(page);
  await restoreSession(page);
  await page.goto(`/games/${GAME_ID}/pay`, { waitUntil: "domcontentloaded" });

  // The host takes exactly one method, so the pay screen skips the picker and
  // opens that method's proof step itself. (There is no method row to tap: the
  // only button naming Venmo there launches the Venmo app.)
  await expect(page.getByRole("heading", { name: /i have paid — submit proof/i })).toBeVisible({
    timeout: 10_000,
  });
  await expect(page.getByText("e2e-host", { exact: true })).toBeVisible();

  // Amount (the $15 fee) and date (today) are prefilled and tucked away.

  const submitBtn = page.getByRole("button", { name: /i have paid/i });
  // Paying requires accepting the host's refund terms first.
  await page.getByRole("checkbox", { name: /refund terms/i }).check();
  await Promise.all([
    page.waitForRequest(
      (req) => tableUrl(req.url(), "payment_submissions") && req.method() === "POST",
      { timeout: 10_000 },
    ),
    submitBtn.click(),
  ]);

  // Pending timeline appears first.
  const timeline = page.getByTestId("payment-status-timeline");
  await expect(timeline).toBeVisible({ timeout: 10_000 });
  await expect(timeline).toHaveAttribute("data-status", "pending");

  // Simulate host verification: flip mocked state, then nudge the page's
  // focus-based refresh so it re-fetches submissions immediately (the
  // component also polls every 15s as a fallback).
  hostHasVerified = true;
  await page.evaluate(() => {
    window.dispatchEvent(new Event("focus"));
    document.dispatchEvent(new Event("visibilitychange"));
  });

  // The pay screen updates to the approved / confirmed state.
  await expect(timeline).toHaveAttribute("data-status", "verified", { timeout: 10_000 });
  await expect(timeline).toHaveAttribute("data-payment-state", "confirmed");
  await expect(timeline).toContainText(/confirmed by host/i);
  await expect(timeline).toContainText(/see you at the game/i);

  await ctx.close();
});
