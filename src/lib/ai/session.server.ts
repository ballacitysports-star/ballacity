/**
 * Convenience wrapper used by every AI server function: opens the gate, runs the
 * work with a reserved job row, then closes the job out either way.
 *
 * Errors leave as user-safe text (`AiError.userMessage`) — raw provider bodies
 * and stack traces never reach a client. The error report still names what
 * failed, for example a database write inside the work (errorInsteadOf).
 */

import { errorInsteadOf } from "@/lib/error-report";
import type { AiFeature } from "./config";
import { AiError, toAiError } from "./errors";
import { assertAiAllowed, type AiSession } from "./gate.server";
import { failJob, finishJob, touchJob } from "./usage.server";

/**
 * How often a running job says it is alive. ai_reserve_quota stops counting a job whose heartbeat is 15 minutes old, so a
 * long provider call must not leave a live one silent.
 */
const JOB_HEARTBEAT_MS = 60_000;

export type AiSessionInput = {
  admin?: any;
  userId: string;
  feature: AiFeature;
  units?: number;
  relatedReelId?: string | null;
  inputSummary?: Record<string, unknown>;
};

export async function withAiSession<T>(
  input: AiSessionInput,
  fn: (session: AiSession) => Promise<T>,
): Promise<T> {
  let session: AiSession;
  try {
    session = await assertAiAllowed(
      {
        admin: input.admin,
        userId: input.userId,
        relatedReelId: input.relatedReelId ?? null,
        inputSummary: input.inputSummary,
      },
      input.feature,
      input.units ?? 1,
    );
  } catch (e) {
    const err = toAiError(e);
    // Denials are typed; the client sees only the friendly message.
    throw errorInsteadOf(e, err.userMessage);
  }

  const heartbeat = setInterval(
    () => void touchJob(session.admin, session.jobId),
    JOB_HEARTBEAT_MS,
  );
  try {
    const result = await fn(session);
    await finishJob(session.admin, session.jobId, { status: "succeeded" });
    return result;
  } catch (e) {
    const err = e instanceof AiError ? e : toAiError(e);
    await failJob(session.admin, session.jobId, err);
    throw errorInsteadOf(e, err.userMessage);
  } finally {
    clearInterval(heartbeat);
  }
}
