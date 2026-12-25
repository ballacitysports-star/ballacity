import { createServerFn } from "@tanstack/react-start";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { serverFnRoute } from "@/lib/error-report-middleware";

/**
 * Delivers the caller's due game reminders as notification rows (and pushes).
 *
 * For each game the caller has reminders on, one reminder fires for the
 * smallest not-yet-sent window that has opened (or opens within its margin, see
 * dueOffset), and the larger windows pass with it; `last_sent_offset` guards
 * against duplicates so repeated calls are safe. Only a caller with a place or
 * an open join request gets one.
 */
export const flushMyDueGameReminders = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    // The same sweep the scheduler runs (P2-7), limited to the caller. Reminders are claimed
    // before they are written, so this and the scheduled run never send one twice.
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { reminderRunErrors, sendDueGameReminders } = await import("@/lib/game-reminders.server");
    const run = await sendDueGameReminders(supabaseAdmin as never, {
      userId: context.userId,
    });
    const errors = reminderRunErrors(run);
    if (errors.length > 0) {
      // Filed as the scheduled run files its own, which can't see a reminder this one claimed and did not write.
      const { reportServerError } = await import("@/lib/error-report.server");
      await reportServerError(new Error(errors.join("; ")), null, "server_fn", {
        route: serverFnRoute({ name: "flushMyDueGameReminders" }),
      });
    }
    return { sent: run.sent };
  });
