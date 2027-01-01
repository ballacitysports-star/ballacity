import type { ReactNode } from "react";
import { AlertTriangle } from "lucide-react";
import { cn } from "@/lib/utils";

/**
 * The one error state.
 *
 * Shows a human sentence and at most two next steps. Raw error text stays out
 * of the UI: it is useful in the console, never on screen, so `detail` is
 * rendered only when a caller passes something already written for a person.
 */
export function ErrorState({
  title = "Something went wrong",
  description = "This didn't load. It's usually temporary — try again in a moment.",
  detail,
  onRetry,
  retryLabel = "Try again",
  retryBusy = false,
  secondaryAction,
  className,
}: {
  title?: ReactNode;
  description?: ReactNode;
  /** Extra human-readable context. Never pass a raw exception message. */
  detail?: ReactNode;
  onRetry?: () => void;
  retryLabel?: string;
  /** The retry is running: the button is disabled until it answers. */
  retryBusy?: boolean;
  /** A link or button — "Go back", "Contact support". */
  secondaryAction?: ReactNode;
  className?: string;
}) {
  return (
    <div
      role="alert"
      className={cn(
        "rounded-3xl border border-border bg-surface px-6 py-10 text-center",
        className,
      )}
    >
      <div className="mx-auto mb-4 grid h-12 w-12 place-items-center rounded-2xl bg-coral/15 text-coral">
        <AlertTriangle className="h-6 w-6" aria-hidden />
      </div>
      <p className="font-semibold text-pretty">{title}</p>
      <p className="mx-auto mt-1.5 max-w-sm text-sm text-muted-foreground text-pretty">
        {description}
      </p>
      {detail ? <p className="mt-2 text-xs text-muted-foreground text-pretty">{detail}</p> : null}
      {onRetry || secondaryAction ? (
        <div className="mt-5 flex flex-wrap items-center justify-center gap-2">
          {onRetry ? (
            <button
              type="button"
              onClick={onRetry}
              disabled={retryBusy}
              aria-busy={retryBusy || undefined}
              className="min-h-11 rounded-full bg-lime px-5 py-2.5 text-sm font-bold text-primary-foreground disabled:cursor-not-allowed disabled:opacity-60"
            >
              {retryLabel}
            </button>
          ) : null}
          {secondaryAction}
        </div>
      ) : null}
    </div>
  );
}

/**
 * The small version, for a list that keeps showing what it already had: one line says what could not be loaded, beside
 * the same Try again.
 */
export function ErrorLine({
  children,
  onRetry,
  retryBusy = false,
  className,
}: {
  children: ReactNode;
  onRetry: () => void;
  retryBusy?: boolean;
  className?: string;
}) {
  return (
    <div
      role="alert"
      className={cn(
        "flex items-center justify-between gap-3 rounded-2xl border border-border bg-surface px-4 py-1 text-xs text-muted-foreground",
        className,
      )}
    >
      <span>{children}</span>
      <button
        type="button"
        onClick={onRetry}
        disabled={retryBusy}
        aria-busy={retryBusy || undefined}
        className="min-h-11 shrink-0 px-2 font-semibold text-foreground underline disabled:cursor-not-allowed disabled:opacity-60"
      >
        Try again
      </button>
    </div>
  );
}

/** Above a list whose read failed: one line when what was there still shows, else the full error. */
export function ListError({
  failed,
  hasRows,
  title,
  onRetry,
  retryBusy,
  className,
}: {
  failed: boolean;
  hasRows: boolean;
  title: string;
  onRetry: () => void;
  retryBusy?: boolean;
  className?: string;
}) {
  if (!failed) return null;
  return hasRows ? (
    <ErrorLine className={cn("mb-3", className)} onRetry={onRetry} retryBusy={retryBusy}>
      {title}
    </ErrorLine>
  ) : (
    <ErrorState
      title={title}
      description="It's usually temporary — try again in a moment."
      onRetry={onRetry}
      retryBusy={retryBusy}
      className={className}
    />
  );
}
