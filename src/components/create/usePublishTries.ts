import { useEffect, useRef, useState } from "react";
import { loadCreateDraft } from "@/lib/create-draft";
import { GameUnconfirmedError, NEW_GAME_LOOKUP_DEADLINE_MS, within } from "@/lib/game-publish";
import { readHostedGame } from "@/lib/hosted-games-store";
import { recordFirstSuccess } from "@/lib/install-offer-store";
import {
  forgetTries,
  loadPublishTries,
  readAgain,
  tellFound,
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
 * the database: this browser's copy may be the card of an insert that never landed. One found published is a first
 * success (install-offer-store.ts): the press that sent it may never have got that far.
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
  // Read from the device again for each press.
  const triesFor = (id: string): PublishTries => {
    const known = ref.current;
    return known?.userId === id ? readAgain(known) : (ref.current = loadPublishTries(id));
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
          if (!isLive(game, tries)) return;
          // Also when the form has gone meanwhile, or the host was told before: the game is live either way.
          recordFirstSuccess(tries.userId);
          if (!gone && tellFound(tries, id, hasDraft(userId))) show(tries, game);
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
        if (isLive(game, tries)) {
          recordFirstSuccess(tries.userId);
          show(tries, game);
        } else if (game !== undefined) forgetTries(tries, (t) => t.id === open[i]!.id);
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
