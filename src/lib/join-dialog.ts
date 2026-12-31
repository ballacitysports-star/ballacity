import type { JoinRefusal, JoinTapStep } from "@/lib/join-preflight";

/**
 * Copy and rules for the two dialogs a player confirms in before a game: "Join this game?"
 * (src/components/game-detail/JoinGameDialog.tsx) and "Before you join"
 * (src/components/safety/RiskAcknowledgmentDialog.tsx).
 */

/** What a new join sends: a place at once, a request to the host, a request to a parent, or the player to the fee. */
export type JoinOutcome = "join" | "request" | "parent" | "pay";

/**
 * What this viewer's join sends, in the order the game page's join path asks (executeJoinAction): the parent, the host,
 * the fee. The page works it out on every render, so a host who turns approval on while a dialog is open changes the
 * dialog's words with what its button does.
 */
export function joinOutcome(input: {
  asksParent: boolean;
  asksHost: boolean;
  isPaid: boolean;
}): JoinOutcome {
  if (input.asksParent) return "parent";
  if (input.asksHost) return "request";
  return input.isPaid ? "pay" : "join";
}

export const JOIN_GAME_TITLE = "Join this game?";

/** The merged dialog's title. It opens only for "join"; the others are for a rule that changed while it was open. */
export const JOIN_DIALOG_TITLE: Record<JoinOutcome, string> = {
  join: JOIN_GAME_TITLE,
  request: "Request a spot?",
  parent: "Ask your parent?",
  pay: JOIN_GAME_TITLE,
};

/** The main button with the risk text above it. It says "join" only where the player gets the place at once. */
const AGREE_ACTION: Record<JoinOutcome, string> = {
  join: "Agree & join",
  request: "Agree & request spot",
  parent: "Agree & ask parent",
  pay: "Agree & continue",
};
/** The main button when the acknowledgment is already on file. */
const PLAIN_ACTION: Record<JoinOutcome, string> = {
  join: "Join game",
  request: "Request spot",
  parent: "Ask parent",
  pay: "Continue",
};

/** The confirm button's label: what the tap does, with "Agree" when the acknowledgment is due. */
export function joinActionLabel(outcome: JoinOutcome, needsAck: boolean): string {
  return needsAck ? AGREE_ACTION[outcome] : PLAIN_ACTION[outcome];
}

/** Said under the checkbox when the button is tapped without a tick. */
export const TICK_THE_BOX: Record<JoinOutcome, string> = {
  join: "Tick the box to join",
  request: "Tick the box to request a spot",
  parent: "Tick the box to ask your parent",
  pay: "Tick the box to continue",
};

/**
 * Whether a tap on the confirm button goes through: never while submitting, and,
 * when the risk acknowledgment is due, not until its checkbox is ticked.
 */
export function canConfirmJoin(input: {
  needsAck: boolean;
  checked: boolean;
  submitting: boolean;
}): boolean {
  if (input.submitting) return false;
  return !input.needsAck || input.checked;
}

/**
 * Whether a new join on this game is a free, instant one (executeJoinAction's
 * last branch): no parent to ask, no host approval pending, no fee. Only these
 * use the merged dialog; requests and paid joins keep "Before you join".
 */
export function isFreeInstantJoin(input: {
  asksParent: boolean;
  asksHost: boolean;
  isPaid: boolean;
}): boolean {
  return !input.asksParent && !input.asksHost && !input.isPaid;
}

export type JoinTapRoute =
  | { route: "refuse"; refusal: JoinRefusal }
  /** The merged "Join this game?" dialog, with the acknowledgment when it is due. */
  | { route: "join-dialog"; needsAck: boolean }
  /** The standalone "Before you join" dialog (request, parent ask, paid). */
  | { route: "risk-dialog" }
  /** Go ahead without a dialog (leave, cancel, or a join with nothing to ask). */
  | { route: "join" };

/**
 * Where a join tap goes once joinTapStep has decided it. Refusals stay first,
 * and a due acknowledgment is never skipped: it is either the merged dialog's
 * checkbox or the standalone dialog. `confirm` is the sticky CTA's free join,
 * which always asks "Join this game?" first.
 */
export function joinTapRoute(
  step: JoinTapStep,
  input: { freeInstantJoin: boolean; confirm: boolean },
): JoinTapRoute {
  if (step.step === "refuse") return { route: "refuse", refusal: step.refusal };
  if (step.step === "acknowledge") {
    return input.freeInstantJoin
      ? { route: "join-dialog", needsAck: true }
      : { route: "risk-dialog" };
  }
  if (input.confirm && input.freeInstantJoin) return { route: "join-dialog", needsAck: false };
  return { route: "join" };
}

export type AckThenJoinResult = { ok: true } | { ok: false; stage: "ack" | "join"; error: unknown };

/**
 * "Join this game?" confirmed with the acknowledgment due: record it for the
 * current version first, and run the join only once that write has succeeded.
 * A failed write stops here (stage "ack"): nothing is joined and the caller
 * keeps the dialog open. The server still refuses a join without it.
 */
export async function recordAckThenJoin(steps: {
  /** Records the participant_risk acknowledgment; must reject if the write failed. */
  recordAck: () => Promise<void>;
  join: () => Promise<void>;
}): Promise<AckThenJoinResult> {
  try {
    await steps.recordAck();
  } catch (error) {
    return { ok: false, stage: "ack", error };
  }
  try {
    await steps.join();
  } catch (error) {
    return { ok: false, stage: "join", error };
  }
  return { ok: true };
}
