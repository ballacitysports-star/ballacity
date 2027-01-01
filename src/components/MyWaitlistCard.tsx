import { useEffect, useState } from "react";
import { Link } from "@tanstack/react-router";
import { ListOrdered } from "lucide-react";
import { supabase } from "@/integrations/supabase/client";
import type { WaitlistEntry } from "@/lib/waitlist-store";
import { WaitlistStatusPill } from "@/components/WaitlistManager";
import { ErrorLine } from "@/components/ui/error-state";

/**
 * "My waitlist" card: positions the signed-in user is waiting on, with the host's approval status (waiting /
 * approved / declined). Me passes the rows its "Upcoming" list does not already show as Waitlisted (a declined one,
 * one for a game that is over, and a leftover row for another position of a game they are already in, host or asked
 * to join), so no row is shown twice and none is lost. Such a game can appear in both: under Upcoming with its label,
 * and here with the position still waited on.
 *
 * Me reads the waitlist, and says here when that failed. The rows it already has stay, also while it reads again.
 */
export function MyWaitlistCard({
  entries,
  failed,
  onRetry,
}: {
  entries: WaitlistEntry[];
  /** The waitlist could not be read: no rows is then not "on no waitlist". */
  failed: boolean;
  onRetry: () => void;
}) {
  const [titles, setTitles] = useState<Record<string, string>>({});
  const ids = entries.map((e) => e.gameId).join(",");

  useEffect(() => {
    const gameIds = ids ? Array.from(new Set(ids.split(","))) : [];
    if (gameIds.length === 0) {
      setTitles({});
      return;
    }
    let cancelled = false;
    void (async () => {
      const { data } = await supabase.from("hosted_games").select("id, title").in("id", gameIds);
      if (cancelled || !data) return;
      const next: Record<string, string> = {};
      for (const g of data as Array<{ id: string; title: string }>) next[g.id] = g.title;
      setTitles(next);
    })();
    return () => {
      cancelled = true;
    };
  }, [ids]);

  if (failed && entries.length === 0)
    return (
      <ErrorLine className="mt-8" onRetry={onRetry}>
        Couldn't load your waitlist spots.
      </ErrorLine>
    );
  if (entries.length === 0) return null;

  return (
    <section className="mt-8">
      <div className="mb-3 flex items-center gap-2">
        <span className="grid h-8 w-8 place-items-center rounded-2xl border border-coral/30 bg-coral/10 text-coral">
          <ListOrdered className="h-4 w-4" />
        </span>
        <div>
          <h2 className="section-eyebrow text-foreground">My waitlist</h2>
          <p className="text-[10px] text-muted-foreground">Approval status from each host</p>
        </div>
      </div>
      {failed && (
        <ErrorLine className="mb-3" onRetry={onRetry}>
          Couldn't load your waitlist spots.
        </ErrorLine>
      )}
      <div className="space-y-2">
        {entries.map((e) => (
          <Link
            key={e.id}
            to="/games/$gameId"
            params={{ gameId: e.gameId }}
            className="flex items-center justify-between gap-3 rounded-2xl border border-border bg-surface p-3 transition-colors hover:border-coral/40"
          >
            <div className="min-w-0">
              <div className="truncate text-sm font-semibold">{titles[e.gameId] ?? "Game"}</div>
              <div className="text-[11px] text-muted-foreground">
                {e.position}
                {e.status === "approved"
                  ? " · spot offered — open the game to claim it"
                  : e.status === "declined"
                    ? " · host declined this request"
                    : " · waiting for the host"}
              </div>
            </div>
            <WaitlistStatusPill status={e.status} />
          </Link>
        ))}
      </div>
    </section>
  );
}
