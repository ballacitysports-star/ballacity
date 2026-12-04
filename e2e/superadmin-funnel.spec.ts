import { test, expect } from "@playwright/test";
import { HAS_BACKEND, signInAs } from "./helpers/fixture-auth";
import { serverFnId } from "./helpers/server-fn";
import { superadminFixtureExpected } from "./helpers/superadmin-fixture";

/**
 * E2E: WP 5.2 Funnel card (docs/product/phase-5-validation-plan.md).
 *
 * The superadmin test signs in as the superadmin fixture (SUPERADMIN_TEST_ACCOUNT), which e2e/global-setup.ts seeds
 * and grants the role on the E2E sandbox only. It runs whenever the backend is the sandbox and is skipped elsewhere (a
 * local stack has no such account). The card shows the weekly table, or "Not available yet" on a database without
 * migration 20261127100000. The member test needs only the seeded player.
 */

test.describe("superadmin funnel card", () => {
  test("a superadmin sees the Funnel card on the Overview tab", async ({ page }) => {
    test.skip(
      !superadminFixtureExpected(process.env),
      "The superadmin fixture exists on the E2E sandbox only.",
    );
    await signInAs(page, "superadmin");
    await page.goto("/superadmin", { waitUntil: "domcontentloaded" });

    // The first paint waits on the session, the superadmin check and the admin reads. On the shared sandbox those
    // have stalled for about 12 s (main run on ba196780, 2026-12-02), past the default 5 s; the other first waits on
    // a freshly loaded page in the suite allow 10 to 30 s.
    await expect(page.getByText("Pilot funnel")).toBeVisible({ timeout: 30_000 });
    await expect(
      page.getByRole("table", { name: "Weekly funnel" }).or(page.getByText("Not available yet")),
    ).toBeVisible();
  });

  test("a member gets no access", async ({ page }) => {
    test.skip(!HAS_BACKEND, "Requires the seeded fixture accounts.");
    await signInAs(page, "player");
    // The card renders only after superadminCheck answers that this account is a superadmin. Wait for that answer
    // (when the page asks), so the card's absence is not just read on the loading screen. A member is then sent
    // home, or shown "We couldn't verify your access" if the check fails; neither renders the tabs.
    const answered = page
      .waitForResponse((r) => serverFnId(r.url()).includes("superadminCheck"), { timeout: 30_000 })
      .catch(() => null);
    await page.goto("/superadmin", { waitUntil: "domcontentloaded" });
    await answered;
    await expect(page.getByText("Pilot funnel")).toHaveCount(0);
  });
});
