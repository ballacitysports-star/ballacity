// @vitest-environment jsdom
/**
 * A long list keeps its place for as long as its history entry lives: a reload, Back and Forward find it again, and a
 * tap on its tab starts at the top. The page that comes next is often shorter, and the browser then moves the window up
 * before React has cleaned up the page that was left. On the way back what stood above a game can be missing, and come
 * later: the place is the game's.
 */
import { Fragment, StrictMode, useLayoutEffect, useReducer, useState } from "react";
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

const NOW = {
  games: 40,
  /** Games that are not in the list. */
  gone: [] as number[],
  /** How much stands above the list, and between its third game and the fourth. */
  above: 0,
  between: 0,
};
const world = { ...NOW };
let y = 0;
/** What the page says of itself: whether it is still finding its place. */
let finding = false;

const heightOf = (el: Element) => Number((el as HTMLElement).dataset.height ?? ROW);
const boxes = () => [...document.querySelectorAll("li")];
const rows = () => document.querySelectorAll("[data-list-item]").length;
const pageHeight = () => boxes().reduce((sum, box) => sum + heightOf(box), 0);
/** The window at a place, as far down as the page goes, as the browser does it. */
function windowAt(to: number) {
  const at = Math.max(0, Math.min(to, pageHeight() - WINDOW));
  if (at === y) return;
  y = at;
  document.dispatchEvent(new Event("scroll", { bubbles: true }));
}

/** As Home does it: more games as the end comes near, and its own settings in its address. */
function List() {
  const navigate = useNavigate();
  const [shown, setShown] = useState(PAGE);
  const [, again] = useReducer((n: number) => n + 1, 0);
  const games = Array.from({ length: world.games }, (_, i) => i).filter(
    (i) => !world.gone.includes(i),
  );
  finding = useScrollRestore("feed", {
    pages: shown,
    enabled: games.length > 0,
    onRestorePages: (n) => setShown((now) => Math.max(now, n)),
  });
  const own = { search: { day: "today" } as never, replace: true, resetScroll: false };
  return (
    <>
      <button onClick={() => setShown((n) => n + PAGE)}>More</button>
      <button onClick={() => void navigate(own as never)}>Today</button>
      <button onClick={again}>Something new is here</button>
      <ul>
        <li data-height={world.above} />
        {games.slice(0, shown).map((i) => (
          <Fragment key={i}>
            {i === 3 && <li data-height={world.between} />}
            <li data-list-item={`g${i}`}>
              <Link to={"/game" as never}>{`Game ${i}`}</Link>
            </li>
          </Fragment>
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
      <li data-height={1000} />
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
let router: ReturnType<typeof createRouter>;
const settle = async () => {
  for (let i = 0; i < 8; i++) await act(() => new Promise((resolve) => setTimeout(resolve, 6)));
};
async function open(strict = false) {
  history = createBrowserHistory();
  router = createRouter({ routeTree, history, scrollRestoration: true }) as never;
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
/** A click and nothing before it, as a screen reader makes one. */
const click = async (name: string) => {
  fireEvent.click(screen.getByText(name));
  await settle();
};
const tap = async (name: string) => {
  fireEvent.pointerDown(screen.getByText(name));
  await click(name);
};
/** The two ways to take a link. */
const WAYS = [
  ["tap", tap],
  ["click without a press", click],
] as const;
const back = async () => {
  act(() => history.back());
  await settle();
};
const scroll = async (to: number) => {
  act(() => windowAt(to));
  await settle();
};
/** What is on the page changes without the member doing anything. */
const arrives = async (what: Partial<typeof world>) => {
  Object.assign(world, what);
  // Not a press: the page only renders again.
  act(() => screen.getByText("Something new is here").click());
  await settle();
};
/** Where the member is: how far down, and how many games are there. */
const here = () => ({ y, games: rows() });
/** Where in the window a game starts. */
const at = (game: number) => {
  const all = boxes();
  const row = all.findIndex((box) => box.getAttribute("data-list-item") === `g${game}`);
  return row < 0 ? null : all.slice(0, row).reduce((sum, box) => sum + heightOf(box), 0) - y;
};
/** Time goes on: the page is held at its place for a moment only. */
const later = async (ms = 4000) => {
  const now = performance.now.bind(performance);
  vi.spyOn(performance, "now").mockImplementation(() => now() + ms);
  await settle();
};
const TOP = { y: 0, games: PAGE };

beforeEach(async () => {
  Object.assign(world, NOW);
  y = 0;
  Object.defineProperty(window, "scrollY", { configurable: true, get: () => y });
  Object.defineProperty(window, "scrollX", { configurable: true, value: 0 });
  Object.defineProperty(window, "innerHeight", { configurable: true, value: WINDOW });
  Object.defineProperty(document.documentElement, "scrollHeight", {
    configurable: true,
    get: pageHeight,
  });
  const box = (get: (el: HTMLElement) => number) => ({
    configurable: true,
    get(this: HTMLElement) {
      return get(this);
    },
  });
  Object.defineProperty(HTMLElement.prototype, "offsetHeight", box(heightOf));
  Object.defineProperty(
    HTMLElement.prototype,
    "offsetTop",
    box((el) => {
      const all = boxes();
      return all
        .slice(0, all.indexOf(el as HTMLLIElement))
        .reduce((sum, b) => sum + heightOf(b), 0);
    }),
  );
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

describe("the place", () => {
  it("is the game that was pressed, whatever is above it by then", async () => {
    world.between = 700;
    await arrives({ above: 300 });
    await scroll(5400);
    expect([at(22), at(24)]).toEqual([0, 400]);
    await tap("Game 24");
    Object.assign(world, { above: 0, between: 0, gone: [1, 23] });
    await back();
    expect(at(24)).toBe(400);
  });

  it("is the first game in view when none was pressed", async () => {
    await scroll(5030);
    expect([at(24), at(25)]).toEqual([-230, -30]);
    Object.assign(world, { above: 500 });
    await reload();
    expect(at(25)).toBe(-30);
  });

  it("goes by the first game in view too when the one that was pressed is out of view by then", async () => {
    // On its button: the page does not change.
    fireEvent.click(screen.getByText("Game 30"), { ctrlKey: true });
    await scroll(3010);
    Object.assign(world, { above: 500 });
    await reload();
    expect(at(15)).toBe(-10);
  });

  it("is by the last game above where something longer than the screen stands between them", async () => {
    await arrives({ between: 1500 });
    await scroll(1000);
    expect([at(2), at(3)]).toEqual([-600, 1100]);
    Object.assign(world, { above: 150 });
    await reload();
    expect(at(2)).toBe(-600);
  });

  it("is how far down the page it was, while the list had not begun", async () => {
    await arrives({ above: 700 });
    await scroll(500);
    await tap("Game 1");
    Object.assign(world, { above: 100 });
    await back();
    expect(y).toBe(500);
  });

  it("is how far down it was, once the game is not in the list any more", async () => {
    await tap("Game 31");
    Object.assign(world, { gone: [31] });
    await back();
    expect(here()).toEqual({ y: 6000, games: 36 });
    await later();
    expect(y).toBe(6000);
    expect(finding).toBe(false);
  });

  it("is looked for as the rest of the list arrives, near it meanwhile", async () => {
    await tap("Game 31");
    Object.assign(world, { games: 34, above: 400, gone: [31] });
    await back();
    expect(at(30)).toBe(400);
    Object.assign(world, { gone: [] });
    await arrives({ games: 40 });
    expect(at(31)).toBe(200);
  });
});

describe("on the way back", () => {
  beforeEach(async () => {
    await tap("Game 31");
    await back();
    expect([y, finding]).toEqual([6000, true]);
  });

  it("the game stays where it is as something comes in above it, for a moment", async () => {
    // Held here, and not by the browser as well.
    const anchor = () => document.documentElement.style.overflowAnchor;
    expect(anchor()).toBe("none");
    await arrives({ above: 300 });
    expect(at(31)).toBe(200);
    await arrives({ between: 700 });
    expect(at(31)).toBe(200);
    await later();
    expect([finding, anchor()]).toEqual([false, ""]);
    await arrives({ above: 0 });
    expect(at(31)).toBe(-100);
  });

  it.each(["wheel", "touchmove", "keydown"])(
    "a member who moves on (%s) is let go",
    async (type) => {
      act(() => void window.dispatchEvent(new Event(type)));
      expect(finding).toBe(false);
      await scroll(5000);
      await arrives({ above: 300 });
      expect(y).toBe(5000);
    },
  );

  it("one who moves on without a gesture, by the scroll bar, is let go", async () => {
    await scroll(5000);
    expect([y, finding]).toEqual([5000, false]);
    await arrives({ above: 300 });
    expect(y).toBe(5000);
  });

  it("nothing moves under a finger", async () => {
    fireEvent.pointerDown(screen.getByText("Game 31"));
    await arrives({ above: 300 });
    expect(y).toBe(6000);
  });

  it("the router moving the window once more is not the member", async () => {
    await arrives({ above: 300 });
    // As it does when it has shown the page: to how far down the page was.
    act(() => {
      windowAt(6000);
      router.emit({ type: "onRendered" } as never);
    });
    await settle();
    expect(at(31)).toBe(200);
  });

  it.each(WAYS)("a %s on Home goes to the top, and stays there", async (_, press) => {
    // Home's address is its own by then: the link makes a new entry.
    await click("Today");
    expect(finding).toBe(true);
    await press("Home");
    expect([y, finding]).toEqual([0, false]);
    await arrives({ above: 300 });
    expect(y).toBe(0);
  });
});

describe("before the place is found", () => {
  /** As far down as the first games go: there the router puts the window. */
  const END = 10 * ROW - WINDOW;
  beforeEach(async () => {
    world.games = 10;
    await reload();
    expect([y, finding]).toEqual([END, true]);
  });

  it("a member who scrolls stays where they are, and that is their place from then on", async () => {
    window.dispatchEvent(new Event("wheel"));
    await scroll(120);
    await arrives({ games: 40 });
    expect(y).toBe(120);
    await tap("A game");
    await back();
    expect(y).toBe(120);
  });

  it("a tap does not end the search", async () => {
    fireEvent.pointerDown(document.body);
    await arrives({ games: 40 });
    expect(y).toBe(6000);
  });

  it("a tap on a filter does: it changes the list, and the member goes on from there", async () => {
    await tap("Today");
    await arrives({ games: 40 });
    expect([y, finding]).toEqual([END, false]);
    await tap("A game");
    await back();
    expect(y).toBe(END);
  });

  it.each(["pointerdown", "keydown"])(
    "one who leaves (%s on a link) finds the place on the next way back, as nothing moves until then",
    async (type) => {
      const link = screen.getByText("A game");
      act(() => void link.dispatchEvent(new Event(type, { bubbles: true })));
      await arrives({ games: 40 });
      expect([y, finding]).toEqual([END, false]);
      fireEvent.click(link);
      await settle();
      await back();
      expect(here()).toEqual({ y: 6000, games: 36 });
    },
  );

  it.each([
    ["games fill the window", 10, 0],
    ["the first game stands further down", 2, 600],
  ])(
    "one who leaves is not taken for one who scrolls on, when the browser holds the page as something comes in above: %s",
    async (_, games, above) => {
      Object.assign(world, { games, above });
      await reload();
      const stood = at(0);
      fireEvent.pointerDown(screen.getByText("A game"));
      // The games in view stay where they are: the browser moves the window as far as they moved.
      await arrives({ above: above + 300 });
      await scroll(y + 300);
      expect([at(0), finding]).toEqual([stood, false]);
      await arrives({ games: 40 });
      await click("A game");
      await back();
      expect([at(30), rows()]).toEqual([0, 36]);
    },
  );

  it("one who leaves with the window near it, and the game itself still missing, finds that game next time", async () => {
    await arrives({ games: 40, gone: [30] });
    expect(y).toBe(6000);
    await tap("A game");
    Object.assign(world, { gone: [], above: 600 });
    await back();
    expect(at(30)).toBe(0);
  });

  it("one who opens a game from there comes back to that game", async () => {
    expect(at(8)).toBe(400);
    await tap("Game 8");
    Object.assign(world, { games: 40, above: 300 });
    await back();
    expect(at(8)).toBe(400);
  });

  it("one who presses something, and scrolls on, has their place there", async () => {
    fireEvent.pointerDown(screen.getByText("More"));
    await scroll(300);
    await arrives({ games: 40 });
    await tap("A game");
    await back();
    expect(y).toBe(300);
  });

  it.each(WAYS)(
    "a %s on Home does: the list stays at the top as the games arrive",
    async (_, press) => {
      await click("Today");
      expect(finding).toBe(true);
      await press("Home");
      await arrives({ games: 40 });
      expect(y).toBe(0);
    },
  );

  it("the search ends in time, as far down as the list goes, and that is the place from then on", async () => {
    await later();
    expect([y, finding]).toEqual([END, false]);
    await arrives({ games: 40 });
    expect(y).toBe(END);
    await tap("A game");
    await back();
    expect(y).toBe(END);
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
    await tap("Something new is here");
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

  it("starts at the top with what an older version stored, which was no place of this visit", async () => {
    await tap("A game");
    window.sessionStorage.setItem(KEY, JSON.stringify({ y: 6000, pages: 36, ts: Date.now() }));
    await tap("Home");
    expect(here()).toEqual(TOP);
  });
});
