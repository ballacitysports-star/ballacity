/**
 * Sends push notifications that were held back by a minor's notification
 * curfew, once their quiet window has ended. Called by the flush route, which a
 * scheduler hits with the worker secret.
 *
 * What this guarantees, none of which the previous in-route loop did:
 *   * One send per row even if two flush calls overlap (a scheduler retry, two
 *     schedulers): a row is claimed with a compare-and-swap on `attempts`, and
 *     only the call that wins it sends.
 *   * The guardian's settings are checked again at send time. If notifications
 *     were switched off after the row was queued, the row is cancelled, not
 *     sent. If the quiet window moved or has not ended, the row waits.
 *   * A failed settings lookup holds the row; it never sends a minor a push on a
 *     guess.
 *   * Failures retry with a growing delay, up to MAX_ATTEMPTS, then stop.
 *   * Every status write is checked. One that fails (a sent row's after one
 *     retry) is counted as unsettled, and the route answers 500 so it is filed.
 *   * A claim that fails (answers with an error or throws) is counted as
 *     claimFailed, not as skipped: the row is not sent, nothing else is written
 *     to it, and the next run takes it again. The run goes on with the rest of
 *     the batch, each row sent only after its own claim succeeds. The route
 *     answers 500.
 *   * The result reports how many rows are overdue, so a monitor can alert when
 *     the scheduler has stopped. A count that cannot be read is null, never 0,
 *     and the route answers 500.
 */

export const BATCH = 50;
export const MAX_ATTEMPTS = 5;
const BACKOFF_BASE_MS = 5 * 60_000;
const OVERDUE_AFTER_MS = 60 * 60_000;

// The service-role client, narrowed to what this file calls.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Admin = { from: (table: string) => any };

export type QueuedRow = {
  id: string;
  user_id: string;
  title: string;
  body: string | null;
  url: string | null;
  attempts: number | null;
};

export type Gate =
  | { action: "send" }
  | { action: "blocked"; reason: string }
  | { action: "queue"; deliverAfter: string };

export type SendResult = { ok: true; recipients: number | null } | { ok: false; error: string };

export type FlushDeps = {
  admin: Admin;
  now?: Date;
  /** Current curfew/guardian decision for a user. */
  gateFor: (userId: string, now: Date) => Promise<Gate>;
  /** Whether the provider is configured; when not, rows are failed, not retried forever. */
  configured: boolean;
  send: (row: QueuedRow) => Promise<SendResult>;
};

export type FlushSummary = {
  processed: number;
  sent: number;
  rescheduled: number;
  cancelled: number;
  retrying: number;
  failed: number;
  /** Rows another call claimed first (the claim went through and matched nothing, or answered no rows and no error). */
  skipped: number;
  /**
   * Rows whose claim answered with an error or threw. Not sent and nothing else written: they stay queued and due, and
   * the next run takes them again. Any failed claim, an error answer or a throw, may already have been applied with its
   * answer lost: supabase-js returns a network failure as an error answer, and a 502 or 504 can come after the database
   * applied the update. Such a row has one more attempt, is still queued and due, and the next run takes it again. The
   * attempt is not given back: that write could undo another call's winning claim and let a third call send the row
   * twice. A failed claim does not end the run: the rest of the batch is handled, each row only after its own claim
   * succeeds.
   */
  claimFailed: number;
  /**
   * Rows still queued more than an hour past their delivery time, or null when the count could not be read (an error
   * answer, a throw, or an answer whose count is missing or not a whole number), so a failed read never looks like
   * "none overdue".
   */
  overdue: number | null;
  /**
   * Rows whose status write failed (a sent row's after one retry), also counted under what was done with them. They
   * stay queued and a later run takes them again, so a sent one can be sent twice.
   */
  unsettled: number;
};

export function backoffMs(attempts: number): number {
  return BACKOFF_BASE_MS * 2 ** Math.max(0, attempts - 1);
}

export async function flushQueue(deps: FlushDeps): Promise<FlushSummary> {
  const { admin, gateFor, send, configured } = deps;
  const now = deps.now ?? new Date();
  const nowIso = now.toISOString();
  const summary: FlushSummary = {
    processed: 0,
    sent: 0,
    rescheduled: 0,
    cancelled: 0,
    retrying: 0,
    failed: 0,
    skipped: 0,
    claimFailed: 0,
    overdue: null,
    unsettled: 0,
  };

  const { data: rows, error } = await admin
    .from("scheduled_notifications")
    .select("id, user_id, title, body, url, attempts")
    .eq("status", "queued")
    .lte("deliver_after", nowIso)
    .order("deliver_after", { ascending: true })
    .limit(BATCH);
  if (error) throw new Error(error.message);

  const log = async (row: QueuedRow, status: "sent" | "failed" | "skipped", err: string | null) => {
    try {
      await admin.from("notification_delivery_log").insert({
        user_id: row.user_id,
        channel: "push",
        status,
        provider: "onesignal",
        error: err,
        detail: { queued: true },
      });
    } catch {
      /* the log is best effort */
    }
  };

  for (const row of (rows ?? []) as QueuedRow[]) {
    summary.processed += 1;
    const before = row.attempts ?? 0;

    // Claim: only one caller can move attempts from `before` to `before + 1`
    // while the row is still queued. Only a claim that went through and matched
    // the row is a win; a failed one is never taken as a win or as a loss.
    let claimed: unknown[] | null = null;
    try {
      const { data, error: claimError } = await admin
        .from("scheduled_notifications")
        .update({ attempts: before + 1 })
        .eq("id", row.id)
        .eq("status", "queued")
        .eq("attempts", before)
        .select("id");
      if (claimError) {
        summary.claimFailed += 1;
        continue;
      }
      claimed = data;
    } catch {
      summary.claimFailed += 1;
      continue;
    }
    if (!claimed || claimed.length === 0) {
      summary.skipped += 1;
      continue;
    }
    const attempts = before + 1;

    // Whether the row's status write went through. A failed one is never taken as done.
    const write = async (patch: Record<string, unknown>): Promise<boolean> => {
      try {
        const { error } = await admin
          .from("scheduled_notifications")
          .update(patch)
          .eq("id", row.id);
        return !error;
      } catch {
        return false;
      }
    };
    const settle = async (patch: Record<string, unknown>) => {
      if (!(await write(patch))) summary.unsettled += 1;
    };

    // The guardian's settings as they are now, not as they were when queued.
    let gate: Gate | null = null;
    try {
      gate = await gateFor(row.user_id, now);
    } catch {
      gate = null;
    }

    if (gate && gate.action === "blocked") {
      await settle({ status: "cancelled", last_error: gate.reason });
      await log(row, "skipped", gate.reason);
      summary.cancelled += 1;
      continue;
    }
    if (gate && gate.action === "queue") {
      // Still inside a quiet window: wait, and give back the attempt we took.
      await settle({ attempts: before, deliver_after: gate.deliverAfter, last_error: null });
      summary.rescheduled += 1;
      continue;
    }

    const giveUp = attempts >= MAX_ATTEMPTS;
    const retry = async (error: string) => {
      if (giveUp) {
        await settle({ status: "failed", last_error: error });
        await log(row, "failed", error);
        summary.failed += 1;
      } else {
        await settle({
          last_error: error,
          deliver_after: new Date(now.getTime() + backoffMs(attempts)).toISOString(),
        });
        summary.retrying += 1;
      }
    };

    if (!gate) {
      await retry("settings_lookup_failed");
      continue;
    }
    if (!configured) {
      await settle({ status: "failed", last_error: "not_configured" });
      await log(row, "failed", "not_configured");
      summary.failed += 1;
      continue;
    }

    let result: SendResult;
    try {
      result = await send(row);
    } catch (e) {
      result = { ok: false, error: String(e).slice(0, 300) };
    }
    if (result.ok) {
      // The push has gone: the write is tried twice, and the row is never sent again in this run.
      const sent = {
        status: "sent",
        sent_at: nowIso,
        last_error: result.recipients === 0 ? "no_subscribers" : null,
      };
      if (!(await write(sent)) && !(await write(sent))) summary.unsettled += 1;
      await log(
        row,
        result.recipients === 0 ? "skipped" : "sent",
        result.recipients === 0 ? "no_subscribers" : null,
      );
      summary.sent += 1;
    } else {
      await retry(result.error);
    }
  }

  // Monitoring signal: queued rows well past due mean the scheduler is behind.
  // A count only (no rows come back, nothing caps it), on the (status,
  // deliver_after) index. A read that fails leaves it null, never 0, and so does
  // a count that is not a whole number of rows (none, or NaN from an unreadable
  // Content-Range).
  try {
    const cutoff = new Date(now.getTime() - OVERDUE_AFTER_MS).toISOString();
    const { count, error: overdueError } = await admin
      .from("scheduled_notifications")
      .select("id", { count: "exact", head: true })
      .eq("status", "queued")
      .lte("deliver_after", cutoff);
    if (!overdueError && Number.isInteger(count) && count >= 0) summary.overdue = count;
  } catch {
    /* monitoring only: overdue stays null */
  }
  return summary;
}
