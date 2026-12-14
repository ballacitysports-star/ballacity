import { createServerFn } from "@tanstack/react-start";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { errorInsteadOf } from "@/lib/error-report";
import { knownErrorMessage } from "@/lib/user-error";

const SETTING_SAVE_FAILED = "Couldn't save this setting. Please try again.";

/** Whether a guardian has chosen to show their child's level and XP publicly. Default off. */
export const getChildPublicXp = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: { childUserId: string }) => {
    if (!input?.childUserId) throw new Error("childUserId is required");
    return { childUserId: input.childUserId };
  })
  .handler(async ({ data, context }) => {
    // Row-level security lets a guardian read their child's controls. No row is the default; a failed read is an error.
    const { data: row, error } = await context.supabase
      .from("child_controls")
      .select("public_xp")
      .eq("child_user_id", data.childUserId)
      .maybeSingle();
    if (error) throw errorInsteadOf(error, "Couldn't load this setting. Please try again.");
    return { enabled: (row as { public_xp?: boolean } | null)?.public_xp === true };
  });

export const setChildPublicXp = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: { childUserId: string; enabled: boolean }) => {
    if (!input?.childUserId) throw new Error("childUserId is required");
    return { childUserId: input.childUserId, enabled: input.enabled === true };
  })
  .handler(async ({ data, context }) => {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    // The guardian relationship is verified on the server, never trusted from the UI.
    const { data: ok, error: checkError } = await supabaseAdmin.rpc("is_guardian_of", {
      _parent: context.userId,
      _child: data.childUserId,
    } as never);
    // A failed check is an error, never the refusal; only an explicit true passes.
    if (checkError) throw errorInsteadOf(checkError, SETTING_SAVE_FAILED);
    if (ok !== true) throw new Error("Only a verified parent or guardian can change this.");

    const { error } = await supabaseAdmin
      .from("child_controls")
      .upsert({ child_user_id: data.childUserId, public_xp: data.enabled } as never, {
        onConflict: "child_user_id",
      });
    if (error) {
      const known = knownErrorMessage(error);
      throw known ? new Error(known) : errorInsteadOf(error, SETTING_SAVE_FAILED);
    }

    await supabaseAdmin.from("family_audit_log").insert({
      actor_user_id: context.userId,
      child_user_id: data.childUserId,
      action: "child.public_xp_changed",
      context: { enabled: data.enabled },
    } as never);
    return { enabled: data.enabled };
  });
