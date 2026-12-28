import { useEffect, useRef, useState } from "react";
import { loadCreateDraft } from "@/lib/create-draft";
import { GameUnconfirmedError, NEW_GAME_LOOKUP_DEADLINE_MS, within } from "@/lib/game-publish";
import { readHostedGame } from "@/lib/hosted-games-store";
import {
  forgetOnDevice,
  forgetTries,
  loadPublishTries,
  type PublishTries,
} from "@/lib/publish-tries";
import type { Game } from "@/lib/sample-data";

function hasDraft(userId: string): boolean {
  try {
    return !!loadCreateDraft(window.localStorage, userId);
  } catch {
    return false;
  }
}

/** A cancelled game doesn't count as published: the host may well want it again. */
const isLive = (game: Game | null | undefined, tries: PublishTries): game is Game =>
  !!game && game.hostUserId === tries.userId && !game.cancelledAt;

/**
 * The form's tries (publish-tries.ts), and the games among them that turned out to be published. All games are read from
 * the database: this browser's copy may be the card of an insert that never landed.
 */
export function usePublishTries(userId: string | undefined): {
  triesFor: (userId: string) => PublishTries;
  published: Game[];
  /**
   * Before a press sends its games (`ids`): look up every other try whose outcome isn't known. True when one of them is
   * published, which the host has to hear first. Throws a GameUnconfirmedError when one can't be told.
   */
  foundEarlier: (tries: PublishTries, ids: string[]) => Promise<boolean>;
  forgetPublished: () => void;
} {
  const ref = useRef<PublishTries | null>(null);
  // Read from the device again for each press: another tab, or a press the host left by going Back, may have saved one.
  const triesFor = (id: string): PublishTries => {
    const saved = loadPublishTries(id);
    const known = ref.current;
    if (known?.userId !== id) return (ref.current = saved);
    known.list.push(...saved.list.filter((t) => !known.list.some((k) => k.id === t.id)));
    return known;
  };
  const [published, setPublished] = useState<Game[]>([]);
  const show = (tries: PublishTries, game: Game) => {
    tries.live.add(game.id);
    setPublished((all) => [...all.filter((g) => g.id !== game.id), game]);
  };
  useEffect(() => {
    if (!userId) return;
    let gone = false;
    const tries = triesFor(userId);
    for (const { id } of tries.list) {
      void readHostedGame(id)
        .then((game) => {
          if (gone || !isLive(game, tries) || !tries.list.some((t) => t.id === id)) return;
          show(tries, game);
          // Without a draft nothing offers this game again, so telling the host once is enough.
          if (!hasDraft(userId)) forgetOnDevice(tries, id);
        })
        .catch(() => {});
    }
    return () => {
      gone = true;
    };
  }, [userId]);
  return {
    triesFor,
    published: published.filter((g) => g.hostUserId === userId),
    foundEarlier: async (tries, ids) => {
      const open = tries.list.filter((t) => !tries.live.has(t.id) && !ids.includes(t.id));
      const games = await Promise.all(
        open.map(({ id }) =>
          within(
            readHostedGame(id).catch(() => undefined),
            NEW_GAME_LOOKUP_DEADLINE_MS,
          ),
        ),
      );
      games.forEach((game, i) => {
        if (isLive(game, tries)) show(tries, game);
        else if (game !== undefined) forgetTries(tries, (t) => t.id === open[i]!.id);
      });
      if (games.includes(undefined)) throw new GameUnconfirmedError();
      return games.some((game) => isLive(game, tries));
    },
    forgetPublished: () => {
      const tries = ref.current;
      if (tries) forgetTries(tries, (t) => tries.live.has(t.id));
      setPublished([]);
    },
  };
}
