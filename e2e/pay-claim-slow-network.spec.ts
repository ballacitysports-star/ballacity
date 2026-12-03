import { test, expect, type Page, type Request, type Route } from "@playwright/test";
import sharp from "sharp";
import { toJSONAsync } from "seroval";
import {
  PAY_FIXTURE_HOST_ID,
  fixtureGameAnswers,
  payFixtureGameRow,
  servePayEntryReads,
} from "./helpers/pay-fixtures";
import { serverFnId } from "./helpers/server-fn";
import { stubRiskAcknowledged } from "./helpers/risk-ack";
import { answerSessionChecks } from "./helpers/signed-in";

/**
 * E2E: "I have paid" on a slow or broken network (docs/paid-path-gates.md section 3e). The page never hangs on the
 * reads that word a refusal, a claim whose answer was lost is read back instead of being sent twice, a send with no
 * answer says it could not confirm, then sends the same claim again on the next tap, a claim the page's own list
 * shows meanwhile is in (even after the player closed the form it was sent from, with the method picker showing), and
 * a claim found or listed that holds an earlier version of the proof is said to be that version (the same picture
 * attached again is not a change). The host is told once per claim, with what is on file. A send that ends after the
 * player went on, in the app, to another game's pay page leaves that page's list and form alone.
 *
 * The pay page is served as pay-submission-confirmation.spec.ts serves it (one Venmo method, or Venmo and Cash App, a
 * stateful payment_submissions, proof uploads answered here); only the claim's own requests are held or broken.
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
/**
 * Another paid game of the same host, whose pay page the player goes on to in the app (otherGame). No sandbox row has
 * this id, so no realtime change can touch it: every read its pay page needs is answered here.
 */
const OTHER_GAME_ID = "e2e-pay-other-0001";
const HOST_ID = PAY_FIXTURE_HOST_ID;
const METHOD_ID = "mock-method-venmo-1";
const CASH_METHOD_ID = "mock-method-cashapp-1";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const tableUrl = (url: string | URL, table: string) => String(url).includes(`/rest/v1/${table}`);
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => ({
  status,
  contentType: "application/json",
  headers,
  body: JSON.stringify(body),
});
const SUCCESS_TOAST = "Submitted — host will verify shortly.";
const EARLIER_PROOF =
  /your earlier proof had already arrived, so that.s the one the host will review/i;
const isClaimPost = (req: Request) =>
  tableUrl(req.url(), "payment_submissions") && req.method() === "POST";
const claimIdOf = (req: Request) => {
  const raw = JSON.parse(req.postData() || "{}");
  return (Array.isArray(raw) ? raw[0] : raw)?.id as string | undefined;
};

/** What the spec does with each claim POST: the page's row is recorded only when the handler calls `record`. */
type ClaimPost = (route: Route, record: () => Record<string, unknown>, n: number) => Promise<void>;

type ServeOpts = {
  /** Never answer the wording check game_payments_allowed. */
  holdPaymentsAllowed?: boolean;
  /**
   * Whether the nth look-up of a claim by its id fails, so the send's outcome stays unknown. A 500 (statement
   * timeout): postgrest-js retries a GET that gets a 503 or 520 by itself.
   */
  lookupFails?: (n: number) => boolean;
  /** Whether the page's own list of claims shows the recorded ones yet (read-after-write lag when false). */
  listShows?: () => boolean;
  /** Venmo and Cash App, so the page shows the method picker (no form opens by itself); Venmo is picked to start. */
  twoMethods?: boolean;
  /** Also serve OTHER_GAME_ID as a paid game of the same host, with its own (empty) list of claims. */
  otherGame?: boolean;
};

/** The pay page's methods, as get_game_host_payment_methods answers. */
const methodRows = (two: boolean) => [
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
  ...(two
    ? [
        {
          id: CASH_METHOD_ID,
          host_id: HOST_ID,
          payment_type: "cashapp",
          label: "Cash App",
          username: "e2e-cash",
          payment_url: null,
          contact_info: null,
          instructions: null,
          is_enabled: true,
        },
      ]
    : []),
];

async function servePayPage(page: Page, onClaimPost: ClaimPost, opts: ServeOpts = {}) {
  const userId = (JSON.parse(SESSION_JSON!) as { user?: { id?: string } })?.user?.id;
  expect(userId, "session must contain user.id").toBeTruthy();
  const now = () => new Date().toISOString();

  await page.route(
    (url) => tableUrl(url, "game_payment_settings"),
    async (route) => {
      if (route.request().method() !== "GET") return route.fallback();
      const gameId =
        new URL(route.request().url()).searchParams.get("game_id")?.replace(/^eq\./, "") ?? GAME_ID;
      await route.fulfill(
        json(
          [
            {
              id: "mock-settings",
              game_id: gameId,
              host_id: HOST_ID,
              entry_fee: 15,
              accepted_method_ids: opts.twoMethods ? [METHOD_ID, CASH_METHOD_ID] : [METHOD_ID],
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
      await route.fulfill(json(methodRows(!!opts.twoMethods)));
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
  if (opts.otherGame) {
    // Registered after servePayEntryReads, so this route answers hosted_games for both games.
    const games = [payFixtureGameRow(GAME_ID), payFixtureGameRow(OTHER_GAME_ID)];
    await page.route(/\/rest\/v1\/hosted_games(\?|$)/, async (route) => {
      if (route.request().method() !== "GET") return route.fallback();
      const rows = games.filter((g) => fixtureGameAnswers(route.request().url(), String(g.id)));
      await route.fulfill(
        json(rows, 200, {
          "content-range": rows.length ? `0-${rows.length - 1}/${rows.length}` : "*/0",
        }),
      );
    });
  }
  if (opts.holdPaymentsAllowed) {
    // Registered after servePayEntryReads, which answers this check (true), so this route wins: never answered.
    await page.route(
      (u) => String(u).includes("/rest/v1/rpc/game_payments_allowed"),
      () => new Promise<void>(() => {}),
    );
  }
  // The host alert: createNotificationForUser (in-app + push) and the email, answered here and counted.
  const alerts: string[] = [];
  await page.route("**/_serverFn/**", async (route) => {
    const fn = serverFnId(route.request().url());
    if (fn.includes("createNotificationForUser")) alerts.push(route.request().postData() ?? "");
    else if (!fn.includes("emailHostPaymentSubmitted")) return route.fallback();
    const payload = await toJSONAsync({ result: null, error: undefined, context: {} });
    await route.fulfill({
      status: 200,
      headers: { "content-type": "application/json", "x-tss-serialized": "true" },
      body: JSON.stringify(payload.t),
    });
  });
  // Proof screenshots: every upload is stored, under the path the page chose.
  const uploads: string[] = [];
  await page.route(
    (url) => String(url).includes("/storage/v1/object/payment-proofs/"),
    async (route) => {
      if (route.request().method() !== "POST") return route.fallback();
      const path = decodeURIComponent(
        new URL(route.request().url()).pathname.split("/storage/v1/object/payment-proofs/")[1]!,
      );
      uploads.push(path);
      await route.fulfill(json({ Key: `payment-proofs/${path}`, Id: `upload-${uploads.length}` }));
    },
  );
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
  let lookups = 0;
  await page.route(
    (url) => tableUrl(url, "payment_submissions"),
    async (route: Route) => {
      const req = route.request();
      if (req.method() === "GET") {
        const params = new URL(req.url()).searchParams;
        const id = params.get("id")?.replace(/^eq\./, "");
        const gameId = params.get("game_id")?.replace(/^eq\./, "");
        if (id && opts.lookupFails?.(++lookups)) {
          return route.fulfill(
            json(
              {
                message: "canceling statement due to statement timeout",
                code: "57014",
                details: null,
                hint: null,
              },
              500,
            ),
          );
        }
        const rows = id
          ? submissions.filter((s) => s.id === id)
          : opts.listShows && !opts.listShows()
            ? []
            : submissions.filter((s) => !gameId || s.game_id === gameId);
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
  if (opts.twoMethods)
    await page.getByRole("button", { name: /e2e-host/ }).click({ timeout: 10_000 });
  await expect(page.getByRole("heading", { name: /i have paid — submit proof/i })).toBeVisible({
    timeout: 10_000,
  });
  await page.getByRole("checkbox", { name: /refund terms/i }).check();
  const submitBtn = page.getByRole("button", { name: /i have paid/i });
  await expect(submitBtn).toBeEnabled();
  return { submissions, submitBtn, alerts, uploads };
}

/** A small JPEG of one colour: the same colour twice is the same picture, byte for byte. */
const screenshotOf = async (background: string) =>
  sharp({ create: { width: 48, height: 48, channels: 3, background } })
    .jpeg()
    .toBuffer();

/** Attaches a screenshot to the open proof form and waits for its upload. */
async function attachScreenshot(page: Page, uploads: string[], bytes: Buffer, name: string) {
  const before = uploads.length;
  await page
    .locator('input[type="file"]')
    .setInputFiles({ name, mimeType: "image/jpeg", buffer: bytes });
  await expect.poll(() => uploads.length, { timeout: 10_000 }).toBe(before + 1);
  await expect(page.getByRole("button", { name: /i have paid/i })).toBeEnabled();
}

/** Types an amount into the open proof form: what a form that closed and opened again would have lost. */
async function typeAmount(page: Page, value: string) {
  const amount = page.locator("#paid-amount");
  if (!(await amount.isVisible()))
    await page.locator("summary", { hasText: /add details/i }).click();
  await amount.fill(value);
  return amount;
}

const DUPLICATE_ID = {
  code: "23505",
  message: 'duplicate key value violates unique constraint "payment_submissions_pkey"',
  details: "Key (id) already exists.",
  hint: null,
};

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
  const { submissions, submitBtn, alerts } = await servePayPage(page, async (route, record) => {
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
  // The claim read back is the proof this form sent.
  await expect(page.getByText(SUCCESS_TOAST)).toBeVisible();
  await expect(page.getByText(EARLIER_PROOF)).toHaveCount(0);
  await expect(page.getByTestId("pay-claim-unconfirmed")).toHaveCount(0);
  await expect.poll(() => alerts.length).toBe(1);
  expect(posts).toHaveLength(1);
  expect(submissions).toHaveLength(1);
});

test("a send with no answer says it could not confirm, and the next tap sends the same claim", async ({
  page,
}) => {
  test.setTimeout(90_000);
  const { submissions, submitBtn, alerts } = await servePayPage(page, async (route, record, n) => {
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

  expect(alerts).toHaveLength(0);

  await expect(submitBtn).toBeEnabled();
  await submitBtn.click();
  await expectConfirmation(page);
  await expect(page.getByText(SUCCESS_TOAST)).toBeVisible();
  await expect.poll(() => alerts.length).toBe(1);
  expect(ids).toHaveLength(2);
  expect(ids[0]).toMatch(UUID);
  expect(ids[1]).toBe(ids[0]);
  expect(submissions).toHaveLength(1);
});

test("a claim the page lists after an unknown send is in: no tap needed, no second claim, one host alert", async ({
  page,
}) => {
  // The insert landed but its answer was lost, and the look-up by id failed too: the outcome is unknown. The page's
  // list (realtime, its 15 s poll, focus) then shows the claim.
  let listShows = false;
  const { submissions, submitBtn, alerts } = await servePayPage(
    page,
    async (route, record) => {
      record();
      await route.abort("failed");
    },
    { lookupFails: () => true, listShows: () => listShows },
  );
  const ids: string[] = [];
  page.on("request", (req) => {
    if (isClaimPost(req)) ids.push(claimIdOf(req) ?? "");
  });

  await submitBtn.click();
  await expect(page.getByTestId("pay-claim-unconfirmed")).toBeVisible({ timeout: 15_000 });
  expect(alerts).toHaveLength(0);

  listShows = true;
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(page.getByText(SUCCESS_TOAST)).toBeVisible({ timeout: 10_000 });
  await expectConfirmation(page);
  // Nothing asks for another tap. (With one method the page opens a fresh form again, as after any claim.)
  await expect(page.getByTestId("pay-claim-unconfirmed")).toHaveCount(0);
  await expect.poll(() => alerts.length).toBe(1);
  expect(alerts[0]).toContain("$15 via Venmo");
  expect(ids).toHaveLength(1);
  expect(submissions).toHaveLength(1);
});

test("a re-send that finds an earlier version of the proof says that one is on file, and the host is told what is", async ({
  page,
}) => {
  // The first send landed with $15, but its answer and its look-up were lost. The player changes the amount to $20
  // and taps again: the same claim id is taken (23505), and the look-up finds the $15 version.
  let listShows = false;
  const { submissions, submitBtn, alerts } = await servePayPage(
    page,
    async (route, record, n) => {
      if (n === 1) {
        record();
        return route.abort("failed");
      }
      listShows = true;
      await route.fulfill(
        json(
          {
            code: "23505",
            message: 'duplicate key value violates unique constraint "payment_submissions_pkey"',
            details: "Key (id) already exists.",
            hint: null,
          },
          409,
        ),
      );
    },
    { lookupFails: (n) => n === 1, listShows: () => listShows },
  );
  const ids: string[] = [];
  page.on("request", (req) => {
    if (isClaimPost(req)) ids.push(claimIdOf(req) ?? "");
  });

  await submitBtn.click();
  await expect(page.getByTestId("pay-claim-unconfirmed")).toBeVisible({ timeout: 15_000 });
  const amount = page.locator("#paid-amount");
  if (!(await amount.isVisible()))
    await page.locator("summary", { hasText: /add details/i }).click();
  await amount.fill("20");
  await submitBtn.click();

  await expect(page.getByText(EARLIER_PROOF)).toBeVisible({ timeout: 10_000 });
  await expect(page.getByText(SUCCESS_TOAST)).toHaveCount(0);
  await expectConfirmation(page);
  await expect.poll(() => alerts.length).toBe(1);
  expect(alerts[0]).toContain("$15 via Venmo");
  expect(alerts[0]).not.toContain("$20");
  expect(ids).toHaveLength(2);
  expect(ids[1]).toBe(ids[0]);
  expect(submissions).toHaveLength(1);
  expect(submissions[0]!.paid_amount).toBe(15);
});

test("a claim the page lists after a changed re-send also went unanswered is said to be the earlier version", async ({
  page,
}) => {
  // As above, but the re-send's look-up is lost too: the page's own list is what shows the $15 claim.
  let listShows = false;
  const { submissions, submitBtn, alerts } = await servePayPage(
    page,
    async (route, record, n) => {
      if (n === 1) {
        record();
        return route.abort("failed");
      }
      await route.fulfill(
        json(
          {
            code: "23505",
            message: 'duplicate key value violates unique constraint "payment_submissions_pkey"',
            details: "Key (id) already exists.",
            hint: null,
          },
          409,
        ),
      );
    },
    { lookupFails: () => true, listShows: () => listShows },
  );
  const ids: string[] = [];
  page.on("request", (req) => {
    if (isClaimPost(req)) ids.push(claimIdOf(req) ?? "");
  });
  const unconfirmed = page.getByTestId("pay-claim-unconfirmed");

  await submitBtn.click();
  await expect(unconfirmed).toBeVisible({ timeout: 15_000 });
  const amount = page.locator("#paid-amount");
  if (!(await amount.isVisible()))
    await page.locator("summary", { hasText: /add details/i }).click();
  await amount.fill("20");
  await submitBtn.click();
  await expect.poll(() => ids.length).toBe(2);
  await expect(unconfirmed).toBeVisible({ timeout: 15_000 });
  expect(alerts).toHaveLength(0);

  listShows = true;
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(page.getByText(EARLIER_PROOF)).toBeVisible({ timeout: 10_000 });
  await expect(page.getByText(SUCCESS_TOAST)).toHaveCount(0);
  await expectConfirmation(page);
  await expect.poll(() => alerts.length).toBe(1);
  expect(alerts[0]).toContain("$15 via Venmo");
  expect(alerts[0]).not.toContain("$20");
  expect(ids[1]).toBe(ids[0]);
  expect(submissions).toHaveLength(1);
  expect(submissions[0]!.paid_amount).toBe(15);
});

test("a claim sent from a form the player then closed is in once the page lists it: no tap, one host alert", async ({
  page,
}) => {
  // The send landed, its answer and look-up were lost, and the player closed the form. With one method the page opens
  // a fresh form at once; the page's list then shows the claim.
  let listShows = false;
  const { submissions, submitBtn, alerts } = await servePayPage(
    page,
    async (route, record) => {
      record();
      await route.abort("failed");
    },
    { lookupFails: () => true, listShows: () => listShows },
  );
  const ids: string[] = [];
  page.on("request", (req) => {
    if (isClaimPost(req)) ids.push(claimIdOf(req) ?? "");
  });

  await submitBtn.click();
  await expect(page.getByTestId("pay-claim-unconfirmed")).toBeVisible({ timeout: 15_000 });
  await page.getByRole("button", { name: "Close Venmo" }).click();
  await expect(page.getByTestId("pay-claim-unconfirmed")).toHaveCount(0);
  await expect(page.getByRole("heading", { name: /i have paid — submit proof/i })).toBeVisible();
  // Typed into the fresh form: a form that took the claim over would close, and the one the page opens again (one
  // method) would not have it.
  const amount = await typeAmount(page, "17");
  expect(alerts).toHaveLength(0);

  listShows = true;
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(page.getByText(SUCCESS_TOAST)).toBeVisible({ timeout: 10_000 });
  await expectConfirmation(page);
  await expect.poll(() => alerts.length).toBe(1);
  expect(alerts[0]).toContain("$15 via Venmo");
  expect(ids).toHaveLength(1);
  expect(submissions).toHaveLength(1);
  // The page reported it; the fresh form did not send it, and stays as it is ("I have paid", not "Submitted").
  await expect(page.getByRole("heading", { name: /i have paid — submit proof/i })).toBeVisible();
  await expect(amount).toHaveValue("17");
  await expect(submitBtn).toBeVisible();
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await page.waitForTimeout(1_000);
  expect(alerts).toHaveLength(1);
  await expect(amount).toHaveValue("17");
  await expect(submitBtn).toBeVisible();
});

test("with two methods, a closed form's claim the page lists while the next method's form is open is in; that form is left as it is", async ({
  page,
}) => {
  // As above, but the player has opened Cash App's form and typed into it when the page's list shows the claim.
  let listShows = false;
  const { submissions, submitBtn, alerts } = await servePayPage(
    page,
    async (route, record) => {
      record();
      await route.abort("failed");
    },
    { lookupFails: () => true, listShows: () => listShows, twoMethods: true },
  );
  const ids: string[] = [];
  page.on("request", (req) => {
    if (isClaimPost(req)) ids.push(claimIdOf(req) ?? "");
  });
  const closeCash = page.getByRole("button", { name: "Close Cash App" });

  await submitBtn.click();
  await expect(page.getByTestId("pay-claim-unconfirmed")).toBeVisible({ timeout: 15_000 });
  await page.getByRole("button", { name: "Close Venmo" }).click();
  await page.getByRole("button", { name: /e2e-cash/ }).click();
  await expect(closeCash).toBeVisible();
  const amount = await typeAmount(page, "17");
  expect(alerts).toHaveLength(0);

  listShows = true;
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(page.getByText(SUCCESS_TOAST)).toBeVisible({ timeout: 10_000 });
  await expectConfirmation(page);
  await expect.poll(() => alerts.length).toBe(1);
  expect(alerts[0]).toContain("$15 via Venmo");
  // Cash App's form was not taken over: still open, with what was typed into it, and "I have paid".
  await expect(closeCash).toBeVisible();
  await expect(amount).toHaveValue("17");
  await expect(submitBtn).toBeVisible();
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await page.waitForTimeout(1_000);
  await expect(closeCash).toBeVisible();
  await expect(amount).toHaveValue("17");
  await expect(submitBtn).toBeVisible();
  expect(alerts).toHaveLength(1);
  expect(ids).toHaveLength(1);
  expect(submissions).toHaveLength(1);
});

test("a send that ends after the player went on, in the app, to another game's pay page leaves that page's list and form alone", async ({
  page,
}) => {
  // The route component stays mounted from one game's pay page to another's. A notification's link opens the other
  // game's pay page in the app (openDeepLink: router.navigate({ href })) while the first game's claim is still out.
  let release!: () => void;
  const answered = new Promise<void>((resolve) => (release = resolve));
  let postedAt = 0;
  const { submissions, submitBtn, alerts } = await servePayPage(
    page,
    async (route, record) => {
      postedAt = Date.now();
      await answered;
      await route.fulfill(json([record()], 201));
    },
    { otherGame: true },
  );
  const ids: string[] = [];
  page.on("request", (req) => {
    if (isClaimPost(req)) ids.push(claimIdOf(req) ?? "");
  });

  await submitBtn.click();
  await expect(page.getByRole("button", { name: /submitting/i })).toBeDisabled();
  await expect.poll(() => ids.length).toBe(1);
  await page.evaluate((href) => {
    const w = window as unknown as {
      __TSR_ROUTER__: { navigate: (to: { href: string }) => Promise<void> };
    };
    return w.__TSR_ROUTER__.navigate({ href });
  }, `/games/${OTHER_GAME_ID}/pay`);
  await expect(page).toHaveURL(new RegExp(`/games/${OTHER_GAME_ID}/pay$`));
  // The other game's own form (one method: it opens by itself), typed into; nothing of its own is on file.
  await expect(page.getByRole("heading", { name: /i have paid — submit proof/i })).toBeVisible({
    timeout: 10_000,
  });
  await expect(page.getByRole("button", { name: /submitting/i })).toHaveCount(0);
  const amount = await typeAmount(page, "17");
  await expect(page.getByTestId("payment-status-timeline")).toHaveCount(0);

  // Answered inside the insert's 15 s deadline (PAYMENT_CLAIM_WRITE_DEADLINE_MS), or the send would end unknown.
  expect(
    Date.now() - postedAt,
    "the held claim must be answered within its insert deadline",
  ).toBeLessThan(12_000);
  release();
  // The first game's claim is in, and said to be; its host is told once.
  await expect(page.getByText(SUCCESS_TOAST)).toBeVisible({ timeout: 10_000 });
  await expect.poll(() => alerts.length).toBe(1);
  expect(ids).toHaveLength(1);
  expect(submissions).toHaveLength(1);
  expect(submissions[0]!.game_id).toBe(GAME_ID);
  // It is not this game's: no claim shows here, and this game's form is left as it is.
  await page.waitForTimeout(1_000);
  await expect(page).toHaveURL(new RegExp(`/games/${OTHER_GAME_ID}/pay$`));
  await expect(page.getByTestId("payment-status-timeline")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Close Venmo" })).toBeVisible();
  await expect(amount).toHaveValue("17");
  await expect(submitBtn).toBeVisible();
});

test("with two methods, a closed form's claim the page lists is in while the picker shows; the next method's form stays open", async ({
  page,
}) => {
  // No form opens by itself with two methods (and no payment app opened from the page): after X the picker shows. The
  // page's list then shows the claim: the page reports it, once. Tapping the other method opens its form, which is
  // left alone: no toast, no alert, not closed.
  let listShows = false;
  const { submissions, submitBtn, alerts } = await servePayPage(
    page,
    async (route, record) => {
      record();
      await route.abort("failed");
    },
    { lookupFails: () => true, listShows: () => listShows, twoMethods: true },
  );
  const ids: string[] = [];
  page.on("request", (req) => {
    if (isClaimPost(req)) ids.push(claimIdOf(req) ?? "");
  });
  const proofHeading = page.getByRole("heading", { name: /i have paid — submit proof/i });

  await submitBtn.click();
  await expect(page.getByTestId("pay-claim-unconfirmed")).toBeVisible({ timeout: 15_000 });
  await page.getByRole("button", { name: "Close Venmo" }).click();
  await expect(proofHeading).toHaveCount(0);
  await expect(page.getByRole("button", { name: /e2e-cash/ })).toBeVisible();
  expect(alerts).toHaveLength(0);

  listShows = true;
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(page.getByText(SUCCESS_TOAST)).toBeVisible({ timeout: 10_000 });
  await expectConfirmation(page);
  await expect.poll(() => alerts.length).toBe(1);
  expect(alerts[0]).toContain("$15 via Venmo");
  // Reported with the picker showing, and it still shows.
  await expect(proofHeading).toHaveCount(0);
  await expect(page.getByRole("button", { name: /e2e-cash/ })).toBeVisible();

  await page.getByRole("button", { name: /e2e-cash/ }).click();
  await expect(proofHeading).toBeVisible();
  await expect(page.getByRole("button", { name: "Close Cash App" })).toBeVisible();
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await page.waitForTimeout(1_500);
  await expect(proofHeading).toBeVisible();
  await expect(page.getByRole("button", { name: "Close Cash App" })).toBeVisible();
  await expect(page.getByText(SUCCESS_TOAST)).toHaveCount(1);
  expect(alerts).toHaveLength(1);
  expect(ids).toHaveLength(1);
  expect(submissions).toHaveLength(1);
});

test("a re-send from a reopened form with the same screenshot attached again is the same proof: Submitted", async ({
  page,
}) => {
  // The first send (with a screenshot) landed, its answer and look-up were lost, and the player closed the form. The
  // fresh form uploads the same picture again, to a new path; the re-send finds the claim holding the first path.
  let listShows = false;
  const { submissions, submitBtn, alerts, uploads } = await servePayPage(
    page,
    async (route, record, n) => {
      if (n === 1) {
        record();
        return route.abort("failed");
      }
      listShows = true;
      await route.fulfill(json(DUPLICATE_ID, 409));
    },
    { lookupFails: (n) => n === 1, listShows: () => listShows },
  );
  const ids: string[] = [];
  page.on("request", (req) => {
    if (isClaimPost(req)) ids.push(claimIdOf(req) ?? "");
  });
  const picture = await screenshotOf("#336699");

  await attachScreenshot(page, uploads, picture, "proof.jpg");
  await submitBtn.click();
  await expect(page.getByTestId("pay-claim-unconfirmed")).toBeVisible({ timeout: 15_000 });
  await page.getByRole("button", { name: "Close Venmo" }).click();
  await expect(page.getByRole("heading", { name: /i have paid — submit proof/i })).toBeVisible();
  await page.getByRole("checkbox", { name: /refund terms/i }).check();
  await attachScreenshot(page, uploads, picture, "proof.jpg");
  expect(uploads).toHaveLength(2);
  expect(uploads[1]).not.toBe(uploads[0]);
  await page.getByRole("button", { name: /i have paid/i }).click();

  await expect(page.getByText(SUCCESS_TOAST)).toBeVisible({ timeout: 10_000 });
  await expect(page.getByText(EARLIER_PROOF)).toHaveCount(0);
  await expectConfirmation(page);
  await expect.poll(() => alerts.length).toBe(1);
  expect(ids).toHaveLength(2);
  expect(ids[1]).toBe(ids[0]);
  expect(submissions).toHaveLength(1);
  expect(submissions[0]!.screenshot_path).toBe(uploads[0]);
});

test("a re-send from a reopened form with another screenshot is a changed proof: the earlier one is on file", async ({
  page,
}) => {
  // As above, but the player attaches a different picture: that change was not sent, and the page says so.
  let listShows = false;
  const { submissions, submitBtn, alerts, uploads } = await servePayPage(
    page,
    async (route, record, n) => {
      if (n === 1) {
        record();
        return route.abort("failed");
      }
      listShows = true;
      await route.fulfill(json(DUPLICATE_ID, 409));
    },
    { lookupFails: (n) => n === 1, listShows: () => listShows },
  );
  const ids: string[] = [];
  page.on("request", (req) => {
    if (isClaimPost(req)) ids.push(claimIdOf(req) ?? "");
  });

  await attachScreenshot(page, uploads, await screenshotOf("#336699"), "proof.jpg");
  await submitBtn.click();
  await expect(page.getByTestId("pay-claim-unconfirmed")).toBeVisible({ timeout: 15_000 });
  await page.getByRole("button", { name: "Close Venmo" }).click();
  await expect(page.getByRole("heading", { name: /i have paid — submit proof/i })).toBeVisible();
  await page.getByRole("checkbox", { name: /refund terms/i }).check();
  await attachScreenshot(page, uploads, await screenshotOf("#993366"), "other.jpg");
  await page.getByRole("button", { name: /i have paid/i }).click();

  await expect(page.getByText(EARLIER_PROOF)).toBeVisible({ timeout: 10_000 });
  await expect(page.getByText(SUCCESS_TOAST)).toHaveCount(0);
  await expectConfirmation(page);
  await expect.poll(() => alerts.length).toBe(1);
  expect(ids[1]).toBe(ids[0]);
  expect(submissions).toHaveLength(1);
  expect(submissions[0]!.screenshot_path).toBe(uploads[0]);
});
