import { Link } from "@tanstack/react-router";
import { formatDay } from "@/lib/datetime";
import type { Game } from "@/lib/sample-data";

const BOX =
  "mb-4 flex items-center justify-between gap-3 rounded-2xl border border-border bg-surface px-4 py-3 text-xs";

/**
 * At the top of "Host a game": games that turned out to be published by a try whose answer never came, and the draft
 * kept from an earlier visit. `draftPublished`: that draft is one of these games.
 */
export function CreateFormNotices({
  published,
  draftRestored,
  draftPublished,
  onStartOver,
}: {
  published: Game[];
  draftRestored: boolean;
  draftPublished: boolean;
  onStartOver: () => void;
}) {
  const startOver = (
    <button type="button" onClick={onStartOver} className="shrink-0 font-semibold underline">
      Start over
    </button>
  );
  return (
    <>
      {published.length > 0 && (
        <div role="status" className={BOX}>
          <div className="space-y-1 text-muted-foreground">
            {published.map((g) => (
              <p key={g.id}>
                Your game “{g.title}” on {formatDay(g.date, g.timezone)} was published.{" "}
                <Link
                  to="/games/$gameId"
                  params={{ gameId: g.id }}
                  className="font-semibold text-foreground underline"
                >
                  Open the game
                </Link>
              </p>
            ))}
            {draftPublished && (
              <p>
                The details below are already published. Publishing them again makes another game.
              </p>
            )}
          </div>
          {draftPublished && startOver}
        </div>
      )}
      {draftRestored && !draftPublished && (
        <div role="status" className={BOX}>
          <span className="text-muted-foreground">
            We kept your unfinished game. Set the date and venue, then publish.
          </span>
          {startOver}
        </div>
      )}
    </>
  );
}
