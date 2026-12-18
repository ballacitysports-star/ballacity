import { createFileRoute } from "@tanstack/react-router";
import { authorizeWorker, unauthorizedResponse } from "@/lib/worker-auth.server";
import { REELS_WORKER, reportingWorkerFailures } from "@/lib/worker-failure-report.server";
import { failureBehind } from "@/lib/error-report";
import { TIER_READ_FAILED } from "@/lib/ai/gate.server";
import {
  BATCH_SIZE,
  MAX_ATTEMPTS,
  REEL_WORK_COLUMNS,
  STUCK_AFTER_MS,
  isClipLimitsReadFailure,
  processReel,
  rejectIfOverClipLimits,
  type Reel,
} from "@/lib/reels-pipeline.server";

/**
 * Logs a reel whose clip limits couldn't be read: the database code and the failure's error name (or its type when
 * it is not an Error), never its text, like the other per-reel lines.
 */
function logClipLimitsReadFailure(error: unknown) {
  const failure = failureBehind(error);
  const code = (failure as { code?: unknown } | null | undefined)?.code;
  const name = failure instanceof Error ? failure.name : typeof failure;
  console.error("[reels/process] reading a reel's clip limits failed", code, name);
}

export const Route = createFileRoute("/api/public/reels/process")({
  server: {
    handlers: {
      // A 500 (no AI key, the queue read failed, or a throw) is also filed in the superadmin error
      // view as "process-highlight-reels: <error>" (P2-7a, src/lib/worker-failure-report.server.ts).
      POST: reportingWorkerFailures(REELS_WORKER, async ({ request }) => {
        // Restrict this expensive endpoint to callers that present the shared
        // worker secret. Prevents anonymous internet visitors from burning
        // Lovable AI credits by hammering the URL.
        if ((await authorizeWorker(request)) !== "ok") return unauthorizedResponse();

        const apiKey = process.env.LOVABLE_API_KEY;
        if (!apiKey) {
          return new Response(JSON.stringify({ error: "Missing LOVABLE_API_KEY" }), {
            status: 500,
            headers: { "Content-Type": "application/json" },
          });
        }

        const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
        const stuckBefore = new Date(Date.now() - STUCK_AFTER_MS).toISOString();
        const { data: reels, error } = await supabaseAdmin
          .from("highlight_reels")
          .select(REEL_WORK_COLUMNS)
          .eq("status", "processing")
          .lt("attempts", MAX_ATTEMPTS)
          .or(`processing_started_at.is.null,processing_started_at.lt.${stuckBefore}`)
          .order("created_at", { ascending: true })
          .limit(BATCH_SIZE);

        if (error) {
          // The raw database text goes to the server log only: this body reaches the admin screen through
          // adminRunReelWorker (WP 4.0).
          console.error("[reels/process] reading the work queue failed", error);
          return new Response(JSON.stringify({ error: "queue_read_failed" }), {
            status: 500,
            headers: { "Content-Type": "application/json" },
          });
        }

        const results = [];
        let skipped = 0;
        // Codes for a check or write that failed this run: the run then answers 500, so it is filed.
        const failures = new Set<string>();
        for (const r of (reels ?? []) as unknown as Reel[]) {
          // Guardian control + own privacy preference are authoritative for AI
          // analysis. The worker runs with the service role, so it must ask the
          // database explicitly — RLS does not gate it.
          const { data: allowed, error: gateErr } = await supabaseAdmin.rpc("ai_analysis_allowed", {
            _user: r.user_id,
          });
          if (gateErr) {
            // A failed check is not a "no": no AI this run, and the reel waits for a later one.
            // Each wait uses an attempt, so a check that keeps failing ends at MAX_ATTEMPTS.
            console.error("[reels/process] the AI permission check failed", gateErr.code);
            failures.add("ai_gate_check_failed");
            skipped += 1;
            // The clip-length backstop only checks a reel with 0 attempts, so it runs before waiting uses one.
            // A new reel whose clip limits can't be read does not wait: waiting would take it past the backstop
            // unchecked. It is left as it is, using no attempt, for a later run.
            try {
              if (await rejectIfOverClipLimits(supabaseAdmin, r)) continue;
            } catch (e) {
              if (!isClipLimitsReadFailure(e)) throw e;
              logClipLimitsReadFailure(e);
              failures.add("clip_limits_read_failed");
              continue;
            }
            const lastAttempt = r.attempts + 1 >= MAX_ATTEMPTS;
            const { error: waitErr } = await supabaseAdmin
              .from("highlight_reels")
              .update(
                lastAttempt
                  ? {
                      attempts: r.attempts + 1,
                      status: "failed",
                      error_message: TIER_READ_FAILED,
                      failed_at: new Date().toISOString(),
                      processing_started_at: null,
                    }
                  : {
                      attempts: r.attempts + 1,
                      // The next run picks it up once STUCK_AFTER_MS has passed.
                      processing_started_at: new Date().toISOString(),
                    },
              )
              .eq("id", r.id)
              .eq("attempts", r.attempts);
            if (waitErr) {
              console.error("[reels/process] saving a reel for a later run failed", waitErr.code);
              failures.add("reel_update_failed");
            }
            continue;
          }
          if (allowed !== true) {
            skipped += 1;
            const { error: offErr } = await supabaseAdmin
              .from("highlight_reels")
              .update({
                status: "failed",
                error_message:
                  "AI analysis is turned off for this account (check Settings → AI & Video Privacy, or ask your parent/guardian).",
              })
              .eq("id", r.id);
            if (offErr) {
              console.error(
                "[reels/process] failing a reel with AI turned off failed",
                offErr.code,
              );
              failures.add("reel_update_failed");
            }
            continue;
          }
          try {
            results.push(await processReel(r, supabaseAdmin, apiKey));
          } catch (e) {
            // A new reel whose clip limits can't be read is left as it is (processReel threw before claiming it),
            // and the run goes on to the next reel. Any other throw still ends the run.
            if (!isClipLimitsReadFailure(e)) throw e;
            logClipLimitsReadFailure(e);
            failures.add("clip_limits_read_failed");
            skipped += 1;
          }
        }

        const body = { processed: results.length, skipped, results };
        if (failures.size > 0) {
          return new Response(JSON.stringify({ error: [...failures].join("; "), ...body }), {
            status: 500,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response(JSON.stringify(body), {
          headers: { "Content-Type": "application/json" },
        });
      }),
    },
  },
});
