import { useCallback, useEffect, useRef, useState } from "react";
import { supabase } from "@/integrations/supabase/client";
import { withManagedProfileNames } from "@/lib/managed-profile-names";

export type LiveParticipant = {
  userId: string;
  joinedAt: string;
  displayName: string;
  avatarInitials: string;
  avatarUrl: string | null;
  username: string | null;
  position: string | null;
  /** Host-marked attendance: true = showed up, false = no-show, null = unmarked. */
  attended: boolean | null;
};

type Row = {
  user_id: string;
  created_at: string;
  position: string | null;
  attended?: boolean | null;
};

type ProfileRow = {
  id: string;
  display_name: string | null;
  username: string | null;
  avatar_initials: string | null;
  avatar_url: string | null;
};

function initialsFrom(name: string | null | undefined, fallback = "P"): string {
  const s = (name ?? "").trim();
  if (!s) return fallback;
  const parts = s.split(/\s+/);
  const letters = parts.length >= 2 ? parts[0][0] + parts[1][0] : s.slice(0, 2);
  return letters.toUpperCase();
}

async function fetchProfiles(userIds: string[]): Promise<Map<string, ProfileRow>> {
  const map = new Map<string, ProfileRow>();
  if (userIds.length === 0) return map;
  const { data } = await supabase
    .from("profiles")
    .select("id, display_name, username, avatar_initials, avatar_url")
    .in("id", userIds);
  // A block or suspension hides a row. The game's host still gets the name of
  // everyone on their roster; anyone else gets nothing more ("Player").
  const rows = await withManagedProfileNames(supabase, userIds, data);
  rows.forEach((p) => map.set(p.id, p as ProfileRow));
  return map;
}

function toParticipant(row: Row, profile: ProfileRow | undefined): LiveParticipant {
  const displayName = profile?.display_name ?? "Player";
  return {
    userId: row.user_id,
    joinedAt: row.created_at,
    displayName,
    avatarInitials: profile?.avatar_initials || initialsFrom(displayName),
    avatarUrl: profile?.avatar_url ?? null,
    username: profile?.username ?? null,
    position: row.position ?? null,
    attended: row.attended ?? null,
  };
}

/**
 * How long a failed roster read waits before it is sent once more. A degraded server can fail the first read of a
 * page; without a second one the roster stayed empty until the change stream's SUBSCRIBED reload, which a slow server
 * can take many seconds to send.
 */
export const ROSTER_RETRY_MS = 1500;

/**
 * Live participant list for a single game. Fetches confirmed players from
 * `game_participants`, enriches them with `profiles`, and subscribes to
 * INSERT/DELETE events (any user, any device) so the roster updates in
 * real time when someone joins or leaves.
 */
export function useLiveParticipants(gameId: string | undefined): {
  participants: LiveParticipant[];
  /**
   * Everyone the newest full read that answered found, or null before the first one has. A failed read changes nothing.
   * Without it an empty list says nothing: it is empty while loading, and for a viewer who may not read the roster.
   */
  answerIds: ReadonlySet<string> | null;
  loading: boolean;
  refetch: () => Promise<void>;
  removeLocal: (userId: string) => void;
} {
  const reloadRef = useRef<() => Promise<void>>(async () => {});
  const [participants, setParticipants] = useState<LiveParticipant[]>([]);
  const [answerIds, setAnswerIds] = useState<ReadonlySet<string> | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    setAnswerIds(null);
    if (!gameId) {
      setParticipants([]);
      setLoading(false);
      return;
    }
    let cancelled = false;
    // Loads, numbered as they are sent. Several can be out at once (the load on mount and the reload on SUBSCRIBED,
    // say) and they can answer in either order: an answer from a load sent earlier is older and must not replace a
    // later one's.
    let loadsSent = 0;
    let newestLoadApplied = 0;

    const read = () =>
      supabase
        .from("game_participants")
        .select("user_id, created_at, position, attended")
        .eq("game_id", gameId)
        .order("created_at", { ascending: true });

    const load = async () => {
      const loadNo = ++loadsSent;
      let { data, error } = await read();

      if (cancelled) return;
      if (error) {
        // Read once more after a moment, keeping this load's number. A newer load sent meanwhile reads for itself,
        // and sets loading when it answers, so this one leaves everything to it.
        await new Promise((resolve) => setTimeout(resolve, ROSTER_RETRY_MS));
        if (cancelled || loadNo !== loadsSent) return;
        ({ data, error } = await read());
        if (cancelled) return;
      }
      if (error) {
        setLoading(false);
        return;
      }
      const rows = (data ?? []) as Row[];
      const profiles = await fetchProfiles(rows.map((r) => r.user_id));
      if (cancelled || loadNo < newestLoadApplied) return;
      newestLoadApplied = loadNo;
      // Replace wholesale: this is the authoritative snapshot. Any realtime
      // deltas that arrived during the fetch will be reapplied on the next
      // event; the SUBSCRIBED-triggered reload guarantees we can't miss one.
      setParticipants(rows.map((r) => toParticipant(r, profiles.get(r.user_id))));
      setAnswerIds(new Set(rows.map((r) => r.user_id)));
      setLoading(false);
    };
    reloadRef.current = load;
    // Load at once, so the roster shows without waiting for the change stream: with wait (below), SUBSCRIBED comes
    // only when the server is streaming changes, which a slow server can take seconds to confirm. The reload on
    // SUBSCRIBED is sent after this load, so its answer is the newer one and wins whichever arrives first.
    void load();

    // Then subscribe, and fetch the snapshot again on every SUBSCRIBED ack (initial
    // connect AND every reconnect after a network flap). This closes the race
    // where an INSERT/DELETE fires between the first SELECT and the subscribe
    // ack, and it re-syncs after transient disconnects that would otherwise drop
    // events silently.
    const channel = supabase
      // Hold SUBSCRIBED until the server is streaming changes, so the reload on it runs once they flow.
      .channel(`game_participants:roster:${gameId}`, {
        config: { postgres_changes_options: { wait: true } },
      })
      .on(
        "postgres_changes",
        {
          event: "INSERT",
          schema: "public",
          table: "game_participants",
          filter: `game_id=eq.${gameId}`,
        },
        async (payload) => {
          const row = payload.new as Row;
          const profiles = await fetchProfiles([row.user_id]);
          if (cancelled) return;
          setParticipants((prev) => {
            if (prev.some((p) => p.userId === row.user_id)) return prev;
            return [...prev, toParticipant(row, profiles.get(row.user_id))];
          });
          // The viewer just took a place: the rows that row-level security hid from them until now
          // (only the host and the game's own players can read the roster) are readable, so load it all.
          const { data: auth } = await supabase.auth.getSession();
          if (!cancelled && auth.session?.user.id === row.user_id) void reloadRef.current();
        },
      )
      .on(
        "postgres_changes",
        {
          event: "UPDATE",
          schema: "public",
          table: "game_participants",
          filter: `game_id=eq.${gameId}`,
        },
        async (payload) => {
          const row = payload.new as Row;
          const profiles = await fetchProfiles([row.user_id]);
          if (cancelled) return;
          setParticipants((prev) =>
            prev.map((p) =>
              p.userId === row.user_id ? toParticipant(row, profiles.get(row.user_id)) : p,
            ),
          );
        },
      )
      .on(
        "postgres_changes",
        {
          event: "DELETE",
          schema: "public",
          table: "game_participants",
          filter: `game_id=eq.${gameId}`,
        },
        (payload) => {
          const old = payload.old as Partial<Row>;
          if (!old.user_id) {
            // Replica identity may not include user_id — fall back to a full
            // resync so the row disappears everywhere.
            void reloadRef.current();
            return;
          }
          setParticipants((prev) => prev.filter((p) => p.userId !== old.user_id));
        },
      )
      .subscribe((status) => {
        if (cancelled) return;
        if (status === "SUBSCRIBED") {
          // Initial connect + every reconnect: reload the authoritative list.
          void reloadRef.current();
        }
      });

    return () => {
      cancelled = true;
      try {
        supabase.removeChannel(channel);
      } catch {
        /* ignore */
      }
    };
  }, [gameId]);

  const refetch = useCallback(async () => {
    await reloadRef.current();
  }, []);

  const removeLocal = useCallback((userId: string) => {
    setParticipants((prev) => prev.filter((p) => p.userId !== userId));
  }, []);

  return { participants, answerIds, loading, refetch, removeLocal };
}
