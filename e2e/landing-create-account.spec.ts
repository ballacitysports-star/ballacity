import { test, expect, type Page } from "@playwright/test";
import { HAS_BACKEND, account } from "./helpers/fixture-auth";

/**
 * E2E: the landing page's posting buttons open "Create account" and keep the posting page as the way on.
 *
 * The landing page is shown only to signed-out visitors, most of whom have no account yet. Its main buttons used to
 * open the posting page, which sent them to "Sign in". The only way from there to a new account was one line of small
 * grey text.
 *
 * Nothing here creates an account or saves anything: the first tests follow the links and the switch between the two
 * forms, and the last signs a fixture member in from there, which is what a returning member who tapped the main
 * button does.
 */

/** Where a posting button leads: the posting page, with the quick sheet asked for. */
const POSTING_PAGE = "/availability?compose=quick";

const POSTING_BUTTONS = ["Post when you're free", "Post your availability", "Get started"] as const;

async function openLanding(page: Page) {
  await page.goto("/", { waitUntil: "domcontentloaded" });
  await expect(page.getByRole("link", { name: POSTING_BUTTONS[0] })).toBeVisible({
    timeout: 30_000,
  });
}

for (const name of POSTING_BUTTONS) {
  test(`"${name}" opens Create account and keeps the posting page`, async ({ page }) => {
    await openLanding(page);
    await page.getByRole("link", { name }).first().click();

    await expect(page.getByRole("heading", { name: "Create account" })).toBeVisible({
      timeout: 30_000,
    });
    const url = new URL(page.url());
    expect(url.pathname).toBe("/auth");
    expect(url.searchParams.get("mode")).toBe("signup");
    expect(url.searchParams.get("next")).toBe(POSTING_PAGE);
  });
}

test("the switch to Sign in is a full-width button, and the posting page survives it", async ({
  page,
}) => {
  await page.setViewportSize({ width: 360, height: 740 });
  await openLanding(page);
  await page.getByRole("link", { name: POSTING_BUTTONS[0] }).first().click();
  await expect(page.getByRole("heading", { name: "Create account" })).toBeVisible({
    timeout: 30_000,
  });

  // As wide as the step's main button, not a line of small text under it.
  const toSignIn = page.getByRole("button", { name: "Already have an account? Sign in" });
  const main = page.getByRole("button", { name: "Continue" });
  await expect(toSignIn).toBeVisible();
  const [switchBox, mainBox] = [await toSignIn.boundingBox(), await main.boundingBox()];
  expect(switchBox && mainBox, "both buttons are laid out").toBeTruthy();
  expect(Math.round(switchBox!.width)).toBe(Math.round(mainBox!.width));
  expect(switchBox!.height).toBeGreaterThanOrEqual(44);

  await toSignIn.click();
  await expect(page.getByRole("button", { name: /^Sign in$/ })).toBeVisible();
  const toCreate = page.getByRole("button", { name: "New to BallaCity? Create an account" });
  await expect(toCreate).toBeVisible();
  const signInBox = await page.getByRole("button", { name: /^Sign in$/ }).boundingBox();
  expect(Math.round((await toCreate.boundingBox())!.width)).toBe(Math.round(signInBox!.width));
  // The page the visitor was heading for is still the way on.
  expect(new URL(page.url()).searchParams.get("next")).toBe(POSTING_PAGE);
});

test.describe("a returning member", () => {
  test.skip(!HAS_BACKEND, "Requires backend env (VITE_SUPABASE_URL / SUPABASE_URL).");

  test("who taps the main button and signs in lands on the posting page, with the sheet open", async ({
    page,
  }) => {
    const member = account("player");
    await openLanding(page);
    await page.getByRole("link", { name: POSTING_BUTTONS[0] }).first().click();
    await page.getByRole("button", { name: "Already have an account? Sign in" }).click();
    await page.getByPlaceholder("Email").fill(member.email);
    await page.getByPlaceholder("Password").fill(member.password);
    await page.getByRole("button", { name: /^Sign in$/ }).click();

    await expect(page).toHaveURL(/\/availability(?:\?|$)/, { timeout: 30_000 });
    await expect(page.getByRole("dialog", { name: "I'm available" })).toBeVisible({
      timeout: 30_000,
    });
    // Opened, and nothing posted: the sheet is closed again without a tap on Post.
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog", { name: "I'm available" })).toBeHidden();
  });
});
