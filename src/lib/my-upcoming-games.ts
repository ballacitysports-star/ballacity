import type { Game } from "@/lib/sample-data";
import { collapseSeriesGames } from "@/lib/game-series";
import { hideFinishedGames } from "@/lib/game-time";

/**
 * Where the member stands in a game that is still to come, strongest first: a game they host is "hosting" even if
 * they also asked to join it, a place on the roster beats a request, and a request beats a waitlist.
 *
 * "approved" is a request the host said yes to while the member is not on the roster: the place comes later (a
 * payment the host confirms, or opening the game), and can still be refused. It is never shown as "joined".
 */
export type MyUpcomingState = "hosting" | "joined" | "approved" | "requested" | "waitlisted";

const ORDER: MyUpcomingState[] = ["hosting", "joined", "approved", "requested", "waitlisted"];

/** The states listed session by session, never folded into one card for a multi-day series (see buildMyUpcoming). */
const PER_SESSION: ReadonlySet<MyUpcomingState> = new Set(["approved", "requested", "waitlisted"]);

/** The label each entry of the list carries. */
export const MY_UPCOMING_LABEL: Record<MyUpcomingState, string> = {
  hosting: "Hosting",
  joined: "Joined",
  approved: "Approved",
  requested: "Requested",
  waitlisted: "Waitlisted",
};

type RequestLike = { game_id: string; status: string };
type WaitlistLike = { gameId: string; status: string; position: string };

export type MyUpcomingEntry<G, R, W> = {
  game: G;
  state: MyUpcomingState;
  /** The member's own request for the game: set for "requested" and "approved". */
  request?: R;
  /** The positions they wait on, a spot offered or not: set for "waitlisted". */
  waitlist?: W[];
};

/** A waitlist row that still stands: waiting, or a spot the host offered. A declined one is over. */
function stillWaiting(w: WaitlistLike): boolean {
  return w.status !== "declined";
}

/**
 * The member's games that are still to come, as one list by date: the ones they host, are in, were approved for,
 * asked to join, or wait on. Each game appears once, in its strongest state (MyUpcomingState).
 *
 * `pool` is every game the page knows (a game it does not know cannot be listed, as on the Requests tab). `requests`
 * are the member's own, already through listablePlayerRequests. A finished or cancelled game, a declined request and
 * a declined waitlist row are left out.
 *
 * A multi-day series the member hosts or is in shows as one card, its next session, as the feed and the rest of Me
 * do. A session they asked to join, were approved for or wait on is listed on its own: each has its own request or
 * waitlist row, its own answer from the host and its own next step, so folding two into one card would hide the
 * second and leave "Cancel request" acting on only the first.
 */
export function buildMyUpcoming<
  G extends Game & { hostUserId?: string },
  R extends RequestLike,
  W extends WaitlistLike,
>(input: {
  pool: G[];
  joinedIds: Iterable<string>;
  userId: string | undefined;
  requests: R[];
  waitlist: W[];
  now?: number;
}): MyUpcomingEntry<G, R, W>[] {
  const now = input.now ?? Date.now();
  const joined = new Set(input.joinedIds);

  const requestByGame = new Map<string, R>();
  for (const status of ["approved", "pending"]) {
    for (const r of input.requests) {
      if (r.status === status && !requestByGame.has(r.game_id)) requestByGame.set(r.game_id, r);
    }
  }
  const waitlistByGame = new Map<string, W[]>();
  for (const w of input.waitlist) {
    if (!stillWaiting(w)) continue;
    const rows = waitlistByGame.get(w.gameId);
    if (rows) rows.push(w);
    else waitlistByGame.set(w.gameId, [w]);
  }

  const stateOf = (g: G): MyUpcomingState | null => {
    if (input.userId && g.hostUserId === input.userId) return "hosting";
    if (joined.has(g.id)) return "joined";
    const request = requestByGame.get(g.id);
    if (request) return request.status === "approved" ? "approved" : "requested";
    return waitlistByGame.has(g.id) ? "waitlisted" : null;
  };

  const byState = new Map<MyUpcomingState, G[]>();
  const seen = new Set<string>();
  for (const g of input.pool) {
    if (seen.has(g.id)) continue;
    seen.add(g.id);
    const state = stateOf(g);
    if (!state) continue;
    const games = byState.get(state);
    if (games) games.push(g);
    else byState.set(state, [g]);
  }

  const entries: MyUpcomingEntry<G, R, W>[] = [];
  for (const state of ORDER) {
    const games = byState.get(state);
    if (!games) continue;
    const byDate = [...games].sort((a, b) => +new Date(a.date) - +new Date(b.date));
    const listed = PER_SESSION.has(state) ? byDate : collapseSeriesGames(byDate, "upcoming", now);
    for (const game of hideFinishedGames(listed, now)) {
      const entry: MyUpcomingEntry<G, R, W> = { game, state };
      if (state === "approved" || state === "requested") entry.request = requestByGame.get(game.id);
      if (state === "waitlisted") entry.waitlist = waitlistByGame.get(game.id);
      entries.push(entry);
    }
  }
  // Soonest first. A stable sort keeps the stronger state first when two games start together.
  return entries.sort((a, b) => +new Date(a.game.date) - +new Date(b.game.date));
}

/**
 * The waitlist rows the list above does not show as "Waitlisted": a declined one, one for a game that is over or
 * not listed, and one for a game the member is already in, hosts or asked to join (a leftover row for another
 * position, which still stands and can still be left). "My waitlist" keeps showing those, so such a game appears
 * in both places: under Upcoming with its stronger label, and there with the position still waited on.
 */
export function waitlistOutsideUpcoming<W extends WaitlistLike>(
  waitlist: W[],
  entries: ReadonlyArray<{ state: MyUpcomingState; waitlist?: ReadonlyArray<W> }>,
): W[] {
  const shown = new Set<W>();
  for (const entry of entries) {
    if (entry.state !== "waitlisted") continue;
    for (const w of entry.waitlist ?? []) shown.add(w);
  }
  return waitlist.filter((w) => !shown.has(w));
}

/** The line under a "Waitlisted" label: each position and where it stands, in the words "My waitlist" uses. */
export function waitlistLine(rows: ReadonlyArray<WaitlistLike>): string {
  return rows
    .map((w) =>
      w.status === "approved"
        ? `${w.position}: spot offered. Open the game to claim it.`
        : `${w.position}: waiting for the host`,
    )
    .join(" · ");
}
