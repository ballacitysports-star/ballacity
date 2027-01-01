import { type ReactNode, type Ref } from "react";
import { Check, Clock, MapPin, Navigation, Users, Wallet, type LucideIcon } from "lucide-react";
import { OpenInMaps } from "@/components/OpenInMaps";
import { GAME_STATUS_TONE_CLASS, type ResolvedGameStatus } from "@/lib/game-status";
import { SPOT_LABEL, type GameFacts, type ViewerSpot } from "@/lib/game-summary";

const PLACE_UNKNOWN = "The host hasn't set the place yet";

function Fact({
  icon: Icon,
  term,
  children,
}: {
  icon: LucideIcon;
  term: string;
  children: ReactNode;
}) {
  return (
    <div className="flex items-start gap-3">
      <dt className="mt-0.5 shrink-0">
        <Icon className="h-4 w-4 text-lime" aria-hidden />
        <span className="sr-only">{term}</span>
      </dt>
      <dd className="min-w-0 flex-1 text-sm leading-snug">{children}</dd>
    </div>
  );
}

/**
 * The first thing under a game's title: when, where, for how much, and whether the viewer is in. They used to lie more
 * than a screen down, below the policies, while the Join button was always in reach.
 *
 * It has no live region of its own: the bar at the bottom says when the viewer's own state changes.
 */
export function GameSummary({
  ref,
  facts,
  directionsTo,
  nearby,
  state,
  spot,
  flowStatus,
  tools,
  reminders,
  onLeave,
  leaveDisabled = false,
}: {
  /** The focus comes here when the button that opened a dialog is gone (useReturnFocus). */
  ref?: Ref<HTMLElement>;
  facts: GameFacts;
  /** The address Directions opens; null when there is no place to go to. */
  directionsTo: string | null;
  /** Beside the place: "Outdoor", the distance. */
  nearby: ReactNode;
  /** The game's own state when it is more than open: "Cancelled", "In progress". */
  state: Pick<ResolvedGameStatus, "label" | "tone"> | null;
  /** The place the viewer holds; null for everyone else, and on a game that is cancelled or over. */
  spot: ViewerSpot | null;
  /** Where a viewer without a place stands: their request, their payment. */
  flowStatus?: ReactNode;
  tools?: ReactNode;
  reminders?: ReactNode;
  /** Given to a viewer who has a place to give up. */
  onLeave?: (() => void) | null;
  leaveDisabled?: boolean;
}) {
  return (
    <section
      ref={ref}
      tabIndex={-1}
      aria-label="When, where and your spot"
      data-testid="game-summary"
      className="space-y-3 rounded-3xl border border-border bg-surface p-4"
    >
      {(spot || state || flowStatus) && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
          {spot && (
            <h2 className="flex items-center gap-2 font-display text-lg font-bold text-lime">
              <Check className="h-5 w-5 shrink-0" aria-hidden />
              {SPOT_LABEL[spot]}
            </h2>
          )}
          {state && (
            <span
              className={`rounded-full border px-2.5 py-0.5 text-[13px] font-semibold ${GAME_STATUS_TONE_CLASS[state.tone]}`}
            >
              {state.label}
            </span>
          )}
          {flowStatus}
        </div>
      )}

      <dl className="space-y-2">
        <Fact icon={Clock} term="When">
          <span className="text-[15px] font-bold">{facts.when}</span>
        </Fact>
        <Fact icon={MapPin} term="Where">
          {directionsTo ? (
            <OpenInMaps address={directionsTo}>
              {/* The margins take back only the padding, so a place of three lines does not run into the next one. */}
              <span className="-my-1.5 flex min-h-11 items-center gap-3 py-1.5">
                <span className="min-w-0 flex-1 break-words font-semibold">{facts.place}</span>
                <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-lime/15 px-3 py-1 text-xs font-semibold text-lime">
                  <Navigation className="h-3.5 w-3.5" aria-hidden /> Directions
                </span>
              </span>
            </OpenInMaps>
          ) : (
            <span className="font-semibold">{facts.place ?? PLACE_UNKNOWN}</span>
          )}
          <div className="mt-0.5 text-[13px] text-muted-foreground">{nearby}</div>
        </Fact>
        <Fact icon={Wallet} term="Price">
          <span className="font-semibold">{facts.price}</span>
          {facts.joining && ` · ${facts.joining}`}
        </Fact>
        <Fact icon={Users} term="Players">
          {facts.playing}
        </Fact>
      </dl>

      {tools && <div className="flex flex-wrap items-start gap-2">{tools}</div>}
      {reminders}

      {onLeave && (
        <button
          type="button"
          onClick={onLeave}
          disabled={leaveDisabled}
          className="-mb-2 inline-flex min-h-11 items-center text-[13px] font-semibold text-coral underline-offset-2 hover:underline disabled:opacity-50"
        >
          Leave game
        </button>
      )}
    </section>
  );
}

/** The same facts in the join dialogs, with nothing to tap: the last look before agreeing. */
export function GameSummaryLines({ facts }: { facts: GameFacts }) {
  return (
    <div
      data-testid="join-summary"
      className="rounded-2xl border border-border bg-surface px-3 py-2.5 text-[13px] leading-relaxed"
    >
      <p className="font-semibold">{facts.when}</p>
      <p className="break-words">{facts.place ?? PLACE_UNKNOWN}</p>
      <p className="text-muted-foreground">
        {[facts.price, facts.joining, facts.playing].filter(Boolean).join(" · ")}
      </p>
    </div>
  );
}
