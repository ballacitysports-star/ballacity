import { createServerFn } from "@tanstack/react-start";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { settledClaimReviewRefusal } from "@/lib/payment-states";

type Next = "verified" | "rejected" | "pending";
/** Any status a submission may currently hold (host actions only set `Next`). */
type From = Next | "disputed" | "cancelled";

export type ReviewPaymentResult = {
  ok: true;
  changed: boolean;
  /**
   * Set when this call verified the payment: whether the player now holds a roster place (true), could not be given
   * one and the host and the player were both sent a "payment_not_placed" notice (false), or neither is known (null:
   * a check before placing, the placement or its notice failed, or the game is gone), in which case the caller tells
   * the player the payment is verified without saying they have a place.
   */
  placed?: boolean | null;
  submission: {
    id: string;
    status: From;
    screenshot_path: string | null;
    game_id: string;
    player_id: string;
    host_id: string;
  };
};

/**
 * After the host verified a payment: give the player their roster place. A place that cannot be given is reported to
 * both sides by addPaidPlayerToRoster; the verification itself stands either way. False only when those notices were
 * written, so the caller never tells the host a notice went out that did not.
 */
async function placeVerifiedPlayer(gameId: string, playerId: string): Promise<boolean | null> {
  try {
    const { addPaidPlayerToRoster, placedAfterVerify } = await import("./roster-on-payment.server");
    return placedAfterVerify(await addPaidPlayerToRoster(gameId, playerId));
  } catch (e) {
    console.error("[payments] roster placement after verification failed", e);
    return null;
  }
}

/**
 * Idempotent host action on a player's payment for a game.
 *
 * Guarantees enforced server-side (not just the RLS/insert grants):
 * - Only the host of the submission may act; caller must be signed in.
 * - If the latest submission already matches `next`, this is a no-op
 *   (`changed: false`) — repeated taps or duplicate tabs cannot log
 *   duplicate transitions or fire duplicate notifications.
 * - Optional `expectedFrom` gives optimistic concurrency: if the row
 *   changed under the caller since they loaded it, we return a 409-ish
 *   error instead of blindly overwriting.
 * - Optional `expectedId` is the claim the host is looking at. When the
 *   player's newest claim is another one (or there is none), the call is
 *   refused before anything is written, so a tap on one claim never
 *   reviews another.
 * - `mark-paid` (no prior submission + next="verified") inserts once;
 *   a concurrent second call sees the row and returns `changed: false`.
 *
 * The DB trigger `log_payment_verification_event` already skips writing
 * a history row when status is unchanged, so idempotency here also
 * prevents duplicate history entries.
 */
export const reviewPaymentAction = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator(
    (input: {
      gameId: string;
      playerId: string;
      next: Next;
      expectedFrom?: From | "none";
      expectedId?: string;
    }) => {
      if (!input?.gameId || typeof input.gameId !== "string") {
        throw new Error("gameId is required.");
      }
      if (!input?.playerId || typeof input.playerId !== "string") {
        throw new Error("playerId is required.");
      }
      if (!["verified", "rejected", "pending"].includes(input.next)) {
        throw new Error("Invalid next status.");
      }
      return input;
    },
  )
  .handler(async ({ data, context }): Promise<ReviewPaymentResult> => {
    const { supabase, userId } = context;
    const { gameId, playerId, next, expectedFrom, expectedId } = data;

    // Defense in depth: cohorts blocked from `game_payments` (see
    // PERMISSION_MATRIX in child-policy.ts) may never record or confirm a
    // payment, even if the client-side gate is bypassed. The database
    // trigger `enforce_game_payment_cohort` is the final backstop.
    //
    // SEC-2: a signed-in client may ask the gate only about itself (about
    // anyone else the database answers a fixed `false`). So the player is
    // checked with the service role, and only once the server has shown that
    // the caller hosts this game and the player is already part of it: this
    // function cannot be used to probe an arbitrary account's age cohort.
    // Only the host reviews payments (payment_submissions' row security asks
    // for host_id = auth.uid(), and every read and write below does too).
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { data: game, error: gameErr } = await supabaseAdmin
      .from("hosted_games")
      .select("host_id")
      .eq("id", gameId)
      .maybeSingle();
    if (gameErr) throw new Error(gameErr.message);
    if (!game || game.host_id !== userId) {
      throw new Error("Only this game's host can review its payments.");
    }
    const linked = await Promise.all([
      supabaseAdmin
        .from("game_participants")
        .select("user_id", { count: "exact", head: true })
        .eq("game_id", gameId)
        .eq("user_id", playerId),
      supabaseAdmin
        .from("join_requests")
        .select("id", { count: "exact", head: true })
        .eq("game_id", gameId)
        .eq("player_id", playerId)
        .in("status", ["pending", "approved"]),
      supabaseAdmin
        .from("payment_submissions")
        .select("id", { count: "exact", head: true })
        .eq("game_id", gameId)
        .eq("player_id", playerId),
    ]);
    if (!linked.some((r) => !r.error && (r.count ?? 0) > 0)) {
      throw new Error("This player isn't part of this game.");
    }

    for (const [party, id] of [
      ["host", userId],
      ["player", playerId],
    ] as const) {
      const client = party === "host" ? supabase : supabaseAdmin;
      const { data: allowed, error: gateErr } = await (client.rpc as any)("game_payments_allowed", {
        _user: id,
      });
      if (gateErr) throw new Error(gateErr.message);
      if (allowed === false) {
        throw new Error(
          party === "host"
            ? "Payment coordination isn't available for this account yet."
            : "Payment coordination isn't available for this player's account yet.",
        );
      }
    }

    // Latest submission for this (game, player) authored under this host.
    // RLS also scopes to the caller, but we filter explicitly so the
    // idempotency check is unambiguous.
    const { data: existing, error: readErr } = await supabase
      .from("payment_submissions")
      .select("id, status, screenshot_path, game_id, player_id, host_id")
      .eq("game_id", gameId)
      .eq("player_id", playerId)
      .eq("host_id", userId)
      .order("submitted_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (readErr) throw new Error(readErr.message);

    // The host reviewed a claim they saw: when the newest claim is a different one (or none), refuse before any write.
    if (expectedId !== undefined && existing?.id !== expectedId) {
      throw new Error("Payment status changed since you loaded the page. Please refresh.");
    }

    // No submission yet: only "verified" is meaningful (host marks as paid).
    if (!existing) {
      if (next !== "verified") {
        throw new Error("No payment submission to update.");
      }
      if (expectedFrom && expectedFrom !== "none") {
        throw new Error("Payment status changed since you loaded the page. Please refresh.");
      }
      const nowIso = new Date().toISOString();
      const { data: inserted, error: insErr } = await supabase
        .from("payment_submissions")
        .insert({
          player_id: playerId,
          game_id: gameId,
          host_id: userId,
          payment_method_id: null,
          payment_type: null,
          screenshot_path: null,
          notes: "Marked paid by host",
          paid_at: nowIso,
          status: "verified",
          reviewed_at: nowIso,
        } as never)
        .select("id, status, screenshot_path, game_id, player_id, host_id")
        .single();
      if (insErr) {
        // Race: another tab inserted first. Re-read: a no-op only when the claim there is verified. Another claim (the
        // player's own pending one, say) is a change since the page loaded. A failed re-read leaves the insert's own
        // error, which the client words (a trigger refusal, say); it is never "already marked as paid".
        const { data: after, error: afterErr } = await supabase
          .from("payment_submissions")
          .select("id, status, screenshot_path, game_id, player_id, host_id")
          .eq("game_id", gameId)
          .eq("player_id", playerId)
          .eq("host_id", userId)
          .order("submitted_at", { ascending: false })
          .limit(1)
          .maybeSingle();
        if (!afterErr && after?.status === "verified") {
          return {
            ok: true,
            changed: false,
            submission: after as ReviewPaymentResult["submission"],
          };
        }
        if (!afterErr && after) {
          throw new Error("Payment status changed since you loaded the page. Please refresh.");
        }
        throw new Error(insErr.message);
      }
      return {
        ok: true,
        changed: true,
        placed: await placeVerifiedPlayer(gameId, playerId),
        submission: inserted as ReviewPaymentResult["submission"],
      };
    }

    // Idempotent no-op: latest submission already in the requested state.
    if (existing.status === next) {
      return {
        ok: true,
        changed: false,
        submission: existing as ReviewPaymentResult["submission"],
      };
    }

    // Optimistic concurrency: reject conflicting concurrent transitions.
    if (expectedFrom && expectedFrom !== "none" && existing.status !== expectedFrom) {
      throw new Error(
        `Payment status changed since you loaded the page (now ${existing.status}). Please refresh.`,
      );
    }

    // A cancelled or declined claim is final for the host (DECISION_FINAL in the database, 20261125100000): only the
    // player reopens it. Say so instead of sending an update the database refuses ("Mark as paid" on a cancelled claim).
    const refusal = settledClaimReviewRefusal(existing.status, next);
    if (refusal) throw new Error(refusal);

    // Conditional update: only apply when the row is still in its prior status.
    // Serializes concurrent host clicks — the second one affects zero rows.
    const { data: updated, error: updErr } = await supabase
      .from("payment_submissions")
      .update({
        status: next,
        reviewed_at: next === "pending" ? null : new Date().toISOString(),
      })
      .eq("id", existing.id)
      .eq("status", existing.status)
      .select("id, status, screenshot_path, game_id, player_id, host_id")
      .maybeSingle();
    if (updErr) throw new Error(updErr.message);

    if (!updated) {
      // Another writer beat us. Re-read: a no-op only when the row now holds `next`. Anything else, or a failed
      // re-read, is an error, so the caller reads again instead of keeping a status the database does not hold.
      const [{ errorInsteadOf }, { PAYMENT_SAVE_FAILED_MESSAGE }] = await Promise.all([
        import("@/lib/error-report"),
        import("@/lib/payments-policy"),
      ]);
      const { data: after, error: afterErr } = await supabase
        .from("payment_submissions")
        .select("id, status, screenshot_path, game_id, player_id, host_id")
        .eq("id", existing.id)
        .maybeSingle();
      if (afterErr) throw errorInsteadOf(afterErr, PAYMENT_SAVE_FAILED_MESSAGE);
      if (after?.status !== next) {
        throw new Error("Payment status changed since you loaded the page. Please refresh.");
      }
      return {
        ok: true,
        changed: false,
        submission: after as ReviewPaymentResult["submission"],
      };
    }

    return {
      ok: true,
      changed: true,
      ...(next === "verified" ? { placed: await placeVerifiedPlayer(gameId, playerId) } : {}),
      submission: updated as ReviewPaymentResult["submission"],
    };
  });
