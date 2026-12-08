import type { Page } from "@playwright/test";
import { stubServerFn } from "./server-fn";
import { NO_STAFF_ACCESS } from "../../src/lib/staff";

/**
 * Answer in the browser the server functions pages call in the background, for specs that check none of them. The
 * root layout calls the session heartbeat, staff access and the reminder flush on every signed-in page; the game page
 * adds teams and the game's comments and reactions (8 calls in all).
 *
 * Why: E2E runs against the Vite dev server over HTTP/1.1, and Chromium opens at most 6 connections to it. Unanswered,
 * each of these calls holds one while the dev server makes its own sandbox calls. With 6 still open, a tap into a
 * code-split route (Pay Host to /games/$gameId/pay, a coach card to /trainers/$trainerId) waits for the route's chunk
 * behind them: the URL changes and the old page stays on screen (CI run 47692564763).
 *
 * Opt-in; not part of answerSessionChecks. Install before the page loads. A spec that answers one of these itself
 * (stubTrainerDirectory answers listTeams) installs its own after this: the route registered last answers first.
 */
export async function answerBackgroundServerFns(page: Page): Promise<void> {
  // By export name, bounded as misc-trainer-directory.ts bounds listTeams: a longer export containing one is not answered.
  const named = (name: string) => new RegExp(`(^|[^A-Za-z])${name}([^A-Za-z]|$)`);
  await stubServerFn(page, named("listTeams"), []);
  await stubServerFn(page, named("getMyStaffAccess"), NO_STAFF_ACCESS);
  await stubServerFn(page, named("recordSessionHeartbeat"), { ok: true });
  await stubServerFn(page, named("flushMyDueGameReminders"), { sent: 0 });
  await stubServerFn(page, named("listComments"), []);
  await stubServerFn(page, named("listReactions"), []);
  await stubServerFn(page, named("listMyReactions"), []);
}
