import { test, expect, type Page, type Request, type Route } from "@playwright/test";
import { PAY_FIXTURE_HOST_ID, servePayEntryReads } from "./helpers/pay-fixtures";
import { stubRiskAcknowledged } from "./helpers/risk-ack";
import { answerSessionChecks } from "./helpers/signed-in";

/**
 * E2E: "I have paid" on a slow or broken network (docs/paid-path-gates.md section 3e). The page never hangs on the
 * reads that word a refusal, a claim whose answer was lost is read back instead of being sent twice, and a send with
 * no answer says it could not confirm, then sends the same claim again on the next tap.
 *
 * The pay page is served as pay-submission-confirmation.spec.ts serves it (one Venmo method, a stateful
 * payment_submissions); only the claim's own requests are held or broken here.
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
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const tableUrl = (url: string | URL, table: string) => String(url).includes(`/rest/v1/${table}`);
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => ({
  status,
  contentType: "application/json",
  headers,
  body: JSON.stringify(body),
});
const isClaimPost = (req: Request) =>
  tableUrl(req.url(), "payment_submissions") && req.method() === "POST";
const claimIdOf = (req: Request) => {
  const raw = JSON.parse(req.postData() || "{}");
  return (Array.isArray(raw) ? raw[0] : raw)?.id as string | undefined;
};

/** What the spec does with each claim POST: the page's row is recorded only when the handler calls `record`. */
type ClaimPost = (route: Route, record: () => Record<string, unknown>, n: number) => Promise<void>;

async function servePayPage(
  page: Page,
  onClaimPost: ClaimPost,
  opts: { holdPaymentsAllowed?: boolean } = {},
) {
  const userId = (JSON.parse(SESSION_JSON!) as { user?: { id?: string } })?.user?.id;
  expect(userId, "session must contain user.id").toBeTruthy();
  const now = () => new Date().toISOString();

  await page.route(
    (url) => tableUrl(url, "game_payment_settings"),
    async (route) => {
      if (route.request().method() !== "GET") return route.fallback();
      await route.fulfill(
        json(
          [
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
              created_at: now(),
              updated_at: now(),
            },
          ],
          200,
          { "content-range": "0-0/1" },
        ),
      );
    },
  );
  await page.route(
    (url) =>
      tableUrl(url, "host_payment_methods") ||
      String(url).includes("/rest/v1/rpc/get_game_host_payment_methods"),
    async (route) => {
      if (!["GET", "POST"].includes(route.request().method())) return route.fallback();
      await route.fulfill(
        json([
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
      );
    },
  );
  await page.route(
    (url) => tableUrl(url, "join_requests"),
    async (route) => {
      if (route.request().method() !== "GET") return route.fallback();
      await route.fulfill(json([]));
    },
  );
  await servePayEntryReads(page, GAME_ID);
  if (opts.holdPaymentsAllowed) {
    // Registered after servePayEntryReads, which answers this check (true), so this route wins: never answered.
    await page.route(
      (u) => String(u).includes("/rest/v1/rpc/game_payments_allowed"),
      () => new Promise<void>(() => {}),
    );
  }
  await page.route(
    (url) => tableUrl(url, "game_participants"),
    async (route) => {
      const method = route.request().method();
      if (method === "GET") return route.fulfill(json([]));
      if (method === "POST") return route.fulfill(json([], 201));
      return route.fallback();
    },
  );

  // Stateful payment_submissions. A GET answers with the recorded claims (the page's list, and the look-up by id a
  // send makes when its outcome is unknown).
  const submissions: Array<Record<string, unknown>> = [];
  let posts = 0;
  await page.route(
    (url) => tableUrl(url, "payment_submissions"),
    async (route: Route) => {
      const req = route.request();
      if (req.method() === "GET") {
        const id = new URL(req.url()).searchParams.get("id")?.replace(/^eq\./, "");
        const rows = id ? submissions.filter((s) => s.id === id) : submissions;
        return route.fulfill(
          json(rows, 200, {
            "content-range": rows.length ? `0-${rows.length - 1}/${rows.length}` : "*/0",
          }),
        );
      }
      if (req.method() !== "POST") return route.fallback();
      posts += 1;
      const record = () => {
        const raw = JSON.parse(req.postData() || "{}");
        const payload = (Array.isArray(raw) ? raw[0] : raw) as Record<string, unknown>;
        const row = {
          player_id: userId,
          game_id: GAME_ID,
          host_id: HOST_ID,
          payment_method_id: METHOD_ID,
          payment_type: "venmo",
          screenshot_path: null,
          transaction_reference: null,
          paid_amount: 15,
          paid_at: now(),
          notes: null,
          status: "pending",
          reviewer_notes: null,
          submitted_at: now(),
          reviewed_at: null,
          ...payload,
        };
        submissions.unshift(row);
        return row;
      };
      await onClaimPost(route, record, posts);
    },
  );

  await stubRiskAcknowledged(page);
  await answerSessionChecks(page);
  await page.goto("/", { waitUntil: "domcontentloaded" });
  await page.evaluate(
    ([key, value]) => window.localStorage.setItem(key!, value!),
    [STORAGE_KEY!, SESSION_JSON!],
  );
  await page.goto(`/games/${GAME_ID}/pay`, { waitUntil: "domcontentloaded" });
  await expect(page.getByRole("heading", { name: /i have paid — submit proof/i })).toBeVisible({
    timeout: 10_000,
  });
  await page.getByRole("checkbox", { name: /refund terms/i }).check();
  const submitBtn = page.getByRole("button", { name: /i have paid/i });
  await expect(submitBtn).toBeEnabled();
  return { submissions, submitBtn };
}

async function expectConfirmation(page: Page) {
  const timeline = page.getByTestId("payment-status-timeline");
  await expect(timeline).toBeVisible({ timeout: 10_000 });
  await expect(timeline).toHaveAttribute("data-status", "pending");
}

test.afterEach(async ({ page }) => {
  // Held requests are never answered; let the page go without waiting on them.
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

test("a wording check that never answers does not hold the claim back", async ({ page }) => {
  // Main waited on game_payments_allowed with no deadline: "Submitting…" for good, and no POST. The database asks
  // the same question on the insert, so the claim is sent once the check's 4 s are up.
  const { submissions, submitBtn } = await servePayPage(
    page,
    async (route, record) => {
      await route.fulfill(json([record()], 201));
    },
    { holdPaymentsAllowed: true },
  );
  const asked = page.waitForRequest((req) =>
    req.url().includes("/rest/v1/rpc/game_payments_allowed"),
  );
  const tapped = Date.now();
  const [post] = await Promise.all([
    page.waitForRequest(isClaimPost, { timeout: 10_000 }),
    submitBtn.click(),
  ]);
  await asked;
  // Sent once the check's 4 s were up (PAYMENT_PRECHECK_DEADLINE_MS), not before: the check was held.
  expect(Date.now() - tapped).toBeGreaterThanOrEqual(3_500);
  expect(claimIdOf(post)).toMatch(UUID);
  await expectConfirmation(page);
  expect(submissions).toHaveLength(1);
});

test("a claim that landed but whose answer was lost is read back, not sent twice", async ({
  page,
}) => {
  const { submissions, submitBtn } = await servePayPage(page, async (route, record) => {
    record();
    await route.abort("failed");
  });
  const posts: string[] = [];
  page.on("request", (req) => {
    if (isClaimPost(req)) posts.push(claimIdOf(req) ?? "");
  });
  const lookup = page.waitForRequest(
    (req) =>
      tableUrl(req.url(), "payment_submissions") &&
      req.method() === "GET" &&
      /[?&]id=eq\./.test(req.url()),
    { timeout: 10_000 },
  );
  await submitBtn.click();
  const look = new URL((await lookup).url()).searchParams;
  expect(look.get("id")).toBe(`eq.${posts[0]}`);
  expect(look.get("player_id")).toMatch(/^eq\./);
  await expectConfirmation(page);
  await expect(page.getByTestId("pay-claim-unconfirmed")).toHaveCount(0);
  expect(posts).toHaveLength(1);
  expect(submissions).toHaveLength(1);
});

test("a send with no answer says it could not confirm, and the next tap sends the same claim", async ({
  page,
}) => {
  test.setTimeout(90_000);
  const { submissions, submitBtn } = await servePayPage(page, async (route, record, n) => {
    // The first send is held for good (nothing recorded); the second is answered.
    if (n === 1) return new Promise<void>(() => {});
    await route.fulfill(json([record()], 201));
  });
  const ids: string[] = [];
  page.on("request", (req) => {
    if (isClaimPost(req)) ids.push(claimIdOf(req) ?? "");
  });

  await submitBtn.click();
  await expect(page.getByRole("button", { name: /submitting/i })).toBeDisabled();
  // 6 s in: still sending, and the page says so.
  await expect(page.getByTestId("pay-claim-slow")).toBeVisible({ timeout: 10_000 });
  // 15 s for the insert, then the look-up (nothing recorded): the outcome is unknown, never "not saved".
  const unconfirmed = page.getByTestId("pay-claim-unconfirmed");
  await expect(unconfirmed).toBeVisible({ timeout: 25_000 });
  await expect(unconfirmed).toContainText(/couldn.t confirm your proof was sent/i);
  await expect(page.getByTestId("pay-claim-slow")).toHaveCount(0);
  await expect(page.getByText(/couldn.t save this payment/i)).toHaveCount(0);

  await expect(submitBtn).toBeEnabled();
  await submitBtn.click();
  await expectConfirmation(page);
  expect(ids).toHaveLength(2);
  expect(ids[0]).toMatch(UUID);
  expect(ids[1]).toBe(ids[0]);
  expect(submissions).toHaveLength(1);
});
