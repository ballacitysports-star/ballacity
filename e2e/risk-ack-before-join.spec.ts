import { fulfillRows } from "./helpers/invite-postgrest";
import { currentSafetyAckVersion, mockRiskNotAcknowledged } from "./helpers/risk-ack";
import { test, expect, type Browser, type Page, type Route as PWRoute } from "@playwright/test";
import { isLegalReviewed } from "../src/lib/legal-review";
import { answerSessionChecks } from "./helpers/signed-in";
import { PAY_FIXTURE_HOST_ID, payFixtureGameRow, serveFixtureGame } from "./helpers/pay-fixtures";
import { answerEmptyRosters, inviteG1GameRow } from "./helpers/invite-fixtures";

/**
 * E2E: the real "Before you join" risk acknowledgment stands between a player
 * and a join.
 *
 * Every other spec that reaches a join serves the acknowledgment as already
 * given (stubRiskAcknowledged). This one serves it as not given yet and lets
 * the real dialog open, on both paths:
 *
 *   - request-to-join (g2, approval-gated): "Request Spot" opens the
 *     standalone "Before you join" dialog;
 *   - free game (g1): "Join Game" opens ONE dialog, "Join this game?", that
 *     holds when, where and for how much, and the same "Before you join"
 *     acknowledgment (no separate confirmation before or after it).
 *
 * On each:
 *
 *   - the checkbox starts clear, and the main button ("Agree & request spot",
 *     "Agree & join") does nothing until it is ticked but say to tick it;
 *   - nothing is joined or requested (no join_requests or game_participants
 *     write) while the dialog is open, nor after Cancel;
 *   - Cancel closes it and records nothing; the next tap asks again;
 *   - ticking the checkbox and tapping that button records the participant_risk
 *     acknowledgment for the current version, and only then does the join go
 *     out (the join request, landing on the pending UI; or the roster insert).
 *
 * Every write is mocked (the acknowledgment, the join request, any roster
 * insert) and the game's settings are served, so the spec does not depend on
 * what the backend holds for this account and writes nothing to it. That keeps
 * it valid on the local stack and on the hosted sandbox alike.
 *
 * Auto-skips without a restored Supabase session.
 */

const SESSION_JSON = process.env.LOVABLE_BROWSER_SUPABASE_SESSION_JSON;
const STORAGE_KEY = process.env.LOVABLE_BROWSER_SUPABASE_STORAGE_KEY;

test.skip(
  !SESSION_JSON || !STORAGE_KEY,
  "Requires a signed-in Supabase session (LOVABLE_BROWSER_SUPABASE_* env vars).",
);

const GAME_ID = "g2";
// The fixture game's host, so the served games and the mocked settings agree on the host.
const FAKE_HOST_ID = PAY_FIXTURE_HOST_ID;

async function restoreSession(page: Page) {
  // Answer the session checks every load starts (GET /auth/v1/user and the root gate's
  // age, onboarding and child-status server functions) from the injected session, as the
  // pay specs do. They are not what this spec is about, and each signed-in load
  // otherwise sends the shared sandbox 8-13 requests for them. See helpers/signed-in.ts.
  await answerSessionChecks(page);
  await page.goto("/", { waitUntil: "domcontentloaded" });
  await page.evaluate(
    ([key, value]) => window.localStorage.setItem(key!, value!),
    [STORAGE_KEY!, SESSION_JSON!],
  );
}

function sessionUserId(): string {
  const s = JSON.parse(SESSION_JSON!);
  const id: string | undefined = s?.user?.id;
  expect(id, "session must contain user.id").toBeTruthy();
  return id!;
}

const isTable = (url: string, table: string) => String(url).includes(`/rest/v1/${table}`);

test("join waits for the Before you join acknowledgment, and Cancel joins nothing", async ({
  browser,
}) => {
  const userId = sessionUserId();
  const ctx = await browser.newContext();
  const page = await ctx.newPage();

  // g2 is not a sample game (src/lib/sample-data.ts ships none): the page reads it from
  // hosted_games and shows "Loading…" in place of the CTA until that read answers. Serve it,
  // hosted by FAKE_HOST_ID, the host the settings below name. Roster reads get no rows (the
  // game_participants route below passes them on to answerEmptyRosters): the viewer starts off
  // the roster, as global-setup leaves them, without a read of the backend's roster.
  await serveFixtureGame(page, payFixtureGameRow(GAME_ID));
  await answerEmptyRosters(page);

  // Not acknowledged yet: the join opens the real dialog. Acknowledgment
  // writes are captured, not stored.
  const riskAck = await mockRiskNotAcknowledged(page);
  // Join writes, each with how many acknowledgments had been recorded by then.
  const joinWrites: Array<{ table: string; method: string; body: unknown; acksBefore: number }> =
    [];

  // Approval-gated game, so the CTA sends a join request straight after the
  // acknowledgment (the free-game "Join this game?" dialog is not involved).
  await page.route(
    (u) => isTable(u, "game_payment_settings"),
    async (route: PWRoute) => {
      if (route.request().method() !== "GET") return route.fallback();
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify([
          {
            id: "mock-settings-id",
            game_id: GAME_ID,
            host_id: FAKE_HOST_ID,
            entry_fee: 0,
            accepted_method_ids: [],
            payment_deadline: null,
            refund_policy: null,
            payment_instructions: null,
            requires_approval: true,
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
          },
        ]),
      });
    },
  );
  await page.route(
    (u) => isTable(u, "payment_submissions"),
    async (route: PWRoute) => {
      if (route.request().method() !== "GET") return route.fallback();
      await route.fulfill({ status: 200, contentType: "application/json", body: "[]" });
    },
  );

  const pendingRow = () => ({
    id: "mock-join-id",
    game_id: GAME_ID,
    host_id: FAKE_HOST_ID,
    player_id: userId,
    status: "pending",
    message: null,
    reviewer_notes: null,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  });
  const parse = (raw: string | null) => {
    try {
      return JSON.parse(raw ?? "null");
    } catch {
      return null;
    }
  };

  await page.route(
    (u) => isTable(u, "join_requests"),
    async (route: PWRoute) => {
      const req = route.request();
      if (req.method() === "GET") {
        const sent = joinWrites.some((w) => w.table === "join_requests");
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify(sent ? [pendingRow()] : []),
        });
        return;
      }
      joinWrites.push({
        table: "join_requests",
        method: req.method(),
        body: parse(req.postData()),
        acksBefore: riskAck.writes.length,
      });
      await fulfillRows(route, [pendingRow()], { status: 201 });
    },
  );
  // A roster insert must not happen on this game at all; capture it rather than
  // let it reach the backend.
  await page.route(
    (u) => isTable(u, "game_participants"),
    async (route: PWRoute) => {
      const req = route.request();
      if (req.method() === "GET") {
        // The viewer must start off the roster wherever this runs: on a shared
        // sandbox a crashed earlier run could have left them on g2. Reads are
        // answered with no rows by answerEmptyRosters (above).
        return route.fallback();
      }
      joinWrites.push({
        table: "game_participants",
        method: req.method(),
        body: parse(req.postData()),
        acksBefore: riskAck.writes.length,
      });
      await route.fulfill({ status: 201, body: "" });
    },
  );

  await restoreSession(page);
  await page.goto(`/games/${GAME_ID}`, { waitUntil: "domcontentloaded" });

  const cta = page.getByRole("button", { name: /^request spot/i }).first();
  const dialog = page.getByRole("dialog", { name: /before you join/i });
  const checkbox = dialog.getByRole("checkbox");
  // This game's host approves requests, so the button does not say "join".
  const agree = dialog.getByRole("button", { name: /^agree & request spot$/i });

  // 1. The tap opens the dialog, unticked, and joins nothing. Neither does the button before the box is ticked.
  await expect(cta).toBeVisible({ timeout: 15_000 });
  await cta.click();
  await expect(dialog).toBeVisible({ timeout: 10_000 });
  await expect(dialog.getByTestId("join-summary")).toContainText(/host approves first/i);
  await expect(checkbox).toHaveAttribute("aria-checked", "false");
  await agree.click();
  await expect(dialog).toContainText(/tick the box to request a spot/i);
  await expect(checkbox).toHaveAttribute("aria-checked", "false");
  await page.waitForTimeout(500);
  expect(joinWrites, "nothing may be joined while the dialog is open").toEqual([]);
  expect(riskAck.writes, "nothing is acknowledged by opening the dialog").toEqual([]);

  // 2. Cancel closes it and records nothing.
  await dialog.getByRole("button", { name: /^cancel$/i }).click();
  await expect(dialog).toBeHidden({ timeout: 5_000 });
  await page.waitForTimeout(500);
  expect(joinWrites, "Cancel must not join").toEqual([]);
  expect(riskAck.writes, "Cancel must not record an acknowledgment").toEqual([]);
  await expect(cta).toBeVisible();

  // 3. Still not acknowledged: the next tap asks again, unticked, with last time's reminder to tick gone.
  await cta.click();
  await expect(dialog).toBeVisible({ timeout: 10_000 });
  await expect(checkbox).toHaveAttribute("aria-checked", "false");
  await expect(dialog).not.toContainText(/tick the box/i);
  expect(joinWrites).toEqual([]);

  // 4. Tick and agree: the acknowledgment is recorded, then the request goes out.
  await checkbox.click();
  await expect(checkbox).toHaveAttribute("aria-checked", "true");
  await agree.click();

  await expect
    .poll(() => riskAck.writes.length, { timeout: 10_000, message: "acknowledgment never sent" })
    .toBe(1);
  expect(riskAck.writes[0]).toMatchObject({
    kind: "participant_risk",
    version: currentSafetyAckVersion(),
    game_id: GAME_ID,
    user_id: userId,
  });

  await expect
    .poll(() => joinWrites.length, { timeout: 10_000, message: "join request never sent" })
    .toBe(1);
  expect(joinWrites[0]!.table).toBe("join_requests");
  expect(joinWrites[0]!.method).toBe("POST");
  expect(joinWrites[0]!.body).toMatchObject({
    game_id: GAME_ID,
    host_id: FAKE_HOST_ID,
    player_id: userId,
  });
  // The request went out only once the acknowledgment had been recorded.
  expect(joinWrites[0]!.acksBefore).toBe(1);

  await expect(dialog).toBeHidden({ timeout: 5_000 });
  await expect(page.getByText(/request pending · tap to cancel/i).first()).toBeVisible({
    timeout: 10_000,
  });

  // Drop the routes before closing the context, so a read still in flight when the test ends (the roster refetch, say)
  // cannot reach a route handler whose context is gone, and ignore anything still in flight.
  await page.unrouteAll({ behavior: "ignoreErrors" });
  await ctx.close();
});

const FREE_GAME_ID = "g1";

/**
 * Opens free game g1 in a new context with the acknowledgment served as not
 * given and every write mocked: the game's settings (free, no approval), no
 * join request, and the roster insert captured with how many acknowledgments
 * had been recorded when it went out.
 */
async function openFreeGame(browser: Browser) {
  const userId = sessionUserId();
  const ctx = await browser.newContext();
  const page = await ctx.newPage();

  // g1 is not a sample game either: serve it as global-setup seeds it, hosted by FAKE_HOST_ID,
  // the host the settings below name, and answer roster reads with no rows (see the g2 test).
  await serveFixtureGame(page, inviteG1GameRow(FAKE_HOST_ID));
  await answerEmptyRosters(page);

  const riskAck = await mockRiskNotAcknowledged(page);
  const joinWrites: Array<{ table: string; method: string; body: unknown; acksBefore: number }> =
    [];
  const parse = (raw: string | null) => {
    try {
      return JSON.parse(raw ?? "null");
    } catch {
      return null;
    }
  };

  // g1 is free and needs no approval (global-setup seeds its settings row).
  // Serve that here too, so the spec does not depend on the seed having run.
  await page.route(
    (u) => isTable(u, "game_payment_settings"),
    async (route: PWRoute) => {
      if (route.request().method() !== "GET") return route.fallback();
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify([
          {
            id: "mock-settings-id",
            game_id: FREE_GAME_ID,
            host_id: FAKE_HOST_ID,
            entry_fee: 0,
            accepted_method_ids: [],
            payment_deadline: null,
            refund_policy: null,
            payment_instructions: null,
            requires_approval: false,
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
          },
        ]),
      });
    },
  );
  await page.route(
    (u) => isTable(u, "payment_submissions"),
    async (route: PWRoute) => {
      if (route.request().method() !== "GET") return route.fallback();
      await route.fulfill({ status: 200, contentType: "application/json", body: "[]" });
    },
  );
  // A free join must not send a request to the host.
  await page.route(
    (u) => isTable(u, "join_requests"),
    async (route: PWRoute) => {
      const req = route.request();
      if (req.method() === "GET") {
        await route.fulfill({ status: 200, contentType: "application/json", body: "[]" });
        return;
      }
      joinWrites.push({
        table: "join_requests",
        method: req.method(),
        body: parse(req.postData()),
        acksBefore: riskAck.writes.length,
      });
      await route.fulfill({ status: 201, body: "" });
    },
  );
  await page.route(
    (u) => isTable(u, "game_participants"),
    async (route: PWRoute) => {
      const req = route.request();
      if (req.method() === "GET") {
        // Start off the roster wherever this runs (the realtime specs join g1
        // with this account): answerEmptyRosters (above) answers with no rows.
        return route.fallback();
      }
      joinWrites.push({
        table: "game_participants",
        method: req.method(),
        body: parse(req.postData()),
        acksBefore: riskAck.writes.length,
      });
      // joinGame asks for the new row's id back (.select("id").single()).
      await route.fulfill({
        status: 201,
        contentType: "application/vnd.pgrst.object+json",
        body: JSON.stringify({ id: "mock-participant-id" }),
      });
    },
  );

  await restoreSession(page);
  await page.goto(`/games/${FREE_GAME_ID}`, { waitUntil: "domcontentloaded" });

  return { ctx, page, riskAck, joinWrites, userId };
}

test("free game: one Join this game? dialog holds the acknowledgment, recorded before the join", async ({
  browser,
}) => {
  const { ctx, page, riskAck, joinWrites, userId } = await openFreeGame(browser);

  const cta = page.getByRole("button", { name: /^join game · /i }).first();
  const dialog = page.getByRole("dialog", { name: /join this game\?/i });
  const checkbox = dialog.getByRole("checkbox");
  const agree = dialog.getByRole("button", { name: /^agree & join$/i });

  // 1. One dialog: when, where and how much, and the acknowledgment, together,
  //    unticked, and nothing joined.
  await expect(cta).toBeVisible({ timeout: 15_000 });
  await cta.click();
  await expect(dialog).toBeVisible({ timeout: 10_000 });
  await expect(page.getByRole("dialog")).toHaveCount(1);
  await expect(page.getByRole("alertdialog")).toHaveCount(0);
  await expect(dialog).toContainText(/before you join/i);
  await expect(dialog.getByTestId("join-summary")).toContainText(/free · joins instantly/i);
  // Reminders are set on the game page, once the player is in.
  await expect(dialog).not.toContainText(/remind/i);
  // The draft-copy tag shows until counsel signs the acknowledgments off (src/lib/legal-review.ts).
  if (isLegalReviewed("safetyAcknowledgments")) {
    await expect(dialog).not.toContainText(/legal review required/i);
  } else {
    await expect(dialog).toContainText(/legal review required/i);
  }
  await expect(checkbox).toHaveAttribute("aria-checked", "false");
  await agree.click();
  await expect(dialog).toContainText(/tick the box to join/i);
  await expect(checkbox).toHaveAttribute("aria-checked", "false");
  await page.waitForTimeout(500);
  expect(joinWrites, "nothing may be joined while the dialog is open").toEqual([]);
  expect(riskAck.writes, "nothing is acknowledged by opening the dialog").toEqual([]);

  // 2. Cancel closes it and records nothing.
  await dialog.getByRole("button", { name: /^cancel$/i }).click();
  await expect(dialog).toBeHidden({ timeout: 5_000 });
  await page.waitForTimeout(500);
  expect(joinWrites, "Cancel must not join").toEqual([]);
  expect(riskAck.writes, "Cancel must not record an acknowledgment").toEqual([]);

  // 3. The next tap asks again, unticked.
  await cta.click();
  await expect(dialog).toBeVisible({ timeout: 10_000 });
  await expect(checkbox).toHaveAttribute("aria-checked", "false");
  await expect(dialog).not.toContainText(/tick the box/i);
  expect(joinWrites).toEqual([]);

  // 4. Tick and agree: the acknowledgment is recorded for the current version,
  //    then the player is added to the roster. No second dialog opens.
  await checkbox.click();
  await expect(checkbox).toHaveAttribute("aria-checked", "true");
  await agree.click();

  await expect
    .poll(() => riskAck.writes.length, { timeout: 10_000, message: "acknowledgment never sent" })
    .toBe(1);
  expect(riskAck.writes[0]).toMatchObject({
    kind: "participant_risk",
    version: currentSafetyAckVersion(),
    game_id: FREE_GAME_ID,
    user_id: userId,
  });

  await expect
    .poll(() => joinWrites.length, { timeout: 10_000, message: "join insert never sent" })
    .toBe(1);
  expect(joinWrites[0]!.table).toBe("game_participants");
  expect(joinWrites[0]!.method).toBe("POST");
  expect(joinWrites[0]!.body).toMatchObject({ game_id: FREE_GAME_ID, user_id: userId });
  // The join went out only once the acknowledgment had been recorded.
  expect(joinWrites[0]!.acksBefore).toBe(1);

  await expect(dialog).toBeHidden({ timeout: 5_000 });
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.getByRole("alertdialog")).toHaveCount(0);

  await page.unrouteAll({ behavior: "ignoreErrors" });
  await ctx.close();
});

test("free game: a failed acknowledgment write joins nothing and keeps the dialog open", async ({
  browser,
}) => {
  const { ctx, page, riskAck, joinWrites, userId } = await openFreeGame(browser);

  const cta = page.getByRole("button", { name: /^join game · /i }).first();
  const dialog = page.getByRole("dialog", { name: /join this game\?/i });
  const checkbox = dialog.getByRole("checkbox");
  const agree = dialog.getByRole("button", { name: /^agree & join$/i });

  await expect(cta).toBeVisible({ timeout: 15_000 });
  await cta.click();
  await expect(dialog).toBeVisible({ timeout: 10_000 });

  // 1. The acknowledgment write fails (500): no roster insert, the dialog stays
  //    open with the box still ticked, an error shows, and the CTA still reads Join Game.
  riskAck.failWritesWith = 500;
  await checkbox.click();
  await expect(checkbox).toHaveAttribute("aria-checked", "true");
  await agree.click();
  await expect
    .poll(() => riskAck.failed.length, { timeout: 10_000, message: "acknowledgment never tried" })
    .toBe(1);
  // A friendly error toast (its wording comes from user-error.ts for a server error).
  await expect(page.locator('[data-sonner-toast][data-type="error"]').first()).toBeVisible({
    timeout: 5_000,
  });
  await page.waitForTimeout(500);
  expect(joinWrites, "a failed acknowledgment must not join").toEqual([]);
  expect(riskAck.writes, "nothing was recorded").toEqual([]);
  await expect(dialog).toBeVisible();
  await expect(checkbox).toHaveAttribute("aria-checked", "true");
  await expect(agree).toBeEnabled();
  await expect(cta).toBeVisible();

  // 2. Trying again once the write succeeds records it, then joins.
  riskAck.failWritesWith = null;
  await agree.click();
  await expect
    .poll(() => joinWrites.length, { timeout: 10_000, message: "join insert never sent" })
    .toBe(1);
  expect(riskAck.writes[0]).toMatchObject({
    kind: "participant_risk",
    version: currentSafetyAckVersion(),
    game_id: FREE_GAME_ID,
    user_id: userId,
  });
  expect(joinWrites[0]!.table).toBe("game_participants");
  expect(joinWrites[0]!.acksBefore).toBe(1);
  await expect(dialog).toBeHidden({ timeout: 5_000 });

  await page.unrouteAll({ behavior: "ignoreErrors" });
  await ctx.close();
});
