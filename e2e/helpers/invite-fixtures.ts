/**
 * Shared setup for the specs that open the fixture games g1 and g2 (the invite
 * specs and risk-ack-before-join): the g1 row, and answers for the roster and
 * removal reads.
 *
 * g1 and g2 are not sample games: src/lib/sample-data.ts ships none (`GAMES = []`), so
 * the game page reads them from `hosted_games` (the hosted-games store's list of
 * every game, then the lookup by id). Until one of those reads answers, the page
 * shows "Loading…", then "Couldn't load this game yet. Trying again…", in place
 * of the invite banners and the join CTA, and on a slow sandbox that outlasts the
 * specs' 10 s waits (CI on PR #522: invite-request-malformed-exp,
 * invite-request-retry-then-reload). `inviteG1GameRow` is g1 as global-setup
 * seeds it, hosted by the spec's own mocked host; serve it with
 * `serveFixtureGame` (helpers/pay-fixtures.ts), as the g2 specs serve
 * `payFixtureGameRow`. Opt-in.
 */
import type { Page } from "@playwright/test";
import { payFixtureGameRow } from "./pay-fixtures";

/**
 * g1 as e2e/global-setup.ts seeds it: a free, public, upcoming basketball run a
 * day out, with nobody on its roster (global-setup takes the fixture player off
 * it and counts what is left, which is no one on a run that starts clean). The
 * one difference is the host: `hostId`, the host the spec's invite link and
 * mocked payment settings name, instead of the fixture games-host account.
 */
export function inviteG1GameRow(hostId: string): Record<string, unknown> {
  return payFixtureGameRow("g1", {
    host_id: hostId,
    sport: "Basketball",
    title: "Friday Night Run · 5v5 Full Court",
    date: new Date(Date.now() + 24 * 3600_000).toISOString(),
    duration: "120 min",
    location: "Tompkins Square Courts",
    neighborhood: "East Village",
    max_players: 10,
    joined: 0,
    skill: "Intermediate",
    price: 0,
    description:
      "Competitive but chill. We rotate teams every game to 11. Bring a light + dark shirt.",
    host_snapshot: { name: "Marcus Lee", username: "@marcus", avatar: "ML", rating: 4.9 },
  });
}

/**
 * Answer every `game_participants` read with no rows: the viewer's own places in
 * every game (the games store's read) and each game's roster list. For g1 and g2
 * that is how global-setup leaves the fixture player at the start of every run (it
 * takes the player off both); the viewer's places in other games are hidden too, so
 * a spec that checks those should not use this. Left to the sandbox, a roster row left behind by a join spec that failed before its leave
 * marks the viewer as joined, and on a free game that hides the invite banners.
 * Writes are not answered here. Install before the page loads.
 */
export async function answerEmptyRosters(page: Page): Promise<void> {
  await page.route(/\/rest\/v1\/game_participants(\?|$)/, async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    await route.fulfill({ status: 200, contentType: "application/json", body: "[]" });
  });
}

/**
 * Answer the viewer's `game_removals` read with no rows: the host has not
 * removed them from the game, as no spec or global-setup step ever does for the
 * fixture player. The game page's status read (loadGameViewerStatus) waits for
 * this read, which has no deadline, before it applies the viewer's join request,
 * so left to a slow sandbox it holds a pending request read back from
 * `join_requests` off the page. The same route as answerPayEntryChecks
 * (helpers/pay-fixtures.ts), without that helper's pay-page RPCs. Install before
 * the page loads.
 */
export async function answerNotRemoved(page: Page): Promise<void> {
  await page.route(/\/rest\/v1\/game_removals(\?|$)/, async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    await route.fulfill({ status: 200, contentType: "application/json", body: "[]" });
  });
}
