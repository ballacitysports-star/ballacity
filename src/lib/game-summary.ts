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
  /** In parent mode the page speaks to the parent; the button is not shown either. */
  isParentMode: boolean;
  /** The host said yes, or need not, and a parent has not: the button reads "Waiting for your parent". */
  waitingOnParent: boolean;
  isPaid: boolean;
  joined: boolean;
  isConfirmed: boolean;
  isPending: boolean;
  /** Whether the answer that saw the approval or the payment found the viewer on the roster; null when not known. */
  onRoster: boolean | null;
}): ViewerSpot | null {
  if (v.isHost || v.isParentMode || v.waitingOnParent) return null;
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
  const { status, spot, underWay, closedToNewcomers } = v;
  const started = status.terminal || status.status === "in_progress";
  const closed = status.status === "closed";
  return {
    state: started || (closed && !underWay) ? status : null,
    spot: status.terminal ? null : spot,
    joining: !started && !spot && (underWay || !closedToNewcomers),
    spots: !started && !closed,
  };
}

/** "Free", "$12 to the host" (who the money goes to matters before paying), or "$12 per player" once that is done. */
export function priceWords(fee: number, input: { toPay: boolean }): string {
  if (!(fee > 0)) return "Free";
  return `$${formatMoney(fee)} ${input.toPay ? "to the host" : "per player"}`;
}

/**
 * How this viewer gets a spot, in a few words. The same facts the main button is built from, so a removed player, a
 * child with a linked parent or a player outside the age range reads their own way in, not the game's general rule.
 */
export function joiningWords(v: {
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
}): string {
  if (v.policyPending) return "Checking how joining works…";
  if (v.isHost) {
    if (v.requiresApproval) return "You approve each player";
    return v.isPaid
      ? "Players get a spot when you confirm their payment"
      : "Players join instantly";
  }
  if (v.removed) return "The host has to let you back in";
  const hostAnswers = v.requiresApproval && !v.isApproved;
  if (v.parentAnswers) {
    const who = hostAnswers ? "The host and your parent approve" : "Your parent approves";
    return v.isPaid ? `${who}, then you pay` : `${who} first`;
  }
  if (hostAnswers) return v.isPaid ? "Host approves, then you pay" : "Host approves first";
  return v.isPaid ? "Pay to get your spot" : "Joins instantly";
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
