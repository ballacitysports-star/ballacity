import { formatMoney } from "@/lib/game-policy";
import type { ResolvedGameStatus } from "@/lib/game-status";
import { pluralize } from "@/lib/pluralize";

/**
 * The words of the game page's summary block ("when, where, am I in?"), apart from the page so that every
 * combination of the game's rules and the viewer's own state can be checked (game-summary.test.ts).
 */

/** Where a player who is in, or cleared to be in, stands: see viewerSpot. */
export type ViewerSpot = "in" | "approved" | "approved_off_roster" | "paid" | "paid_off_roster";

export const SPOT_LABEL: Record<ViewerSpot, string> = {
  in: "You're in",
  approved: "Approved",
  approved_off_roster: "Approved · Not on the roster",
  paid: "Paid",
  paid_off_roster: "Paid · Not on the roster",
};

/**
 * Whether the viewer has a spot, and what may be said about it. Null for everyone whose main button still asks for
 * something: it follows that button's order (host-removal.ts, viewerJoinFlags), so the two never disagree.
 *
 * "You're in" needs the roster: the viewer's own join, or the flow status's answer that found their row. The host's
 * approval and a verified payment alone do not place anyone (the game can be full, ended or closed), so without the
 * row this says only that, and "Not on the roster" when the answer looked and did not find it.
 */
export function viewerSpot(v: {
  isHost: boolean;
  /** The host said yes, or need not, and a parent has not: the button reads "Waiting for your parent". */
  waitingOnParent: boolean;
  isPaid: boolean;
  joined: boolean;
  isConfirmed: boolean;
  isPending: boolean;
  /** Whether the answer that saw the approval or the payment found the viewer on the roster; null when not known. */
  onRoster: boolean | null;
}): ViewerSpot | null {
  if (v.isHost || v.waitingOnParent) return null;
  if (!v.isConfirmed && !(v.joined && !v.isPaid && !v.isPending)) return null;
  if (v.onRoster === true || (v.joined && !v.isPaid)) return "in";
  if (v.isPaid) return v.onRoster === false ? "paid_off_roster" : "paid";
  return v.onRoster === false ? "approved_off_roster" : "approved";
}

/**
 * What the block says beside the facts as the game and the viewer's place in it change. What is closed to a newcomer is
 * not closed to someone who is under way: an approved player can still pay after the signup has closed.
 */
export function summaryView(v: {
  /** The game's own state (resolveGameStatus, without the roster count). */
  status: ResolvedGameStatus;
  spot: ViewerSpot | null;
  /** In parent mode the page speaks to the parent: it names no spot of their own, and does not say how to get one. */
  isParentMode: boolean;
  /** The viewer is on the roster, or has a request or a payment with the host, or an approval. */
  underWay: boolean;
  /** Nobody new can join now, a full roster included, or this account may not. */
  closedToNewcomers: boolean;
}): {
  /** The state to name: over or in progress for everyone, a closed signup only for whom it is closed. */
  state: ResolvedGameStatus | null;
  /** The place to name; a game that is cancelled or over names only that. */
  spot: ViewerSpot | null;
  /** Whether how to get a spot still matters to this viewer. */
  joining: boolean;
  /** Whether spots can still be taken. */
  spots: boolean;
} {
  const { status, spot, isParentMode, underWay, closedToNewcomers } = v;
  const started = status.terminal || status.status === "in_progress";
  const closed = status.status === "closed";
  return {
    state: started || (closed && !underWay) ? status : null,
    spot: status.terminal || isParentMode ? null : spot,
    joining: !started && !spot && (underWay || !closedToNewcomers),
    spots: !started && !closed,
  };
}

/** "Free", "$12 to the host" (who the money goes to matters before paying), or "$12 per player" once that is done. */
export function priceWords(fee: number, input: { toPay: boolean }): string {
  if (!(fee > 0)) return "Free";
  return `$${formatMoney(fee)} ${input.toPay ? "to the host" : "per player"}`;
}

/** What the way to a spot depends on. */
type JoiningInput = {
  isHost: boolean;
  isPaid: boolean;
  /** The host's setting is still being read, and the answer depends on it. */
  policyPending: boolean;
  /** This viewer's tap goes to the host first (viewerRequiresApproval). */
  requiresApproval: boolean;
  /** The host has approved this viewer. */
  isApproved: boolean;
  /** The host removed this viewer, and has not let them back in. */
  removed: boolean;
  /** A parent still has to say yes to this game. */
  parentAnswers: boolean;
  /** The viewer's payment is with the host, who has not answered it: nothing more to pay. */
  paymentSent: boolean;
};

/**
 * How this viewer gets a spot, in a few words. The same facts the main button is built from, so a removed player, a
 * child with a linked parent or a player outside the age range reads their own way in, not the game's general rule.
 */
export function joiningWords(v: JoiningInput): string {
  if (v.policyPending) return "Checking how joining works…";
  if (v.isHost) {
    if (v.requiresApproval) return "You approve each player";
    return v.isPaid
      ? "Players get a spot when you confirm their payment"
      : "Players join instantly";
  }
  if (v.removed) return "The host has to let you back in";
  const hostAnswers = v.requiresApproval && !v.isApproved;
  const pays = v.isPaid && !v.paymentSent;
  if (v.parentAnswers) {
    const who = hostAnswers ? "The host and your parent approve" : "Your parent approves";
    return pays ? `${who}, then you pay` : `${who} first`;
  }
  if (hostAnswers) return pays ? "Host approves, then you pay" : "Host approves first";
  if (pays) return "Pay to get your spot";
  return v.isPaid ? "You get your spot when the host confirms your payment" : "Joins instantly";
}

/**
 * The same for the policy card further down the page ("Before you join"). The card knows the game's general rule alone,
 * and its "Instant join" and "no approval needed" contradicted the block on every paid game, and for a child, a removed
 * player and a player outside the age range. Null where the card's own words are this viewer's way in.
 */
export function joiningInPolicy(
  /** What the block's words go by; null where it has none, because the viewer is in or cannot join now. */
  own: JoiningInput | null,
  /** The general rule: the host approves each request. */
  asksHost: boolean,
): { short: string | null; line: string } | null {
  const rule = asksHost
    ? "The host approves each request before a spot is confirmed."
    : "Spots are first come, first served.";
  if (!own) return { short: null, line: rule };
  const words = joiningWords(own);
  if (own.policyPending) return { short: words, line: words };
  const general = joiningWords({
    ...own,
    requiresApproval: asksHost,
    isApproved: false,
    removed: false,
    parentAnswers: false,
    paymentSent: false,
  });
  if (words === general && (asksHost || !own.isPaid)) return null;
  return { short: words, line: asksHost ? `${words}.` : `${words}. ${rule}` };
}

/** What the leave dialog says leaving gives up, and its safe answer. Not everybody who can leave has a spot to keep. */
export function leaveWords(
  spot: ViewerSpot | null,
  /** An approved request of theirs goes with the leave. */
  approved: boolean,
): { gives: string; stay: string } {
  if (spot === "approved_off_roster")
    return {
      gives: "You're not on the roster. Leaving gives up the host's approval.",
      stay: "Go back",
    };
  // The payment is settled when a place on the roster or an approval goes (settle_on_player_leave). Without either the
  // leave settles nothing, and the host is not always told of it.
  if (spot === "paid_off_roster")
    return {
      gives: approved
        ? "You're not on the roster. Leaving gives up your approval, and the host's refund policy then applies to your payment."
        : "You're not on the roster. Message the host about your payment.",
      stay: "Go back",
    };
  return {
    gives: "Your spot will open up for someone else. You can rejoin if there's still space.",
    stay: "Keep my spot",
  };
}

/**
 * Whether leaving now is recorded as a late cancellation, as the dialog then warns. The database records it when a place
 * on the roster or an approval goes, on a game that is still on (track_late_game_cancel). A player who has only paid
 * holds neither.
 */
export function leaveIsLate(v: {
  /** Inside the host's cut-off (isLateCancel). */
  late: boolean;
  spot: ViewerSpot | null;
  approved: boolean;
  /** The game is cancelled or has ended. */
  over: boolean;
}): boolean {
  return v.late && !v.over && (v.spot !== "paid_off_roster" || v.approved);
}

/**
 * "4 of 10 playing · 6 spots left", "10 of 10 playing · Full"; without the spots once nobody can take one, and "4 of 10
 * on the roster" for a game that is cancelled or over.
 */
export function playingWords(input: {
  joined: number;
  maxPlayers: number;
  spotsLeft: number;
  showSpots: boolean;
  over?: boolean;
}): string {
  const count = `${input.joined} of ${input.maxPlayers}`;
  if (input.over) return `${count} on the roster`;
  if (!input.showSpots) return `${count} playing`;
  return `${count} playing · ${input.spotsLeft > 0 ? `${pluralize(input.spotsLeft, "spot")} left` : "Full"}`;
}

/** Whether the host has said where the game is. A game created without a place is stored as "TBD". */
export function hasPlace(location: string | null | undefined): boolean {
  const place = location?.trim() ?? "";
  return place !== "" && !/^(tbd|tba|n\/a)$/i.test(place);
}

/** Where the game is, in full: the place as the host gave it, with its neighborhood. Null when they gave neither. */
export function placeInFull(game: {
  location?: string | null;
  neighborhood?: string | null;
}): string | null {
  const neighborhood = game.neighborhood?.trim() || null;
  if (!hasPlace(game.location)) return neighborhood;
  const place = game.location!.trim();
  if (!neighborhood || place.toLowerCase().includes(neighborhood.toLowerCase())) return place;
  return `${place}, ${neighborhood}`;
}

/** What the summary block and the join dialogs both show. */
export type GameFacts = {
  /** "Tomorrow · 10:43 AM – 12:43 PM" (game-when-range.ts). */
  when: string;
  place: string | null;
  price: string;
  /** How this viewer gets a spot; null once that no longer matters to them. */
  joining: string | null;
  playing: string;
};
