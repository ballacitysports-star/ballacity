import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { supabase } from "@/integrations/supabase/client";
import { fetchProfileNameBits } from "@/lib/managed-profile-names";
import { hostAllowAskAgain, hostListAskLimited } from "@/lib/payments";
import { userErrorMessage } from "@/lib/user-error";

type AskLimitedRow = { id: string; name: string; when: string };

/** "Dec 6, 6:00 PM": the player's last ask, which also tells apart rows with the same name. */
function askedWhen(iso: string | null): string {
  if (!iso) return "";
  const d = new Date(iso);
  return Number.isNaN(+d)
    ? ""
    : d.toLocaleString("en-US", {
        month: "short",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
      });
}

/**
 * The host's "At the ask limit" list (host_ask_limited_players): players who used all their asks for this game and
 * have no request row, so the request list does not show them. A player who cancelled their own third ask is the
 * usual case; without this list the host could not find them, and "Let them ask again" (host_allow_ask_again) is
 * their only way back short of an invitation (owner decision 2026-12-06: nobody is locked out for good). The server
 * leaves out removed players and blocks either way. A player whose name the host cannot read (a private profile, or a
 * name read that failed) is still listed, as "Player", the way their request row showed them: unlike
 * RemovedPlayersSection, this list is their only way back, so leaving them out would lock them out. A name read once is
 * kept when a later read fails. Nothing shows while it loads, when there are none or when the first read failed; a
 * failed refresh of the list keeps the last list (react-query keeps it).
 *
 * The game page renders it for the host only. `requestsKey` follows the host's request list: a player who cancels
 * their own third ask drops off it, and this list is read again.
 */
export function AskLimitedPlayersSection({
  gameId,
  requestsKey,
}: {
  gameId: string;
  /** Changes when the host's request list does; the list is read again then. */
  requestsKey?: string;
}) {
  const qc = useQueryClient();
  const [busy, setBusy] = useState<string | null>(null);
  const queryKey = useMemo(() => ["game-ask-limited", gameId] as const, [gameId]);

  const limited = useQuery({
    queryKey,
    queryFn: async () => {
      const rows = await hostListAskLimited(gameId);
      const bits = await Promise.all(rows.map((r) => fetchProfileNameBits(supabase, r.player_id)));
      // fetchProfileNameBits answers null both for a profile the host cannot read and for a failed read, so a name
      // this list already showed is kept rather than lost to a blip.
      const known = new Map(
        (qc.getQueryData<AskLimitedRow[]>(queryKey) ?? []).map((p) => [p.id, p.name] as const),
      );
      return rows.map((r, i): AskLimitedRow => ({
        id: r.player_id,
        name: bits[i]?.display_name ?? known.get(r.player_id) ?? "Player",
        when: askedWhen(r.last_ask_at),
      }));
    },
    staleTime: 15_000,
  });

  // Read again when the request list changes, not on the first render (the query reads then).
  const lastRequestsKey = useRef(requestsKey);
  useEffect(() => {
    if (lastRequestsKey.current === requestsKey) return;
    lastRequestsKey.current = requestsKey;
    void qc.invalidateQueries({ queryKey });
  }, [requestsKey, qc, queryKey]);

  const people = useMemo(() => {
    const rows = limited.data ?? [];
    // Two players may share a display name ("Player" for every name the host cannot read): those rows say when they
    // last asked, and rows still alike (no ask time, or the same minute) are numbered, so each button has its own name.
    const count = (keys: string[]) => {
      const m = new Map<string, number>();
      for (const k of keys) m.set(k, (m.get(k) ?? 0) + 1);
      return m;
    };
    const names = count(rows.map((p) => p.name));
    const base = rows.map((p) =>
      (names.get(p.name) ?? 0) > 1 && p.when
        ? `Let ${p.name} ask again, last asked ${p.when}`
        : `Let ${p.name} ask again`,
    );
    const labels = count(base);
    const nth = new Map<string, number>();
    return rows.map((p, i) => {
      const total = labels.get(base[i]) ?? 1;
      if (total < 2) return { ...p, label: base[i] };
      const n = (nth.get(base[i]) ?? 0) + 1;
      nth.set(base[i], n);
      return { ...p, label: `${base[i]} (${n} of ${total})` };
    });
  }, [limited.data]);

  if (people.length === 0) return null;

  const allowAskAgain = async (id: string, name: string) => {
    setBusy(id);
    try {
      const { ok } = await hostAllowAskAgain(gameId, id);
      if (ok) {
        toast.success(`${name} can ask again`, {
          description: "They can send their request again now.",
        });
      } else {
        toast.error(`${name} was removed from this game`, {
          description: "To let them back, invite them.",
        });
      }
      // Either way the row's state changed on the server: the reset player, or the removed one, drops out.
      await qc.invalidateQueries({ queryKey });
    } catch (e: unknown) {
      toast.error(userErrorMessage(e, "Couldn't let this player ask again. Please try again."));
    } finally {
      setBusy(null);
    }
  };

  return (
    <div data-testid="ask-limited-section">
      <h3 id="ask-limited-players" className="text-xs font-bold uppercase text-muted-foreground">
        At the ask limit
      </h3>
      <p className="mt-1 text-xs text-muted-foreground">
        These players used all 3 requests for this game and can't ask again unless you let them.
      </p>
      <ul className="mt-2 space-y-2" aria-labelledby="ask-limited-players">
        {people.map((p) => (
          <li
            key={p.id}
            className="flex min-h-11 items-center justify-between gap-3 rounded-2xl border border-border px-3 py-2 text-sm"
          >
            <span className="min-w-0">
              <span className="block truncate font-semibold">{p.name}</span>
              {p.when && (
                <span className="block truncate text-xs text-muted-foreground">
                  Last asked {p.when}
                </span>
              )}
            </span>
            <Button
              size="sm"
              variant="outline"
              className="h-11 shrink-0 rounded-full px-3 text-xs"
              disabled={busy === p.id}
              aria-label={p.label}
              onClick={() => void allowAskAgain(p.id, p.name)}
            >
              Let them ask again
            </Button>
          </li>
        ))}
      </ul>
    </div>
  );
}
