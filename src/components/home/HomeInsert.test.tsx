// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import type { ComponentProps } from "react";

const reads = vi.hoisted(() => ({
  /** How many tryouts and clinics there are; null while that is still being read. */
  events: 2 as number | null,
  askedEvents: false,
  /** Whether the posts, and the highlights among them, have something to show by now. */
  posts: true,
  highlights: true,
}));
vi.mock("@/components/feed/FeedEvents", () => ({
  useFeedEvents: (_kinds: string[], _sports: string[], _limit?: number, enabled = true) => {
    reads.askedEvents = enabled;
    return { data: enabled && reads.events !== null ? Array(reads.events).fill({}) : undefined };
  },
  FeedEventsList: (p: { kinds: string[]; limit?: number; heading?: string }) => (
    <p>{`events ${p.kinds.join()} ${p.limit ?? "every"} ${p.heading ?? "no heading"}`}</p>
  ),
}));
vi.mock("@/components/posts/NetworkPostsSection", () => ({
  useNetworkPostsHere: () => ({ section: reads.posts, highlights: reads.highlights }),
  NetworkPostsSection: ({ highlights }: { highlights: boolean }) => (
    <>
      <p>posts</p>
      {highlights && <p>highlights</p>}
    </>
  ),
}));

import { HomeInsert } from "./HomeInsert";

const page = { scrollY: 0, top: 900, height: 800 };
const show = (props: Partial<ComponentProps<typeof HomeInsert>> = {}) => {
  const tree = (more: typeof props = {}) => (
    <HomeInsert
      type="all"
      eventsOn
      venueEventsOn={false}
      switchesWaiting={false}
      sports={[]}
      dayPicked={false}
      gamesBelow
      findingPlace={false}
      {...props}
      {...more}
    />
  );
  const view = render(tree());
  return { ...view, again: (more?: typeof props) => view.rerender(tree(more)) };
};
/** Whether the member can see it: hidden parts of the page have no accessible text here. */
const seen = (text: string | RegExp) =>
  screen.queryAllByText(text).some((el) => !el.closest("[hidden]"));
const scrollTo = (scrollY: number, top: number) => {
  Object.assign(page, { scrollY, top });
  act(() => void window.dispatchEvent(new Event("scroll")));
};

beforeEach(() => {
  Object.assign(reads, { events: 2, askedEvents: false, posts: true, highlights: true });
  Object.assign(page, { scrollY: 0, top: 900, height: 800 });
  vi.spyOn(window, "scrollY", "get").mockImplementation(() => page.scrollY);
  vi.spyOn(window, "innerHeight", "get").mockImplementation(() => page.height);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
    () => ({ top: page.top }) as DOMRect,
  );
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("what stands between the games", () => {
  it("is the short list of tryouts and clinics, then posts and highlights", () => {
    const { container } = show({ gamesBelow: false });
    expect(container.textContent).toBe("events tryout,clinic 3 Tryouts & clinicspostshighlights");
    cleanup();
    show({ venueEventsOn: true });
    expect(seen(/^events tryout,clinic,camp,tournament,open_gym 3 Coming up$/)).toBe(true);
  });

  it("leaves the short list out, and unread, while events are off or a day is picked for the games", () => {
    for (const props of [{ eventsOn: false }, { dayPicked: true }]) {
      show(props);
      expect(screen.queryByText(/^events/)).toBeNull();
      expect(reads.askedEvents).toBe(false);
      expect(seen("posts")).toBe(true);
      cleanup();
    }
  });

  it("is the whole list for a type of its own, also with a day picked before", () => {
    show({ type: "clinics", dayPicked: true, gamesBelow: false });
    expect(seen("events clinic every no heading")).toBe(true);
    expect(seen("posts")).toBe(false);
  });

  it("keeps the posts in the page for the other types, out of sight: a post half written is not lost", () => {
    const { again } = show();
    const posts = screen.getByText("posts");
    again({ type: "pickup" });
    expect(seen("posts")).toBe(false);
    expect(screen.queryByText(/^events/)).toBeNull();
    again({ type: "all" });
    expect(seen("posts")).toBe(true);
    expect(screen.getByText("posts")).toBe(posts);
  });
});

describe("the heading that takes up the games again", () => {
  const more = () => seen("More games");

  it("follows the posts, when games follow", () => {
    const { container, again } = show();
    expect(container.textContent).toMatch(/postshighlightsMore games$/);
    again({ gamesBelow: false });
    expect(more()).toBe(false);
  });

  it("is left out with nothing between the games: they run on as one list", () => {
    reads.posts = reads.highlights = false;
    show();
    expect(more()).toBe(true);
    cleanup();
    reads.events = 0;
    show();
    expect(more()).toBe(false);
    cleanup();
    reads.events = 2;
    show({ dayPicked: true });
    expect(more()).toBe(false);
  });

  it("comes with the first thing it follows, never before it", () => {
    for (const first of [{ events: 2 }, { posts: true }]) {
      Object.assign(reads, { events: null, posts: false });
      const { again } = show();
      expect(more()).toBe(false);
      Object.assign(reads, first);
      again();
      expect(more()).toBe(true);
      cleanup();
    }
  });
});

describe("when it makes room for itself", () => {
  const events = () => seen(/^events tryout,clinic 3/);
  /** The member is past the place, reading the games below it. */
  const readOn = () => scrollTo(1200, -300);

  it("is there at once with every answer at hand, wherever the page stands", () => {
    Object.assign(page, { scrollY: 2000, top: -900 });
    show();
    expect([events(), seen("posts"), seen("highlights")]).toEqual([true, true, true]);
  });

  it("waits for the first answer of each part, however long that takes, and holds nothing else back", () => {
    vi.useFakeTimers();
    const parts = () => [events(), seen("posts"), seen("highlights")];
    Object.assign(reads, { events: null, posts: false, highlights: false });
    const { again } = show({ switchesWaiting: true });
    // Longer than anyone waits, as when the page is opened offline.
    act(() => void vi.advanceTimersByTime(60 * 60_000));
    expect(parts()).toEqual([false, false, false]);
    reads.posts = true;
    again();
    expect(parts()).toEqual([false, true, false]);
    reads.events = 2;
    again();
    // Whether there are events at all is not known before the switches answer.
    expect(parts()).toEqual([false, true, false]);
    again({ switchesWaiting: false });
    expect(parts()).toEqual([true, true, false]);
    reads.highlights = true;
    again({ switchesWaiting: false });
    expect(parts()).toEqual([true, true, true]);
  });

  it("shows no part that comes late to someone who is past it", () => {
    reads.highlights = false;
    const { again } = show();
    expect(seen("posts")).toBe(true);
    readOn();
    reads.highlights = true;
    again();
    expect(seen("highlights")).toBe(false);
    scrollTo(0, 500);
    expect(seen("highlights")).toBe(true);
  });

  it("does not push the list down under someone reading there: it waits until its place is off the screen", () => {
    reads.posts = false;
    const { again } = show();
    readOn();
    reads.posts = true;
    again();
    expect(seen("posts")).toBe(false);
    // Its place comes into view from above: the games are still on both sides of it.
    scrollTo(700, 200);
    expect(seen("posts")).toBe(false);
    // Back above it, with its place below the screen.
    scrollTo(90, 810);
    expect(seen("posts")).toBe(true);
    // From then on it stays.
    readOn();
    expect(seen("posts")).toBe(true);
  });

  it.each<[string, Partial<ComponentProps<typeof HomeInsert>>, number | null]>([
    ["a sport that has none", { sports: ["Baseball"] }, 0],
    ["a day, which leaves them out", { dayPicked: true }, 2],
    ["pickup games alone", { type: "pickup" }, 2],
    ["the clinics alone", { type: "clinics" }, 2],
  ])("waits in the same way for tryouts that come late after %s", (_what, before, found) => {
    reads.events = found;
    const { again } = show(before);
    const all = { type: "all", dayPicked: false, sports: [] } as const;
    reads.events = null;
    again({ ...all, sports: [] });
    readOn();
    reads.events = 3;
    again({ ...all, sports: [] });
    expect(events()).toBe(false);
    scrollTo(0, 500);
    expect(events()).toBe(true);
  });

  it("is there at once around another list, when the answer is at hand", () => {
    const { again } = show({ type: "clinics" });
    // The place is in view, a little down the page: the types are chosen above it.
    scrollTo(150, 700);
    again({ type: "all" });
    expect(events()).toBe(true);
    expect(seen("posts")).toBe(true);
  });

  it("goes, with its heading, once it has nothing to show any more, and waits again before it comes back", () => {
    Object.assign(reads, { posts: false, highlights: false });
    const { again } = show();
    const parts = () => [events(), seen("More games")];
    expect(parts()).toEqual([true, true]);
    readOn();
    reads.events = 0;
    again();
    expect(parts()).toEqual([false, false]);
    reads.events = 1;
    again();
    expect(parts()).toEqual([false, false]);
    scrollTo(0, 500);
    expect(parts()).toEqual([true, true]);
  });

  it("waits in the same way for posts that could be read only later", () => {
    Object.assign(reads, { posts: false, highlights: false });
    const { again } = show();
    again();
    readOn();
    reads.posts = true;
    again();
    expect(seen("posts")).toBe(false);
  });

  it("comes in wherever the page stands while that is held in place", () => {
    reads.posts = false;
    const { again } = show({ findingPlace: true });
    readOn();
    reads.posts = true;
    again();
    expect(seen("posts")).toBe(true);
  });

  it("shows at the top of the page, though its place is in view on a tall screen", () => {
    reads.posts = false;
    const { again } = show();
    page.height = 1400;
    reads.posts = true;
    again();
    expect(seen("posts")).toBe(true);
  });

  it("shows wherever the page stands when no game follows it", () => {
    reads.posts = false;
    const { again } = show({ gamesBelow: false });
    Object.assign(page, { scrollY: 300, top: 200 });
    reads.posts = true;
    again({ gamesBelow: false });
    expect(seen("posts")).toBe(true);
  });

  it("shows a type's own list from the start, with its own word that it is loading", () => {
    reads.events = null;
    show({ type: "tryouts", gamesBelow: false });
    expect(seen("events tryout every no heading")).toBe(true);
  });
});
