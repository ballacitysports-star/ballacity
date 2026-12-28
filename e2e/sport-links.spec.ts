import { test, expect, type Page, type Request } from "@playwright/test";
import { restoreSession } from "./helpers/signed-in";

/**
 * E2E: "Find tennis games" on the tennis page opens the feed with tennis, and it stays there once the member's saved
 * feed settings and their profile, which has soccer, have loaded. The feed used to jump back to soccer then. It holds
 * after a reload, a tap on Home or opening the app again brings the member's own sports back, and nothing of the link is
 * saved. "Find players" on the tennis guide keeps its sport the same way.
 *
 * The member's saved feed settings and the sports on their profile are answered here, so the spec neither depends on
 * nor writes the shared fixture account's rows.
 */

const HAS_SESSION =
  !!process.env.LOVABLE_BROWSER_SUPABASE_SESSION_JSON &&
  !!process.env.LOVABLE_BROWSER_SUPABASE_STORAGE_KEY;

test.skip(
  !HAS_SESSION,
  "Requires a signed-in Supabase session (LOVABLE_BROWSER_SUPABASE_* env vars).",
);

/** Answers for the member: soccer on the profile, and these saved feed settings. */
async function serveMember(page: Page, prefs: Record<string, unknown>) {
  const saved: { prefs: Record<string, unknown> }[] = [];
  await page.route(/\/rest\/v1\/feed_preferences(?:\?|$)/, async (route) => {
    const request = route.request();
    if (request.method() === "GET") {
      const row = {
        prefs: saved.at(-1)?.prefs ?? prefs,
        saved_views: [],
        updated_at: "2026-01-01",
      };
      return route.fulfill({ status: 200, contentType: "application/json", json: [row] });
    }
    saved.push(request.postDataJSON() as { prefs: Record<string, unknown> });
    return route.fulfill({ status: 201, body: "" });
  });
  await page.route(/\/rest\/v1\/profiles\?[^#]*sport_levels/, async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    const response = await route.fetch();
    const body = (await response.json()) as Record<string, unknown>[] | Record<string, unknown>;
    const withSoccer = (row: Record<string, unknown>) => ({
      ...row,
      sport: "Soccer",
      sport_levels: {},
    });
    return route.fulfill({
      response,
      json: Array.isArray(body) ? body.map(withSoccer) : withSoccer(body),
    });
  });
  return {
    /** The sports in every save the page sent, in order. */
    savedSports: () => saved.map((row) => row.prefs.preferredSports),
  };
}

const isRead = (table: string) => (request: Request) =>
  request.method() === "GET" && request.url().includes(`/rest/v1/${table}?`);

/** Runs `open`, and waits until the page it opens has the answers that used to replace the link's sport. */
async function openAndLoad(page: Page, open: () => Promise<unknown>, tables: string[]) {
  const answers = tables.map((table) =>
    page.waitForRequest(isRead(table), { timeout: 20_000 }).then((request) => request.response()),
  );
  await open();
  await Promise.all(answers);
}

const chip = (page: Page, sport: string) =>
  page
    .getByRole("group", { name: "Filter by sport" })
    .getByRole("button", { name: new RegExp(`\\b${sport}\\b`) })
    .first();

/** The sport is the one shown, and still is a moment later. */
async function expectShown(page: Page, sport: string, notShown: string) {
  await expect(chip(page, sport)).toHaveAttribute("aria-pressed", "true", { timeout: 15_000 });
  await page.waitForTimeout(1_000);
  await expect(chip(page, sport)).toHaveAttribute("aria-pressed", "true");
  await expect(chip(page, notShown)).toHaveAttribute("aria-pressed", "false");
  await expect(page).toHaveURL(new RegExp(`[?&]sport=${sport}(&|$)`));
}

for (const [name, prefs, own] of [
  ["that follows the profile", {}, "Soccer"],
  ["with sports of its own", { preferredSports: ["Volleyball"], sportsPicked: true }, "Volleyball"],
] as const) {
  test(`"Find tennis games" keeps tennis on a feed ${name}, for that visit`, async ({ page }) => {
    const member = await serveMember(page, prefs);
    await restoreSession(page);
    await page.goto("/tennis", { waitUntil: "domcontentloaded" });
    await openAndLoad(
      page,
      () => page.getByRole("link", { name: "Find tennis games" }).click({ timeout: 20_000 }),
      ["feed_preferences"],
    );
    await expectShown(page, "Tennis", own);

    await openAndLoad(page, () => page.reload({ waitUntil: "domcontentloaded" }), [
      "feed_preferences",
      "profiles",
    ]);
    await expectShown(page, "Tennis", own);

    // Opened again, the app goes on to the page it was closed on.
    await openAndLoad(page, () => page.goto("/", { waitUntil: "domcontentloaded" }), [
      "feed_preferences",
    ]);
    await expectShown(page, own, "Tennis");

    await page.goto("/feed?sport=Tennis", { waitUntil: "domcontentloaded" });
    await expectShown(page, "Tennis", own);
    await page.getByRole("link", { name: "Home", exact: true }).click();
    await expectShown(page, own, "Tennis");
    for (const sports of member.savedSports()) expect(sports).not.toContain("Tennis");
  });
}

test('"Find players" on the tennis guide keeps tennis', async ({ page }) => {
  await serveMember(page, {});
  await restoreSession(page);
  await page.goto("/guide/tennis", { waitUntil: "domcontentloaded" });
  await page.getByRole("link", { name: "Find players" }).click({ timeout: 20_000 });
  await expectShown(page, "Tennis", "Soccer");

  await openAndLoad(page, () => page.reload({ waitUntil: "domcontentloaded" }), ["profiles"]);
  await expectShown(page, "Tennis", "Soccer");
});
