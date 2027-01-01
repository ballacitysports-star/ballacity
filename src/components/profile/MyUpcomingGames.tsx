import { useState } from "react";
import { Link } from "@tanstack/react-router";
import { CalendarDays, Check, Clock, Crown, ListOrdered, type LucideIcon } from "lucide-react";
import type { Game } from "@/lib/sample-data";
import type { JoinRequest } from "@/lib/payments";
import type { WaitlistEntry } from "@/lib/waitlist-store";
import { GameCard } from "@/components/GameCard";
import { GameCardSkeleton } from "@/components/GameCardSkeleton";
import { RequestGameCard } from "@/components/RequestGameCard";
import { InfiniteList } from "@/components/InfiniteList";
import { LeaveFlowButton } from "@/components/LeaveFlowButton";
import { retryRosterLoad, useRosterLoadState } from "@/lib/games-store";
import {
  HOSTED_GAMES_READ_DEADLINE_MS,
  retryHostedGames,
  useHostedGamesPagesSent,
  useHostedGamesStatus,
} from "@/lib/hosted-games-store";
import { useWaitedTooLong } from "@/hooks/use-waited-too-long";
import {
  MY_UPCOMING_LABEL,
  waitlistLine,
  type MyUpcomingEntry,
  type MyUpcomingState,
} from "@/lib/my-upcoming-games";

export type MyUpcomingItem = MyUpcomingEntry<Game, JoinRequest, WaitlistEntry>;

// Measured in the browser, in both palettes, against the page's background at its lightest (under the glow of the
// body's gradient): a label's own colour as text on a tint of itself falls to about 4:1 there, and the usual light
// text on solid lime is 3.7:1 in the palette a device in light mode gets. Both are under the 4.5:1 this size needs.
// So the words are in the page's own text colour (10:1 or more), the colour is carried by the border, the tint and
// the icon, and "Joined" is the page's dark colour on solid lime (5.2:1 or more).
const TINT = {
  lime: {
    className: "border border-lime/40 bg-lime/10 text-foreground",
    iconClassName: "text-lime",
  },
  coral: {
    className: "border border-coral/40 bg-coral/10 text-foreground",
    iconClassName: "text-coral",
  },
};
const LABEL_STYLE: Record<
  MyUpcomingState,
  { icon: LucideIcon; className: string; iconClassName: string }
> = {
  hosting: { icon: Crown, ...TINT.lime },
  joined: {
    icon: Check,
    className: "border border-lime bg-lime text-background",
    iconClassName: "",
  },
  approved: { icon: Check, ...TINT.lime },
  requested: { icon: Clock, ...TINT.coral },
  waitlisted: { icon: ListOrdered, ...TINT.coral },
};

function StateLabel({ state }: { state: MyUpcomingState }) {
  const { icon: Icon, className, iconClassName } = LABEL_STYLE[state];
  return (
    <span
      className={`inline-flex shrink-0 items-center gap-1 rounded-full px-2.5 py-1 text-xs font-bold ${className}`}
    >
      <Icon className={`h-3.5 w-3.5 ${iconClassName}`} aria-hidden /> {MY_UPCOMING_LABEL[state]}
    </span>
  );
}

/** What stands beside the label: the waitlist positions, or the next step for an approved request. */
function noteFor(entry: MyUpcomingItem): string | null {
  if (entry.state === "waitlisted") return entry.waitlist ? waitlistLine(entry.waitlist) : null;
  // The host's yes places no one (playerRequestLine): the game page is where the member pays or takes the spot.
  if (entry.state === "approved") return "Open the game for your next step.";
  return null;
}

function Entry({
  entry,
  index,
  removedGameIds,
  onChanged,
}: {
  entry: MyUpcomingItem;
  index: number;
  removedGameIds: ReadonlySet<string>;
  onChanged?: () => void;
}) {
  const { game, state, request } = entry;
  const note = noteFor(entry);
  return (
    <div data-upcoming-state={state}>
      <div className="mb-1.5 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        <StateLabel state={state} />
        {note ? <span className="min-w-0 text-xs text-muted-foreground">{note}</span> : null}
      </div>
      {/* A request shows the request card: its line never says the member is in (a host's yes is not a place, and a
          minor's request may still wait for a parent). The game card's own pill would say "You're In!". */}
      {request && (state === "requested" || state === "approved") ? (
        <RequestGameCard
          game={game}
          request={request}
          index={index}
          removedByHost={removedGameIds.has(game.id)}
        />
      ) : (
        <GameCard game={game} index={index} onWaitlist={state === "waitlisted"} />
      )}
      {/* Leave a game they are in, or cancel a request, each behind its own confirmation. An approved request has
          no button here: "Leave game" would be wrong for someone who holds no spot yet. */}
      {(state === "joined" || state === "requested") && (
        <div className="mt-1.5 text-right">
          <LeaveFlowButton
            gameId={game.id}
            gameTitle={game.title}
            variant="link"
            onDone={onChanged}
            className="min-h-11"
          />
        </div>
      )}
    </div>
  );
}

/**
 * Me's "Upcoming" list: every game the member has ahead of them, by date, each with its label (Hosting, Joined,
 * Approved, Requested, Waitlisted). It is where Home's "My games" shortcut opens (`/profile#my-games`), so the
 * shortcut no longer has to filter Home.
 *
 * `loading` and `failed` are about what the page reads for the list (the member's requests, their waitlist and the
 * hidden games they are linked to); the roster and the games themselves are read here. Until all of them have
 * answered an empty list says nothing, and a failed read of any of them says so with a way to try again, never
 * "nothing coming up". Most of those reads have no time limit of their own, so after the wait the games get
 * (HOSTED_GAMES_READ_DEADLINE_MS) a read still out counts as failed: placeholders never stay up for good. The games
 * get that wait for each page of them, so the wait here starts over as each page is sent.
 */
export function MyUpcomingGames({
  entries,
  loading,
  failed: pageReadFailed = false,
  removedGameIds,
  onChanged,
  onRetry,
}: {
  entries: MyUpcomingItem[];
  loading: boolean;
  /** One of the page's own reads for the list failed, so the list may be missing games. */
  failed?: boolean;
  /** Games the host removed the member from: their request there waits for the host too (playerRequestLine). */
  removedGameIds: ReadonlySet<string>;
  /** Called after a leave or a cancelled request, so the page can read its requests again. */
  onChanged?: () => void;
  /** "Try again": the page reads again what it reads for the list. The roster and games are read again here. */
  onRetry?: () => void;
}) {
  const roster = useRosterLoadState();
  const games = useHostedGamesStatus();
  const stillOut = loading || roster === "loading" || games === "loading";
  // Each Try again starts the wait over, and so does each further page of the games: a long list that is arriving
  // in time has not failed.
  const [tries, setTries] = useState(0);
  const gamePages = useHostedGamesPagesSent();
  const overdue = useWaitedTooLong(
    stillOut,
    HOSTED_GAMES_READ_DEADLINE_MS,
    `${tries}:${gamePages}`,
  );
  const failed = pageReadFailed || roster === "error" || games === "error" || overdue;
  const waiting = stillOut && !overdue;

  return (
    <section aria-labelledby="my-upcoming-heading">
      <div className="mb-3 flex items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <span className="grid h-8 w-8 place-items-center rounded-2xl border border-lime/30 bg-lime/10 text-lime">
            <CalendarDays className="h-4 w-4" aria-hidden />
          </span>
          <div>
            <h2 id="my-upcoming-heading" className="section-eyebrow text-foreground">
              Upcoming
            </h2>
            <p className="text-xs text-muted-foreground">
              Games you host, joined, asked to join or wait on
            </p>
          </div>
        </div>
        {entries.length > 0 && (
          <span className="rounded-full bg-lime/15 px-2.5 py-1 text-[10px] font-bold text-lime">
            {entries.length}
          </span>
        )}
      </div>

      {failed && (
        <div
          role="status"
          className="mb-3 flex items-center justify-between gap-3 rounded-2xl border border-border bg-surface px-4 py-1 text-xs text-muted-foreground"
        >
          <span>Couldn't load all of your games.</span>
          <button
            type="button"
            onClick={() => {
              retryRosterLoad();
              // Not while the games are still arriving: that read is inside its limit, and asking again would
              // start it over from its first page beside the one on its way.
              if (games !== "loading") retryHostedGames();
              onRetry?.();
              setTries((n) => n + 1);
            }}
            className="inline-flex min-h-11 shrink-0 items-center font-semibold text-foreground underline"
          >
            Try again
          </button>
        </div>
      )}

      {entries.length > 0 ? (
        <InfiniteList
          items={entries}
          pageSize={6}
          keyFor={(e) => `${e.state}-${e.game.id}`}
          renderItem={(e, i) => (
            <Entry entry={e} index={i} removedGameIds={removedGameIds} onChanged={onChanged} />
          )}
          renderSkeleton={() => <GameCardSkeleton />}
          resetKey="upcoming"
          className="space-y-4"
        />
      ) : waiting ? (
        // role="status": a plain div may not carry a name, so the label would be dropped (and flagged).
        <div role="status" aria-busy="true" aria-label="Loading your games" className="space-y-3">
          <GameCardSkeleton />
          <GameCardSkeleton />
        </div>
      ) : failed ? null : (
        <Link
          to="/feed"
          className="block rounded-2xl border border-dashed border-border bg-surface/40 p-5 text-center transition-colors hover:border-lime/40"
        >
          <div className="font-display text-base font-bold">Nothing coming up</div>
          <p className="mt-1 text-xs text-muted-foreground">
            Games you join, ask to join, wait on or host show up here.
          </p>
          <span className="mt-3 inline-flex min-h-11 items-center rounded-full bg-lime px-5 text-sm font-bold text-primary-foreground">
            Find a game
          </span>
        </Link>
      )}
    </section>
  );
}
