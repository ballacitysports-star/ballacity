import { useEffect, useRef, useState } from "react";
import { defaultGameTitle } from "@/lib/create-form";
import { readHostedGame } from "@/lib/hosted-games-store";
import { forgetTry, loadPublishTries, type PublishTries } from "@/lib/publish-tries";
import type { Game } from "@/lib/sample-data";

/**
 * The form's unresolved tries (publish-tries.ts), and the games among them that turn out to be published. Tries left by
 * an earlier visit are each looked up once when the form opens. One that isn't there, or can't be read, is kept: the
 * next publish of that game uses its id.
 */
export function usePublishTries(userId: string | undefined): {
  triesFor: (userId: string) => PublishTries;
  published: Game[];
  /** Whether a draft with this title and description is one of those games. */
  isPublished: (draft: { sport: string; title: string; description: string }) => boolean;
} {
  const ref = useRef<PublishTries | null>(null);
  const triesFor = (id: string): PublishTries => {
    if (ref.current?.userId !== id) ref.current = loadPublishTries(id);
    return ref.current;
  };
  const [published, setPublished] = useState<Game[]>([]);
  useEffect(() => {
    setPublished([]);
    if (!userId) return;
    let gone = false;
    const tries = triesFor(userId);
    // Read from the database: this browser's copy may be the card of an insert that is still out.
    for (const { id } of tries.list.filter((t) => t.earlier)) {
      void readHostedGame(id)
        .then((game) => {
          // A try the host is sending again meanwhile is settled by that publish.
          if (gone || !game || !tries.list.some((t) => t.id === id && t.earlier)) return;
          forgetTry(tries, id);
          if (game.hostUserId === userId) setPublished((all) => [...all, game]);
        })
        .catch(() => {});
    }
    return () => {
      gone = true;
    };
  }, [userId]);
  return {
    triesFor,
    published,
    isPublished: ({ sport, title, description }) =>
      published.some(
        (g) =>
          g.title === (title.trim() || defaultGameTitle(sport)) &&
          g.description.trim() === description.trim(),
      ),
  };
}
