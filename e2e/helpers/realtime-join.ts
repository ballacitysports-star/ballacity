/**
 * Join and leave a free, no-approval run (the seeded `g1`) from its game page,
 * the way a player does today, for the realtime specs.
 *
 * Those specs were written when tapping "Join Game" put the player straight on
 * the roster. Since then the sticky CTA opens a "Join this game?" dialog
 * (which also holds the "Before you join" risk acknowledgment when that is due),
 * the bar at the bottom reads "You're in" in the button's place, and "Leave game"
 * in the block under the title opens "Leave this game?"
 * (src/routes/games.$gameId.index.tsx). The specs kept
 * tapping the CTA once and waiting for the flipped label behind a dialog that
 * nobody confirmed, so no row was ever written and nothing could propagate.
 *
 * The realtime specs are about what happens after the write, not about the
 * confirmation or the "Before you join" risk gate, so these helpers go through
 * both exactly as a player would and then wait for the page to show the result.
 * Call `stubRiskAcknowledged` (./risk-ack) on the joining page before it loads,
 * so the risk gate does not depend on whether this account has acknowledged `g1`
 * in the backend the run targets.
 */
import { errors, expect, type Locator, type Page } from "@playwright/test";
import {
  answeredRead,
  parseRowBody,
  requestError,
  rosterReadFailure,
  type HttpRead,
  type RowValue,
} from "./realtime-diagnostics-core";
import { describeGamePageState, ledgerSummaryFor } from "./surface-load";
import { formatGamePage } from "./surface-load-core";

/**
 * The sticky CTA's labels (src/routes/games.$gameId.index.tsx), for describeGamePage. The CTA is a button, except
 * the paid one ("Pay Host", "Payment pending · View status", "Payment rejected · Pay again"), which is a link.
 * A player who is in reads a line in its place (viewerSpotLine), which is always looked at.
 * This only picks the buttons and links to look at; what is printed of them is CTA_TEXTS's (./surface-load-core.ts).
 */
const CTA_LABEL =
  /^(Join Game|Request|Join Waitlist|Signup closed|Parent approval|Checking|Pay Host|Cancelled|Game ended|In progress|Payment|Waiting for your parent|Ask)/i;

/**
 * What the game page shows, for a failure message, each text only from a fixed
 * list of the app's own (./surface-load-core.ts formatGamePage): the path,
 * whether the app had booted, the loaders and gates it showed ("Loading game…",
 * "Loading your account…", the account-type picker, the signed-out preview),
 * its status labels and its h1 and h2 headings, the sticky CTA's labels (marked
 * when they sit inside aria-hidden content, which role locators skip, as when a
 * modal dialog is open) and the open dialogs' titles. Any other text, such as
 * the game's title, is only counted. Never throws: a page that is gone, or that
 * could not be read, says so.
 */
export async function describeGamePage(page: Page): Promise<string> {
  return formatGamePage(await describeGamePageState(page, CTA_LABEL.source));
}

/**
 * Wait for `locator` to be visible; on failure, add what the page showed instead
 * (describeGamePage) to the error, so a CI log says which state the page was in,
 * and, when the spec follows the page's requests (surface-load.ts trackRequests),
 * which of them were still open, by label and age.
 */
export async function expectCtaVisible(
  page: Page,
  locator: Locator,
  timeout: number,
  message?: string,
): Promise<void> {
  try {
    await expect(locator, message).toBeVisible({ timeout });
  } catch (e) {
    if (e instanceof Error) {
      e.message += `\n\nThe game page showed: ${await describeGamePage(page)}`;
      const requests = ledgerSummaryFor(page);
      if (requests) e.message += `\nIts requests: ${requests}`;
    }
    throw e;
  }
}

/** What the bar says in the sticky CTA's place to a player who is in ("You're in", "Paid", "Approved"). */
export function viewerSpotLine(page: Page): Locator {
  return page.getByTestId("viewer-spot");
}

/** The bar once the viewer is on the roster of a free run. */
export function joinedLine(page: Page): Locator {
  return viewerSpotLine(page).filter({ hasText: /^\s*you're in\s*$/i });
}

/** "Leave game" in the block under the title, which opens "Leave this game?". */
export function leaveGameButton(page: Page): Locator {
  return page.getByTestId("game-summary").getByRole("button", { name: /^leave game$/i });
}

/** Sticky CTA while the viewer can still join a free run ("Join Game · N spots left"). */
export function joinCta(page: Page): Locator {
  return page.getByRole("button", { name: /^join game · /i }).first();
}

/**
 * Tap "Join Game", confirm "Join this game?", and wait until the bar reads
 * "You're in". With the acknowledgment stubbed as given, the dialog has no
 * checkbox and its button reads "Join game".
 */
export async function joinFreeRun(page: Page): Promise<void> {
  const cta = joinCta(page);
  await expectCtaVisible(page, cta, 15_000);
  await cta.click();

  const confirm = page.getByRole("dialog", { name: /join this game\?/i });
  await expect(confirm).toBeVisible({ timeout: 5_000 });
  await confirm.getByRole("button", { name: /^join game$/i }).click();
  await expect(confirm).toBeHidden({ timeout: 5_000 });

  await expectCtaVisible(page, joinedLine(page), 10_000);
}

/**
 * Tap "Leave game", confirm "Leave this game?", and wait for "Join Game".
 *
 * Only a free cancellation is accepted. Inside g1's late-cancel window the
 * dialog offers "Leave anyway" instead, and confirming it would record a late
 * cancellation against the shared fixture player on every leave; global-setup
 * seeds g1 a day out so a run never gets there, and if one does, this fails
 * and says why rather than quietly recording one.
 */
export async function leaveFreeRun(page: Page): Promise<void> {
  await expectCtaVisible(page, joinedLine(page), 10_000);
  await leaveGameButton(page).click();

  const confirm = page.getByRole("alertdialog", { name: /leave this game\?/i });
  await expect(confirm).toBeVisible({ timeout: 5_000 });
  await expect(
    confirm.getByRole("button", { name: /^leave anyway$/i }),
    "g1 is inside its late-cancel window, so leaving would record a late cancellation " +
      "against the fixture player; global-setup should seed g1 further out",
  ).toHaveCount(0);
  await confirm.getByRole("button", { name: /^leave game$/i }).click();
  await expect(confirm).toBeHidden({ timeout: 5_000 });

  await expectCtaVisible(page, joinCta(page), 10_000);
}

/** The signed-in session the page holds (supabase-js keeps it in localStorage), or null. */
function sessionInPage(page: Page): Promise<{ accessToken: string; userId: string } | null> {
  return page.evaluate(() => {
    for (let i = 0; i < window.localStorage.length; i++) {
      const key = window.localStorage.key(i);
      if (!key || !/^sb-.+-auth-token$/.test(key)) continue;
      try {
        const v = JSON.parse(window.localStorage.getItem(key) ?? "null");
        if (v?.access_token && v?.user?.id) {
          return { accessToken: v.access_token as string, userId: v.user.id as string };
        }
      } catch {
        /* not a session */
      }
    }
    return null;
  });
}

/** The signed-in session the page holds (supabase-js keeps it in localStorage). */
async function pageSession(page: Page): Promise<{ accessToken: string; userId: string }> {
  const session = await sessionInPage(page);
  expect(session, "the page should hold a signed-in Supabase session").not.toBeNull();
  return session!;
}

/**
 * The page's session for the failure diagnostics (./realtime-diagnostics.ts), which must never
 * throw: null when the page holds none or cannot be read.
 */
export async function readPageSession(
  page: Page,
): Promise<{ accessToken: string; userId: string } | null> {
  try {
    return await sessionInPage(page);
  } catch {
    return null;
  }
}

/** Playwright's own default for an API request (30 s), made explicit so the roster read is bounded. */
const ROSTER_READ_MS = 30_000;

/** Is this page's user on the game's roster, according to the database? */
async function onRosterInDb(page: Page, gameId: string): Promise<boolean> {
  const base = process.env.VITE_SUPABASE_URL ?? process.env.SUPABASE_URL;
  const key = process.env.VITE_SUPABASE_PUBLISHABLE_KEY ?? process.env.SUPABASE_PUBLISHABLE_KEY;
  expect(base && key, "SUPABASE_URL and the publishable key are needed").toBeTruthy();
  const { accessToken, userId } = await pageSession(page);
  // A failure names only fixed text (rosterReadFailure: the status and PostgREST code, an
  // unreadable body, a timeout or a network error word). The body can name the user, and a
  // request's error message carries Playwright's call log (the URL with the user's id, the apikey
  // and the session token); CI logs are public. The body is parsed in memory, never printed.
  const started = Date.now();
  let read: HttpRead<RowValue>;
  try {
    const res = await page.request.get(
      `${base}/rest/v1/game_participants?select=id&game_id=eq.${encodeURIComponent(gameId)}` +
        `&user_id=eq.${userId}`,
      {
        headers: { apikey: key!, authorization: `Bearer ${accessToken}` },
        timeout: ROSTER_READ_MS,
      },
    );
    const body = await res.text().catch(() => "");
    read = answeredRead(res.status(), res.ok(), body, Date.now() - started, parseRowBody);
  } catch (e) {
    read = requestError(
      e instanceof Error ? e.message : "",
      e instanceof errors.TimeoutError,
      Date.now() - started,
    );
  }
  expect(rosterReadFailure(read), "the roster read should answer").toBeNull();
  return read.outcome === "ok" && read.value === "present";
}

/**
 * Take this page's user off the game's roster through the API, for a spec's
 * finally block. A spec that fails between its join and its leave otherwise
 * leaves the shared fixture player on g1, and every later spec that expects a
 * viewer who has not joined fails with it.
 *
 * This is the DELETE the app's own leave sends as the user, so the database
 * treats it the same way. It skips the "Leave anyway" check in leaveFreeRun,
 * which is safe only because global-setup seeds g1 a day out. Best effort: it
 * never throws, so it cannot hide the failure that sent the spec to its
 * finally, and a no-op when the user is not on the roster.
 */
export async function leaveIfJoinedViaApi(page: Page, gameId = "g1"): Promise<void> {
  try {
    if (page.isClosed()) return;
    const base = process.env.VITE_SUPABASE_URL ?? process.env.SUPABASE_URL;
    const key = process.env.VITE_SUPABASE_PUBLISHABLE_KEY ?? process.env.SUPABASE_PUBLISHABLE_KEY;
    if (!base || !key) return;
    const { accessToken, userId } = await pageSession(page);
    await page.request.delete(
      `${base}/rest/v1/game_participants?game_id=eq.${encodeURIComponent(gameId)}` +
        `&user_id=eq.${userId}`,
      { headers: { apikey: key, authorization: `Bearer ${accessToken}` }, timeout: 5_000 },
    );
  } catch {
    /* cleanup only; the spec's own result stands */
  }
}

/**
 * Leave first if a previous run (or the other device) left this account on the
 * roster, so the join under test writes a real INSERT.
 *
 * Decided on the database's answer, not on the CTA: the page starts from the
 * saved joined list (which the specs clear) and shows "Join Game" until its
 * roster load comes back, so whichever label appeared first said nothing about
 * the roster. Once the database has answered, wait for the page to agree, and
 * after leaving wait for the row to really be gone, since the page flips its
 * label before its DELETE lands.
 */
export async function ensureNotJoined(page: Page, gameId = "g1"): Promise<void> {
  // The game page may still be loading (the first visit of a run compiles it), and the shared
  // sandbox can stall: on 2026-12-02 from 02:16:17 to 02:16:33 UTC its API answered almost
  // nothing and then 504 (PGRST003, no free database connection), which the page's join-policy
  // read now retries (useGameJoinPolicy). 30 s covers such a stall and the retry after it.
  const settle = 30_000;
  if (await onRosterInDb(page, gameId)) {
    await expectCtaVisible(
      page,
      joinedLine(page),
      settle,
      "the page should show this account on the roster",
    );
    await leaveFreeRun(page);
    await expect
      .poll(() => onRosterInDb(page, gameId), {
        timeout: 10_000,
        message: "the leave should remove this account's roster row",
      })
      .toBe(false);
  } else {
    await expectCtaVisible(page, joinCta(page), settle);
  }
}
