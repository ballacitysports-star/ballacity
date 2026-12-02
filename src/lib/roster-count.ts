/**
 * What the host's roster on the game page lists, and the count in its "Roster · N / M" heading.
 *
 * The roster has three sources that arrive at different times: the host's join requests, the live roster
 * (game_participants, useLiveParticipants) and the live count (hosted_games.joined). Until the live roster has loaded,
 * an approved request stands for its player and placeholder rows ("Loading roster…") stand for the places the count
 * says are taken by players the page cannot list yet. Not while the live count itself is unknown: the roster then
 * counts as loaded (as it did before this module), so approved requests not on the still-empty roster are left out
 * (on a paid game they show under Awaiting payment) and the cached count's placeholders stand for every place.
 */
export function hostRosterView<
  R extends { status: string; player_id: string },
  P extends { userId: string },
>(input: {
  /** Players on the roster, as useLiveParticipants read them. Empty while it loads. */
  liveRoster: P[];
  /** The live count of places taken (hosted_games.joined, kept current). Undefined until it is read. */
  liveParticipantCount: number | undefined;
  /** The count the game was loaded with, used while the live count is unknown. */
  cachedJoined: number | null | undefined;
  /** The host's join requests for the game, in any state. */
  requests: R[];
  isPaid: boolean;
}): {
  /** Approved requests whose player is listed through the request (RosterPlayerRow). */
  approvedReqs: R[];
  /** On a paid game: approved requests whose player has not paid yet, so is not on the roster. */
  awaitingPaymentReqs: R[];
  /** Players on the live roster not already listed through an approved request. */
  rosterFromLive: P[];
  /** "Loading roster…" rows for places the page cannot list yet. */
  fallbackPlaceholderCount: number;
  /** The N in "Roster · N / M". */
  totalConfirmed: number;
} {
  const { liveRoster, liveParticipantCount, requests, isPaid } = input;
  // Only list approved requests whose player is still on the live roster. Once the roster has loaded, a request
  // whose roster row was removed (host action, cleanup) stops showing at once: the "roster still shows a removed
  // player" bug.
  const liveIds = new Set(liveRoster.map((p) => p.userId));
  const rosterHydrated = liveRoster.length > 0 || (liveParticipantCount ?? 0) === 0;
  const approved = requests.filter((r) => r.status === "approved");
  const approvedReqs = approved.filter((r) => (rosterHydrated ? liveIds.has(r.player_id) : true));
  const approvedIds = new Set(approvedReqs.map((r) => r.player_id));
  // On a paid game a player is not a participant until their payment is verified, so an approved but unpaid player
  // is (correctly) missing from the live roster. They get their own group, so the host can see who still owes the
  // fee, and are not counted as confirmed.
  const awaitingPaymentReqs =
    isPaid && rosterHydrated ? approved.filter((r) => !liveIds.has(r.player_id)) : [];
  const rosterFromLive = liveRoster.filter((p) => !approvedIds.has(p.userId));
  // Placeholder rows only while the live roster is empty and the count says there are players the approved requests
  // do not already list. Without the subtraction, a request that lands before the roster counted its player twice
  // (a one-player game read "Roster · 2 / 10").
  const fallbackPlaceholderCount =
    liveRoster.length === 0
      ? Math.max(0, (liveParticipantCount ?? input.cachedJoined ?? 0) - approvedReqs.length)
      : 0;
  const totalConfirmed =
    approvedReqs.length + Math.max(rosterFromLive.length, fallbackPlaceholderCount);
  return {
    approvedReqs,
    awaitingPaymentReqs,
    rosterFromLive,
    fallbackPlaceholderCount,
    totalConfirmed,
  };
}
