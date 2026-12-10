import { expect, test, type Page } from "@playwright/test";
import { answerBackgroundServerFns } from "./helpers/background-server-fns";
import { HAS_BACKEND, account, signInAs } from "./helpers/fixture-auth";
import { answerParentCenterPanels } from "./helpers/parent-center-panels";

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
 * again, through the same Parent Center action a parent would use.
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
  test("needs a name, a birthday and the guardian's confirmation — not a sport", async ({
    page,
  }) => {
    await signInAs(page, "host");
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
    await signInAs(page, "host");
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
    await signInAs(page, "host");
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
  async function deleteTestChildren(page: Page) {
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
    await expect(back.or(roster).or(rosterError).first()).toBeVisible({ timeout: 20_000 });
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
    await expect(roster.or(rosterError).first()).toBeVisible({ timeout: 20_000 });
    // Count only once a read has answered: cards and "No children yet" show only then. Waiting for the error to go
    // away is not enough, because a re-read swaps the error card for "Loading…", where the count is 0 too.
    await expect(
      roster.first(),
      "the Parent Center could not load the roster, so what is left on the project is unknown",
    ).toBeVisible({ timeout: 5_000 });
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

  test("add, switch in, switch back, delete", async ({ page }) => {
    // This journey is a chain of full page loads and two identity switches
    // (sign in, /parent, /players/add, /parent, into the child's /profile,
    // /settings, back to /parent, /parent again for cleanup). Each one has to
    // hear from the auth server before it can go on: the auth store verifies
    // the session on every load, the root gate's age and account-type checks
    // verify the token on the server, and switching back re-checks the
    // guardian's session. Those calls take 1-8 s on a loaded sandbox. Measured:
    // ~15-20 s against the fast local stack, 21-37 s on CI's sandbox, and
    // 50-60 s with the local gateway's E2E_LOCAL_AUTH_LATENCY_MS=500-4000, where
    // the default 60 s no longer holds it. The waits inside keep their own
    // limits; this is the budget for the whole chain of them.
    test.setTimeout(120_000);
    // Chromium opens at most 6 connections to the Vite dev server over HTTP/1.1, and each
    // server-function call holds one while the dev server waits on the sandbox. With the child's
    // panel open, the Parent Center has about a dozen display reads in flight, so the switch into
    // the child queues twice: startManagedSession waits behind them, and after verifyOtp (whose
    // SIGNED_IN re-fetches every query) the dynamic import of three dev modules the switch needs
    // before it navigates waits again. This is likely why the switch missed the 30 s wait below
    // in CI run 46933313499: offline, at 2-3 s per sandbox call, the same queueing fails that
    // wait every time and answering these reads passes it every time. Above about 3.5 s per
    // call, the switch's own 6-7 sandbox calls plus verifyOtp outlast the 30 s by themselves. The
    // cleanup's roster missing its 20 s wait (46781275177) may be the same queueing on /parent;
    // that one has not been reproduced.
    // So the root layout's background calls (on every page, the child's included) and the Parent
    // Center's display-only panel reads (on /parent only), which this spec checks none of, are
    // answered in the browser. The roster, the add, the switch both ways, the delete, the root
    // gate's checks and the child's own page reads stay real.
    await answerBackgroundServerFns(page);
    await answerParentCenterPanels(page);
    await signInAs(page, "host");
    // Start from a guardian with no test child, so the one created below is
    // the only card that can match.
    await deleteTestChildren(page);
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
    } catch (error) {
      flowFailed = true;
      flowError = error;
    }
    try {
      await deleteTestChildren(page);
    } catch (cleanupError) {
      // When the flow passed, a failed cleanup fails the test. When the flow
      // already failed, its error is the one to report, so the cleanup error
      // is attached as an annotation instead; the next run's opening cleanup
      // removes whatever was left.
      if (!flowFailed) throw cleanupError;
      test.info().annotations.push({
        type: "cleanup-failed",
        description: cleanupError instanceof Error ? cleanupError.message : String(cleanupError),
      });
    }
    if (flowFailed) throw flowError;
  });
});
