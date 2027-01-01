import { useCallback, useEffect, useRef, useState } from "react";
import { supabase } from "@/integrations/supabase/client";
import { getCurrentUserId, readCurrentUserId } from "@/lib/current-user-id";
import { liveChannel, onLive } from "@/lib/realtime-channel";

export type WaitlistStatus = "waiting" | "approved" | "declined";

export type WaitlistEntry = {
  id: string;
  gameId: string;
  position: string;
  userId: string;
  createdAt: string;
  status: WaitlistStatus;
  reviewedAt: string | null;
};

type Row = {
  id: string;
  game_id: string;
  position: string;
  user_id: string;
  created_at: string;
  status?: string | null;
  reviewed_at?: string | null;
};

function toEntry(r: Row): WaitlistEntry {
  return {
    id: r.id,
    gameId: r.game_id,
    position: r.position,
    userId: r.user_id,
    createdAt: r.created_at,
    status: (r.status as WaitlistStatus | null) ?? "waiting",
    reviewedAt: r.reviewed_at ?? null,
  };
}

/**
 * Live waitlist for one game. Fetches on mount and subscribes to
 * INSERT/UPDATE/DELETE so counts and viewer status stay in sync, and fetches
 * again on every SUBSCRIBED.
 */
export function useGameWaitlist(gameId: string | undefined): {
  entries: WaitlistEntry[];
  loading: boolean;
} {
  const [entries, setEntries] = useState<WaitlistEntry[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    if (!gameId) {
      setEntries([]);
      setLoading(false);
      return;
    }
    let cancelled = false;
    // Loads, numbered as they are sent. The load on mount and the one on SUBSCRIBED can both be out and answer in
    // either order: an answer from a load sent earlier is older and must not replace a later one's.
    let loadsSent = 0;
    let newestLoadApplied = 0;

    const load = async () => {
      const loadNo = ++loadsSent;
      const { data, error } = await supabase
        .from("game_position_waitlist")
        .select("id, game_id, position, user_id, created_at, status, reviewed_at")
        .eq("game_id", gameId)
        .order("created_at", { ascending: true });
      if (cancelled) return;
      if (!error && data) {
        if (loadNo < newestLoadApplied) return;
        newestLoadApplied = loadNo;
        setEntries((data as Row[]).map(toEntry));
      }
      setLoading(false);
    };
    void load();

    // game_position_waitlist is in the supabase_realtime publication, so the join can wait for the change stream.
    const channel = liveChannel(`game_position_waitlist:${gameId}`)
      .on(
        "postgres_changes",
        {
          event: "INSERT",
          schema: "public",
          table: "game_position_waitlist",
          filter: `game_id=eq.${gameId}`,
        },
        (payload) => {
          const row = payload.new as Row;
          setEntries((prev) =>
            prev.some((e) => e.id === row.id) ? prev : [...prev, toEntry(row)],
          );
        },
      )
      .on(
        "postgres_changes",
        {
          event: "UPDATE",
          schema: "public",
          table: "game_position_waitlist",
          filter: `game_id=eq.${gameId}`,
        },
        (payload) => {
          const row = payload.new as Row;
          setEntries((prev) => prev.map((e) => (e.id === row.id ? toEntry(row) : e)));
        },
      )
      .on(
        "postgres_changes",
        {
          event: "DELETE",
          schema: "public",
          table: "game_position_waitlist",
          filter: `game_id=eq.${gameId}`,
        },
        (payload) => {
          const old = payload.old as Partial<Row>;
          if (!old.id) return;
          setEntries((prev) => prev.filter((e) => e.id !== old.id));
        },
      )
      // The changes are applied as deltas, so one made before they were live (after the load on mount read the
      // list) would be missing for good: load the whole list again on every SUBSCRIBED, rejoins after a drop included.
      .subscribe(onLive(() => void load()));

    return () => {
      cancelled = true;
      try {
        supabase.removeChannel(channel);
      } catch {
        /* ignore */
      }
    };
  }, [gameId]);

  return { entries, loading };
}

export async function joinWaitlist(gameId: string, position: string): Promise<void> {
  const uid = await getCurrentUserId();
  if (!uid) throw new Error("Sign in to join the waitlist.");
  const { error } = await supabase.from("game_position_waitlist").insert({
    game_id: gameId,
    position,
    user_id: uid,
  });
  // Duplicate = already on the list; treat as success.
  if (error && error.code !== "23505") throw error;
}

/**
 * Takes the signed-in member off one position's waitlist. Throws when there is no session or the delete fails, so
 * the caller never says "Removed". RLS lets a member delete their own rows, so no row matched means they were not on
 * it: already removed.
 */
export async function leaveWaitlist(gameId: string, position: string): Promise<void> {
  const uid = await getCurrentUserId();
  if (!uid) throw new Error("AUTH_REQUIRED");
  const { error } = await supabase
    .from("game_position_waitlist")
    .delete()
    .eq("game_id", gameId)
    .eq("position", position)
    .eq("user_id", uid);
  if (error) throw error;
}

/** Host action: approve or decline a waitlist entry as slots free up. */
export async function reviewWaitlistEntry(
  entryId: string,
  status: Exclude<WaitlistStatus, "waiting">,
): Promise<void> {
  const { data } = await supabase.auth.getUser();
  const uid = data.user?.id;
  if (!uid) throw new Error("Sign in to review the waitlist.");
  const { error } = await supabase
    .from("game_position_waitlist")
    .update({ status, reviewed_at: new Date().toISOString(), reviewed_by: uid })
    .eq("id", entryId);
  if (error) throw error;
}

/**
 * The signed-in user's waitlist entries across all games, with status.
 *
 * A read that failed is not an empty waitlist: `failed` says so, and `reload` reads again, so a list built on these
 * entries never tells a member who is waiting somewhere that they are not. A failed read is also sent again when the
 * connection comes back.
 *
 * A page that can stay up while the account changes passes the member it shows. When that member changes, the
 * previous one's rows go at once and the new one's are read; and a session that is not theirs (or none at all) is a
 * failed read, never "on no waitlist".
 */
export function useMyWaitlist(userId?: string): {
  entries: WaitlistEntry[];
  loading: boolean;
  /** The last read failed, so `entries` is not known to be the member's whole waitlist. */
  failed: boolean;
  /** Read again, after a failure. */
  reload: () => void;
} {
  const [entries, setEntries] = useState<WaitlistEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const readFor = useRef(userId);

  useEffect(() => {
    if (readFor.current !== userId) {
      readFor.current = userId;
      setEntries([]);
      setLoading(true);
      setFailed(false);
    }
    let cancelled = false;
    const load = async () => {
      try {
        // Rejects when the session could not be read (readCurrentUserId): that is a failed read, caught below,
        // not a signed-out visitor with no waitlist.
        const uid = await readCurrentUserId();
        if (cancelled) return;
        if (userId && uid !== userId) {
          setFailed(true);
          return;
        }
        if (!uid) {
          setEntries([]);
          setFailed(false);
          return;
        }
        const { data, error } = await supabase
          .from("game_position_waitlist")
          .select("id, game_id, position, user_id, created_at, status, reviewed_at")
          .eq("user_id", uid)
          .order("created_at", { ascending: false });
        if (cancelled) return;
        if (error || !data) {
          setFailed(true);
          return;
        }
        setEntries((data as Row[]).map(toEntry));
        setFailed(false);
      } catch {
        if (!cancelled) setFailed(true);
      } finally {
        if (!cancelled) setLoading(false);
      }
    };
    void load();
    return () => {
      cancelled = true;
    };
  }, [attempt, userId]);

  const reload = useCallback(() => {
    setLoading(true);
    setFailed(false);
    setAttempt((n) => n + 1);
  }, []);

  useEffect(() => {
    if (!failed) return;
    window.addEventListener("online", reload);
    return () => window.removeEventListener("online", reload);
  }, [failed, reload]);

  return { entries, loading, failed, reload };
}
