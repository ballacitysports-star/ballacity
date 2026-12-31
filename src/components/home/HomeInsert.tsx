import { useEffect, useRef, useState, type RefObject } from "react";
import { FeedEventsList, useFeedEvents } from "@/components/feed/FeedEvents";
import { NetworkPostsSection, useNetworkPostsHere } from "@/components/posts/NetworkPostsSection";
import { kindsForFeedType, type FeedType } from "@/lib/feed-events";

/**
 * Whether to show a part of what stands between Home's games, once it has something to show (`here`). The games come
 * first, so the part would push the list down under someone who is already reading there. It shows as soon as that moves
 * nothing in view: at the top of the page, while its place is still below the screen, with no game under it, or while
 * the page is held in place anyway (`held`). From then on it stays for as long as it has something to show. Each part
 * waits for its own answer only: a slow one holds back nothing else.
 *
 * `list` names the list of games around it. With another one nothing on it has been read yet, so what is at hand by then
 * is there at once, as it is when the page opens (Back within a few minutes).
 */
function useRoomBetweenGames(
  place: RefObject<HTMLElement | null>,
  here: boolean,
  { list, gamesBelow, held }: { list: string; gamesBelow: boolean; held: boolean },
): boolean {
  const [room, setRoom] = useState({ list, shown: here });
  if (room.list !== list) setRoom({ list, shown: here });
  else if (room.shown && !here) setRoom({ list, shown: false });
  const { shown } = room;
  useEffect(() => {
    if (shown || !here) return;
    const look = () => {
      const top = place.current?.getBoundingClientRect().top ?? 0;
      if (held || !gamesBelow || window.scrollY <= 0 || top >= window.innerHeight)
        setRoom({ list, shown: true });
    };
    look();
    window.addEventListener("scroll", look, { passive: true });
    window.addEventListener("resize", look);
    return () => {
      window.removeEventListener("scroll", look);
      window.removeEventListener("resize", look);
    };
  }, [place, shown, here, list, gamesBelow, held]);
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
  switchesWaiting,
  sports,
  dayPicked,
  gamesBelow,
  findingPlace,
}: {
  type: FeedType;
  eventsOn: boolean;
  venueEventsOn: boolean;
  /** The first answers of `eventsOn` and `venueEventsOn` are still out. */
  switchesWaiting: boolean;
  sports: string[];
  /** A day is chosen for the games. The short list goes by no day, so it steps aside. */
  dayPicked: boolean;
  gamesBelow: boolean;
  /** Home was opened again further down and is held there until it has settled (useScrollRestore). */
  findingPlace: boolean;
}) {
  const all = type === "all";
  const events = eventsOn && type !== "pickup" && !(all && dayPicked);
  const kinds = kindsForFeedType(type, venueEventsOn);
  const limit = all ? 3 : undefined;
  const upcoming = useFeedEvents(kinds, sports, limit, events);
  const posts = useNetworkPostsHere();

  const eventsPlace = useRef<HTMLDivElement>(null);
  const postsPlace = useRef<HTMLDivElement>(null);
  const around = {
    list: [type, dayPicked, ...sports].join(),
    gamesBelow,
    held: findingPlace,
  };
  const eventsShown = useRoomBetweenGames(
    eventsPlace,
    all && events && !switchesWaiting && !!upcoming.data?.length,
    around,
  );
  const postsShown = useRoomBetweenGames(postsPlace, posts.section, around);
  const highlightsShown = useRoomBetweenGames(postsPlace, posts.highlights, around);
  const divides = all && (postsShown || eventsShown);

  return (
    <div className={divides ? "mt-6" : ""}>
      <div ref={eventsPlace}>
        {/* A type's own list has no games around it: it is there from the start, and says itself that it is loading. */}
        <div hidden={all && !eventsShown}>
          {events && (
            <FeedEventsList
              kinds={kinds}
              sports={sports}
              limit={limit}
              heading={all ? (venueEventsOn ? "Coming up" : "Tryouts & clinics") : undefined}
            />
          )}
        </div>
      </div>
      {/* Posts (network_posts switch) belong to All. Hidden for the other types, not taken away: a post half written is
          still there afterwards. */}
      <div ref={postsPlace}>
        <div hidden={!postsShown || !all}>
          <NetworkPostsSection highlights={highlightsShown} />
        </div>
      </div>
      {divides && gamesBelow && <h2 className="mt-6 font-display text-lg font-bold">More games</h2>}
    </div>
  );
}
