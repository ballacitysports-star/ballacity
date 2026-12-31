// @vitest-environment jsdom
/**
 * A long list keeps its place for as long as its history entry lives: a reload, Back and Forward find it again, and a
 * tap on its tab starts at the top. The page that comes next is often shorter, and the browser then moves the window up
 * before React has cleaned up the page that was left.
 */
import { StrictMode, useLayoutEffect, useReducer, useState } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import {
  createBrowserHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Link,
  Outlet,
  RouterProvider,
  useNavigate,
} from "@tanstack/react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useScrollRestore } from "@/hooks/use-scroll-restore";

const PAGE = 12;
const ROW = 200;
const WINDOW = 800;
const KEY = "openrun:scroll:feed";

const world = { games: 40 };
let y = 0;

const rows = () => document.querySelectorAll("li").length;
/** The window at a place, as far down as the page goes, as the browser does it. */
function windowAt(to: number) {
  const at = Math.max(0, Math.min(to, rows() * ROW - WINDOW));
  if (at === y) return;
  y = at;
  document.dispatchEvent(new Event("scroll", { bubbles: true }));
}

/** As Home does it: more games as the end comes near, and its own settings in its address. */
function List() {
  const navigate = useNavigate();
  const [shown, setShown] = useState(PAGE);
  const [, again] = useReducer((n: number) => n + 1, 0);
  useScrollRestore("feed", {
    pages: shown,
    enabled: world.games > 0,
    onRestorePages: (n) => setShown((now) => Math.max(now, n)),
  });
  const own = { search: { day: "today" } as never, replace: true, resetScroll: false };
  return (
    <>
      <button onClick={() => setShown((n) => n + PAGE)}>More</button>
      <button onClick={() => void navigate(own as never)}>Today</button>
      <button onClick={again}>The games are here</button>
      <ul>
        {Array.from({ length: Math.min(shown, world.games) }, (_, i) => (
          <li key={i} />
        ))}
      </ul>
    </>
  );
}
/** Shorter than where the member stood: the window is moved up as it takes the list's place. */
function Game() {
  useLayoutEffect(() => windowAt(y), []);
  return (
    <ul>
      <li />
      <li />
      <li />
      <li />
      <li />
    </ul>
  );
}

const root = createRootRoute({
  component: () => (
    <>
      <Link to={"/feed" as never} search={{} as never}>
        Home
      </Link>
      <Link to={"/game" as never}>A game</Link>
      <Outlet />
    </>
  ),
});
const routeTree = root.addChildren([
  createRoute({ getParentRoute: () => root, path: "/feed", component: List }),
  createRoute({ getParentRoute: () => root, path: "/game", component: Game }),
]);

let history: ReturnType<typeof createBrowserHistory>;
const settle = async () => {
  for (let i = 0; i < 8; i++) await act(() => new Promise((resolve) => setTimeout(resolve, 6)));
};
async function open(strict = false) {
  history = createBrowserHistory();
  const router = createRouter({ routeTree, history, scrollRestoration: true });
  const app = <RouterProvider router={router as never} />;
  render(strict ? <StrictMode>{app}</StrictMode> : app);
  await settle();
}
/** The app goes, without taking the page apart: what it stored until then is all there is when it opens again. */
async function reload(strict = false) {
  window.dispatchEvent(new Event("pagehide"));
  const stored = window.sessionStorage.getItem(KEY)!;
  cleanup();
  history.destroy();
  window.sessionStorage.setItem(KEY, stored);
  y = 0;
  await open(strict);
}
const tap = async (name: string) => {
  fireEvent.click(screen.getByText(name));
  await settle();
};
const back = async () => {
  act(() => history.back());
  await settle();
};
const scroll = async (to: number) => {
  act(() => windowAt(to));
  await settle();
};
/** Where the member is: how far down, and how many games are there. */
const here = () => ({ y, games: rows() });
const TOP = { y: 0, games: PAGE };

beforeEach(async () => {
  Object.assign(world, { games: 40 });
  y = 0;
  Object.defineProperty(window, "scrollY", { configurable: true, get: () => y });
  Object.defineProperty(window, "scrollX", { configurable: true, value: 0 });
  Object.defineProperty(window, "innerHeight", { configurable: true, value: WINDOW });
  Object.defineProperty(document.documentElement, "scrollHeight", {
    configurable: true,
    get: () => rows() * ROW,
  });
  vi.stubGlobal("scrollTo", ({ top = 0 }: ScrollToOptions) => windowAt(top));
  window.sessionStorage.clear();
  window.history.pushState(null, "", "/feed");
  await open();
  await tap("More");
  await tap("More");
  await scroll(6000);
  expect(here()).toEqual({ y: 6000, games: 36 });
});
afterEach(() => {
  cleanup();
  history.destroy();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("Back", () => {
  it("finds the place the member left, not the one the next page forced", async () => {
    await tap("A game");
    expect(y).toBe(0);
    await back();
    expect(here()).toEqual({ y: 6000, games: 36 });
  });

  it("finds it however long the member was away", async () => {
    await tap("A game");
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + 3 * 60 * 60_000);
    await back();
    expect(here()).toEqual({ y: 6000, games: 36 });
  });

  it("finds it when the page wrote its own address meanwhile, also as the last thing before it was left", async () => {
    await tap("Today");
    await tap("A game");
    await back();
    expect(window.location.search).toBe("?day=today");
    expect(here()).toEqual({ y: 6000, games: 36 });
  });

  it("finds each visit's own place", async () => {
    await tap("A game");
    await tap("Home");
    await tap("More");
    await scroll(3000);
    await tap("A game");
    await back();
    expect(here()).toEqual({ y: 3000, games: 24 });
    await back();
    await back();
    expect(here()).toEqual({ y: 6000, games: 36 });
  });
});

describe("a tap on Home", () => {
  it.each(["navigate", "reload"])(
    "starts at the top, at once and later, in a tab opened by a %s",
    async (type) => {
      vi.spyOn(performance, "getEntriesByType").mockReturnValue([{ type }] as never);
      await tap("A game");
      await tap("Home");
      expect(here()).toEqual(TOP);
      await scroll(1000);
      await tap("A game");
      const now = Date.now();
      vi.spyOn(Date, "now").mockReturnValue(now + 60_000);
      await tap("Home");
      expect(here()).toEqual(TOP);
    },
  );
});

describe("a reload", () => {
  it("finds the place, in development too, where React mounts the page twice", async () => {
    await reload();
    expect(here()).toEqual({ y: 6000, games: 36 });
    await reload(true);
    expect(here()).toEqual({ y: 6000, games: 36 });
  });

  it("finds it when the games come late, also after the page wrote its own address", async () => {
    world.games = 0;
    await reload();
    expect(here()).toEqual({ y: 0, games: 0 });
    await tap("Today");
    world.games = 40;
    await tap("The games are here");
    expect(here()).toEqual({ y: 6000, games: 36 });
  });

  it("keeps the place when the page is left before its list was long enough", async () => {
    world.games = 5;
    await reload();
    await tap("A game");
    world.games = 40;
    await back();
    expect(here()).toEqual({ y: 6000, games: 36 });
  });

  it("leaves a member who scrolls meanwhile where they are", async () => {
    world.games = 10;
    await reload();
    window.dispatchEvent(new Event("wheel"));
    await scroll(120);
    world.games = 40;
    await tap("More");
    expect(y).toBe(120);
    await tap("A game");
    await back();
    expect(y).toBe(120);
  });

  it("starts at the top with what an older version stored, which was no place of this visit", async () => {
    await tap("A game");
    window.sessionStorage.setItem(KEY, JSON.stringify({ y: 6000, pages: 36, ts: Date.now() }));
    await tap("Home");
    expect(here()).toEqual(TOP);
  });
});
