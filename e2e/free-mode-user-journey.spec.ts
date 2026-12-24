import { test, expect, type Locator, type Page } from "@playwright/test";
import { HAS_BACKEND, childStatus, signInAs, stubChildStatus } from "./helpers/fixture-auth";
import {
  FIRST_LOAD_MS,
  FIRST_LOAD_SLOT_MS,
  expectFirstLoad,
  expectMonetizationSettings,
  monetizationSettingsRead,
} from "./helpers/first-load";
import { serverFnId } from "./helpers/server-fn";
import { DEFAULT_CHILD_CONTROLS } from "../src/lib/child-policy";

/**
 * E2E: §17 adult and minor journeys for Free Mode.
 *
 * Adult — can reach every surface without ever meeting a payment requirement.
 * Minor — age and guardian restrictions still bite while the platform is free,
 *         which is the property that must never regress.
 *
 * Requires the seeded fixture accounts, so it skips without E2E credentials.
 *
 * Every `page.goto` here is a cold boot of the app, so the page's own content gets the first-load
 * budget (up to 30 s, helpers/first-load.ts) before anything on it is checked. A check that copy is
 * absent proves nothing on a page that has not drawn yet, so none runs before that content is up.
 * /plans and /reels draw first with the app's default monetization settings, in which the platform
 * is free, so there the checks also wait for the settings read, started before the goto, to answer
 * within the first load's 30 s. The other pages do not read the settings; monetizationSettingsRead
 * skips them. That wait ends when the answer's headers arrive. On /plans nothing on the page shows
 * that the app has applied the answer, so a check there can still run on the defaults for a moment;
 * today the sandbox's settings are free as well, so either render passes.
 * The config's 60 s keeps what it held before (the sign-in, and the age test's 20 s decision wait),
 * and each test adds one FIRST_LOAD_SLOT_MS per first load. The settings read's 30 s count from
 * the goto's own document, as the first load's do, so it ends inside that slot and adds none.
 *
 * On /reels the paywall and allowance copy also waits for useSubscription's two reads: until they
 * answer, the plan shows "Loading plan…" and nothing is locked. So there the checks also wait for
 * the plan's "Unlimited reels · Free" line, drawn only once those reads and the settings have
 * answered with the platform free (src/routes/_tabs.reels.tsx), for any signed-in member, the
 * guardian test's minor included. It is attached, not visible: the plan is in a closed <details>.
 * Those two reads are not waited for themselves, and the client retries a failed read after 1, 2
 * and 4 s, so the line gets PLAN_SETTLED_MS (the first load's 30 s) and each test that visits
 * /reels adds that much to its timeout.
 *
 * src/lib/e2e-free-mode-first-load.test.ts pins the order these checks were written in. It does
 * not prove that no check runs early: a reviewer still reads each change here.
 */

test.skip(!HAS_BACKEND, "Requires a configured Supabase project (VITE_SUPABASE_URL).");

/**
 * Copy that must never appear to a normal member while the platform is free.
 *
 * These are calls to action — an ask for money. They are rejected everywhere.
 */
const PAYWALL_COPY = [/upgrade to/i, /unlock premium/i, /subscribe to (keep|create)/i];

/**
 * A price on its own is not a paywall.
 *
 * /plans deliberately shows each plan's normal price struck through next to
 * "Free", so members can see what they are getting. That reference price is
 * expected there and nowhere else — seeing "$9.99/mo" on the feed or in
 * settings would mean something is asking for money.
 */
const PRICE_PATTERN = /\$\d+\s*\/\s*mo/i;
const PRICES_EXPECTED_ON = ["/plans"];

type OwnPath = "/feed" | "/reels" | "/plans" | "/profile" | "/settings" | "/create";

/**
 * Each page's own content: what its first load waits for after `page.goto`. The /plans heading
 * reads "Your plan" while the platform is free and "Plans & Subscriptions" otherwise; either one is
 * the page, and the tests below check which. The profile draws its switcher for every kind of
 * profile and the settings link on a player's own; the feed's heading is for screen readers only.
 * /settings waits for one of the hub's own section headings, not its "Sign out" button, which the
 * account-type gate draws too. The /create heading is also drawn signed out; the test's own
 * decision check tells them apart.
 */
const OWN_CONTENT: Record<OwnPath, (page: Page) => Locator> = {
  "/feed": (page) =>
    page.getByRole("heading", { level: 1, name: /^(pickup|finished) games$/i }).first(),
  "/reels": (page) =>
    page.getByRole("heading", { level: 1, name: /^ai highlight reels$/i }).first(),
  "/plans": (page) =>
    page.getByRole("heading", { level: 1, name: /^(your plan|plans & subscriptions)$/i }).first(),
  "/profile": (page) =>
    page
      .getByRole("button", { name: /^switch profile$/i })
      .or(page.getByRole("link", { name: /^settings$/i }))
      .first(),
  "/settings": (page) =>
    page.getByRole("heading", { level: 2, name: /^legal & privacy$/i }).first(),
  "/create": (page) =>
    page.getByRole("heading", { level: 1, name: /^(host a game|post an event)$/i }).first(),
};

const NORMAL_EXPERIENCE: readonly OwnPath[] = [
  "/feed",
  "/reels",
  "/plans",
  "/profile",
  "/settings",
];

/** How long /reels may take, once its settings have answered, to draw its plan (see the header). */
const PLAN_SETTLED_MS = FIRST_LOAD_MS;

/** How long /create may take, once drawn, to show its decision for an under-13 account. */
const DECISION_MS = 20_000;

test.describe("adult member, free platform", () => {
  test("meets no payment requirement anywhere in the normal experience", async ({ page }) => {
    // One first load per page, each with its own slot (30 s and the failure's reading), and the
    // wait for /reels' plan.
    test.setTimeout(
      test.info().timeout + NORMAL_EXPERIENCE.length * FIRST_LOAD_SLOT_MS + PLAN_SETTLED_MS,
    );
    await signInAs(page, "player");

    for (const path of NORMAL_EXPERIENCE) {
      const settings = monetizationSettingsRead(page, path);
      await page.goto(path, { waitUntil: "domcontentloaded" });
      await expectFirstLoad(page, OWN_CONTENT[path](page), path);
      await expectMonetizationSettings(settings, path);
      // /reels' plan has settled in free mode (see the header).
      if (path === "/reels") {
        await expect(page.getByText(/^Unlimited reels · Free/)).toBeAttached({
          timeout: PLAN_SETTLED_MS,
        });
      }
      const body = await page.locator("body").innerText();
      for (const pattern of PAYWALL_COPY) {
        expect(body, `${path} should not show paywall copy matching ${pattern}`).not.toMatch(
          pattern,
        );
      }
      if (!PRICES_EXPECTED_ON.includes(path)) {
        expect(body, `${path} should not quote a monthly price`).not.toMatch(PRICE_PATTERN);
      }
    }
  });

  test("sees the real plans on /plans, marked free, with nothing to buy", async ({ page }) => {
    test.setTimeout(test.info().timeout + FIRST_LOAD_SLOT_MS);
    await signInAs(page, "player");
    const settings = monetizationSettingsRead(page, "/plans");
    await page.goto("/plans", { waitUntil: "domcontentloaded" });
    await expectFirstLoad(page, OWN_CONTENT["/plans"](page), "/plans");
    await expectMonetizationSettings(settings, "/plans");

    await expect(page.getByRole("heading", { name: /your plan/i })).toBeVisible();

    // The plans are visible again — the point of showing them is that a member
    // can see what the free run is worth.
    for (const name of ["ballaCity+", "Host Pro", "Team", "Organization"]) {
      await expect(page.getByText(name, { exact: false }).first()).toBeVisible();
    }
    await expect(page.getByText(/free (—|-) limited time|free right now/i).first()).toBeVisible();

    // ...but none of them can be bought.
    await expect(
      page.getByRole("button", { name: /get ballacity\+|become a host pro/i }),
    ).toHaveCount(0);
  });

  test("does not mark a plan as current for a member who never paid", async ({ page }) => {
    // Free mode grants every entitlement, so a naive "do you hold this?" check
    // would badge every card "Current plan". Only a real subscription counts.
    test.setTimeout(test.info().timeout + FIRST_LOAD_SLOT_MS);
    await signInAs(page, "player");
    const settings = monetizationSettingsRead(page, "/plans");
    await page.goto("/plans", { waitUntil: "domcontentloaded" });
    await expectFirstLoad(page, OWN_CONTENT["/plans"](page), "/plans");
    await expectMonetizationSettings(settings, "/plans");
    await expect(page.getByRole("button", { name: /^current plan$/i })).toHaveCount(0);
  });

  test("can generate reels without hitting an allowance lock", async ({ page }) => {
    test.setTimeout(test.info().timeout + FIRST_LOAD_SLOT_MS + PLAN_SETTLED_MS);
    await signInAs(page, "player");
    const settings = monetizationSettingsRead(page, "/reels");
    await page.goto("/reels", { waitUntil: "domcontentloaded" });
    await expectFirstLoad(page, OWN_CONTENT["/reels"](page), "/reels");
    await expectMonetizationSettings(settings, "/reels");
    // The plan has settled in free mode (see the header), so the lock below has been decided.
    await expect(page.getByText(/^Unlimited reels · Free/)).toBeAttached({
      timeout: PLAN_SETTLED_MS,
    });

    await expect(page.getByRole("button", { name: /subscribe to create more reels/i })).toHaveCount(
      0,
    );
    await expect(page.getByText(/free reels left/i)).toHaveCount(0);
  });

  test("cannot reach the superadmin monetization controls", async ({ page }) => {
    test.setTimeout(test.info().timeout + FIRST_LOAD_SLOT_MS);
    await signInAs(page, "player");
    // What the console asks for as soon as it renders on the Monetization tab: server functions named superadmin*, in
    // src/lib/superadmin*.functions.ts (the free-mode switch reads and writes through these), and the tab's
    // monetizationAnalytics. Matched by the export's name or by its file, so a renamed export is still seen. The
    // access check, which the page calls for everyone, is left out. A console shown to the member even for a moment,
    // then taken away, shows up here.
    const consoleFn =
      /(^|[^A-Za-z])superadmin[A-Z]|\/superadmin[\w-]*\.functions\.|monetizationAnalytics/;
    const consoleReads: string[] = [];
    page.on("request", (r) => {
      if (!r.url().includes("/_serverFn/")) return;
      const id = serverFnId(r.url());
      if (consoleFn.test(id) && !/(^|[^A-Za-z])superadminCheck([^A-Za-z]|$)/.test(id)) {
        consoleReads.push(id);
      }
    });
    // The deep link opens the Monetization tab, which holds the "Platform free mode" switch, for anyone the page lets
    // in. Without it the console opens on Overview, and the switch's text is not on screen even for a superadmin.
    await page.goto("/superadmin?tab=monetization", { waitUntil: "domcontentloaded" });

    // /superadmin sends a member home with a "Superadmin access required" toast. A member let in stays on
    // /superadmin with the console, and a check that never answers stays there on the loading screen, so neither
    // passes. The first load's 30 s (helpers/first-load.ts), as in superadmin-funnel.spec.ts: the session, the
    // app's gate and the check come first.
    await expectFirstLoad(
      page,
      (timeout) => page.waitForURL((u) => u.pathname !== "/superadmin", { timeout }),
      "/superadmin, for a member",
    );
    await expect(
      page
        .locator('[data-sonner-toast][data-type="error"]')
        .filter({ hasText: "Superadmin access required" })
        .first(),
    ).toBeVisible();
    // None of the console where the member ends up: its heading (the staff bar's "Control center" link is not a
    // heading), its tabs (the feed has a tab list of its own), and the free-mode switch.
    await expect(page.getByRole("heading", { name: /^Control center/ })).toHaveCount(0);
    await expect(
      page
        .getByRole("tablist")
        .filter({ has: page.getByRole("tab", { name: "Users & profiles" }) }),
    ).toHaveCount(0);
    await expect(page.getByRole("tab", { name: /monetization/i })).toHaveCount(0);
    await expect(page.getByText(/platform free mode/i)).toHaveCount(0);
    expect(consoleReads).toEqual([]);
  });
});

test.describe("minor member, free platform", () => {
  test("age restrictions still apply even though everything is free", async ({ page }) => {
    // One slot for the first load. The decision's 20 s wait fitted in the config's 60 s before the
    // first load was added, and still does.
    test.setTimeout(test.info().timeout + FIRST_LOAD_SLOT_MS);
    await signInAs(page, "player");
    // Under-13 cohort: hosting is blocked by PERMISSION_MATRIX regardless of price.
    await stubChildStatus(page, childStatus("child_under_13", "approved"));

    await page.goto("/create", { waitUntil: "domcontentloaded" });
    await expectFirstLoad(page, OWN_CONTENT["/create"](page), "/create");
    // The page shows "Loading…" until the child-status answer lands; wait for
    // the decision rather than reading the body on first paint.
    await expect(
      page.locator("body"),
      "hosting must stay blocked for an under-13 account",
    ).toContainText(/isn't available|not available/i, { timeout: DECISION_MS });
    const body = await page.locator("body").innerText();
    // And the block must not be explained as a payment problem.
    expect(body).not.toMatch(/subscri|upgrade|premium/i);
  });

  test("guardian restrictions still apply", async ({ page }) => {
    test.setTimeout(test.info().timeout + FIRST_LOAD_SLOT_MS + PLAN_SETTLED_MS);
    await signInAs(page, "player");
    await stubChildStatus(
      page,
      childStatus("teen_13_15", "approved", {
        controls: { ...DEFAULT_CHILD_CONTROLS, aiAnalysis: false },
      }),
    );

    const settings = monetizationSettingsRead(page, "/reels");
    await page.goto("/reels", { waitUntil: "domcontentloaded" });
    await expectFirstLoad(page, OWN_CONTENT["/reels"](page), "/reels");
    await expectMonetizationSettings(settings, "/reels");
    // The plan has settled in free mode (see the header); the stubbed child status does not hide it.
    await expect(page.getByText(/^Unlimited reels · Free/)).toBeAttached({
      timeout: PLAN_SETTLED_MS,
    });
    const body = await page.locator("body").innerText();
    expect(body).not.toMatch(/upgrade to|unlock premium/i);
  });
});
