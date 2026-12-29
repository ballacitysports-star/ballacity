import { test, expect } from "@playwright/test";
import { HAS_BACKEND, signInAs } from "./helpers/fixture-auth";
import { serverFnId } from "./helpers/server-fn";
import { superadminFixtureExpected } from "./helpers/superadmin-fixture";

/**
 * E2E: WP 5.2 Funnel card (docs/product/phase-5-validation-plan.md).
 *
 * The superadmin test signs in as the superadmin fixture (SUPERADMIN_TEST_ACCOUNT), which e2e/global-setup.ts seeds
 * and grants the role on the E2E sandbox and on the throwaway database of e2e/local-stack only. It runs on those two and
 * is skipped elsewhere (another local Supabase has no such account). The card shows the weekly table, or "Not available
 * yet" on a database without migration 20261127100000. The member test needs only the seeded player.
 */

test.describe("superadmin funnel card", () => {
  test("a superadmin sees the Funnel card on the Overview tab", async ({ page }) => {
    test.skip(
      !superadminFixtureExpected(process.env),
      "The superadmin fixture exists on the E2E sandbox and the throwaway test database only.",
    );
    await signInAs(page, "superadmin");
    await page.goto("/superadmin", { waitUntil: "domcontentloaded" });

    // The card renders once the session, the app's gate and the superadmin check have answered, without waiting for
    // the Overview's stats. On the shared sandbox those have stalled for about 12 s (main run on ba196780,
    // 2026-12-02), past the default 5 s; the other first waits on a freshly loaded page in the suite allow 10 to 30 s.
    await expect(page.getByText("Pilot funnel")).toBeVisible({ timeout: 30_000 });
    // The funnel's answer is three sandbox calls in sequence (the session, is_superadmin, then the report), which on a
    // slow sandbox take longer than the default 5 s. It also now starts alongside the Overview's stats reads. So it
    // gets the same 30 s as the first wait.
    await expect(
      page.getByRole("table", { name: "Weekly funnel" }).or(page.getByText("Not available yet")),
    ).toBeVisible({ timeout: 30_000 });
  });

  test("a member gets no access", async ({ page }) => {
    test.skip(!HAS_BACKEND, "Requires the seeded fixture accounts.");
    await signInAs(page, "player");
    // What the console asks for as soon as it renders (the attention strip, the Overview's stats, the funnel, the
    // scheduled jobs): server functions named superadmin*, in src/lib/superadmin*.functions.ts. Matched by the
    // export's name or by its file, so a renamed export is still seen. The access check, which the page calls for
    // everyone, is left out. A console shown to the member even for a moment, then taken away, shows up here.
    const consoleReads: string[] = [];
    page.on("request", (r) => {
      if (!r.url().includes("/_serverFn/")) return;
      const id = serverFnId(r.url());
      const consoleFn = /(^|[^A-Za-z])superadmin[A-Z]|\/superadmin[\w-]*\.functions\./.test(id);
      if (consoleFn && !/(^|[^A-Za-z])superadminCheck([^A-Za-z]|$)/.test(id)) consoleReads.push(id);
    });
    await page.goto("/superadmin", { waitUntil: "domcontentloaded" });

    // /superadmin sends a member home with a "Superadmin access required" toast, and home sends them on to the page
    // they last visited, which is never a staff console. A member let in stays on /superadmin with the console, and a
    // check that never answers stays there on the loading screen, so neither passes. 30 s, as the superadmin test's
    // first wait: the session, the app's gate and the check come first.
    await page.waitForURL((u) => u.pathname !== "/superadmin", { timeout: 30_000 });
    await expect(
      page
        .locator('[data-sonner-toast][data-type="error"]')
        .filter({ hasText: "Superadmin access required" })
        .first(),
    ).toBeVisible();
    // None of the console where the member ends up: its heading (the staff bar's "Control center" link is not a
    // heading) and its tabs (the feed has a tab list of its own).
    await expect(page.getByRole("heading", { name: /^Control center/ })).toHaveCount(0);
    await expect(
      page
        .getByRole("tablist")
        .filter({ has: page.getByRole("tab", { name: "Users & profiles" }) }),
    ).toHaveCount(0);
    expect(consoleReads).toEqual([]);
  });
});
