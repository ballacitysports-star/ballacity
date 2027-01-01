/**
 * Per-player game reminders.
 *
 * A player gets the default lead times when they join, and changes them (30 min / 2 hours / 1 day …) on the game page;
 * the choices live in `game_reminders` (RLS: own rows only) so they follow the player across devices. Due reminders are
 * turned into notifications by `flushMyDueGameReminders`, which the app calls on load and on an interval.
 */
import { useEffect } from "react";
import { supabase } from "@/integrations/supabase/client";
import { getCurrentUserId } from "@/lib/current-user-id";
import { useAuth } from "@/hooks/use-auth";

/** Default lead times (minutes before the start) for a player who joins; those still ahead are saved. */
export const DEFAULT_GAME_REMINDER_OFFSETS = [1440, 120] as const;

/**
 * The lead times whose moment has not come yet, longest first. Only these are offered and saved: the server sends a
 * reminder as soon as it finds one whose time has passed (dueOffset in game-reminders.server.ts), so a saved "1 day
 * before" alerted a player who joined two hours before the game at once.
 */
export function remindersAhead(
  game: { date: string },
  leadTimes: readonly number[],
  now: number = Date.now(),
): number[] {
  const start = new Date(game.date).getTime();
  return [...new Set(leadTimes)]
    .filter((min) => min > 0 && start - min * 60_000 > now)
    .sort((a, b) => b - a);
}

/** The viewer's saved lead times for a game. Saved and empty is their own "no reminders"; "none" is no choice yet. */
export type SavedGameReminders =
  { kind: "saved"; offsets: number[] } | { kind: "none" } | { kind: "failed" };

export async function readMyGameReminders(gameId: string): Promise<SavedGameReminders> {
  const uid = await getCurrentUserId();
  if (!uid) return { kind: "failed" };
  const { data, error } = await supabase
    .from("game_reminders" as any)
    .select("offsets")
    .eq("game_id", gameId)
    .eq("user_id", uid)
    .maybeSingle();
  if (error) return { kind: "failed" };
  if (!data) return { kind: "none" };
  const offsets = (data as { offsets?: unknown }).offsets;
  return {
    kind: "saved",
    offsets: Array.isArray(offsets) ? offsets.map(Number).filter(Number.isFinite) : [],
  };
}

/**
 * Upsert the viewer's reminder lead times for a game (empty array = none). With `keepExisting`, only a game with no saved
 * choice gets them: the database keeps a row that is already there (ON CONFLICT DO NOTHING), so neither a choice saved
 * earlier nor one saved at the same moment is replaced.
 */
export async function saveMyGameReminderOffsets(
  gameId: string,
  offsets: number[],
  opts: { keepExisting?: boolean } = {},
): Promise<boolean> {
  const uid = await getCurrentUserId();
  if (!uid) return false;
  const clean = [...new Set(offsets.map(Number).filter((n) => Number.isFinite(n) && n > 0))].sort(
    (a, b) => b - a,
  );
  const { error } = await supabase.from("game_reminders" as any).upsert(
    {
      game_id: gameId,
      user_id: uid,
      offsets: clean,
      // Re-arm delivery whenever the player changes their choices.
      last_sent_offset: null,
    } as any,
    { onConflict: "game_id,user_id", ignoreDuplicates: !!opts.keepExisting },
  );
  if (error) {
    console.warn("game reminder save failed", error.message);
    return false;
  }
  return true;
}

/**
 * The reminders of a player who has just joined or asked to: the default lead times still ahead, in place of whatever an
 * earlier place in this game left behind. Best-effort: it never throws, so it cannot turn the join into an error.
 */
export async function startMyGameReminders(game: { id: string; date: string }): Promise<void> {
  try {
    const offsets = remindersAhead(game, DEFAULT_GAME_REMINDER_OFFSETS);
    if (offsets.length > 0) await saveMyGameReminderOffsets(game.id, offsets);
    else await clearMyGameReminders(game.id);
  } catch {
    // best-effort
  }
}

/** Clear the viewer's reminders for a game (used when they leave). */
export async function clearMyGameReminders(gameId: string): Promise<void> {
  const uid = await getCurrentUserId();
  if (!uid) return;
  await supabase
    .from("game_reminders" as any)
    .delete()
    .eq("game_id", gameId)
    .eq("user_id", uid);
}

/**
 * Turns due reminders into notifications for the signed-in player. Runs on
 * mount and every 5 minutes while the app is open; the server side is
 * idempotent (it tracks the last offset it delivered per game).
 */
export function useGameReminderFlush() {
  const { user } = useAuth();
  useEffect(() => {
    if (!user) return;
    let active = true;
    const run = async () => {
      if (!active || typeof document === "undefined" || document.visibilityState === "hidden")
        return;
      try {
        const { flushMyDueGameReminders } = await import("@/lib/game-reminders.functions");
        await flushMyDueGameReminders();
      } catch (e: any) {
        console.warn("reminder flush failed", e?.message ?? e);
      }
    };
    void run();
    const id = window.setInterval(run, 5 * 60 * 1000);
    return () => {
      active = false;
      window.clearInterval(id);
    };
  }, [user]);
}
