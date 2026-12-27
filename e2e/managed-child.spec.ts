import {
  expect,
  test,
  type Locator,
  type Page,
  type Request,
  type Response as PageResponse,
} from "@playwright/test";
import type { Session } from "@supabase/supabase-js";
import { answerBackgroundServerFns } from "./helpers/background-server-fns";
import { GRANT_BUDGET_MS, GrantFailed, passwordGrant } from "./helpers/bounded-grant";
import { HAS_BACKEND, account, signInAs } from "./helpers/fixture-auth";
import { storeSession } from "./helpers/fixture-session";
import {
  FALLBACK_BASE_BUDGET_MS,
  FALLBACK_DELETE_TIMEOUT_MS,
  deleteManagedChildrenNamed,
  describeFallback,
} from "./helpers/managed-child-fallback";
import { answerParentCenterPanels } from "./helpers/parent-center-panels";
import { RequestLog, describeStuckPage } from "./helpers/wait-diagnostics";
import { resolveE2eTarget } from "./safety/target-guard";

/**
 * A parent adds a child who has no email or password (a "managed child"),
 * switches into the child's profile, comes back, and deletes it.
 *
 * The form checks need only a signed-in adult. The full flow needs the
 * 20260930120000_managed_children.sql migration on the E2E project and the
 * service role key on the app server (creating a credential-less account is an
 * Admin API call), so it probes the backend first and skips with the reason
 * when either is missing — it never fails a run because the backend is behind.
 *
 * Runs against the shared project, so the child it creates is always deleted
 * again, through the same Parent Center action a parent would use. When that
 * cleanup fails, the test child is deleted from the test process through the
 * server function the Parent Center calls, and the test still fails.
 */

test.skip(!HAS_BACKEND, "Requires backend env (VITE_SUPABASE_URL / SUPABASE_URL).");

const SUPABASE_URL = process.env.VITE_SUPABASE_URL ?? process.env.SUPABASE_URL ?? "";
const PUBLISHABLE_KEY =
  process.env.VITE_SUPABASE_PUBLISHABLE_KEY ?? process.env.SUPABASE_PUBLISHABLE_KEY ?? "";

const CHILD_FIRST = "Eetwoemanaged";

/**
 * How many managed children one guardian may have (MAX_MANAGED in
 * src/lib/managed-children.functions.ts, a server-function module the spec
 * cannot import). More matching cards than this means the card locator is
 * matching something else, not that there is more to clean up.
 */
const MAX_MANAGED = 10;

test.describe("Add your child form", () => {
  // These tests are about the form and the Parent Center, not about signing in: the real sign-in form is covered by
  // fixture-auth-flows.spec.ts and every other signInAs caller. The browser's own grant has no time limit, and while
  // the shared sandbox was slow it held the first test here on /auth past signInAs's 30 s wait. So the host signs in
  // once, in the test process with a bounded grant (one retry only on no answer, 5xx or 429), and each test's browser
  // is given that session the way openAs does. Nothing is answered for it: the auth check, the root gate's checks and
  // every read on these pages stay real.
  let hostSession: Session;
  test.beforeAll(async () => {
    const host = account("host");
    hostSession = await passwordGrant({
      supabaseUrl: SUPABASE_URL,
      publishableKey: PUBLISHABLE_KEY,
      email: host.email,
      password: host.password,
    });
  });

  test("needs a name, a birthday and the guardian's confirmation — not a sport", async ({
    page,
  }) => {
    await storeSession(page, hostSession);
    await page.goto("/players/add?from=parent", { waitUntil: "domcontentloaded" });
    await expect(page.getByRole("heading", { name: /add your child/i })).toBeVisible({
      timeout: 15_000,
    });

    const add = page.getByRole("button", { name: /^add child$/i });
    await expect(add).toBeDisabled();

    await page.locator("#first-name").fill(CHILD_FIRST);
    await expect(add).toBeDisabled();

    await page.locator("#dob").fill("2015-04-02");
    // No attestation yet.
    await expect(add).toBeDisabled();

    await page.locator("#attest").click();
    // No sport chosen, and it must not block.
    await expect(add).toBeEnabled();
  });

  test("refuses an adult birthday", async ({ page }) => {
    await storeSession(page, hostSession);
    await page.goto("/players/add?from=parent", { waitUntil: "domcontentloaded" });
    await page.locator("#first-name").fill(CHILD_FIRST);
    await page.locator("#dob").fill("2000-01-01");
    await page.locator("#attest").click();
    await expect(page.getByText(/makes them an adult/i)).toBeVisible();
    await expect(page.getByRole("button", { name: /^add child$/i })).toBeDisabled();
  });

  // Choosing Parent / Guardian lands here (see onboarding-null-account-type.spec.ts).
  // A parent who is not ready to add a child yet can go on to the Parent Center.
  test("Add your child, reached from onboarding, can be skipped for the Parent Center", async ({
    page,
  }) => {
    await storeSession(page, hostSession);
    await page.goto("/players/add?from=parent", { waitUntil: "domcontentloaded" });
    await expect(page.getByRole("heading", { name: /add your child/i })).toBeVisible({
      timeout: 15_000,
    });
    // From the Parent Center there is nothing to skip.
    await expect(page.getByRole("link", { name: /skip for now/i })).toHaveCount(0);

    await page.goto("/players/add?from=onboarding", { waitUntil: "domcontentloaded" });
    await expect(page.getByRole("heading", { name: /add your child/i })).toBeVisible({
      timeout: 15_000,
    });
    await page.getByRole("link", { name: /skip for now/i }).click();
    await expect(page).toHaveURL(/\/parent(?:[?#].*)?$/, { timeout: 15_000 });
  });
});

test.describe("managed child, end to end", () => {
  test.describe.configure({ mode: "serial" });

  // One test in this group, so beforeEach runs once. Is the migration on this
  // backend? Ask with the host's own token: an unapplied migration answers 404
  // for the function.
  test.beforeEach(async ({ request }) => {
    const host = account("host");
    const tokenRes = await request.post(`${SUPABASE_URL}/auth/v1/token?grant_type=password`, {
      headers: { apikey: PUBLISHABLE_KEY, "Content-Type": "application/json" },
      data: { email: host.email, password: host.password },
    });
    const token = tokenRes.ok()
      ? ((await tokenRes.json()) as { access_token?: string }).access_token
      : null;
    const probe = token
      ? await request.post(`${SUPABASE_URL}/rest/v1/rpc/is_managed_account`, {
          headers: {
            apikey: PUBLISHABLE_KEY,
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
          },
          data: { _user: "00000000-0000-0000-0000-000000000000" },
        })
      : null;
    test.skip(
      probe?.ok() !== true,
      "E2E backend has not applied 20260930120000_managed_children.sql.",
    );
  });

  /**
   * A child's card button in the Parent Center roster. Found by its stable id prefix rather than a
   * role: the cards were tabs until the roster stopped using tab semantics (axe), and are buttons now.
   */
  const childCard = (page: Page, first: string) =>
    page.locator('button[id^="child-tab-"]', { hasText: new RegExp(first) });

  /** How long the roster gets to show, before and after the one reload. */
  const ROSTER_WAIT_MS = 20_000;
  const RELOAD_TIMEOUT_MS = 30_000;

  /** Follow the page's server-function and auth requests while cleanup runs, for the messages below. */
  function watchRequests(page: Page) {
    const log = new RequestLog();
    const onRequest = (r: Request) => log.started(r, r.url());
    const onResponse = (res: PageResponse) => log.answered(res.request(), res.status());
    const onFinished = (r: Request) => log.ended(r);
    const onFailed = (r: Request) => log.ended(r, r.failure()?.errorText ?? "failed");
    page.on("request", onRequest);
    page.on("response", onResponse);
    page.on("requestfinished", onFinished);
    page.on("requestfailed", onFailed);
    return {
      log,
      stop: () => {
        page.off("request", onRequest);
        page.off("response", onResponse);
        page.off("requestfinished", onFinished);
        page.off("requestfailed", onFailed);
      },
    };
  }

  /**
   * Where the Parent Center stood: its URL, which of its loading states it showed, the requests still running, and
   * every answer of listMyChildren (the roster read). Paths, statuses and timings only.
   */
  async function describeParentCenter(page: Page, log: RequestLog): Promise<string> {
    const shown = (l: Locator) =>
      l
        .first()
        .isVisible()
        .catch(() => false);
    return describeStuckPage({
      url: page.url(),
      shown: {
        '"Your family" heading': await shown(page.getByRole("heading", { name: /^your family$/i })),
        // Several sections of /parent can say "Loading…", not just the roster: this reports only that one of them does.
        'a "Loading…" text': await shown(page.getByText("Loading…", { exact: true })),
        "the account loader": await shown(
          page.getByText(/^(?:Loading your account…|Signing you in…)$/),
        ),
      },
      log,
      watch: "listMyChildren",
    });
  }

  /** Run a check; when it fails, add where the Parent Center stood to its message. */
  async function withPageState(page: Page, log: RequestLog, check: () => Promise<void>) {
    try {
      await check();
    } catch (error) {
      throw new Error(
        `${error instanceof Error ? error.message : String(error)}\n\n${await describeParentCenter(page, log)}`,
        { cause: error },
      );
    }
  }

  /**
   * Wait for `target` on /parent. If it has not shown within 20 s, note where the page stood, reload once and wait
   * 20 s more, adding both to the test's budget. One reload per cleanup (`cleanup.reloaded`): a wait that fails after
   * it fails at once. Cleanup only, never the journey under test, and what it waits for must still show before anything
   * is counted or deleted. Each failure says where the page stood.
   */
  async function showsWithOneReload(
    page: Page,
    target: Locator,
    log: RequestLog,
    cleanup: { reloaded: boolean },
  ) {
    try {
      await expect(target).toBeVisible({ timeout: ROSTER_WAIT_MS });
      return;
    } catch (error) {
      if (cleanup.reloaded)
        throw new Error(
          [
            `The Parent Center did not show its roster (or the child's banner) within ${ROSTER_WAIT_MS / 1000} s, ` +
              "and this cleanup has already reloaded once.",
            await describeParentCenter(page, log),
            "",
            error instanceof Error ? error.message : String(error),
          ].join("\n"),
          { cause: error },
        );
    }
    cleanup.reloaded = true;
    const before = await describeParentCenter(page, log);
    test.setTimeout(test.info().timeout + RELOAD_TIMEOUT_MS + ROSTER_WAIT_MS + 10_000);
    try {
      await page.reload({ waitUntil: "domcontentloaded", timeout: RELOAD_TIMEOUT_MS });
      await expect(target).toBeVisible({ timeout: ROSTER_WAIT_MS });
    } catch (error) {
      throw new Error(
        [
          `The Parent Center did not show its roster (or the child's banner) within ${ROSTER_WAIT_MS / 1000} s, ` +
            "nor after one reload.",
          "Before the reload:",
          before,
          "After it:",
          await describeParentCenter(page, log),
          "",
          error instanceof Error ? error.message : String(error),
        ].join("\n"),
        { cause: error },
      );
    }
    test.info().annotations.push({
      type: "cleanup-reloaded",
      description: `The roster showed only after one reload. Before it:\n${before}`,
    });
  }

  /**
   * Delete the guardian's test children from the test process, through the server function the Parent Center's
   * delete button calls, with the guardian's own token from a bounded grant. Never throws; says what it did.
   */
  async function deleteLeftoversFromTestProcess(baseURL: string | undefined): Promise<string> {
    test.setTimeout(test.info().timeout + GRANT_BUDGET_MS + FALLBACK_BASE_BUDGET_MS);
    const host = account("host");
    let session: Session;
    try {
      session = await passwordGrant({
        supabaseUrl: SUPABASE_URL,
        publishableKey: PUBLISHABLE_KEY,
        email: host.email,
        password: host.password,
      });
    } catch (error) {
      return `Server-side cleanup could not sign the guardian in (${
        error instanceof GrantFailed ? error.message : "the grant failed"
      }).`;
    }
    const result = await deleteManagedChildrenNamed({
      baseUrl: baseURL ?? "http://localhost:8080",
      supabaseUrl: SUPABASE_URL,
      publishableKey: PUBLISHABLE_KEY,
      accessToken: session.access_token,
      name: CHILD_FIRST,
      max: MAX_MANAGED,
      onPlan: (children) =>
        test.setTimeout(test.info().timeout + children * FALLBACK_DELETE_TIMEOUT_MS),
    });
    return describeFallback(result);
  }

  /**
   * Delete every test child this guardian has, not just one.
   *
   * The project is shared and a run can stop between "add" and "delete" (a
   * failed step, a cancelled job), leaving a child behind. Deleting only the
   * first match used to leave the rest for good: with two or more left over,
   * the card locator matched several buttons, `appears` failed on the strict
   * match, and cleanup returned without deleting anything, so leftovers only
   * ever grew (eight in CI by 2026-11-13) — and the guardian's managed-child
   * limits refuse new children once enough pile up.
   */
  async function deleteTestChildren(page: Page, baseURL: string | undefined) {
    const requests = watchRequests(page);
    try {
      await deleteTestChildrenOnPage(page, requests.log);
    } catch (error) {
      // A child left on the shared project fails the next spec that reads this guardian's family
      // (managed-handover.spec.ts). Delete it the other way, then fail all the same: the Parent Center delete is part of
      // what this test proves.
      const fallback = await deleteLeftoversFromTestProcess(baseURL);
      throw new Error(
        `The Parent Center cleanup failed. ${fallback}\n\n${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    } finally {
      requests.stop();
    }
  }

  async function deleteTestChildrenOnPage(page: Page, log: RequestLog) {
    await page.goto("/parent", { waitUntil: "domcontentloaded" });
    // The roster loads after the page; wait until it has settled (some child
    // card, or the empty state) rather than sampling once.
    const roster = page
      .locator('button[id^="child-tab-"]')
      .first()
      .or(page.getByText("No children yet", { exact: true }));
    // A roster that failed to load is neither, and is never read as nothing left
    // to delete, which would leave a child on the shared project. The waits
    // below also end on it, so cleanup fails with a named message, not a bare
    // timeout.
    const rosterError = page.getByText(/couldn.t load your children/i);
    // Still inside the child's profile (a step failed mid-way)? The banner is
    // on every page there, rendered with the page itself; go back to the
    // guardian first. Wait for whichever the page shows rather than giving the
    // banner a fixed 5 s to appear, which every clean run paid twice.
    const back = page.getByRole("button", { name: /^back to /i });
    const cleanup = { reloaded: false };
    await showsWithOneReload(page, back.or(roster).or(rosterError).first(), log, cleanup);
    // The roster can paint a moment before the banner while the page is still
    // in the child's identity: give the banner a short look before deciding.
    const inChild = await back
      .waitFor({ state: "visible", timeout: 2_000 })
      .then(() => true)
      .catch(() => false);
    if (inChild) {
      await back.click();
      await expect(page).toHaveURL(/\/parent/, { timeout: 30_000 });
    }
    await showsWithOneReload(page, roster.or(rosterError).first(), log, cleanup);
    // Count only once a read has answered: cards and "No children yet" show only then. Waiting for the error to go
    // away is not enough, because a re-read swaps the error card for "Loading…", where the count is 0 too.
    await withPageState(page, log, () =>
      expect(
        roster.first(),
        "the Parent Center could not load the roster, so what is left on the project is unknown",
      ).toBeVisible({ timeout: 5_000 }),
    );
    const cards = childCard(page, CHILD_FIRST);
    const leftovers = await cards.count();
    expect(
      leftovers,
      `${leftovers} "${CHILD_FIRST}" cards, more than a guardian can have: the card locator matches something else`,
    ).toBeLessThanOrEqual(MAX_MANAGED);
    // Each leftover is a real delete round trip (the server function, the account purge, then the
    // roster refetch): budget for it.
    if (leftovers > 0) test.setTimeout(test.info().timeout + leftovers * 70_000);
    for (let left = leftovers; left > 0; left -= 1) {
      await cards.first().click();
      page.once("dialog", (d) => void d.accept(CHILD_FIRST));
      await page
        .getByRole("button", { name: new RegExp(`delete ${CHILD_FIRST}'s profile`, "i") })
        .click();
      // Wait on the server's answer, not on a fixed time: the Parent Center shows its toast only when
      // deleteManagedChild returns. On a loaded sandbox that round trip has taken up to ~19 s of the old
      // 20 s card wait in passing runs and just over it twice (#477, 2026-11-25; the delete itself
      // completed both times). A refusal fails here at once with the app's own message.
      const answer = page.getByText(
        new RegExp(`${CHILD_FIRST}.*profile was deleted|couldn't delete that profile`, "i"),
      );
      await expect(answer.first()).toBeVisible({ timeout: 60_000 });
      await expect(
        page.getByText(/couldn't delete that profile/i),
        "the Parent Center reported the delete failed",
      ).toHaveCount(0);
      await expect(cards).toHaveCount(left - 1, { timeout: 20_000 });
    }
  }

  /** Who the browser has stored as signed in (supabase-js's own copy), or null. */
  const storedUserId = (page: Page) =>
    page.evaluate(() => {
      const key = Object.keys(localStorage).find((k) => /^sb-.*-auth-token$/.test(k));
      const raw = key ? localStorage.getItem(key) : null;
      return raw ? ((JSON.parse(raw) as { user?: { id?: string } }).user?.id ?? null) : null;
    });

  /**
   * Tap "Back to …" while a check of who is signed in, sent as the child, is still on its way, and have it answered just
   * after the guardian is back. By then the child's session has ended, so the answer is "session not found", and
   * supabase-js drops the stored session on it without looking whose it is. The sandbox run of 2026-12-27 met this by
   * chance: the guardian landed on /auth. The page that opens next has to put them back (src/lib/managed-session.ts).
   */
  async function switchBackWithALateCheck(page: Page) {
    const childId = await storedUserId(page);
    // A second tab, without the app, reads the storage both share: while the next page of the first one is held, the
    // first one runs on but Playwright's evaluate() there never answers.
    const reader = await page.context().newPage();
    const CHECK = "**/auth/v1/user";
    const isParentPage = (url: URL) => url.pathname === "/parent";
    let sent = () => {};
    const checkSent = new Promise<void>((resolve) => (sent = resolve));
    let answer = () => {};
    const answerCheck = new Promise<void>((resolve) => (answer = resolve));
    let openParent = () => {};
    const parentMayOpen = new Promise<void>((resolve) => (openParent = resolve));
    let lateStatus = 0;
    let holding = false;
    try {
      await reader.goto("/robots.txt");
      await page.route(CHECK, async (route) => {
        if (holding) return route.continue();
        holding = true;
        sent();
        await answerCheck;
        const response = await route.fetch();
        lateStatus = response.status();
        await route.fulfill({ response });
      });
      await page.route(isParentPage, async (route) => {
        if (route.request().isNavigationRequest()) await parentMayOpen;
        await route.continue();
      });
      await page.evaluate(async () => {
        const mod = await import("/src/integrations/supabase/client.ts");
        void mod.supabase.auth.getUser();
      });
      await checkSent;

      const parentAsked = page.waitForRequest(
        (r) => r.isNavigationRequest() && isParentPage(new URL(r.url())),
      );
      await page.getByRole("button", { name: /^back to /i }).click();
      await parentAsked;
      const back = await storedUserId(reader);
      expect(back, "the guardian should be stored as signed in").not.toBeNull();
      expect(back).not.toBe(childId);
      answer();
      await expect
        .poll(() => storedUserId(reader), {
          message:
            "the late answer should drop the stored guardian; if a supabase-js update stopped that, see managed-session.switch-back.test.ts",
          timeout: 20_000,
        })
        .toBeNull();
      expect(lateStatus).toBe(403);
    } finally {
      // Whatever went wrong, the cleanup after it has to be able to open /parent.
      answer();
      openParent();
      await page.unroute(isParentPage);
      await page.unroute(CHECK);
      await reader.close();
    }
  }

  test("add, switch in, switch back, delete", async ({ page, baseURL }) => {
    // This journey is a chain of full page loads and two identity switches
    // (sign in, /parent, /players/add, /parent, into the child's /profile,
    // /settings, back to /parent, /parent again for cleanup). Each one has to
    // hear from the auth server before it can go on: the auth store verifies
    // the session on every load, the root gate's age and account-type checks
    // verify the token on the server, and switching back re-checks the
    // guardian's session. Those calls take 1-8 s on a loaded sandbox. Measured:
    // ~15-20 s against the fast local stack (~25 s with the second round it gets
    // below), 21-37 s on CI's sandbox, and 50-60 s with the local gateway's
    // E2E_LOCAL_AUTH_LATENCY_MS=500-4000, where the default 60 s no longer holds
    // it. The waits inside keep their own limits; this is the budget for the
    // whole chain of them.
    test.setTimeout(120_000);
    // The root layout's background calls (on every page, the child's included) and the Parent
    // Center's display-only panel reads (on /parent only), which this spec checks none of, are
    // answered in the browser. The roster, the add, the switch both ways, the delete, the root
    // gate's checks and the child's own page reads stay real.
    // What is known. Offline, at 2-3 s per sandbox call, the switch into the child missed its 30 s
    // URL wait below every time while those reads were real, and passed every time with them
    // answered; CI run 46933313499 missed the same wait. Above about 3.5 s per call, the switch's
    // own 6-7 sandbox calls plus verifyOtp outlast the 30 s by themselves. Queueing behind
    // Chromium's 6 connections to the dev server was the explanation offered then; it has not been
    // shown in CI, where few calls still reach the dev server once these are answered. What CI
    // shows is that this spec's intermittent failures come in runs where the shared sandbox is slow
    // for a stretch of the suite: every test that makes real sandbox calls is slower then,
    // including a signed-out test that answers nothing in the browser. The cleanup's roster
    // missing its 20 s wait (46781275177, before these answers were added, and once since) is one
    // of those; which step of the /parent load used the 20 s is not known. deleteTestChildren now
    // says where the page stood, reloads once, and if cleanup still fails deletes the child from
    // the test process before failing. What causes the slow stretch is not known either.
    await answerBackgroundServerFns(page);
    await answerParentCenterPanels(page);
    await signInAs(page, "host");
    // Start from a guardian with no test child, so the one created below is
    // the only card that can match.
    await deleteTestChildren(page, baseURL);
    let flowFailed = false;
    let flowError: unknown;
    try {
      await page.goto("/players/add?from=parent", { waitUntil: "domcontentloaded" });
      await page.locator("#first-name").fill(CHILD_FIRST);
      await page.locator("#last-name").fill("Tester");
      await page.locator("#dob").fill("2015-04-02");
      await page.locator("#attest").click();
      await page.getByRole("button", { name: /^add child$/i }).click();

      // The confirmation, not a raw error (§23).
      await expect(
        page.getByRole("heading", { name: new RegExp(`${CHILD_FIRST}'s profile is ready`, "i") }),
      ).toBeVisible({ timeout: 30_000 });

      // Parent Center lists the child as managed, with every control in place.
      await page.getByRole("button", { name: /go to parent center/i }).click();
      await expect(page).toHaveURL(/\/parent/, { timeout: 15_000 });
      const tab = childCard(page, CHILD_FIRST);
      await expect(tab).toBeVisible({ timeout: 20_000 });
      await tab.click();
      await expect(page.getByText(/managed by you — no email or password/i)).toBeVisible();

      // Switch in: the whole app is now the child, with the child's rules.
      await page
        .getByRole("button", { name: new RegExp(`switch to ${CHILD_FIRST}'s profile`, "i") })
        .click();
      await expect(page).toHaveURL(/\/profile/, { timeout: 30_000 });
      await expect(
        page.getByText(new RegExp(`managing ${CHILD_FIRST} T\\.'s profile`, "i")),
      ).toBeVisible({
        timeout: 20_000,
      });

      // No credential surfaces inside a child's profile. First wait for the
      // page itself, still as the child (the banner survives the full load):
      // on the loading screen both absence checks would pass unread.
      await page.goto("/settings", { waitUntil: "domcontentloaded" });
      const back = page.getByRole("button", { name: /^back to /i });
      await expect(back).toBeVisible({ timeout: 20_000 });
      await expect(page.getByRole("button", { name: /^sign out$/i })).toBeVisible();
      await expect(page.getByText(/password & sign-in/i)).toHaveCount(0);
      await expect(page.getByText(/^delete account$/i)).toHaveCount(0);

      // One tap back to the guardian.
      await back.click();
      await expect(page).toHaveURL(/\/parent/, { timeout: 30_000 });
      await expect(page.getByText(/managing .*'s profile/i)).toHaveCount(0);

      // And once more, with a late answer about the child that signs the guardian out again on the way. The order is
      // forced here, so the throwaway stack of every pull request is enough: on the shared sandbox two more switches
      // would only meet more of its slow stretches (above).
      const target = resolveE2eTarget(process.env);
      if (target.ok && target.target.kind === "local") {
        await expect(tab).toBeVisible({ timeout: 20_000 });
        await tab.click();
        await page
          .getByRole("button", { name: new RegExp(`switch to ${CHILD_FIRST}'s profile`, "i") })
          .click();
        await expect(page).toHaveURL(/\/profile/, { timeout: 30_000 });
        await expect(back).toBeVisible({ timeout: 20_000 });
        await switchBackWithALateCheck(page);
        await expect(
          tab,
          "the guardian should be back in the Parent Center, not on the sign-in page",
        ).toBeVisible({ timeout: 30_000 });
        await expect(page).toHaveURL(/\/parent$/);
      }
    } catch (error) {
      flowFailed = true;
      flowError = error;
    }
    try {
      await deleteTestChildren(page, baseURL);
    } catch (cleanupError) {
      // When the flow passed, a failed cleanup fails the test. When the flow
      // already failed, its error is the one to report, so the cleanup error
      // is attached as an annotation instead. Either way deleteTestChildren
      // has already tried the server-side delete, and the next run's opening
      // cleanup removes whatever is still left.
      if (!flowFailed) throw cleanupError;
      test.info().annotations.push({
        type: "cleanup-failed",
        description: cleanupError instanceof Error ? cleanupError.message : String(cleanupError),
      });
    }
    if (flowFailed) throw flowError;
  });
});
