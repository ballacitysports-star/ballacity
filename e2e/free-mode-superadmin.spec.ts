import { test, expect } from "@playwright/test";
import { signInAs } from "./helpers/fixture-auth";
import { superadminFixtureExpected } from "./helpers/superadmin-fixture";

/**
 * E2E: §17 SuperAdmin journey.
 *
 * Signs in as the superadmin fixture (SUPERADMIN_TEST_ACCOUNT), which
 * e2e/global-setup.ts seeds and grants the role on the E2E sandbox only. Runs
 * whenever the backend is the sandbox; skipped elsewhere, since a local stack
 * has no such account.
 *
 * Neither test writes a setting. The second clicks the Platform Free Mode
 * switch, which only opens the confirmation while free mode is on (switching
 * it on from off would save at once), so it first checks the switch is on and
 * fails rather than write to the shared sandbox if it is not.
 */

test.skip(
  !superadminFixtureExpected(process.env),
  "The superadmin fixture exists on the E2E sandbox only.",
);

test.describe("superadmin monetization controls", () => {
  test("shows the status readout and the per-feature table", async ({ page }) => {
    await signInAs(page, "superadmin");
    await page.goto("/superadmin", { waitUntil: "domcontentloaded" });
    await page.getByRole("tab", { name: /monetization/i }).click();

    await expect(page.getByText(/monetization status/i)).toBeVisible();
    await expect(page.getByText(/platform free mode/i).first()).toBeVisible();
    await expect(page.getByText(/feature access/i)).toBeVisible();

    // Safety rows are present but locked.
    await expect(page.getByText(/text moderation/i)).toBeVisible();
    await expect(page.getByLabel(/text moderation access/i)).toHaveCount(0);
  });

  test("asks for confirmation before turning monetization on", async ({ page }) => {
    await signInAs(page, "superadmin");
    await page.goto("/superadmin", { waitUntil: "domcontentloaded" });
    await page.getByRole("tab", { name: /monetization/i }).click();

    const freeMode = page.getByLabel("Platform Free Mode");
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
