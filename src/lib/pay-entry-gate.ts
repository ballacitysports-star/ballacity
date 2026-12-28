/**
 * Whether the pay page may offer a NEW payment (the host's handles, the "Pay $X in Venmo" links, PayPal checkout and
 * the proof form) to this viewer.
 *
 * The game page sends a player on a paid game that needs no host approval straight to the pay page with a link, and
 * the pay page can also be opened from an invite or a bookmark, so the game page's own checks (lockedForNewJoin,
 * consentBlocksNewJoin) never ran for them. On a manual payment the money leaves the app (Venmo, Cash App...) before
 * any claim reaches the database, so the database refusing afterwards is too late for the player:
 *   - payments: enforce_game_payment_cohort refuses any new claim by an account whose age group may not coordinate
 *     payments, whose parental consent is not approved, or whose age is unknown (20261111120000). PayPal checkout asks
 *     the same before an order exists (paypal_payment_precondition). Applies to every viewer: the database refuses
 *     every new claim from such an account.
 *   - locked, cancelled game: enforce_game_join_gate refuses a place in a cancelled game to every writer, and
 *     paypal_payment_precondition refuses every player (GAME_CANCELLED). Applies to every viewer; the status timeline
 *     stays, so an existing claim can still be withdrawn or disputed.
 *   - locked, completed game: the same rules (GAME_COMPLETED). A viewer who already holds a place keeps their page.
 *   - participation: enforce_child_game_participation refuses the roster place whoever writes it (consent, a
 *     guardian's "Can join games" switch). The claim itself is accepted, so a player could pay for a place that can
 *     never be given. A viewer who already holds a place keeps their page as it is.
 *   - guardian: a player with an active guardian link pays for a game only on a request their guardian approved
 *     (enforce_guardian_before_payment on the claim; game_payment_guardian_ready for PayPal, 20261111100000). A
 *     host-approved request can still be waiting on the guardian, and host approval alone makes the host's handles
 *     readable. Applies to every viewer, as the trigger does.
 *   - locked, in progress / closed by the host / past the signup cutoff: enforce_game_join_gate and the PayPal
 *     precondition let a player the host approved through, so (as on the game page, lockedForNewJoin) a viewer already
 *     in the flow (on the roster, a payment in, or approved by the host) keeps their way to pay.
 *   - age: the game's age range (min_age / max_age). The game page sends a viewer outside it, or one with no birthday
 *     on file, to request the host's approval (ageGateState in src/lib/game-age.ts, from useMyAge); the server's age
 *     rule (enforce_game_age_requirement; AGE_REQUIREMENT_NOT_MET in payment_claim_block, which both PayPal checkout
 *     and a manual claim ask) lets a player the host approved, or one on the roster, through. Owner decision
 *     2026-11-18 (#430 question 4): the pay page applies it, with the game page's source and rule. A viewer already in
 *     the flow (on the roster, a payment in, or approved) and the host are exempt.
 *   - full: the roster holds as many players as the game takes (hosted_games.joined, kept equal to the game's
 *     participant rows, >= max_players). payment_claim_block refuses a manual claim and PayPal checkout from a player
 *     not on the roster (GAME_FULL, 20261119200000), whatever the host approved, so only a viewer on the roster (and
 *     the host) is exempt. Owner decision 2026-11-20 ("Continue session as you recommend"): it replaces the pay page's
 *     soft "This game just filled up" warning, which showed the host's handles under it.
 *   - removed: the host removed the viewer from this game (public.game_removals, 20261202100000). payment_claim_block
 *     refuses a manual claim and PayPal checkout from them (REMOVED_BY_HOST) until a request of theirs is approved (an
 *     accepted invitation or the host's approval of their ask), which deletes the record. Owner decision 2026-11-24
 *     ("Removal sticks on open games"). A viewer on the roster, an approved one and the host are exempt. The block only
 *     replaces the new-payment options: a claim already sent keeps its status and its withdraw (PaymentStatusTimeline).
 *
 * payRiskAckView (below) decides "Before you join" on the pay page (docs/paid-path-gates.md section 7, Option B).
 */
import type { FeatureDecision } from "@/lib/child-policy";
import type { GamePaymentTerms } from "@/lib/payments";
import type { JoinState } from "@/lib/live-status";
import {
  ageGateMessage,
  ageGateState,
  hasAgeRequirement,
  type AgeGateState,
  type AgeRequirement,
} from "@/lib/game-age";
import { planRiskAckTap, type RiskAckRead } from "@/lib/risk-ack-tap";
import { needsRiskAcknowledgment } from "@/lib/safety";
import {
  PAYMENTS_AGE_REQUIRED_MESSAGE,
  PAYMENTS_BLOCKED_MESSAGE,
  PAYMENTS_GUARDIAN_APPROVAL_MESSAGE,
} from "@/lib/payments-policy";

/**
 * 'manual_guardian' is never decided by payEntryBlock: payManualMethodsStep gives it, for the manual methods only,
 * when PayPal is not there to take the payment instead.
 */
export type PayEntryBlockKind =
  | "payments"
  | "participation"
  | "guardian"
  | "locked"
  | "age"
  | "full"
  | "removed"
  | "manual_guardian";

export type PayEntryBlock = {
  kind: PayEntryBlockKind;
  message: string;
  /** For kind 'locked': the gate's state, so the page can tell a lock the host's approval lifts from one it does not. */
  joinState?: JoinState;
};

export const PARTICIPATION_BLOCKED_FALLBACK =
  "A parent or guardian must approve this account first.";

/** Lock states in which the server still lets a player the host approved (or one already in the flow) through. */
const IN_FLOW_EXEMPT: ReadonlySet<JoinState> = new Set<JoinState>([
  "in_progress",
  "closed_by_host",
  "closed_cutoff",
]);

/** Over for the database: its end has passed (old_end: the one an all-day game had while it was a timed one). */
const isOver = (joinState: JoinState) => joinState === "completed" || joinState === "old_end";

export type PayEntryInput = {
  /** The viewer is on the game's roster (their own game_participants row). */
  holdsPlace: boolean;
  /** A payment of theirs is in: pending, verified or disputed (hasPaymentIn). */
  paymentIn: boolean;
  /** The host approved their request to join. */
  approved: boolean;
  /** The game's join gate without the roster count (useJoinGate(game)). */
  gate: { locked: boolean; reason: string; joinState: JoinState };
  /** canChildFeature("game_participation"). */
  participation: Pick<FeatureDecision, "allowed" | "reason">;
  /** canChildFeature("game_payments"). */
  payments: Pick<FeatureDecision, "allowed" | "reason" | "level">;
  /** The viewer has no date of birth on file (age cohort 'unknown'). */
  ageUnknown?: boolean;
  /** public.game_payment_guardian_ready(game) for the viewer. */
  guardianReady: boolean;
  /** The viewer hosts this game (the game page never applies the age range to the host). */
  isHost?: boolean;
  /**
   * The game's age range and where the viewer stands against it (ageGateState from the viewer's age, useMyAge, as the
   * game page decides it). Omitted, or state 'none', when the game has no range.
   */
  age?: { state: AgeGateState; req: AgeRequirement };
  /**
   * The game's roster is full (payEntryView: rosterIsFull from the participant count and max_players). Omitted when the
   * count says there is room.
   */
  rosterFull?: boolean;
  /** The host removed the viewer from this game and has not let them back (getMyGameRemoval). */
  removed?: boolean;
};

/** What a removed viewer reads in place of the payment options. */
export const REMOVED_PAY_MESSAGE =
  "The host removed you from this game. Ask the host to let you back in from the game page; you can pay once they do.";
/**
 * The same for a removed viewer whose payment is already in (pending, verified or disputed): they need not pay again,
 * and if the host lets them back a verified payment seats them.
 */
export const REMOVED_PAID_PAY_MESSAGE =
  "The host removed you from this game. Your payment is still recorded, so don't send another one: ask the host to let you back in from the game page, or ask them for your money back.";

/** The game page's own words for a full roster (its viewerGate 'roster_full' reason). */
export const ROSTER_FULL_MESSAGE = "The roster is full — no spots left.";

/**
 * payment_claim_block's GAME_FULL count: the game's participant rows against GREATEST(max_players, 1). The pay page's
 * count is hosted_games.joined, which game_participants_sync_count keeps equal to those rows.
 */
export function rosterIsFull(input: { count: number; maxPlayers: number }): boolean {
  return input.count >= Math.max(Number(input.maxPlayers) || 0, 1);
}

/**
 * A full roster, for a viewer not on it. payment_claim_block asks it last, after the age range, and lets only a player
 * on the roster through: a host's approval does not make room. Asked here before the age range, so a viewer outside
 * the range on a full game is told the game is full (the host's approval would not help) rather than to wait for it.
 */
function fullBlock(input: PayEntryInput): PayEntryBlock | null {
  if (!input.rosterFull || input.holdsPlace || input.isHost) return null;
  return { kind: "full", message: ROSTER_FULL_MESSAGE };
}

export const AGE_BLOCKED_FALLBACK =
  "This game has an age requirement. Ask the host to approve your request first.";

/**
 * The game's age range, for a viewer not yet in the flow. The game page turns an age outside the range, or no birthday
 * on file, into a request the host decides (requiresApproval); the server lets an approved or rostered player through.
 */
function ageBlock(input: PayEntryInput): PayEntryBlock | null {
  const age = input.age;
  if (!age || input.isHost) return null;
  if (age.state !== "needs_approval" && age.state !== "unknown_age") return null;
  if (input.holdsPlace || input.paymentIn || input.approved) return null;
  return { kind: "age", message: ageGateMessage(age.state, age.req) ?? AGE_BLOCKED_FALLBACK };
}

function lockBlock(input: PayEntryInput): PayEntryBlock | null {
  const { gate } = input;
  if (!gate.locked) return null;
  const block: PayEntryBlock = { kind: "locked", message: gate.reason, joinState: gate.joinState };
  if (gate.joinState === "cancelled") return block;
  if (isOver(gate.joinState)) return input.holdsPlace ? null : block;
  if (IN_FLOW_EXEMPT.has(gate.joinState)) {
    return input.holdsPlace || input.paymentIn || input.approved ? null : block;
  }
  // roster_full is never asked for here (no roster count), and 'open' is not locked. Anything else: no new payment.
  return input.holdsPlace ? null : block;
}

export function payEntryBlock(input: PayEntryInput): PayEntryBlock | null {
  if (!input.payments.allowed) {
    const ageGroupRule = input.payments.level === "blocked" || input.payments.level === "never";
    return {
      kind: "payments",
      message: input.ageUnknown
        ? PAYMENTS_AGE_REQUIRED_MESSAGE
        : !ageGroupRule && input.payments.reason
          ? input.payments.reason
          : PAYMENTS_BLOCKED_MESSAGE,
    };
  }
  // A game that can take no new player at all is said first: asking a parent would not help.
  if (input.gate.joinState === "cancelled" || isOver(input.gate.joinState)) {
    const block = lockBlock(input);
    if (block) return block;
  }
  // Nor would it help a player the host removed: only the host lets them back.
  if (input.removed && !input.holdsPlace && !input.approved && !input.isHost) {
    return {
      kind: "removed",
      message: input.paymentIn ? REMOVED_PAID_PAY_MESSAGE : REMOVED_PAY_MESSAGE,
    };
  }
  if (!input.participation.allowed && !input.holdsPlace) {
    return {
      kind: "participation",
      message: input.participation.reason || PARTICIPATION_BLOCKED_FALLBACK,
    };
  }
  if (!input.guardianReady) {
    return { kind: "guardian", message: PAYMENTS_GUARDIAN_APPROVAL_MESSAGE };
  }
  return lockBlock(input) ?? fullBlock(input) ?? ageBlock(input);
}

/**
 * A loaded check, still loading, or failed with nothing loaded. A check that loaded once and then failed to refresh
 * keeps its last answer (react-query keeps the data), so only a first load can be 'loading' or 'error'.
 */
export type CheckState<T> =
  { state: "loading" } | { state: "error" } | { state: "ready"; value: T };

/** Map a react-query result to a CheckState: data wins, then an error, else still loading. */
export function checkStateOf<T>(query: {
  data: T | undefined | null;
  isError: boolean;
}): CheckState<T> {
  if (query.data !== undefined && query.data !== null) return { state: "ready", value: query.data };
  if (query.isError) return { state: "error" };
  return { state: "loading" };
}

/**
 * How long the pay page waits for the roster count before a count still unknown is the "We couldn't check…" card with
 * Retry: the bound of the page's other entry reads (the viewer's request and payments, the host's payment settings and
 * methods, the PayPal config and the guardian checks, 6 s each), which like the count's own read of the game's row by
 * id (usePayRosterCount) are small reads keyed by the game or the viewer. The wait counts from when the page needs the
 * count.
 */
export const ROSTER_COUNT_DEADLINE_MS = 6000;

/**
 * The roster count payEntryView's full-roster block rests on (its `roster`, with max_players), from the hosted-games
 * store's live count (hosted_games.joined): 'ready' once the store holds it, from its full read or a read of the game
 * by id, also after the wait ran out (a late count is used); 'error' once the wait ran out with no count, or once
 * nothing still out can bring it (the store's first read failed, or it loaded without the count, and the wait's read
 * by id settled without it); else 'loading'. An unknown count is never a number, so never "not full".
 */
export function rosterCountState(input: {
  /** useLiveParticipantCount(game id): undefined until the store holds a count from the database. */
  liveCount: number | undefined;
  /** useHostedGamesStatus(): where the store's first read stands. */
  store: "loading" | "ready" | "error";
  /**
   * The wait's read of the game's row by id (usePayRosterCount): 'none' while the page does not wait for the count,
   * 'out' until it settles, 'settled' when it settled without bringing the count.
   */
  read: "none" | "out" | "settled";
  /** The pay page has waited ROSTER_COUNT_DEADLINE_MS for the count (useWaitDeadline). */
  waitExpired: boolean;
}): CheckState<number> {
  if (input.liveCount !== undefined) return { state: "ready", value: input.liveCount };
  if (input.waitExpired) return { state: "error" };
  if (input.read === "out") return { state: "loading" };
  if (input.store === "error") return { state: "error" };
  if (input.store === "ready" && input.read === "settled") return { state: "error" };
  return { state: "loading" };
}

export type PayEntryView =
  /**
   * A minor-safety check, or the viewer's own flow state a block hangs on, has not answered yet: show the loading
   * card, never the handles (and never a block the answer could lift).
   */
  | { kind: "checking" }
  /** One of those failed before answering: show a retry, never the handles. */
  | { kind: "check_failed" }
  /**
   * The block card takes the place of every payment option, the proof form included, even for a viewer who was
   * already shown how to pay: the database refuses their manual claim for every block this decides (see
   * payEntryView), so a proof form could only fail.
   */
  | {
      kind: "blocked";
      block: PayEntryBlock;
      /** The viewer was already shown how to pay; the card tells them to ask the host for a refund. */
      paymentStarted: boolean;
    }
  | { kind: "clear" };

/**
 * Whether a block was decided by the viewer's own flow state (their place, a payment in, the host's approval): a lock
 * other than a cancelled game, which every viewer gets, the participation block, which a place lifts, or the age range,
 * which any of the three lifts, or a full roster, which a place lifts. Those inputs
 * only ever lift a block, so a block that is none of these stands whatever they turn out to be.
 */
function dependsOnFlow(block: PayEntryBlock): boolean {
  if (
    block.kind === "participation" ||
    block.kind === "age" ||
    block.kind === "full" ||
    block.kind === "removed"
  )
    return true;
  return block.kind === "locked" && block.joinState !== "cancelled";
}

/**
 * What the pay page shows in place of its payment options. Fails closed: while the child-status policy or the guardian
 * check has not answered, nothing that lets money move is shown.
 *
 * A block never shows a proof form, not even to a viewer who already picked a method or opened the payment app: the
 * database refuses their own manual claim for each kind. 'payments' by enforce_game_payment_cohort, 'guardian' by
 * enforce_guardian_before_payment, and (20261119200000, zz_payment_claim_preconditions) 'participation' as
 * GAME_PARTICIPATION_BLOCKED and a 'locked' game as GAME_CANCELLED, GAME_COMPLETED (ended, or over by the clock) or
 * GAME_JOINS_CLOSED (closed by the host or past the cutoff, for a player the host has not approved). A game in
 * progress with no cutoff and joining left open is the one lock the trigger lets a claim through for; it is blocked
 * here as on the game page, and the card's advice (ask the host for a refund) holds there too. The card tells a
 * viewer who was already shown how to pay to ask the host for a refund, rather than promising a proof the host would
 * never see.
 */
export function payEntryView(input: {
  holdsPlace: boolean;
  paymentIn: boolean;
  approved: boolean;
  /**
   * Whether holdsPlace, paymentIn and approved are known: the viewer's request and payments for this game have been
   * read, and the roster store has loaded their places. 'loading' while any is still out, 'error' when a read failed
   * with nothing loaded. Until 'ready' the three count as false, and a block they could lift shows as 'checking' (or
   * 'check_failed'), never as "You can't pay for this game" to a player who may well be approved or on the roster.
   */
  flow: "loading" | "error" | "ready";
  gate: PayEntryInput["gate"];
  /** useMyChildStatus(): the two policy decisions and whether the age is unknown, once the status has loaded. */
  child: CheckState<{
    participation: PayEntryInput["participation"];
    payments: PayEntryInput["payments"];
    ageUnknown: boolean;
  }>;
  /**
   * game_payment_guardian_ready(game) for the viewer. A check that did not answer within its deadline
   * (GUARDIAN_CHECK_DEADLINE_MS, src/hooks/use-game-payment-guardian-ready.ts) comes in as 'error'.
   */
  guardian: CheckState<boolean>;
  /**
   * The viewer was already shown how to pay: a method was picked while nothing blocked, or the pay-opened marker
   * (markExternalPaymentOpened) exists for this game.
   */
  paymentStarted: boolean;
  /** The viewer hosts this game. */
  isHost?: boolean;
  /** The game's age range (game.minAge / game.maxAge); null or empty for none. */
  ageReq?: AgeRequirement | null;
  /**
   * The viewer's age (useMyAge, the game page's source): null when no birthday is on file. Only asked when the game
   * has an age range; until it answers the range counts as not met (fail closed), so a viewer it could block sees
   * 'checking' (or 'check_failed'), never the handles.
   */
  viewerAge?: CheckState<number | null>;
  /**
   * The game's participant count and max_players (the pay page's live count, hosted_games.joined; rosterCountState).
   * Until it answers the roster counts as full (fail closed), so a viewer not on it sees 'checking', or 'check_failed'
   * once the read failed or ran past ROSTER_COUNT_DEADLINE_MS, never the handles; a viewer on the roster and the host
   * never wait for it.
   */
  roster: CheckState<{ count: number; maxPlayers: number }>;
  /** The host removed the viewer from this game (getMyGameRemoval; a failed read counts as not removed). */
  removed?: boolean;
}): PayEntryView {
  const { child, guardian, roster } = input;
  if (child.state === "error" || guardian.state === "error") return { kind: "check_failed" };
  if (child.state === "loading" || guardian.state === "loading") return { kind: "checking" };
  const ageReq = input.ageReq ?? null;
  const ageApplies = !input.isHost && hasAgeRequirement(ageReq);
  const viewerAge: CheckState<number | null> = input.viewerAge ?? { state: "loading" };
  // An age not known yet counts as outside the range: the block that answer gives is the worst the real age can give.
  const ageKnown = !ageApplies || viewerAge.state === "ready";
  const age = ageApplies
    ? {
        state:
          viewerAge.state === "ready"
            ? ageGateState({ req: ageReq, viewerAge: viewerAge.value })
            : ("unknown_age" as const),
        req: ageReq!,
      }
    : undefined;
  // Until the flow state is known it counts as nothing (fail closed): those inputs only lift blocks, so a viewer with
  // no block now has none whatever they turn out to be, and an account-level block shows at once.
  const flowKnown = input.flow === "ready";
  const block = payEntryBlock({
    holdsPlace: flowKnown && input.holdsPlace,
    paymentIn: flowKnown && input.paymentIn,
    approved: flowKnown && input.approved,
    gate: input.gate,
    participation: child.value.participation,
    payments: child.value.payments,
    ageUnknown: child.value.ageUnknown,
    guardianReady: guardian.value,
    isHost: input.isHost,
    age,
    // A count not known yet counts as full: the worst the real count can give.
    rosterFull: roster.state === "ready" ? rosterIsFull(roster.value) : true,
    removed: input.removed,
  });
  if (!block) return { kind: "clear" };
  if (block.kind === "full" && roster.state !== "ready") {
    return roster.state === "error" || input.flow === "error"
      ? { kind: "check_failed" }
      : { kind: "checking" };
  }
  if (block.kind === "age" && !ageKnown) {
    return viewerAge.state === "error" || input.flow === "error"
      ? { kind: "check_failed" }
      : { kind: "checking" };
  }
  if (!flowKnown && dependsOnFlow(block)) {
    return input.flow === "error" ? { kind: "check_failed" } : { kind: "checking" };
  }
  return { kind: "blocked", block, paymentStarted: input.paymentStarted };
}

/**
 * Whether the block card comes before the "Waiting on host approval" card. It does, except for a lock the host's
 * approval lifts (in progress, closed by the host, past the cutoff), the game's age range, or a removal by the host
 * (the removed player's ask to come back), while the viewer's request is still pending: there
 * "Payment unlocks after the host approves you" is true. A 13-15 or consent-locked account, a cancelled or ended game,
 * a guardian's switch or a missing guardian approval is never lifted by the host, so it is said first.
 */
export function blockOutranksApproval(block: PayEntryBlock, requestPending: boolean): boolean {
  if (!requestPending) return true;
  // The host's approval lifts the age range, and a removal (the removed player's ask to come back).
  if (block.kind === "age" || block.kind === "removed") return false;
  if (block.kind !== "locked") return true;
  return !(block.joinState && IN_FLOW_EXEMPT.has(block.joinState));
}

/**
 * A game no new payment can be for, whoever the viewer is: a cancelled game, or an ended one for anyone without a
 * place (enforce_game_join_gate, paypal_payment_precondition's GAME_CANCELLED / GAME_COMPLETED). payEntryBlock blocks
 * these whatever the viewer's request or payments say; the game page uses it so its Pay Host link agrees.
 */
export function gameTakesNoPayment(joinState: JoinState, holdsPlace: boolean): boolean {
  return joinState === "cancelled" || (isOver(joinState) && !holdsPlace);
}

/**
 * Whether the pay page offers PayPal checkout. paypal_payment_precondition refuses an ended game to every player,
 * rostered or not (GAME_COMPLETED), and a cancelled one (GAME_CANCELLED), so a PayPal button there could only fail at
 * order creation. A rostered player who still owes for an ended game keeps the host's manual methods.
 */
export function payPalOffered(joinState: JoinState): boolean {
  return !isOver(joinState) && joinState !== "cancelled";
}

/**
 * Copy for a viewer whose manual payment the database would refuse on the guardian rule although PayPal would take it
 * (payManualMethodsStep). game_payment_guardian_ready exempts a viewer known to be 18 or over, the manual-claim trigger
 * does not, so this viewer is an adult whose guardian link from before 18 was never ended. Adult wording: no "ask your
 * parent". The guardian approves a game on the request the game page sends ("ask" there). The guardian can end an
 * ordinary link from their Parent Center ("End family link", revoke_guardian_link), but not a managed account's:
 * revoke_guardian_link refuses the managing guardian with MANAGED_CHILD_DELETE_INSTEAD (20261110120000), so a managed
 * account is not told the link can be ended. The player has no way to end it themselves.
 */
export const MANUAL_GUARDIAN_HOLD_MESSAGE =
  "A guardian link from before you turned 18 is still active on this account, so Venmo, Cash App and other manual payments for this game need your guardian's approval first.";
export const MANUAL_GUARDIAN_HOLD_END_LINK =
  "Your guardian can also end the family link from their Parent Center.";

/** What the viewer can do next: PayPal when it is offered, the guardian's approval, and ending the link if possible. */
export function manualGuardianHoldNext(input: {
  paypal: boolean;
  managedAccount: boolean;
}): string {
  const ask = input.paypal
    ? "You can pay with PayPal now. Or go back to the game to ask your guardian to approve it."
    : "Go back to the game to ask your guardian to approve it.";
  return input.managedAccount ? ask : `${ask} ${MANUAL_GUARDIAN_HOLD_END_LINK}`;
}

/**
 * What the pay page does with the host's manual methods (Venmo, Cash App, other) and the proof form, once nothing
 * else stands in front of the payment options (payEntryView 'clear', no approval card, no "Before you join", the
 * host's settings loaded). Owner decision 2026-11-18 (docs/paid-path-gates.md section 6 (d)): the guardian rule on a
 * manual claim is not loosened, so the page does not offer a manual method the database will refuse. PayPal does not
 * depend on this check (its server precondition asks game_payment_guardian_ready), so `paypal` says whether PayPal
 * checkout is drawn next to whatever stands in place of the manual list.
 *   - 'offer_all': as before (every manual method; PayPal when offered and no method is picked).
 *   - 'checking' / 'check_failed': the manual-claim check (game_manual_claim_guardian_ready) has not answered, or
 *     failed with nothing loaded or did not answer within its deadline (GUARDIAN_CHECK_DEADLINE_MS); or it said no and
 *     PayPal checkout has not settled yet. Fail closed on the manual
 *     methods only: no handles, no proof form, a Retry on failure in place of the manual list. PayPal stays where it
 *     was offered before this check existed (offered, and no manual method picked).
 *   - 'paypal_only': it said no and PayPal is offered (paypal_payment_precondition asks game_payment_guardian_ready,
 *     which lets this viewer pay): PayPal and the notice, no manual method, no proof form.
 *   - 'blocked': it said no and PayPal is not offered: the block card ('manual_guardian'), with the refund line for a
 *     viewer who was already shown how to pay.
 * A host with no manual method has nothing to hold back: 'offer_all', and the page's own empty state applies.
 */
export type ManualMethodsStep =
  | { kind: "offer_all" }
  | { kind: "checking"; paypal: boolean }
  | { kind: "check_failed"; paypal: boolean }
  | { kind: "paypal_only"; message: string; next: string; paymentStarted: boolean }
  | { kind: "blocked"; block: PayEntryBlock; paymentStarted: boolean };

export function payManualMethodsStep(input: {
  /** game_manual_claim_guardian_ready(game) for the viewer ('error' also when it ran past its deadline). */
  manualClaim: CheckState<boolean>;
  /** The host offers at least one manual method to this viewer. */
  hasManualMethods: boolean;
  /** PayPal checkout is drawn for this game (payPalOffered, a config, the settings row). */
  paypalOffered: boolean;
  /** The PayPal config lookup has finished (with or without a config). */
  paypalSettled: boolean;
  /** A manual method is picked (its proof step stands where PayPal and the list were): no PayPal next to it. */
  methodPicked: boolean;
  /** As payEntryView's: the viewer was already shown how to pay. */
  paymentStarted: boolean;
  /** A managed account (app_metadata.managed): its guardian cannot end the link, so the copy does not offer it. */
  managedAccount: boolean;
}): ManualMethodsStep {
  if (!input.hasManualMethods) return { kind: "offer_all" };
  const check = input.manualClaim;
  const paypalBeside = input.paypalOffered && !input.methodPicked;
  if (check.state === "error") return { kind: "check_failed", paypal: paypalBeside };
  if (check.state === "loading") return { kind: "checking", paypal: paypalBeside };
  if (check.value) return { kind: "offer_all" };
  if (input.paypalOffered) {
    return {
      kind: "paypal_only",
      message: MANUAL_GUARDIAN_HOLD_MESSAGE,
      next: manualGuardianHoldNext({ paypal: true, managedAccount: input.managedAccount }),
      paymentStarted: input.paymentStarted,
    };
  }
  if (!input.paypalSettled) return { kind: "checking", paypal: false };
  return {
    kind: "blocked",
    block: {
      kind: "manual_guardian",
      message: `${MANUAL_GUARDIAN_HOLD_MESSAGE} ${manualGuardianHoldNext({ paypal: false, managedAccount: input.managedAccount })}`,
    },
    paymentStarted: input.paymentStarted,
  };
}

/**
 * The game page's paid CTA: a link to /games/<id>/pay. It is a link only for a viewer the button path would also let
 * through. A locked game or a consent-blocked account falls through to the disabled button ("Signup closed", "In
 * progress", "Game ended", "Parent approval needed"); lockedForNewJoin already exempts a viewer on the roster, with a
 * request or payment pending, confirmed or approved, so they keep their link, except on a game that takes no payment
 * at all (gameTakesNoPayment), where the pay page would only show its block card. A pending payment's "View status"
 * link stays there: the pay page shows that payment's timeline, and the button would open the same page anyway.
 */
export function payHostLinkShown(input: {
  /** The game's join state (useJoinGate(game).joinState). */
  joinState: JoinState;
  /** The viewer is on the roster. */
  holdsPlace: boolean;
  /**
   * A payment of theirs waits on the host: the link reads "Payment pending · View status" and opens the status
   * timeline (withdraw, dispute), not a way to pay, so it stays even on a game that takes no payment.
   */
  paymentPending: boolean;
  isPaid: boolean;
  paymentCleared: boolean;
  approvalCleared: boolean;
  canEnterPaymentFlow: boolean;
  parentAsk: boolean;
  lockedForNewJoin: boolean;
  consentBlocksNewJoin: boolean;
}): boolean {
  return (
    (input.paymentPending || !gameTakesNoPayment(input.joinState, input.holdsPlace)) &&
    input.isPaid &&
    !input.paymentCleared &&
    input.approvalCleared &&
    input.canEnterPaymentFlow &&
    !input.parentAsk &&
    !input.lockedForNewJoin &&
    !input.consentBlocksNewJoin
  );
}

/**
 * The game page's join button for a viewer who still owes the fee on a game that takes no payment (a cancelled game,
 * or an ended one without a place, gameTakesNoPayment). lockedForNewJoin exempts a viewer on the roster, so a player
 * the host added to a cancelled paid game without a verified payment fell through to "Pay Host · $X", whose tap opens
 * a pay page that only says they cannot pay. With this the button is the disabled "Cancelled" / "Game ended" one. A
 * pending request or payment keeps its own button (cancel, withdraw), and a confirmed player keeps "Tap to leave".
 */
export function unpaidOnGameTakingNoPayment(input: {
  joinState: JoinState;
  holdsPlace: boolean;
  isPaid: boolean;
  /** The fee is settled (a verified payment), or the game is free. */
  paymentCleared: boolean;
  /** A request or payment of theirs waits on the host. */
  pending: boolean;
}): boolean {
  return (
    input.isPaid &&
    !input.paymentCleared &&
    !input.pending &&
    gameTakesNoPayment(input.joinState, input.holdsPlace)
  );
}

/**
 * "Before you join" on the pay page (docs/paid-path-gates.md section 7, Option B, owner decision 2026-11-18). The
 * game page asks it in handleJoin, which a paid game's "Pay Host" link and a direct visit to /pay never run, so the pay
 * page asks it before any payment option is drawn:
 *   - 'none': the host, a viewer already in the flow (on the roster, a payment in, or approved: the in-flow notion of
 *     payEntryBlock), or one whose acknowledgment of the current version is on file. The payment options show.
 *   - 'checking': the acknowledgment read has not answered yet, or the viewer's flow state (which could exempt them)
 *     is still loading. The loading card shows, never the payment options (fail closed).
 *   - 'ask': the dialog. Also when the read failed with no answer (fail closed, as src/lib/risk-ack-tap.ts does: the
 *     write is idempotent), and when the flow state failed to load (the viewer then counts as not in the flow).
 * The rule is needsRiskAcknowledgment's (src/lib/safety.ts), the same the join tap uses.
 */
export type PayRiskAckView = "none" | "checking" | "ask";

export function payRiskAckView(input: {
  isHost: boolean;
  holdsPlace: boolean;
  paymentIn: boolean;
  approved: boolean;
  /** As payEntryView's flow: whether holdsPlace, paymentIn and approved are known. */
  flow: "loading" | "error" | "ready";
  /** The participant_risk acknowledgment read (riskAckReadFrom(useSafetyAck(...))). */
  read: RiskAckRead;
}): PayRiskAckView {
  const inFlow = input.flow === "ready" && (input.holdsPlace || input.paymentIn || input.approved);
  const plan = planRiskAckTap(input.read, (acknowledgedVersion) =>
    needsRiskAcknowledgment({
      signedIn: true,
      isHost: input.isHost,
      alreadyJoined: inFlow,
      acknowledgedVersion,
    }),
  );
  if (plan.kind === "wait") return "checking";
  if (!plan.needsRiskAck) return "none";
  // Not on file: a viewer whose place, payment or approval has not been read yet may be exempt.
  return input.flow === "loading" ? "checking" : "ask";
}

/**
 * What the pay page draws for "Before you join" (payRiskAckView) once its other cards have had their say:
 *   - 'none': nothing; either no acknowledgment is owed, or a block card, a pending check or the approval card stands
 *     in front of the payment options (`outranked`), so asking would be for options the viewer could not use.
 *   - 'held': an acknowledgment is owed (or still being read), but the host's payment settings are not known yet
 *     (`settings` 'loading') or could not be read ('error'). Those settings decide whether the approval card outranks
 *     the dialog (requires_approval), so the dialog must not open before them: it would open, then close by itself
 *     when "Waiting on host approval" arrives, or ask in front of "Couldn't reach the payment service". The page shows
 *     its settings card (loading, or Retry) in its place. The payment options stay hidden: they wait on
 *     payRiskAckView's own answer as well.
 *   - 'checking' / 'ask': payRiskAckView's, once the settings are known.
 */
export type PayRiskAckStep = "none" | "held" | "checking" | "ask";

export function payRiskAckStep(input: {
  riskAck: PayRiskAckView;
  /** A block card, a pending check or the approval card is on screen in place of the payment options. */
  outranked: boolean;
  /** The host's payment settings and methods (getGamePaymentSettings, listPaymentMethodsForHost). */
  settings: "loading" | "error" | "ready";
}): PayRiskAckStep {
  if (input.outranked || input.riskAck === "none") return "none";
  if (input.settings !== "ready") return "held";
  return input.riskAck;
}

/**
 * Whether the pay page shows "Waiting on host approval" in place of the payment options. As on the game page
 * (requiresApproval = the host's setting, or the viewer outside the game's age range), a viewer whose only block is
 * the age range and whose request is pending waits on the host: their approval lifts the age rule
 * (enforce_game_age_requirement and AGE_REQUIREMENT_NOT_MET skip approved players), so "Payment unlocks after the
 * host approves you" is true, and "You can't pay for this game" would not be. With no request, or a declined one, the
 * age block card stays. The same for a player the host removed who asked to come back: the host's approval deletes
 * the removal (20261202100000).
 */
export function payAwaitsApproval(input: {
  /** The host's payment settings require approval (game_payment_settings.requires_approval). */
  hostRequiresApproval: boolean;
  approved: boolean;
  requestPending: boolean;
  /** The block card payEntryView would draw in place of the payment options, if any. */
  replaceBlock: PayEntryBlock | null;
}): boolean {
  if (input.approved) return false;
  if (input.hostRequiresApproval) return true;
  return (
    input.requestPending &&
    (input.replaceBlock?.kind === "age" || input.replaceBlock?.kind === "removed")
  );
}

/**
 * Who the pay page pays and whether the host screens players, for any viewer (docs/paid-path-gates.md section 6 (c),
 * owner decision 2026-11-20). The host's settings row (game_payment_settings) is readable only by the payee, an
 * approved requester, a payer or a participant (private_sec.can_read_game_payment_settings), so a fresh player on a
 * paid open game read it as absent and was told "Host hasn't set up payment yet" although the server lets them pay.
 * RLS is unchanged. For a viewer who cannot read the row the page asks the public sources instead:
 *   - requires_approval from get_game_join_policy (the payee's row, for anyone who can see the game; what the game page
 *     uses, useGameJoinPolicy);
 *   - the payee is the game's host (hosted_games.host_id, which is private_sec.game_payee); the methods then come from
 *     get_game_host_payment_methods(payee, game), which keeps its own guards (payee only, a caller who may coordinate
 *     payments, an adult payee, a game the caller can see, the accepted methods of the payee's row).
 * The policy answers with no row when the payee has no settings row at all: nothing is offered (null), as before, and
 * PayPal's precondition would refuse a player with no approval there (HOST_APPROVAL_REQUIRED).
 */
export type PaySetup = {
  /** The game's payee, whose methods the page lists and whom a claim names. */
  hostId: string;
  /** The host reviews every player before payment. */
  requiresApproval: boolean;
  /** 'settings' when the viewer reads the host's row; 'public' when it came from the join policy. */
  source: "settings" | "public";
};

export function paySetupFrom(input: {
  /** The settings row, when this viewer may read it (getGamePaymentSettings). */
  settings: { host_id: string; requires_approval: boolean } | null;
  /** get_game_join_policy(game); null when the payee has no settings row (or the game is not visible). */
  policy: { requires_approval: boolean } | null;
  /** The game's host (hosted_games.host_id), the payee. */
  gameHostId: string | null | undefined;
}): PaySetup | null {
  if (input.settings) {
    return {
      hostId: input.settings.host_id,
      requiresApproval: !!input.settings.requires_approval,
      source: "settings",
    };
  }
  if (!input.policy || !input.gameHostId) return null;
  return {
    hostId: input.gameHostId,
    requiresApproval: !!input.policy.requires_approval,
    source: "public",
  };
}

/**
 * Whether the page holds back the host's methods (get_game_host_payment_methods) for now: a viewer who cannot read the
 * settings row, on a game whose host reviews every player, until the host has approved them (docs/paid-path-gates.md
 * section 6 (c)). The approval card stands in front of the methods for that viewer anyway, so they are not asked for
 * at all; once approved, the viewer may read the row (an approved requester) and the page reads it and the methods
 * again. The RPC keeps its own guards whatever the page asks: this only keeps the handles out of the browser of a
 * viewer the host has not let through yet.
 */
export function payMethodsHeldForApproval(input: {
  setup: PaySetup | null;
  /** The viewer's request for this game is approved. */
  approved: boolean;
}): boolean {
  const { setup } = input;
  return !!setup && setup.source === "public" && setup.requiresApproval && !input.approved;
}

/**
 * The flow state payEntryView decides on, while the page re-reads the viewer's places (games-store reloadRoster) after
 * the server may have put them on the roster: a PayPal capture just took their payment. Until that read is in, their
 * place counts as not known ('loading'), so a block a place lifts (the full roster their own payment may have filled)
 * shows as "Loading payment options…", never as "You can't pay for this game" under the payment that just went
 * through. A failed read is still the Retry.
 */
export function payEntryFlow(input: {
  flow: "loading" | "error" | "ready";
  rosterReloading: boolean;
}): "loading" | "error" | "ready" {
  if (input.flow === "error") return "error";
  return input.rosterReloading ? "loading" : input.flow;
}

/**
 * The payment terms a viewer who has not been cleared to pay may read (docs/paid-path-gates.md section 6 (c), owner
 * instruction 2026-11-21): the entry fee PayPal will charge, the deadline, the accepted payment apps by name and whether
 * the host approves players first. They come from public.get_game_payment_terms, which answers only a signed-in caller who
 * may see the game and passes the rules the pay page applies (no block, suspension, age range, full roster, guardian
 * rule: private_sec.payment_claim_block), and which never carries a handle or the host's free text. The handles and
 * the host's general instructions keep their own entitlement (the settings row and get_game_host_payment_methods).
 *
 * This is the one place the app decides whether to show them. It only ever shows LESS than the server answered:
 *   - null when the viewer reads the settings row themselves (the payee, an approved requester, a payer or a participant:
 *     the row's own fee, deadline and methods are shown, unchanged), and for the host;
 *   - null while the page's own entry check has not answered or blocks the viewer (payEntryView 'checking',
 *     'check_failed' or 'blocked'), so a viewer the page refuses is told nothing about how to pay (the server refuses the
 *     same viewers for the rules it knows; the page also holds back a game in progress);
 *   - null when the read did not answer (no function yet, an error, a timeout: the caller passes null), so a failed read is
 *     never shown as terms and never as "no payment"; the page shows what it showed before.
 * The terms are for display only. They never decide who may pay: payEntryView, payAwaitsApproval and the server do.
 */
export type PayTermsView = {
  /** The entry fee, USD, > 0. */
  entryFee: number;
  /** ISO timestamp, or null when the host set no deadline. */
  deadline: string | null;
  /** The accepted payment apps by name; empty when the host lists none that is shown (PayPal checkout is not a listed method). */
  methodNames: string[];
  /** The host approves players before they pay. */
  approvalFirst: boolean;
};

export function payTermsView(input: {
  /** get_game_payment_terms for this viewer, or null when it told nothing or failed. */
  terms: GamePaymentTerms | null;
  /** The viewer reads the game's settings row (getGamePaymentSettings returned it). */
  settingsReadable: boolean;
  isHost: boolean;
  /**
   * The pay page's own entry answer (payEntryView().kind). Omitted on the game page, which has no entry check: it shows
   * the policy block to every viewer who is not the host.
   */
  entry?: PayEntryView["kind"];
}): PayTermsView | null {
  const { terms } = input;
  if (!terms || input.settingsReadable || input.isHost) return null;
  if (input.entry !== undefined && input.entry !== "clear") return null;
  if (!Number.isFinite(terms.entryFee) || terms.entryFee <= 0) return null;
  return {
    entryFee: terms.entryFee,
    deadline: terms.paymentDeadline,
    methodNames: terms.methods.map((m) => m.name),
    approvalFirst: terms.requiresApproval,
  };
}

/** The calm line under the amount: how the host takes payment, before the viewer is cleared to pay. */
export function payTermsMethodsLine(view: Pick<PayTermsView, "methodNames">): string | null {
  const names = view.methodNames;
  if (names.length === 0) return null;
  return `This host accepts ${names.length === 1 ? names[0] : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`}.`;
}

/** Said under the terms of a game whose host approves players before they pay (the handles come after approval). */
export const PAY_TERMS_APPROVAL_LINE = "The payment details appear once the host approves you.";
