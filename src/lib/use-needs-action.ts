import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import { useAuth } from "@/hooks/use-auth";
import { listMyConversations } from "@/lib/messages";
import { ALL_DAY_LOOKBACK_MS, gameEndsAt } from "@/lib/game-time";
import { withoutGuardianOnly } from "@/lib/payments";
import { buildNeedsAction, type NeedsActionItem, type TodayGame } from "@/lib/needs-action";
import { readByIds } from "@/lib/read-by-ids";

const STALE_MS = 60_000;
const DAY_MS = 24 * 60 * 60 * 1000;

type GameRow = {
  id: string;
  title: string | null;
  date: string;
  duration: string;
  ends_at: string | null;
  all_day: boolean | null;
  timezone: string | null;
};

/**
 * Hosted games by id that are not called off or closed out and start from `from` on, soonest first. An all-day game
 * started at midnight and may last for days, so it counts until it is over.
 */
async function liveGames(ids: string[], from: number, to?: number): Promise<GameRow[]> {
  const now = Date.now();
  // `ids` holds every game the member ever joined.
  const games = await readByIds<GameRow>(ids, (part) => {
    let read = supabase
      .from("hosted_games")
      .select("id, title, date, duration, ends_at, all_day, timezone")
      .in("id", part)
      .gte("date", new Date(now - ALL_DAY_LOOKBACK_MS).toISOString())
      .or(`date.gte.${new Date(from).toISOString()},all_day.is.true`);
    if (to) read = read.lte("date", new Date(to).toISOString());
    return read
      .is("cancelled_at", null)
      .is("completed_at", null)
      .order("date", { ascending: true });
  });
  return games
    .filter(
      (g) =>
        Date.parse(g.date) >= from ||
        gameEndsAt({ ...g, endsAt: g.ends_at, allDay: g.all_day }) > now,
    )
    .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
}

/**
 * What is waiting on the signed-in member, from queries their own access already
 * allows. A failed query counts as nothing waiting: the strip is a convenience,
 * never an error message.
 */
export function useNeedsAction(): { items: NeedsActionItem[]; isLoading: boolean } {
  const { user } = useAuth();
  const uid = user?.id ?? null;

  const hostRequests = useQuery({
    queryKey: ["needs-action", "host-requests", uid],
    enabled: !!uid,
    staleTime: STALE_MS,
    retry: false,
    queryFn: async () => {
      const { data } = await supabase
        .from("join_requests")
        .select("game_id, player_id, created_at, idempotency_key")
        .eq("host_id", uid!)
        .eq("status", "pending")
        .order("created_at", { ascending: true })
        .limit(100);
      // A guarded minor's request on an open game is for their guardian, not the host (unless the host removed them).
      const rows = await withoutGuardianOnly(
        (data ?? []) as {
          game_id: string;
          player_id: string;
          created_at: string;
          idempotency_key: string | null;
        }[],
      );
      const ids = [...new Set(rows.map((r) => r.game_id))];
      if (ids.length === 0) return { count: 0, oldestGameId: null, oldestGameTitle: null };
      // A request on a game that is over or cancelled needs no answer.
      const games = await liveGames(ids, Date.now() - DAY_MS);
      const live = new Map(games.map((g) => [g.id, g.title]));
      const open = rows.filter((r) => live.has(r.game_id));
      const oldest = open[0];
      return {
        count: open.length,
        oldestGameId: oldest?.game_id ?? null,
        oldestGameTitle: oldest ? (live.get(oldest.game_id) ?? null) : null,
      };
    },
  });

  const conversations = useQuery({
    queryKey: ["needs-action", "conversations", uid],
    enabled: !!uid,
    staleTime: STALE_MS,
    retry: false,
    queryFn: async () => {
      const list = await listMyConversations();
      return {
        unread: list.filter((c) => !c.is_request).reduce((n, c) => n + c.unread, 0),
        requests: list.filter((c) => c.is_request && c.last_message !== null).length,
      };
    },
  });

  const gamesToday = useQuery({
    queryKey: ["needs-action", "games-today", uid],
    enabled: !!uid,
    staleTime: STALE_MS,
    retry: false,
    queryFn: async (): Promise<TodayGame[]> => {
      // From a little before now (a game already under way) to a day ahead.
      const now = Date.now();
      const from = now - 2 * 60 * 60 * 1000;
      const to = now + DAY_MS;
      const [{ data: hosted }, { data: joined }] = await Promise.all([
        supabase
          .from("hosted_games")
          .select("id")
          .eq("host_id", uid!)
          .gte("date", new Date(now - ALL_DAY_LOOKBACK_MS).toISOString())
          .lte("date", new Date(to).toISOString()),
        supabase.from("game_participants").select("game_id").eq("user_id", uid!),
      ]);
      const hostedIds = new Set(((hosted ?? []) as { id: string }[]).map((g) => g.id));
      const joinedIds = ((joined ?? []) as { game_id: string }[]).map((g) => g.game_id);
      const all = [...new Set([...hostedIds, ...joinedIds])];
      const games = await liveGames(all, from, to);
      return games.map((g) => ({
        id: g.id,
        title: g.title || "Your game",
        startsAt: g.date,
        allDay: !!g.all_day,
        role: hostedIds.has(g.id) ? ("host" as const) : ("player" as const),
      }));
    },
  });

  const items = useMemo(
    () =>
      buildNeedsAction({
        hostRequests: hostRequests.data ?? {
          count: 0,
          oldestGameId: null,
          oldestGameTitle: null,
        },
        unreadMessages: conversations.data?.unread ?? 0,
        messageRequests: conversations.data?.requests ?? 0,
        gamesToday: gamesToday.data ?? [],
      }),
    [hostRequests.data, conversations.data, gamesToday.data],
  );

  return {
    items,
    isLoading: hostRequests.isLoading || conversations.isLoading || gamesToday.isLoading,
  };
}
