import { test, expect } from "@playwright/test";
import type { QueryClient } from "@tanstack/react-query";
import { TEST_ACCOUNTS } from "../src/lib/test-fixtures";
import { HAS_BACKEND, account, signInAs } from "./helpers/fixture-auth";

/**
 * E2E: authentication with the three seeded fixture accounts
 * (`e2e-host`, `e2e-player`, `e2e-player2` — see `src/lib/test-fixtures.ts`).
 *
 * These specs sign in through the real `/auth` email + password form rather
 * than injecting a session, so they cover the whole path a member walks:
 * credentials → session → protected surface → refresh → sign out.
 */

test.describe.configure({ mode: "serial" });

test.skip(!HAS_BACKEND, "Requires backend env (VITE_SUPABASE_URL / SUPABASE_URL).");

for (const a of TEST_ACCOUNTS) {
  test(`${a.key}: signs in and reaches a protected surface`, async ({ page }) => {
    await signInAs(page, a.key);

    await page.goto("/feed", { waitUntil: "domcontentloaded" });
    await expect(page).toHaveURL(/\/feed/, { timeout: 20_000 });
    // The signed-in shell (primary tab bar) must be present, not the sign-in page.
    await expect(page.getByRole("group", { name: "Primary tabs" })).toBeVisible({
      timeout: 20_000,
    });
  });

  test(`${a.key}: session survives a hard refresh of a protected route`, async ({ page }) => {
    await signInAs(page, a.key);
    await page.goto("/settings", { waitUntil: "domcontentloaded" });
    await expect(page).toHaveURL(/\/settings/, { timeout: 20_000 });

    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(page, "refresh must not bounce to /auth").toHaveURL(/\/settings/, {
      timeout: 20_000,
    });
    await expect(page.getByRole("button", { name: /^Sign out$/ })).toBeVisible({
      timeout: 20_000,
    });
  });
}

test("wrong password is rejected and keeps the visitor on /auth", async ({ page }) => {
  const a = account("player");
  await page.goto("/auth", { waitUntil: "domcontentloaded" });
  await page.getByPlaceholder("Email").fill(a.email);
  await page.getByPlaceholder("Password").fill("definitely-not-the-password-2026");
  await page.getByRole("button", { name: /^Sign in$/ }).click();

  await expect(page.getByText(/invalid|incorrect|could not sign/i).first()).toBeVisible({
    timeout: 20_000,
  });
  await expect(page).toHaveURL(/\/auth/);
});

test("signing out clears the session and protected routes redirect back to /auth", async ({
  page,
}) => {
  await signInAs(page, "player");
  await page.goto("/settings", { waitUntil: "domcontentloaded" });

  // Sign out ends with a full page load of /auth (settings.tsx sets
  // window.location.href once the session is cleared). The auth store's
  // SIGNED_OUT gate can push /auth client-side first, so the URL alone says
  // nothing about whether that load is still to come; navigating while it is
  // pending aborts one of the two (net::ERR_ABORTED). So wait for that document
  // request and for the new document it delivers: a client-side route change
  // fires no DOMContentLoaded, and /settings already fired its own.
  const signedOutRequest = page.waitForRequest(
    (req) =>
      req.isNavigationRequest() &&
      req.frame() === page.mainFrame() &&
      new URL(req.url()).pathname === "/auth",
    { timeout: 20_000 },
  );
  const signedOutDocument = page.waitForEvent("domcontentloaded", { timeout: 20_000 });
  await page.getByRole("button", { name: /^Sign out$/ }).click();
  await signedOutRequest;
  await signedOutDocument;
  expect(new URL(page.url()).pathname).toBe("/auth");

  // A protected page sends the signed-out visitor to /auth and back again
  // after sign-in. (/feed is no longer one: signed out it is a public sample
  // preview, see SIGNED_OUT_PREVIEW_TABS in src/lib/public-paths.ts.)
  await page.goto("/settings", { waitUntil: "domcontentloaded" });
  await page.waitForURL(/\/auth(\?|$)/, { timeout: 20_000 });
  const url = new URL(page.url());
  expect(url.pathname).toBe("/auth");
  expect(url.searchParams.get("next")).toMatch(/^\/settings(?:\?|$)/);

  // And a tab page no longer shows the member's feed: the session is gone.
  await page.goto("/feed", { waitUntil: "domcontentloaded" });
  await expect(page.getByText("Sample preview.")).toBeVisible({ timeout: 20_000 });
});

test("a sign-out on a page that shows no games drops the saved games too", async ({ page }) => {
  await signInAs(page, "player");
  await page.goto("/settings", { waitUntil: "domcontentloaded" });
  await expect(page.getByRole("button", { name: /^Sign out$/ })).toBeVisible({ timeout: 20_000 });

  // The browser keeps a copy of the games this member could read, private ones too. The Sign out button clears it
  // itself (resetPerUserClientState). Other sign-outs do not, such as the one after deleting the account, so the
  // hosted-games store has to follow them on every page (followSignedInUser in src/routes/__root.tsx).
  const KEY = "openrun.hostedGames.v1";
  await page.evaluate(async (key) => {
    const game = { id: "e2e-private-game", hostUserId: "someone", title: "Private", joined: 1 };
    window.localStorage.setItem(key, JSON.stringify([game]));
    const mod = await import("/src/integrations/supabase/client.ts");
    await mod.supabase.auth.signOut({ scope: "local" });
  }, KEY);
  await expect
    .poll(() => page.evaluate((key) => window.localStorage.getItem(key) ?? "", KEY), {
      timeout: 10_000,
    })
    .not.toContain("e2e-private-game");
});

test("a sign-out on an open page drops the answers the tab had loaded too", async ({ page }) => {
  await signInAs(page, "player");
  await page.goto("/settings", { waitUntil: "domcontentloaded" });
  await expect(page.getByRole("button", { name: /^Sign out$/ })).toBeVisible({ timeout: 20_000 });

  // The Sign out button ends with a full page load, which empties the tab's memory. Other sign-outs keep the page open,
  // such as the one after deleting the account or one in another tab, so the root route drops the page's query cache on
  // the auth event itself (followLoadedData in src/routes/__root.tsx). Read back in the same call: no page load can
  // have emptied it in between.
  const kept = await page.evaluate(async () => {
    const w = window as unknown as {
      __TSR_ROUTER__: { options: { context: { queryClient: QueryClient } } };
    };
    const { queryClient } = w.__TSR_ROUTER__.options.context;
    const key = ["e2e-loaded-for-the-player"];
    queryClient.setQueryData(key, "loaded");
    const loaded = queryClient.getQueryData(key);
    const mod = await import("/src/integrations/supabase/client.ts");
    await mod.supabase.auth.signOut({ scope: "local" });
    return { loaded, after: queryClient.getQueryData(key) ?? null };
  });
  expect(kept).toEqual({ loaded: "loaded", after: null });
});

test("two fixture accounts hold independent sessions side by side", async ({ browser }) => {
  const one = await browser.newContext();
  const two = await browser.newContext();
  try {
    const p1 = await one.newPage();
    const p2 = await two.newPage();
    await signInAs(p1, "host");
    await signInAs(p2, "player2");

    await p1.goto("/settings", { waitUntil: "domcontentloaded" });
    await p2.goto("/settings", { waitUntil: "domcontentloaded" });

    // Each context keeps its own account: neither leaks into the other.
    await expect(p1.getByText(account("host").displayName).first()).toBeVisible({
      timeout: 20_000,
    });
    await expect(p2.getByText(account("player2").displayName).first()).toBeVisible({
      timeout: 20_000,
    });
    await expect(p1.getByText(account("player2").displayName)).toHaveCount(0);
  } finally {
    await one.close();
    await two.close();
  }
});
