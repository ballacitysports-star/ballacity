// Server-only: once a paid game's fee is verified, place the player on the
// roster so they don't depend on their own client running refreshStatus().
// Callers must have already verified the payment (host review or PayPal capture).
//
// When the place cannot be given (the game is cancelled, the host has not
// approved the request yet, or the roster refuses it: full, ended, closed...),
// the payment stays verified and the host and the player are both told in-app
// (notification type "payment_not_placed", in the Payment updates category),
// so a confirmed payment without a place is never silent.
//
// A host's block of the player is honoured as the join gate honours it (enforce_host_block, and the payment claim gate):
// the player is not placed by the server. A player who blocked the host is placed, as the gates let them request a spot
// and pay. The host's notice names the player, as the host's screens do (managed_profile_names, 20261125100000),
// except a suspended account ("A player", as visible_avatars has no entry for it). Naming only some of them would
// tell the host which payers blocked them.
//
// A read the decision needs that fails (the payee, the game, its settings, the approval) is not an answer: the player is
// not placed on it, neither side is sent a notice, and the failure is logged and reported ("check_failed"). The same
// for a refusal when the roster could not be read (the player may hold the place already), and for an insert the
// database gave no answer to.

/**
 * Why a verified payment did not give the player a place. "check_failed": not known, a read it needed (or the insert's
 * answer) failed.
 */
export type NotPlacedReason =
  | "game_missing"
  | "already_on_roster"
  | "cancelled"
  | "approval_required"
  | "refused"
  | "check_failed";

export type RosterOnPaymentResult =
  | { added: true }
  | {
      added: false;
      reason: NotPlacedReason;
      code?: string;
      /**
       * The "payment_not_placed" notices to the host and the player were written. Only set when the place could not
       * be given; false when writing them failed (the caller then has to tell both sides itself).
       */
      noticeSent?: boolean;
    };

/** True when the player holds the place after this call (newly added, or already there). */
export function holdsPlace(result: RosterOnPaymentResult): boolean {
  return result.added || result.reason === "already_on_roster";
}

/**
 * What a host's verify call reports about the place (ReviewPaymentResult.placed): true when the player holds it, false
 * only when they do not and both sides were sent the "payment_not_placed" notice, else null (the game is gone, a check
 * failed, or the notice could not be written), so the host is never told of a notice that did not go out.
 */
export function placedAfterVerify(result: RosterOnPaymentResult): boolean | null {
  if (holdsPlace(result)) return true;
  return !result.added && result.noticeSent === true ? false : null;
}

/** The join gate's code at the start of a refused insert ("GAME_FULL: the roster is full."), if any. */
function refusalCode(message: string): string | undefined {
  return /^\s*([A-Z][A-Z_]*):/.exec(message)?.[1];
}

/**
 * True when the database answered the insert with an error of its own (a SQLSTATE, or a PostgREST PGRST code), as
 * paypal.functions.ts reads it. A lost connection, a timeout or a gateway answers with no such code: the row may have
 * been written.
 */
function databaseAnswered(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && (/^[0-9A-Z]{5}$/.test(code) || code.startsWith("PGRST"));
}

/**
 * A read the placement needs failed, or the insert got no answer (`step` names which): the server log, with a stable
 * tag, and the app's own error reports (app_error_events, scrubbed of ids). Nobody is told anything on it. Never throws.
 */
async function checkFailed(step: string, failure: unknown): Promise<RosterOnPaymentResult> {
  console.error(`[roster] check before placing failed: ${step}`, failure);
  try {
    const { buildErrorReport, errorMessageOf } = await import("@/lib/error-report");
    const { saveErrorReport } = await import("@/lib/error-report.server");
    await saveErrorReport(
      buildErrorReport({
        source: "server",
        kind: "server_fn",
        error: new Error(`ROSTER_CHECK_FAILED: ${step}: ${errorMessageOf(failure)}`),
        route: "/_serverFn/roster-on-payment",
        signedIn: true,
      }),
    );
  } catch {
    // reporting never changes the answer
  }
  return { added: false, reason: "check_failed" };
}

/**
 * Why, in a few words both sides may read. Only the game's own state is named; a rule about the player (age range,
 * a guardian's setting, a block) is not spelled out to the host.
 */
export function notPlacedWhy(code: string | undefined): string {
  switch (code) {
    case "GAME_FULL":
      return "the roster is full";
    case "GAME_COMPLETED":
      return "the game has ended";
    case "GAME_JOINS_CLOSED":
    case "GAME_SIGNUP_CLOSED":
      return "joining is closed";
    case "GAME_CANCELLED":
      return "the game was cancelled";
    default:
      return "the game's joining rules don't allow it";
  }
}

/** The in-app notices for a verified payment that did not give a place. */
export function notPlacedNotices(input: {
  reason: "cancelled" | "approval_required" | "refused";
  code?: string;
  gameId: string;
  gameTitle: string | null;
  hostId: string;
  playerId: string;
  playerName: string | null;
}) {
  const game = input.gameTitle?.trim() || "this game";
  const who = input.playerName?.trim() || "A player";
  const link = `/games/${input.gameId}`;
  const type = "payment_not_placed";
  const why =
    input.reason === "cancelled" ? notPlacedWhy("GAME_CANCELLED") : notPlacedWhy(input.code);
  // A player the host removed (20261202100000): the host cannot seat them directly, only let them back (an invitation,
  // or approving their request), so "give them a spot" would be wrong.
  const removed = input.reason === "refused" && input.code === "REMOVED_BY_HOST";
  const host =
    input.reason === "approval_required"
      ? `${who}'s payment for ${game} is confirmed, but you haven't approved their request for a spot yet. Approve it to give them their spot, or send their money back in your payment app.`
      : removed
        ? `${who}'s payment for ${game} is confirmed, but they couldn't be added to the roster: you removed them from this game. Invite them back or approve their request if you want them in, or send their money back in your payment app.`
        : `${who}'s payment for ${game} is confirmed, but they couldn't be added to the roster: ${why}. Give them a spot if you can, or send their money back in your payment app.`;
  const player =
    input.reason === "approval_required"
      ? `Your payment for ${game} is confirmed, but the host still has to approve your request for a spot. They've been told.`
      : removed
        ? `Your payment for ${game} is confirmed, but you couldn't be added to the roster: the host removed you from this game. The host has been told. Ask them to let you back in, or for your money back.`
        : `Your payment for ${game} is confirmed, but you couldn't be added to the roster: ${why}. The host has been told. Ask them for your spot or your money back.`;
  return [
    {
      user_id: input.hostId,
      type,
      title: `Paid, not on the roster · ${who}`.slice(0, 200),
      body: host,
      link,
    },
    {
      user_id: input.playerId,
      type,
      title: "Payment confirmed, but you're not on the roster yet",
      body: player,
      link,
    },
  ];
}

export async function addPaidPlayerToRoster(
  gameId: string,
  playerId: string,
  position?: string | null,
): Promise<RosterOnPaymentResult> {
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  // The settings that count are the ones held by the game's payee (its host, or a minor host's payment manager).
  // A row written by anyone else is ignored even if it is the newest.
  const { data: payee, error: payeeError } = await supabaseAdmin.rpc(
    "game_payee_id" as never,
    {
      _game_id: gameId,
    } as never,
  );
  // Without the payee the settings below would be nobody's, and the game would read as request-to-join.
  if (payeeError) return checkFailed("payee", payeeError);
  const [gameRead, settingsRead] = await Promise.all([
    supabaseAdmin
      .from("hosted_games")
      .select("id, host_id, title, cancelled_at")
      .eq("id", gameId)
      .maybeSingle(),
    // requires_approval lives with the payment settings, not on the game.
    supabaseAdmin
      .from("game_payment_settings")
      .select("requires_approval")
      .eq("game_id", gameId)
      .eq("host_id", (payee as unknown as string | null) ?? "00000000-0000-0000-0000-000000000000")
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle(),
  ]);
  const { data: game, error: gameError } = gameRead;
  const { data: settings, error: settingsError } = settingsRead;
  if (gameError) return checkFailed("game", gameError);
  // A failed settings read is not "no settings row" (request-to-join).
  if (settingsError) return checkFailed("settings", settingsError);
  if (!game) return { added: false, reason: "game_missing" };

  const hostId = (game as { host_id: string }).host_id;

  /** Whether the host has blocked the player (the join gate's test); null when that could not be read. */
  const hostBlockedPlayer = async (): Promise<boolean | null> => {
    try {
      const { data, error } = await supabaseAdmin
        .from("user_blocks")
        .select("blocker_id")
        .eq("blocker_id", hostId)
        .eq("blocked_id", playerId)
        .limit(1)
        .maybeSingle();
      if (error) return null;
      return !!data;
    } catch {
      return null;
    }
  };

  /** The payment is verified and the place was not given: tell both sides, never fail the caller. */
  const notPlaced = async (
    reason: "cancelled" | "approval_required" | "refused",
    code?: string,
  ): Promise<RosterOnPaymentResult> => {
    let noticeSent = false;
    try {
      const { data: profile } = await supabaseAdmin
        .from("profiles")
        .select("display_name, suspended_at")
        .eq("id", playerId)
        .maybeSingle();
      const p = profile as { display_name?: string | null; suspended_at?: string | null } | null;
      // A block does not change the name (see the top of this file); a suspension does.
      const hidden = !!p?.suspended_at;
      const notices = notPlacedNotices({
        reason,
        code,
        gameId,
        gameTitle: (game as { title?: string | null }).title ?? null,
        hostId,
        playerId,
        playerName: hidden ? null : (p?.display_name ?? null),
      });
      const { error } = await supabaseAdmin.from("notifications").insert(notices as never);
      if (error) console.error("[roster] not-placed notice failed", error.message);
      else noticeSent = true;
    } catch (e) {
      console.error("[roster] not-placed notice failed", e);
    }
    return code ? { added: false, reason, code, noticeSent } : { added: false, reason, noticeSent };
  };

  if (game.cancelled_at) return notPlaced("cancelled");

  // A player already on the roster keeps their place, whatever the approval setting says now: the host added them,
  // or they joined before approval was switched on (or before any settings row existed).
  const { data: onRoster, error: rosterReadError } = await supabaseAdmin
    .from("game_participants")
    .select("user_id")
    .eq("game_id", gameId)
    .eq("user_id", playerId)
    .limit(1)
    .maybeSingle();
  if (!rosterReadError && onRoster) return { added: false, reason: "already_on_roster" };
  // The insert below still runs (a duplicate answers 23505), but a refusal is told to nobody when the roster was not
  // read: the player may already hold the place.
  const refuse = (reason: "approval_required" | "refused", code?: string) =>
    rosterReadError ? checkFailed("roster", rosterReadError) : notPlaced(reason, code);

  // Approval-required games still need an approved request before rostering. A
  // game with no settings row is request-to-join, as the game page treats it.
  const requiresApproval = settings ? !!settings.requires_approval : true;
  if (requiresApproval) {
    const { data: req, error: reqError } = await supabaseAdmin
      .from("join_requests")
      .select("id")
      .eq("game_id", gameId)
      .eq("player_id", playerId)
      .eq("status", "approved")
      .limit(1)
      .maybeSingle();
    // A failed read is not "not approved".
    if (reqError) return checkFailed("approval", reqError);
    if (!req) return refuse("approval_required");
  }

  // The server's insert passes no join gate check for blocks (auth.uid() is not the player), so it is made here, the
  // gate's way: only the host's block of the player refuses. An unreadable answer does not stop the place: that is how
  // it was before this check.
  const blocked = await hostBlockedPlayer();
  if (blocked === null) console.error("[roster] block check before placing failed");
  if (blocked === true) return refuse("refused");

  const row: Record<string, unknown> = { game_id: gameId, user_id: playerId };
  if (position && position.trim()) row.position = position.trim();
  const { error } = await supabaseAdmin.from("game_participants").insert(row as never);
  if (error?.code === "23505") return { added: false, reason: "already_on_roster" };
  // No answer from the database: the row may have been written, so it is not a refusal.
  if (error && !databaseAnswered(error)) return checkFailed("insert", error);
  if (error) {
    console.error("[roster] auto-add after payment failed", error.message);
    return refuse("refused", refusalCode(error.message ?? ""));
  }
  await supabaseAdmin.from("notifications").insert({
    user_id: playerId,
    type: "join_approved",
    title: "Payment confirmed — you're on the roster",
    body: "Your fee was confirmed by the host. See you at the game!",
    link: `/games/${gameId}`,
  } as never);
  return { added: true };
}
