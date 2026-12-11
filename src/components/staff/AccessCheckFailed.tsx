import { ErrorState } from "@/components/ui/error-state";

/**
 * What a staff page shows when its access check failed (the role read errored, or the check could not be reached),
 * the first check or a later re-check alike. It is neither the console nor the "access required" refusal: a refusal
 * would send a real staff member home as if their role were gone. Try again runs the check again, and the page comes
 * back once the check says yes. While a check runs (`busy`), the button says "Retrying…" and is disabled.
 */
export function AccessCheckFailed({
  onRetry,
  busy = false,
}: {
  onRetry: () => void;
  busy?: boolean;
}) {
  return (
    <div className="page-shell py-6">
      <ErrorState
        className="rounded-lg px-4 py-5"
        title="We couldn't verify your access right now."
        description="It's usually temporary — try again in a moment."
        onRetry={onRetry}
        retryLabel={busy ? "Retrying…" : "Try again"}
        retryBusy={busy}
      />
    </div>
  );
}
