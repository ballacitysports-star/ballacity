/**
 * Whether the game page's main button is the one that asks the host for a spot: "Request Spot", or the ask a player
 * the host removed sends. It follows the button's own order of labels, one case after another, and answers true only
 * where the button ends on one of those two.
 *
 * It decides where a hidden member is told "The host will see your name on this request". That sentence is true of a
 * request to the host and of nothing else on the button (an instant join, a payment, the waitlist, a parent's
 * approval), so anywhere the button says something else, this is false.
 */
export function joinButtonAsksHost(v: {
  /** A guardian acting for a child: the button is not shown. */
  isParentMode: boolean;
  isHost: boolean;
  /** On the roster. */
  joined: boolean;
  /** A request or payment of theirs waits on the host. */
  isPending: boolean;
  isConfirmed: boolean;
  /** This viewer's join needs the host's approval, and whether they have it. */
  requiresApproval: boolean;
  isApproved: boolean;
  /** A younger member asks a parent first, or waits for the parent's answer. */
  parentAsk: boolean;
  waitingOnParent: boolean;
  spotsLeft: number;
  /** New joins are closed: started, ended, cancelled, or closed by the host. */
  locked: boolean;
  /** A parent or guardian must approve this account before it joins anything. */
  consentBlocked: boolean;
  /** The host's join policy, or the risk acknowledgment, is still being read: the button says "Checking…". */
  checking: boolean;
}): boolean {
  if (v.isParentMode || v.isHost) return false;
  if (v.waitingOnParent) return false;
  if (v.isConfirmed || v.isPending || v.joined) return false;
  if (v.consentBlocked || v.locked) return false;
  // Full: the button offers the waitlist (or says "Checking…").
  if (v.spotsLeft <= 0) return false;
  if (v.checking || v.parentAsk) return false;
  return v.requiresApproval && !v.isApproved;
}
