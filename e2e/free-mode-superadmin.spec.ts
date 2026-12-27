import { test, expect, type Page } from "@playwright/test";
import { signInAs } from "./helpers/fixture-auth";
import { FIRST_LOAD_SLOT_MS, expectFirstLoad } from "./helpers/first-load";
import { superadminFixtureExpected } from "./helpers/superadmin-fixture";

/**
 * E2E: §17 SuperAdmin journey.
 *
 * Signs in as the superadmin fixture (SUPERADMIN_TEST_ACCOUNT), which
 * e2e/global-setup.ts seeds and grants the role on the E2E sandbox and on the
 * throwaway database of e2e/local-stack only. Runs on those two; skipped
 * elsewhere, since another local Supabase has no such account.
 *
 * Neither test writes a setting. The second clicks the Platform Free Mode
 * switch, which only opens the confirmation while free mode is on (switching
 * it on from off would save at once), so it first checks the switch is on and
 * fails rather than write to the shared sandbox if it is not.
 *
 * Each test has two first loads, each with the first-load budget (up to 30 s, helpers/first-load.ts):
 * the console, drawn once the access check answers ("Loading…" until then), and the Monetization
 * tab, which shows "Loading…" and no switch until superadminListSettings answers. The config's 60 s
 * stays the sign-in's, so each test adds a slot for each of the two.
 */

test.skip(
  !superadminFixtureExpected(process.env),
  "The superadmin fixture exists on the E2E sandbox and the throwaway test database only.",
);

/** The console's Monetization tab. */
const monetizationTab = (page: Page) => page.getByRole("tab", { name: /monetization/i });

test.describe("superadmin monetization controls", () => {
  test("shows the status readout and the per-feature table", async ({ page }) => {
    test.setTimeout(test.info().timeout + 2 * FIRST_LOAD_SLOT_MS);
    await signInAs(page, "superadmin");
    await page.goto("/superadmin", { waitUntil: "domcontentloaded" });
    await expectFirstLoad(page, monetizationTab(page), "the console");
    await monetizationTab(page).click();
    await expectFirstLoad(
      page,
      page.getByText(/monetization status/i),
      "the Monetization tab's settings",
    );

    await expect(page.getByText(/monetization status/i)).toBeVisible();
    await expect(page.getByText(/platform free mode/i).first()).toBeVisible();
    await expect(page.getByText(/feature access/i)).toBeVisible();

    // Safety rows are present but locked.
    await expect(page.getByText(/text moderation/i)).toBeVisible();
    await expect(page.getByLabel(/text moderation access/i)).toHaveCount(0);
  });

  test("asks for confirmation before turning monetization on", async ({ page }) => {
    test.setTimeout(test.info().timeout + 2 * FIRST_LOAD_SLOT_MS);
    await signInAs(page, "superadmin");
    await page.goto("/superadmin", { waitUntil: "domcontentloaded" });
    await expectFirstLoad(page, monetizationTab(page), "the console");
    await monetizationTab(page).click();

    const freeMode = page.getByLabel("Platform Free Mode");
    await expectFirstLoad(page, freeMode, "the Monetization tab's settings");
    await expect(
      freeMode,
      "free mode must be on, or this click would save a setting",
    ).toBeChecked();
    await freeMode.click();

    await expect(page.getByText(/may introduce subscription requirements/i)).toBeVisible();
    // The confirm button stays disabled until the word is typed.
    const confirm = page.getByRole("button", { name: /turn off free mode/i });
    await expect(confirm).toBeDisabled();
  });
});
