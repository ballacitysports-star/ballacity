// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Link,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router";
import { zodValidator } from "@tanstack/zod-adapter";
import { useReducer, useState } from "react";
import { useFeedAddress } from "@/hooks/use-feed-address";
import { feedMark, OWN_SPORTS } from "@/lib/default-sports";
import { feedSearchSchema } from "@/lib/feed-search";

/** Home's address and the place on the page, with the router's own scroll restoration, as in the app. */

const page = { on: true, writes: 0, mark: OWN_SPORTS as ReturnType<typeof feedMark> };

function Feed() {
  const search = feed.useSearch() as Record<string, string>;
  const [q, setQ] = useState(search.q);
  const [day, setDay] = useState(search.day);
  const [tab, setTab] = useState(search.tab);
  const [, again] = useReducer((n: number) => n + 1, 0);
  useFeedAddress({
    address: search,
    next: { ...(q && { q }), ...(day && { day }), ...(tab !== "upcoming" && { tab }) },
    mark: page.mark,
    on: page.on,
  });
  return (
    <>
      <input aria-label="Search" value={q} onChange={(e) => setQ(e.target.value)} />
      <button onClick={() => setDay("today")}>Today</button>
      <button onClick={() => setTab("archive")}>Finished games</button>
      <button onClick={again}>Render again</button>
    </>
  );
}

const root = createRootRoute({
  component: () => (
    <>
      <Link to={"/feed" as never}>Home</Link>
      <Link to={"/game" as never}>A game</Link>
      <Outlet />
    </>
  ),
});
const feed = createRoute({
  getParentRoute: () => root,
  path: "/feed",
  validateSearch: zodValidator(feedSearchSchema),
  component: Feed,
});
const game = createRoute({
  getParentRoute: () => root,
  path: "/game",
  component: () => <p>Game</p>,
});

const settle = async () => {
  for (let i = 0; i < 6; i++) await act(() => new Promise((resolve) => setTimeout(resolve, 5)));
};
async function load(at: string) {
  const history = createMemoryHistory({ initialEntries: [at] });
  const replace = history.replace;
  history.replace = (...args) => {
    page.writes += 1;
    return replace(...args);
  };
  const router = createRouter({
    routeTree: root.addChildren([feed, game]),
    history,
    scrollRestoration: true,
  });
  render(<RouterProvider router={router as never} />);
  await settle();
  return history;
}
const said = (history: Awaited<ReturnType<typeof load>>) => {
  const search = new URLSearchParams(history.location.search);
  return ["q", "day", "tab"].map((key) => search.get(key)).join("|");
};
const tap = async (name: string) => {
  fireEvent.click(screen.getByText(name));
  await settle();
};
const scrollTo = (y: number) => {
  Object.defineProperty(window, "scrollY", { value: y, configurable: true });
  Object.defineProperty(window, "pageYOffset", { value: y, configurable: true });
  document.dispatchEvent(new Event("scroll"));
};

beforeEach(() => {
  Object.assign(page, { on: true, writes: 0, mark: OWN_SPORTS });
  window.sessionStorage.clear();
  window.scrollTo = ((to: ScrollToOptions) => scrollTo(to.top ?? 0)) as typeof window.scrollTo;
  scrollTo(0);
});
afterEach(cleanup);

describe("Home's address", () => {
  it("says what is shown, in the same history entry", async () => {
    const history = await load("/feed");
    await tap("Today");
    expect(said(history)).toBe("|today|upcoming");
    expect(history.length).toBe(1);
  });

  it("keeps up with someone who types fast", async () => {
    const history = await load("/feed");
    for (const value of ["p", "pa", "par", "park"])
      fireEvent.change(screen.getByLabelText("Search"), { target: { value } });
    await settle();
    expect(said(history)).toBe("park||upcoming");
  });

  it("is written once for each change, and not at all when it already says it", async () => {
    await load("/feed");
    // Its own mark, so that its sports are not taken for a link's.
    const first = page.writes;
    await tap("Render again");
    await tap("Render again");
    expect(page.writes).toBe(first);
    await tap("Today");
    expect(page.writes).toBe(first + 1);
    await tap("Render again");
    expect(page.writes).toBe(first + 1);
  });

  it("keeps in the history entry what of it is a link's, by name, and for as long as it is", async () => {
    const marks = () => {
      const { ownSports, linkSettings } = history.location.state;
      return [ownSports, linkSettings];
    };
    page.mark = feedMark({ showUrgent: false, preferredSports: ["Tennis"] });
    const history = await load("/feed");
    expect(marks()).toEqual([undefined, "sport,urgent"]);
    page.mark = feedMark({ preferredSports: ["Tennis"] });
    await tap("Render again");
    expect(marks()).toEqual([undefined, "sport"]);
    page.mark = feedMark({});
    await tap("Render again");
    expect(marks()).toEqual([true, undefined]);
  });

  it("is written once also where it cannot hold the text as it is", async () => {
    await load("/feed");
    const first = page.writes;
    // Half an emoji.
    fireEvent.change(screen.getByLabelText("Search"), { target: { value: "\ud83d" } });
    await settle();
    await tap("Render again");
    expect(page.writes).toBe(first + 1);
  });

  it("is left alone for a visitor on the way to signing in", async () => {
    page.on = false;
    const history = await load("/feed");
    const first = page.writes;
    await tap("Today");
    expect(page.writes).toBe(first);
    expect(said(history)).toBe("||upcoming");
  });
});

describe("the place on the page", () => {
  it("stays where it is when a day is picked half way down", async () => {
    await load("/feed");
    scrollTo(600);
    await tap("Today");
    expect(window.scrollY).toBe(600);
  });

  it("goes to the top with a tap on Home, though Home then writes its own day there again", async () => {
    const history = await load("/feed");
    await tap("Today");
    scrollTo(600);
    await tap("Home");
    expect(window.scrollY).toBe(0);
    expect(said(history)).toBe("|today|upcoming");
    // And from there on it stays again.
    scrollTo(300);
    fireEvent.change(screen.getByLabelText("Search"), { target: { value: "park" } });
    await settle();
    expect(window.scrollY).toBe(300);
  });

  it("is the old one on the way back from a game, and stays there when a filter is picked next", async () => {
    const history = await load("/feed");
    await tap("Today");
    scrollTo(600);
    await tap("A game");
    expect(window.scrollY).toBe(0);
    act(() => history.back());
    await settle();
    expect(window.scrollY).toBe(600);
    fireEvent.change(screen.getByLabelText("Search"), { target: { value: "park" } });
    await settle();
    expect(window.scrollY).toBe(600);
    expect(said(history)).toBe("park|today|upcoming");
  });

  it("starts at the top with the finished games", async () => {
    await load("/feed");
    scrollTo(600);
    await tap("Finished games");
    expect(window.scrollY).toBe(0);
  });
});
