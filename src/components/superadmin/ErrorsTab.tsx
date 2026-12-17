import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { toast } from "sonner";
import { superadminListErrors } from "@/lib/error-report-admin.functions";
import { Button } from "@/components/ui/button";
import { ErrorState } from "@/components/ui/error-state";

/** The windows offered, in hours. "Last hour" is the one to read right after a publish. */
const WINDOWS = [
  { hours: 1, label: "Last hour" },
  { hours: 24, label: "Last day" },
  { hours: 7 * 24, label: "Last 7 days" },
  { hours: 30 * 24, label: "Last 30 days" },
] as const;

/**
 * P0-8: errors reported by the app (browser and server), grouped by fingerprint. Reports hold
 * no personal data; they are kept 30 days. "Last hour" with "Server only" answers "did the
 * publish break anything on the server": pages that failed to render (ssr), scheduled workers that
 * answered 500 (ssr too, P2-7a: the message starts with the job's name) and server functions that
 * failed (server_fn).
 */
export function ErrorsTab() {
  const list = useServerFn(superadminListErrors);
  const [hours, setHours] = useState<number>(7 * 24);
  const [serverOnly, setServerOnly] = useState(false);
  const q = useQuery({
    queryKey: ["superadmin-errors", hours, serverOnly],
    queryFn: () => list({ data: { hours, serverOnly } }),
  });

  // A failed Refresh keeps the last answer on screen with no alert, so say that it is the last one: after a publish,
  // an old "No errors reported" must not read as a new answer.
  const refresh = async () => {
    const r = await q.refetch();
    if (r.isError && r.data)
      toast.error("Couldn't refresh the error reports. Showing the last answer.");
  };

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        {WINDOWS.map((w) => (
          <Button
            key={w.hours}
            size="sm"
            variant={hours === w.hours ? "default" : "outline"}
            aria-pressed={hours === w.hours}
            onClick={() => setHours(w.hours)}
          >
            {w.label}
          </Button>
        ))}
        <Button
          size="sm"
          variant={serverOnly ? "default" : "outline"}
          aria-pressed={serverOnly}
          onClick={() => setServerOnly((on) => !on)}
        >
          Server only
        </Button>
        <Button size="sm" variant="ghost" disabled={q.isFetching} onClick={() => void refresh()}>
          Refresh
        </Button>
      </div>
      {serverOnly ? (
        <p className="text-xs text-muted-foreground">
          Server only: pages that failed to render (ssr), scheduled workers that failed (ssr, the
          message starts with the job) and server functions that failed (server_fn).
        </p>
      ) : null}
      {/* The all-clear comes only from an answer. A read still waiting (even offline) shows Loading, a failed one says
          so, and groups already on screen stay when a later refresh fails. */}
      {!q.data ? (
        q.isError ? (
          <ErrorState
            className="rounded-lg px-4 py-5"
            title="Couldn't load the error reports."
            description="It's usually temporary — try again in a moment."
            onRetry={() => void q.refetch()}
          />
        ) : (
          <p className="text-sm text-muted-foreground">Loading…</p>
        )
      ) : q.data.groups.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          {serverOnly
            ? "No server errors reported in this period."
            : "No errors reported in this period."}
        </p>
      ) : (
        <>
          <p className="text-xs text-muted-foreground">
            {q.data.total} reports
            {q.data.capped ? ` (showing the latest ${q.data.shown.toLocaleString("en-US")})` : ""},
            grouped by error. No personal data is stored.
          </p>
          <ul className="space-y-2">
            {q.data.groups.map((g) => (
              <li key={g.fingerprint} className="rounded-xl border border-border bg-surface p-3">
                <div className="flex items-start justify-between gap-3">
                  <code className="break-all text-xs">{g.message}</code>
                  <span className="shrink-0 rounded-full bg-muted px-2 py-0.5 text-xs font-semibold">
                    {g.count}×
                  </span>
                </div>
                <div className="mt-1 text-[11px] text-muted-foreground">
                  {g.route ?? "(no route)"} · {g.sources.join(", ")} · {g.kinds.join(", ")} ·{" "}
                  {g.signedInCount} signed in · last {new Date(g.lastAt).toLocaleString()}
                </div>
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}
