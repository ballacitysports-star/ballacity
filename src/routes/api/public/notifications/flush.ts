import { createFileRoute } from "@tanstack/react-router";
import { authorizeWorker } from "@/lib/worker-auth.server";
import {
  NOTIFICATION_FLUSH_WORKER,
  reportingWorkerFailures,
} from "@/lib/worker-failure-report.server";

/**
 * Flushes push notifications that were held back by the minor notification
 * curfew once the recipient's quiet window has ended.
 *
 * Called by a scheduler (pg_cron or any external scheduler) with the shared
 * worker secret. The work is in `notification-flush.server`, which claims each
 * row, checks the guardian's settings again, and retries with backoff. The
 * response is a count summary, including how many rows are overdue. A run that could not write a
 * row's status (`unsettled`), could not claim a row (`claimFailed`) or could not read the overdue
 * count (`overdue: null`) answers 500 with its counts and the error "settle_failed",
 * "claim_failed" or "overdue_read_failed" (each that applies, in that order, joined by "; "). A
 * 500 is also filed in the superadmin error view as "flush-held-notifications: <error>" (P2-7a,
 * src/lib/worker-failure-report.server.ts). The caller, pg_cron through pg_net, does not retry: the
 * next call is the next 5-minute run, and a row whose claim failed was not sent.
 */
function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

export const Route = createFileRoute("/api/public/notifications/flush")({
  server: {
    handlers: {
      POST: reportingWorkerFailures(NOTIFICATION_FLUSH_WORKER, async ({ request }) => {
        if ((await authorizeWorker(request)) !== "ok") return json({ error: "Unauthorized" }, 401);

        const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
        const { curfewGateFor } = await import("@/lib/push-curfew.server");
        const { flushQueue } = await import("@/lib/notification-flush.server");
        const { ONESIGNAL_APP_ID, ONESIGNAL_API, absolutizeUrl } =
          await import("@/lib/push.server");

        const restKey = process.env.ONESIGNAL_REST_API_KEY;
        try {
          const summary = await flushQueue({
            admin: supabaseAdmin as never,
            configured: !!restKey,
            gateFor: (userId, now) => curfewGateFor(supabaseAdmin as never, userId, now),
            send: async (row) => {
              const res = await fetch(ONESIGNAL_API, {
                method: "POST",
                headers: { "Content-Type": "application/json", Authorization: `Key ${restKey}` },
                body: JSON.stringify({
                  app_id: ONESIGNAL_APP_ID,
                  target_channel: "push",
                  include_aliases: { external_id: [row.user_id] },
                  headings: { en: row.title },
                  contents: { en: row.body ?? "" },
                  url: await absolutizeUrl(row.url),
                }),
              });
              if (!res.ok) return { ok: false, error: `http_${res.status}` };
              let recipients: number | null = null;
              try {
                const parsed = JSON.parse(await res.text());
                if (typeof parsed?.recipients === "number") recipients = parsed.recipients;
              } catch {
                /* a 200 with no readable body still counts as sent */
              }
              return { ok: true, recipients };
            },
          });
          // Part of the run failed: answered 500 with the counts, so it is filed, not ok. A row left
          // queued after it was handled (a sent one can go again next run); a row whose claim failed
          // (not sent, the next run takes it); an overdue count that could not be read (null, not 0).
          const failures: string[] = [];
          if (summary.unsettled > 0) failures.push("settle_failed");
          if (summary.claimFailed > 0) failures.push("claim_failed");
          if (summary.overdue === null) failures.push("overdue_read_failed");
          if (failures.length > 0) {
            return json({ ok: false, ...summary, error: failures.join("; ") }, 500);
          }
          return json({ ok: true, ...summary });
        } catch (e) {
          return json({ error: e instanceof Error ? e.message : "flush failed" }, 500);
        }
      }),
    },
  },
});
