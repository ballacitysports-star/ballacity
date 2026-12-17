import { useCallback, useRef, useState } from "react";
import { toast } from "sonner";
import type { Game } from "@/lib/sample-data";
import { updateHostedGame } from "@/lib/hosted-games-store";

type SaveWords = { saved: string; failed: string };

/**
 * A host's quick setting on the game page (Close joins / Reopen, Start game, the signup and cancellation cutoffs). The
 * change shows at once; `saved` is said only once the database has it. A failed write, one that changed no row
 * included (updateHostedGame's requireRow), says `failed` and puts the change back on the page (updateHostedGame's
 * undoOnError), so the page never shows a setting the game does not have. Resolves true when the change was saved.
 */
export async function saveHostSetting(
  gameId: string,
  patch: Partial<Game>,
  words: SaveWords,
): Promise<boolean> {
  // Undefined when this browser does not hold the game: nothing was written.
  const saved = await updateHostedGame(gameId, patch, { undoOnError: true, requireRow: true }).then(
    (game) => game !== undefined,
    () => false,
  );
  if (saved) toast.success(words.saved);
  else toast.error(words.failed);
  return saved;
}

/**
 * The game page's quick settings save one at a time (saveHostSetting). While one is out `saving` is true, the page
 * disables them and Edit, and another save is not sent: two saves of one field never overlap, so a failed one cannot
 * put the page back to the other's unsaved value (updateHostedGame's undoOnError).
 */
export function useHostSettingSave() {
  const out = useRef(false);
  const [saving, setSaving] = useState(false);
  const save = useCallback((gameId: string, patch: Partial<Game>, words: SaveWords) => {
    if (out.current) return;
    out.current = true;
    setSaving(true);
    void saveHostSetting(gameId, patch, words).finally(() => {
      out.current = false;
      setSaving(false);
    });
  }, []);
  return { saving, save };
}
