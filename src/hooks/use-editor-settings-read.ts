import { useEffect, useRef, useState } from "react";
import { getGamePaymentSettings, type GamePaymentSettings } from "@/lib/payments";
import { claimNewestRead, type ReadOrder } from "@/lib/read-order";
import { readUntilAnswered } from "@/lib/read-retry";

/**
 * The game page's read of a game's payment settings while the host's editor waits for them. The editor
 * (EditGameModal) opens its form only once the settings are read, because its Save sends every payment setting back.
 * The page's status read swallows a failure, and nothing reads the settings again until a change, a focus or a
 * reconnect, so while the editor waits they are read here until a read answers (src/lib/read-retry.ts).
 *
 * - Each try takes its read number from `reads` when it is sent, like the page's status reads, and its answer lands
 *   only if no newer read has landed (src/lib/read-order.ts).
 * - When a newer read landed first, this read again rather than stop. That read may have been for another game or
 *   viewer, or may not have marked the settings read, and the editor would then wait for good. When it did mark them
 *   read, the editor stops waiting and this stops.
 * - `onLanded` gets the row (null: the game has no settings row) and the `readKey` the read was sent for.
 *
 * `gameId` and `readKey` are null while the editor does not wait. Returns whether a try has failed or run long while
 * it waits (the editor's "trying again" sentence).
 */
export function useEditorSettingsRead({
  gameId,
  readKey,
  reads,
  onLanded,
}: {
  gameId: string | null;
  readKey: string | null;
  reads: ReadOrder;
  onLanded: (row: GamePaymentSettings | null, readKey: string) => void;
}): boolean {
  const landRef = useRef(onLanded);
  landRef.current = onLanded;
  const [retrying, setRetrying] = useState(false);
  useEffect(() => {
    if (!gameId || !readKey) return;
    setRetrying(false);
    let stop = () => {};
    const readSettings = () => {
      stop = readUntilAnswered(
        async (signal) => {
          const readNo = ++reads.sent;
          return { readNo, row: await getGamePaymentSettings(gameId, signal) };
        },
        ({ readNo, row }) => {
          if (!claimNewestRead(reads, readNo)) {
            readSettings();
            return;
          }
          landRef.current(row, readKey);
        },
        () => setRetrying(true),
      );
    };
    readSettings();
    return () => stop();
  }, [gameId, readKey, reads]);
  return readKey !== null && retrying;
}
