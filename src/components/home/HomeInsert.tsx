import { useEffect, useRef, useState, type RefObject } from "react";
import { FeedEventsList, useFeedEvents } from "@/components/feed/FeedEvents";
import {
  NetworkPostsSection,
  useNetworkPostsLoading,
} from "@/components/posts/NetworkPostsSection";
import { useNetworkPostsEnabled } from "@/lib/network-posts";
import { useWaitedTooLong } from "@/hooks/use-waited-too-long";
import { kindsForFeedType, type FeedType } from "@/lib/feed-events";

/** Past this the page stops waiting for a read, and makes room for what there is. */
const LONGEST_WAIT_MS = 8_000;

/**
 * Whether to show a block that stands between Home's games, given its first reads (`waiting`) and whether games follow
 * it. The games come first, so the block would push the list down under someone who is already reading there. It waits
 * for its reads to answer, and then shows as soon as that moves nothing in view: at the top of the page, while its place
 * is still below the screen, or with no game under it. From then on it stays.
 */
function useRoomBetweenGames(
  place: RefObject<HTMLElement | null>,
  waiting: boolean,
  gamesBelow: boolean,
): boolean {
  // With every answer at hand from the start (Back within a few minutes) it is there at once: the page is as long as it
  // was when it was left, and its old scroll position is right.
  const [shown, setShown] = useState(!waiting);
  const overdue = useWaitedTooLong(waiting, LONGEST_WAIT_MS);
  const ready = !waiting || overdue;
  useEffect(() => {
    if (shown || !ready) return;
    const look = () => {
      const top = place.current?.getBoundingClientRect().top ?? 0;
      if (!gamesBelow || window.scrollY <= 0 || top >= window.innerHeight) setShown(true);
    };
    look();
    window.addEventListener("scroll", look, { passive: true });
    window.addEventListener("resize", look);
    return () => {
      window.removeEventListener("scroll", look);
      window.removeEventListener("resize", look);
    };
  }, [place, shown, ready, gamesBelow]);
  return shown;
}

/**
 * What stands between Home's first games and the rest of them: the next tryouts and clinics, then posts, and the heading
 * that takes up the games again. With nothing to show there is no heading either, and the games run on as one list. For
 * a type like Tryouts it is the page's own list, with no games around it.
 */
export function HomeInsert({
  type,
  eventsOn,
  venueEventsOn,
  switchesLoading,
  sports,
  dayPicked,
  gamesBelow,
}: {
  type: FeedType;
  eventsOn: boolean;
  venueEventsOn: boolean;
  /** `eventsOn` and `venueEventsOn` are still being read. */
  switchesLoading: boolean;
  sports: string[];
  /** A day is chosen for the games. The short list goes by no day, so it steps aside. */
  dayPicked: boolean;
  gamesBelow: boolean;
}) {
  const all = type === "all";
  const withGames = all || type === "pickup";
  const events = eventsOn && type !== "pickup" && !(all && dayPicked);
  const kinds = kindsForFeedType(type, venueEventsOn);
  const limit = all ? 3 : undefined;
  const upcoming = useFeedEvents(kinds, sports, limit, events);
  const postsOn = useNetworkPostsEnabled();
  const postsLoading = useNetworkPostsLoading();
  const divides = all && (postsOn || (events && !!upcoming.data?.length));

  const place = useRef<HTMLDivElement>(null);
  const waiting = withGames && (switchesLoading || upcoming.isLoading || postsLoading);
  const shown = useRoomBetweenGames(place, waiting, gamesBelow);

  return (
    <div ref={place}>
      <div hidden={!shown} className={divides ? "mt-6" : ""}>
        {events && (
          <FeedEventsList
            kinds={kinds}
            sports={sports}
            limit={limit}
            heading={all ? (venueEventsOn ? "Coming up" : "Tryouts & clinics") : undefined}
          />
        )}
        {/* Posts (network_posts switch) belong to All. Hidden for the other types, not taken away: a post half
            written is still there afterwards. */}
        <div hidden={!all}>
          <NetworkPostsSection />
        </div>
        {divides && gamesBelow && (
          <h2 className="mt-6 font-display text-lg font-bold">More games</h2>
        )}
      </div>
    </div>
  );
}
