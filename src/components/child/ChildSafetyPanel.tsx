import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { toast } from "sonner";
import {
  childSafetyOverview,
  resolveAgeReview,
  resolveParentRequest,
  type ChildSafetyOverview,
} from "@/lib/child-safety.functions";
import { CHILD_POLICY_DISCLAIMER, COHORT_META, parseCohort } from "@/lib/child-policy";
import { useAuth } from "@/hooks/use-auth";
import {
  AGE_REVIEW_FAILED,
  MODERATOR_CHECK_FAILED,
  NOT_A_MODERATOR,
  PARENT_REQUEST_FAILED,
  PARENT_REQUEST_GONE,
  Refusal,
  answerOrRefusal,
  isChildSafetyRefusal,
} from "@/lib/child-safety-refusal";
import { errorCode, errorText, userErrorMessage } from "@/lib/user-error";
import { Button } from "@/components/ui/button";
import { ErrorState } from "@/components/ui/error-state";
import { BirthdayCorrectionQueue } from "@/components/child/BirthdayCorrectionQueue";
import { AdminFamilyPanel } from "@/components/child/AdminFamilyPanel";

/** The sentences resolveAgeReview and resolveParentRequest throw themselves; shown as they are. */
const OWN_QUEUE_SENTENCES: ReadonlySet<string> = new Set([
  NOT_A_MODERATOR,
  MODERATOR_CHECK_FAILED,
  AGE_REVIEW_FAILED,
  PARENT_REQUEST_FAILED,
  PARENT_REQUEST_GONE,
]);

/** Staff-facing error text: our own sentence, else the plain sentence plus the error's code for support. */
function queueErrorMessage(e: unknown, fallback: string): string {
  const text = errorText(e) ?? "";
  if (OWN_QUEUE_SENTENCES.has(text)) return text;
  const code = errorCode(e);
  return `${userErrorMessage(e, fallback)}${code ? ` (${code})` : ""}`;
}

function Stat({ label, value }: { label: string; value: number | string }) {
  return (
    <div className="rounded-xl border border-border bg-surface p-3">
      <div className="text-xs text-muted-foreground">{label}</div>
      <div className="text-xl font-bold tabular-nums">{value}</div>
    </div>
  );
}

/**
 * Child-safety queues (birthday corrections, consent, age reviews, guardian
 * requests). Shared by /admin/child-safety and the superadmin Youth tab; the
 * server functions enforce the moderator/superadmin check.
 */
export function ChildSafetyPanel() {
  const fetchOverview = useServerFn(childSafetyOverview);
  const clearReview = useServerFn(resolveAgeReview);
  const resolveRequest = useServerFn(resolveParentRequest);
  const qc = useQueryClient();
  const { user, loading } = useAuth();
  // Whose queues these are. The read is keyed by the signed-in account, so one account's cached queues (minors' names,
  // cohorts, guardian requests) are never drawn for another account signed in later on this device. Until auth has
  // resolved to an account nothing is read, and the panel says Loading….
  const userId = loading ? null : (user?.id ?? null);

  const query = useQuery({
    queryKey: ["admin-child-safety", userId],
    queryFn: () =>
      answerOrRefusal(() => fetchOverview() as Promise<ChildSafetyOverview>, isChildSafetyRefusal),
    enabled: userId !== null,
    // A refusal is an answer, shown at once; a failed read is retried (with backoff) while the panel says Loading….
    retry: 3,
  });

  // The prefix: the signed-in account's read is refetched; any other account's cached read is only marked stale.
  const refresh = () => void qc.invalidateQueries({ queryKey: ["admin-child-safety"] });

  // Rows with a write in flight: their buttons are disabled until it answers, so nothing is sent twice.
  const [pending, setPending] = useState<ReadonlySet<string>>(() => new Set());
  // Rows whose write went through, with the queues' answer they were drawn from: they stay disabled until the queues
  // answer again, so a row already handled is not sent twice while the refetch is out (or after it fails).
  const [done, setDone] = useState<ReadonlyMap<string, number>>(() => new Map());
  const busy = (row: string) => pending.has(row) || done.get(row) === query.dataUpdatedAt;
  const write = async (row: string, save: () => Promise<unknown>, ok: string, fallback: string) => {
    setPending((rows) => new Set(rows).add(row));
    try {
      await save();
      const answeredAt = qc.getQueryState(["admin-child-safety", userId])?.dataUpdatedAt ?? 0;
      setDone((rows) => new Map(rows).set(row, answeredAt));
      toast.success(ok);
      refresh();
    } catch (e) {
      // A failed write says so, and is never shown as done.
      toast.error(queueErrorMessage(e, fallback));
      // A request that is gone is stale on screen: read the queues again so it goes away.
      if (errorText(e) === PARENT_REQUEST_GONE) refresh();
    } finally {
      setPending((rows) => {
        const next = new Set(rows);
        next.delete(row);
        return next;
      });
    }
  };

  // A refusal replaces queues already on screen, and stays when a later refresh fails; only a new answer lifts it.
  if (query.data instanceof Refusal) {
    return (
      <p className="text-sm text-muted-foreground">
        Not authorized — this section is restricted to moderators and administrators.
      </p>
    );
  }

  const data = query.data;

  return (
    <div>
      {!data ? (
        // A failed refresh keeps the queues on screen; with none yet, it offers Try again, never an empty queue.
        query.isError ? (
          <ErrorState
            className="mt-5 rounded-lg px-4 py-5"
            title="Couldn't load the child-safety queues."
            description="It's usually temporary — try again in a moment."
            onRetry={() => void query.refetch()}
          />
        ) : (
          <p className="mt-6 page-subtitle">Loading…</p>
        )
      ) : (
        <>
          <section className="mt-5">
            <h2 className="section-title">Accounts by age group</h2>
            <div className="mt-2 grid grid-cols-2 gap-2 sm:grid-cols-3">
              {Object.entries(data.cohortCounts).map(([cohort, count]) => (
                <Stat key={cohort} label={COHORT_META[parseCohort(cohort)].short} value={count} />
              ))}
            </div>
          </section>

          <AdminFamilyPanel />

          <BirthdayCorrectionQueue />

          <section className="mt-5">
            <h2 className="section-title">Parental consent</h2>
            <div className="mt-2 grid grid-cols-2 gap-2 sm:grid-cols-3">
              {["required", "pending", "approved", "revoked", "expired"].map((s) => (
                <Stat key={s} label={s} value={data.consentCounts[s] ?? 0} />
              ))}
            </div>
          </section>

          <section className="mt-5 rounded-2xl border border-border bg-surface p-4">
            <h2 className="section-title">Age changes awaiting review</h2>
            {data.ageReviews.length === 0 ? (
              <p className="mt-1 text-xs text-muted-foreground">Nothing to review.</p>
            ) : (
              <ul className="mt-2 space-y-2">
                {data.ageReviews.map((r) => (
                  <li key={r.userId} className="flex items-center justify-between gap-2 text-xs">
                    <span className="min-w-0 truncate">
                      {r.displayName} · currently {COHORT_META[r.cohort].short}
                    </span>
                    <span className="flex gap-1">
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={busy(`review:${r.userId}`)}
                        onClick={() =>
                          void write(
                            `review:${r.userId}`,
                            () => clearReview({ data: { userId: r.userId, approve: true } }),
                            "Age change applied",
                            AGE_REVIEW_FAILED,
                          )
                        }
                      >
                        Approve
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={busy(`review:${r.userId}`)}
                        onClick={() =>
                          void write(
                            `review:${r.userId}`,
                            () => clearReview({ data: { userId: r.userId, approve: false } }),
                            "Kept the restricted age group",
                            AGE_REVIEW_FAILED,
                          )
                        }
                      >
                        Keep restricted
                      </Button>
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section className="mt-5 rounded-2xl border border-border bg-surface p-4">
            <h2 className="section-title">Guardian requests</h2>
            {data.openRequests.length === 0 ? (
              <p className="mt-1 text-xs text-muted-foreground">No open requests.</p>
            ) : (
              <ul className="mt-2 space-y-2">
                {data.openRequests.map((r) => (
                  <li
                    key={r.id}
                    className="rounded-xl border border-border bg-background p-2 text-xs"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-semibold capitalize">{r.kind.replace("_", " ")}</span>
                      <span className="text-muted-foreground">{r.status}</span>
                    </div>
                    {r.details ? <p className="mt-1 text-muted-foreground">{r.details}</p> : null}
                    <div className="mt-2 flex gap-1">
                      {(["in_progress", "completed", "denied"] as const).map((s) => (
                        <Button
                          key={s}
                          size="sm"
                          variant="outline"
                          disabled={busy(`request:${r.id}`)}
                          onClick={() =>
                            void write(
                              `request:${r.id}`,
                              () => resolveRequest({ data: { id: r.id, status: s } }),
                              "Request updated",
                              PARENT_REQUEST_FAILED,
                            )
                          }
                        >
                          {s.replace("_", " ")}
                        </Button>
                      ))}
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section className="mt-5 rounded-2xl border border-border bg-surface p-4 text-xs text-muted-foreground">
            <h2 className="section-title text-foreground">Active policy</h2>
            <ul className="mt-2 space-y-1">
              <li>Child cohort: up to age {data.policy.childMaxAge}</li>
              <li>
                Younger teen cohort: {data.policy.childMaxAge + 1}–{data.policy.teenMidMaxAge}
              </li>
              <li>Adult at: {data.policy.adultAge}</li>
              <li>Parental consent required up to age {data.policy.parentalConsentMaxAge}</li>
              <li>Default jurisdiction: {data.policy.jurisdiction}</li>
              <li>
                Biometric age estimation:{" "}
                {data.policy.biometricAgeEstimationEnabled ? "enabled" : "disabled"} (legal decision
                required before enabling)
              </li>
            </ul>
          </section>
        </>
      )}

      <p className="mt-6 text-[11px] leading-relaxed text-muted-foreground">
        {CHILD_POLICY_DISCLAIMER}
      </p>
    </div>
  );
}
