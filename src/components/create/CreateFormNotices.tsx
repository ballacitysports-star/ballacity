import { Link } from "@tanstack/react-router";
import { formatDay } from "@/lib/datetime";
import type { Game } from "@/lib/sample-data";

const BOX = "rounded-2xl border border-border bg-surface px-4 py-3 text-xs text-muted-foreground";

/**
 * Games that turned out to be published by a try whose answer never came. `beforePublishing`: in the Publish step,
 * where the host has yet to decide whether the game on the form is another one.
 */
export function PublishedGames({
  games,
  beforePublishing,
}: {
  games: Game[];
  beforePublishing?: boolean;
}) {
  if (!games.length) return null;
  return (
    <div role={beforePublishing ? "alert" : "status"} className={`${BOX} space-y-1`}>
      {games.map((g) => (
        <p key={g.id}>
          Your game “{g.title}” on {formatDay(g.date, g.timezone)} was already published.{" "}
          <Link
            to="/games/$gameId"
            params={{ gameId: g.id }}
            className="font-semibold text-foreground underline"
          >
            Open the game
          </Link>
        </p>
      ))}
      <p>Approval, fee and repeat settings may not be saved. Check them on the game page.</p>
      {beforePublishing && (
        <p>Publish makes another game only if its time, sport or venue is different.</p>
      )}
    </div>
  );
}

/** At the top of "Host a game": the games above, and the draft kept from an earlier visit. */
export function CreateFormNotices({
  published,
  draftRestored,
  onStartOver,
}: {
  published: Game[];
  draftRestored: boolean;
  onStartOver: () => void;
}) {
  return (
    <div className="mb-4 space-y-4 empty:hidden">
      <PublishedGames games={published} />
      {draftRestored && (
        <div role="status" className={`${BOX} flex items-center justify-between gap-3`}>
          <span>
            {published.length
              ? "We kept what you filled in. To publish another game, set the date and venue."
              : "We kept your unfinished game. Set the date and venue, then publish."}
          </span>
          <button
            type="button"
            onClick={onStartOver}
            className="shrink-0 font-semibold text-foreground underline"
          >
            Start over
          </button>
        </div>
      )}
    </div>
  );
}
