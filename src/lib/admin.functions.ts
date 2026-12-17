import { createServerFn } from "@tanstack/react-start";
import { getRequest } from "@tanstack/react-start/server";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/integrations/supabase/types";
import { FEATURE_ERROR_MESSAGES, USER_ERROR_MESSAGES } from "@/lib/user-error";
import { z } from "zod";
import { errorInsteadOf } from "@/lib/error-report";

async function assertAdmin(ctx: { supabase: any; userId: string }) {
  const { data, error } = await ctx.supabase.rpc("has_role", {
    _user_id: ctx.userId,
    _role: "admin",
  });
  if (error) throw new Error(error.message);
  if (data !== true) throw new Error("Forbidden");
}

export const adminCheck = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const { data, error } = await context.supabase.rpc("has_role", {
      _user_id: context.userId,
      _role: "admin",
    });
    // A failed read is not a "no". Throwing lets the admin pages offer "Try again" (after retrying a first check; a
    // failed re-check offers it at once), instead of sending an admin home as if they were a member. Only an explicit
    // true grants access.
    if (error) throw new Error(error.message);
    return { isAdmin: data === true, userId: context.userId };
  });

/**
 * A failed database read in the admin panel's lists below throws words (errorInsteadOf), never the database's text,
 * and is never answered as an empty list. The panel shows its own "Couldn't load …" with Try again.
 */
const USERS_READ_FAILED = "Couldn't load the users.";

export const adminListUsers = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    await assertAdmin(context);
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { data: profiles, error } = await supabaseAdmin
      .from("profiles")
      .select("id, display_name, username, sport, created_at")
      .order("created_at", { ascending: false })
      .limit(200);
    if (error) throw errorInsteadOf(error, USERS_READ_FAILED);
    const { data: roles, error: rolesError } = await supabaseAdmin
      .from("user_roles")
      .select("user_id, role");
    // Without the roles every account would read as a member, with "Make admin" offered.
    if (rolesError) throw errorInsteadOf(rolesError, USERS_READ_FAILED);
    const { data: usersList, error: usersError } = await supabaseAdmin.auth.admin.listUsers({
      perPage: 200,
    });
    if (usersError) throw errorInsteadOf(usersError, USERS_READ_FAILED);
    const emailMap = new Map(usersList?.users.map((u) => [u.id, u.email]) ?? []);
    const roleMap = new Map<string, string[]>();
    (roles ?? []).forEach((r: any) => {
      const arr = roleMap.get(r.user_id) ?? [];
      arr.push(r.role);
      roleMap.set(r.user_id, arr);
    });
    return {
      users: (profiles ?? []).map((p: any) => ({
        ...p,
        email: emailMap.get(p.id) ?? null,
        roles: roleMap.get(p.id) ?? [],
      })),
    };
  });

export const adminSetRole = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: { userId: string; role: "admin" | "moderator"; grant: boolean }) =>
    z
      .object({
        userId: z.string().uuid(),
        role: z.enum(["admin", "moderator"]),
        grant: z.boolean(),
      })
      .parse(d),
  )
  .handler(async ({ context, data }) => {
    await assertAdmin(context);
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { writeAudit } = await import("@/lib/superadmin.server");
    const { data: rows, error } = data.grant
      ? await supabaseAdmin
          .from("user_roles")
          .insert({ user_id: data.userId, role: data.role })
          .select()
      : await supabaseAdmin
          .from("user_roles")
          .delete()
          .eq("user_id", data.userId)
          .eq("role", data.role)
          // Return the removed rows, so a revoke that matched none can be told apart.
          .select("id");
    // A failed grant or revoke is an error for the admin to see, never a success, and is not
    // audited as a change.
    if (error) {
      throw new Error(
        `Could not ${data.grant ? "grant" : "revoke"} the ${data.role} role: ${error.message}`,
      );
    }
    // Deleting a role the user does not have (or one another admin already revoked) is no
    // error to the database, but it changed nothing: say so, and audit nothing.
    if (!data.grant && !rows?.length) {
      throw new Error(`This user does not have the ${data.role} role.`);
    }
    // Same entry as superadminSetRole writes, so the audit log shows both paths alike; the
    // source says the change came from the admin panel.
    await writeAudit(supabaseAdmin, context.userId, {
      action: data.grant ? "role.grant" : "role.revoke",
      targetType: "user",
      targetId: data.userId,
      after: { role: data.role },
      metadata: { source: "admin_panel" },
    });
    return { ok: true };
  });

export const adminListPayments = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    await assertAdmin(context);
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const reads = await Promise.all([
      supabaseAdmin
        .from("purchases")
        .select(
          "id, user_id, product_id, amount_total, currency, status, customer_email, environment, created_at",
        )
        .order("created_at", { ascending: false })
        .limit(100),
      supabaseAdmin
        .from("subscriptions")
        .select(
          "id, user_id, product_id, status, current_period_end, cancel_at_period_end, environment, created_at",
        )
        .order("created_at", { ascending: false })
        .limit(100),
    ]);
    const failed = reads[0].error ?? reads[1].error;
    if (failed) throw errorInsteadOf(failed, "Couldn't load the payments.");
    const [{ data: purchases }, { data: subs }] = reads;
    return { purchases: purchases ?? [], subscriptions: subs ?? [] };
  });

export const adminListReviews = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    await assertAdmin(context);
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { data, error } = await supabaseAdmin
      .from("reviews")
      .select("id, reviewer_id, reviewee_name, rating, title, body, flagged, created_at")
      .order("flagged", { ascending: false })
      .order("created_at", { ascending: false })
      .limit(100);
    if (error) throw errorInsteadOf(error, "Couldn't load the reviews.");
    return { reviews: data ?? [] };
  });

export const adminDeleteReview = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: { id: string }) => z.object({ id: z.string().uuid() }).parse(d))
  .handler(async ({ context, data }) => {
    await assertAdmin(context);
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { writeAudit } = await import("@/lib/superadmin.server");
    const { errorInsteadOf } = await import("@/lib/error-report");
    // Fixed words: the browser never gets the database's text.
    const notDeleted = "Couldn't delete this review.";
    const alreadyRemoved = "This review was already removed.";
    // Read first, so the audit entry says what was removed.
    const { data: review, error: readErr } = await supabaseAdmin
      .from("reviews")
      .select("id, reviewer_id, reviewee_name, rating, title, flagged, created_at")
      .eq("id", data.id)
      .maybeSingle();
    if (readErr) throw errorInsteadOf(readErr, notDeleted);
    if (!review) throw new Error(alreadyRemoved);
    const { data: gone, error } = await supabaseAdmin
      .from("reviews")
      .delete()
      .eq("id", data.id)
      // Return the removed row, so a delete that matched none can be told apart.
      .select("id");
    if (error) throw errorInsteadOf(error, notDeleted);
    // Removed meanwhile: nothing was deleted here, so nothing is audited.
    if (!gone?.length) throw new Error(alreadyRemoved);
    await writeAudit(supabaseAdmin, context.userId, {
      action: "review.delete",
      targetType: "review",
      targetId: data.id,
      before: {
        reviewerId: review.reviewer_id,
        revieweeName: review.reviewee_name,
        rating: review.rating,
        title: review.title,
        flagged: review.flagged,
        createdAt: review.created_at,
      },
      metadata: { source: "admin_panel" },
    });
    return { ok: true };
  });

export const adminListGames = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    await assertAdmin(context);
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { data, error } = await supabaseAdmin
      .from("game_payment_settings")
      .select("id, game_id, host_id, entry_fee, payment_deadline, requires_approval, created_at")
      .order("created_at", { ascending: false })
      .limit(100);
    if (error) throw errorInsteadOf(error, "Couldn't load the games.");
    return { games: data ?? [] };
  });

export const adminListReels = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    await assertAdmin(context);
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { data, error } = await supabaseAdmin
      .from("highlight_reels")
      .select(
        "id, user_id, title, video_path, status, attempts, error_message, failed_at, environment, created_at, processing_step, step_progress, last_step_at",
      )
      .order("created_at", { ascending: false })
      .limit(200);
    if (error) throw errorInsteadOf(error, "Couldn't load the reels.");
    return { reels: data ?? [] };
  });

/** Shown when an admin asks to re-run a reel held by the safety check. */
export const REEL_RETRY_HELD_MESSAGE = FEATURE_ERROR_MESSAGES.reelRetryHeld;
/** Shown when an admin asks to change the status of a reel held by the safety check. */
export const REEL_CHANGE_HELD_MESSAGE = FEATURE_ERROR_MESSAGES.reelChangeHeld;

/**
 * Why an admin's update of one reel changed no row, read again because the update's filters don't say: the reel is
 * held for review (`held`), it is gone, or neither (`failed`, as is a read that fails).
 */
async function reelNotUpdatedError(
  admin: SupabaseClient<Database>,
  id: string,
  held: string,
  failed: string,
): Promise<Error> {
  const { data: now, error } = await admin
    .from("highlight_reels")
    .select("status")
    .eq("id", id)
    .maybeSingle();
  if (error) return errorInsteadOf(error, failed);
  if (!now) return new Error(USER_ERROR_MESSAGES.NOT_FOUND);
  return new Error(now.status === "blocked" ? held : failed);
}

export const adminRetryReel = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: { id: string; restart?: boolean }) =>
    z.object({ id: z.string().uuid(), restart: z.boolean().optional() }).parse(d),
  )
  .handler(async ({ context, data }) => {
    await assertAdmin(context);
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    // A reel held for child safety is never re-run. Fails closed: an unchecked reel is refused.
    const { data: reel, error: readError } = await supabaseAdmin
      .from("highlight_reels")
      .select("status,video_path")
      .eq("id", data.id)
      .maybeSingle();
    if (readError) throw new Error("Couldn't load this reel. Please try again.");
    if (reel) {
      if (reel.status === "blocked") throw new Error(REEL_RETRY_HELD_MESSAGE);
      const { quarantinedMediaPaths } = await import("@/lib/reel-visibility.server");
      const held = await quarantinedMediaPaths(supabaseAdmin, [reel.video_path]);
      if (held.size > 0) throw new Error(REEL_RETRY_HELD_MESSAGE);
    }
    // Default: resume from the last successful step (keep processing_step + step_progress).
    // restart=true: full pipeline restart (clear progress).
    const patch: Record<string, any> = {
      status: "processing",
      error_message: null,
      failed_at: null,
      attempts: 0,
      processing_started_at: null,
    };
    if (data.restart) {
      patch.processing_step = "pending";
      patch.step_progress = {};
      patch.last_step_at = null;
    }
    const RETRY_FAILED = "Couldn't restart this reel. Please try again.";
    const { data: queued, error } = await supabaseAdmin
      .from("highlight_reels")
      .update(patch as any)
      .eq("id", data.id)
      .neq("status", "blocked")
      .select("id");
    if (error) throw errorInsteadOf(error, RETRY_FAILED);
    // Not queued: held for review meanwhile, or gone. Either way this is no success.
    if (!queued?.length) {
      throw await reelNotUpdatedError(
        supabaseAdmin,
        data.id,
        REEL_RETRY_HELD_MESSAGE,
        RETRY_FAILED,
      );
    }
    return { ok: true, resumed: !data.restart };
  });

export const adminMarkReelFailed = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: { id: string; message: string }) =>
    z.object({ id: z.string().uuid(), message: z.string().min(1).max(2000) }).parse(d),
  )
  .handler(async ({ context, data }) => {
    await assertAdmin(context);
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const MARK_FAILED_FAILED = "Couldn't mark this reel as failed. Please try again.";
    // A reel held for review keeps its status: marking it failed would drop the hold.
    const { data: marked, error } = await supabaseAdmin
      .from("highlight_reels")
      .update({
        status: "failed",
        error_message: data.message,
        failed_at: new Date().toISOString(),
      })
      .eq("id", data.id)
      .neq("status", "blocked")
      .select("id");
    if (error) throw errorInsteadOf(error, MARK_FAILED_FAILED);
    if (!marked?.length) {
      throw await reelNotUpdatedError(
        supabaseAdmin,
        data.id,
        REEL_CHANGE_HELD_MESSAGE,
        MARK_FAILED_FAILED,
      );
    }
    return { ok: true };
  });

export const adminRunReelWorker = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    await assertAdmin(context);
    const request = getRequest();
    const origin = request ? new URL(request.url).origin : "";
    try {
      const res = await fetch(`${origin}/api/public/reels/process`, { method: "POST" });
      const body: any = await res.json().catch(() => ({}));
      return {
        ok: res.ok,
        status: res.status,
        processed: body?.processed ?? 0,
        error: body?.error,
        results: body?.results ?? [],
      };
    } catch (e: any) {
      return { ok: false, error: e?.message ?? "Worker call failed" };
    }
  });
