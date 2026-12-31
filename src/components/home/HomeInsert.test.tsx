// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import type { ComponentProps } from "react";

const reads = vi.hoisted(() => ({
  events: false,
  posts: false,
  askedEvents: false,
  /** How many tryouts and clinics there are, and whether posts are switched on. */
  found: 2,
  postsOn: true,
}));
vi.mock("@/lib/network-posts", () => ({ useNetworkPostsEnabled: () => reads.postsOn }));
vi.mock("@/components/feed/FeedEvents", () => ({
  useFeedEvents: (_kinds: string[], _sports: string[], _limit?: number, enabled = true) => {
    reads.askedEvents = enabled;
    const isLoading = enabled && reads.events;
    return { isLoading, data: enabled && !isLoading ? Array(reads.found).fill({}) : undefined };
  },
  FeedEventsList: (p: { kinds: string[]; limit?: number; heading?: string }) => (
    <p>{`events ${p.kinds.join()} ${p.limit ?? "every"} ${p.heading ?? "no heading"}`}</p>
  ),
}));
vi.mock("@/components/posts/NetworkPostsSection", () => ({
  useNetworkPostsLoading: () => reads.posts,
  NetworkPostsSection: () => <p>posts</p>,
}));

import { HomeInsert } from "./HomeInsert";

const page = { scrollY: 0, top: 900, height: 800 };
const show = (props: Partial<ComponentProps<typeof HomeInsert>> = {}) => {
  const tree = (more: typeof props = {}) => (
    <HomeInsert
      type="all"
      eventsOn
      venueEventsOn={false}
      switchesLoading={false}
      sports={[]}
      dayPicked={false}
      gamesBelow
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
  Object.assign(reads, {
    events: false,
    posts: false,
    askedEvents: false,
    found: 2,
    postsOn: true,
  });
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
  it("is the short list of tryouts and clinics, then posts", () => {
    const { container } = show({ gamesBelow: false });
    expect(container.textContent).toBe("events tryout,clinic 3 Tryouts & clinicsposts");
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
    expect(container.textContent).toMatch(/postsMore games$/);
    again({ gamesBelow: false });
    expect(more()).toBe(false);
  });

  it("is left out with nothing between the games: they run on as one list", () => {
    reads.postsOn = false;
    show();
    expect(more()).toBe(true);
    cleanup();
    reads.found = 0;
    show();
    expect(more()).toBe(false);
    cleanup();
    reads.found = 2;
    show({ dayPicked: true });
    expect(more()).toBe(false);
  });

  it("comes with what it follows, never before it", () => {
    reads.posts = true;
    const { again } = show();
    expect(more()).toBe(false);
    reads.posts = false;
    again();
    expect(more()).toBe(true);
  });
});

describe("when it makes room for itself", () => {
  it("is there at once with every answer at hand, wherever the page stands", () => {
    Object.assign(page, { scrollY: 2000, top: -900 });
    show();
    expect(seen("posts")).toBe(true);
  });

  it.each(["switchesLoading", "events", "posts"] as const)("waits for the %s", (read) => {
    if (read !== "switchesLoading") reads[read] = true;
    const { again } = show({ switchesLoading: read === "switchesLoading" });
    expect(seen("posts")).toBe(false);
    if (read !== "switchesLoading") reads[read] = false;
    again({ switchesLoading: false });
    expect(seen("posts")).toBe(true);
  });

  it("does not push the list down under someone reading there: it waits until its place is off the screen", () => {
    reads.posts = true;
    const { again } = show();
    scrollTo(1200, -300);
    reads.posts = false;
    again();
    expect(seen("posts")).toBe(false);
    // Its place comes into view from above: the games are still on both sides of it.
    scrollTo(700, 200);
    expect(seen("posts")).toBe(false);
    // Back above it, with its place below the screen.
    scrollTo(90, 810);
    expect(seen("posts")).toBe(true);
    // From then on it stays.
    scrollTo(1200, -300);
    expect(seen("posts")).toBe(true);
  });

  it("shows at the top of the page, though its place is in view on a tall screen", () => {
    reads.posts = true;
    const { again } = show();
    page.height = 1400;
    reads.posts = false;
    again();
    expect(seen("posts")).toBe(true);
  });

  it("shows wherever the page stands when no game follows it", () => {
    reads.posts = true;
    const { again } = show({ gamesBelow: false });
    Object.assign(page, { scrollY: 300, top: 200 });
    reads.posts = false;
    again({ gamesBelow: false });
    expect(seen("posts")).toBe(true);
  });

  it("shows a type's own list from the start, with its own word that it is loading", () => {
    reads.events = true;
    show({ type: "tryouts", gamesBelow: false });
    expect(seen("events tryout every no heading")).toBe(true);
  });

  it("stops waiting for a read that does not come", () => {
    vi.useFakeTimers();
    reads.posts = true;
    show();
    act(() => void vi.advanceTimersByTime(7_900));
    expect(seen("posts")).toBe(false);
    act(() => void vi.advanceTimersByTime(200));
    expect(seen("posts")).toBe(true);
  });
});
