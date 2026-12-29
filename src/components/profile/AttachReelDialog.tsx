import { useEffect, useState } from "react";
import { toast } from "sonner";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { ErrorState } from "@/components/ui/error-state";
import { APP_TIME_ZONE } from "@/lib/all-day";
import { attachReelToGame, listAttachableGames } from "@/lib/reels.functions";
import type { RecapSummary } from "@/lib/recaps";
import { errorText, userErrorMessage } from "@/lib/user-error";

type AttachableGame = { id: string; title: string; sport: string | null; date: string | null };

/** Dialog that links a reel to one of the caller's hosted/joined games. */
export function AttachReelDialog({
  reel,
  onClose,
  onChanged,
}: {
  reel: RecapSummary;
  onClose: () => void;
  onChanged?: () => void;
}) {
  const [games, setGames] = useState<AttachableGame[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let cancelled = false;
    listAttachableGames()
      .then((rows) => {
        if (!cancelled) setGames(rows as AttachableGame[]);
      })
      .catch(() => {
        if (!cancelled) setFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, [attempt]);

  const attach = async (gameId: string | null) => {
    setBusy(true);
    try {
      await attachReelToGame({ data: { reelId: reel.id, gameId } });
      toast.success(gameId ? "Reel attached to game" : "Game link removed");
      onChanged?.();
      onClose();
    } catch (e) {
      // attachReelToGame's own refusal when the picked game was deleted meanwhile.
      toast.error(
        errorText(e) === "That game is no longer available"
          ? "That game is no longer available."
          : userErrorMessage(e, "Couldn't update the reel. Please try again."),
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>Attach to game</DialogTitle>
        </DialogHeader>
        <p className="text-xs text-muted-foreground">
          Linking a reel places it with that game in feeds and the Archive.
        </p>
        <div className="mt-2 max-h-72 space-y-2 overflow-y-auto">
          {games === null && !failed && (
            <p className="text-xs text-muted-foreground">Loading your games…</p>
          )}
          {failed && (
            <ErrorState
              className="px-4 py-5"
              title="Couldn't load your games."
              description="It's usually temporary — try again in a moment."
              onRetry={() => {
                setFailed(false);
                setAttempt((n) => n + 1);
              }}
            />
          )}
          {games?.length === 0 && (
            <p className="text-xs text-muted-foreground">
              No games yet — host or join a game, then come back.
            </p>
          )}
          {games?.map((g) => (
            <button
              key={g.id}
              type="button"
              disabled={busy}
              onClick={() => attach(g.id)}
              className={`w-full rounded-xl border px-3 py-2 text-left text-xs disabled:opacity-60 ${
                g.id === reel.game_id ? "border-lime bg-lime/10" : "border-border hover:border-lime"
              }`}
            >
              <span className="block truncate font-semibold text-foreground">{g.title}</span>
              <span className="block truncate text-[10px] text-muted-foreground">
                {[
                  g.sport,
                  g.date
                    ? new Date(g.date).toLocaleDateString(undefined, { timeZone: APP_TIME_ZONE })
                    : null,
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </span>
            </button>
          ))}
        </div>
        {reel.game_id && (
          <button
            type="button"
            disabled={busy}
            onClick={() => attach(null)}
            className="mt-2 w-full rounded-xl border border-border px-3 py-2 text-xs font-semibold text-muted-foreground hover:border-destructive hover:text-destructive disabled:opacity-60"
          >
            Remove game link
          </button>
        )}
      </DialogContent>
    </Dialog>
  );
}
