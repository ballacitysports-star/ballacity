// @vitest-environment jsdom
/**
 * The Highlights feed when a page of it can't be loaded: it says so and offers Try again, never "nothing here" or
 * "all caught up", and a failing server is asked again only by a tap or when the device is back online.
 */
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";

const env = vi.hoisted(() => ({
  search: {} as { sport?: string },
  user: { id: "me" } as { id: string } | null,
  /** Every page asked for, in order; each test answers or fails them itself. */
  pages: [] as {
    sport: string | null;
    cursor: string | null;
    answer: (res: unknown) => void;
    fail: () => void;
  }[],
  liveChange: () => {},
}));

vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (opts: Record<string, unknown>) => ({
    options: opts,
    useSearch: () => env.search,
    useNavigate: () => vi.fn(),
  }),
  Link: ({ children }: { children: ReactNode }) => <a href="#">{children}</a>,
}));
vi.mock("@/lib/highlight-feed.functions", () => ({
  listHighlightFeed: ({ data }: { data: { sport: string | null; cursor: string | null } }) =>
    new Promise((resolve, reject) =>
      env.pages.push({ ...data, answer: resolve, fail: () => reject(new Error("fetch xyz")) }),
    ),
  listHighlightFeedSports: async () => ["Soccer"],
}));
vi.mock("@/hooks/use-reel-realtime", () => ({
  useReelRealtime: (onChange: () => void) => {
    env.liveChange = onChange;
  },
}));
vi.mock("@/hooks/use-parent-mode", () => ({ useParentMode: () => ({ isParentMode: false }) }));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ user: env.user, loading: false }) }));
vi.mock("@/components/InlineVideoPlayer", () => ({ InlineVideoPlayer: () => null }));
vi.mock("@/components/FollowButton", () => ({ FollowButton: () => null }));
vi.mock("@/components/PostEngagement", () => ({ PostEngagement: () => null }));
vi.mock("@/components/FlagReelButton", () => ({ FlagReelButton: () => null }));
vi.mock("@/components/public/SignedOutPreview", () => ({
  SampleRows: () => <p>Sample highlights</p>,
  SignUpPrompt: () => null,
}));

import { Route } from "@/routes/_tabs.highlights";

const Page = (Route as unknown as { options: { component: () => ReactNode } }).options.component;

/** The end of the list is on screen: like the browser, an observer reports as soon as it starts to watch. */
class EndOnScreen {
  constructor(private cb: IntersectionObserverCallback) {}
  observe() {
    queueMicrotask(() => this.cb([{ isIntersecting: true }] as never, this as never));
  }
  disconnect() {}
}

const LOAD_FAILED = "Couldn't load highlights.";
const MORE_FAILED = "Couldn't load more highlights.";
const EMPTY = "No highlights here yet";
const CAUGHT_UP = "You're all caught up.";
const reel = (id: string, createdAt: string) => ({
  id,
  title: `Reel ${id}`,
  caption: null,
  hashtags: [],
  sport: null,
  videoUrl: null,
  fallbackVideoUrl: null,
  thumbnailUrl: null,
  createdAt,
  author: { id: "a", displayName: "Ana", username: null, avatarUrl: null, initials: "A" },
  game: null,
});
const PAGE_1 = { items: [reel("one", "2026-11-19T10:00:00Z")], nextCursor: "c1" };
const PAGE_2 = { items: [reel("two", "2026-11-18T10:00:00Z")], nextCursor: null };
const NONE = { items: [], nextCursor: null };

const answer = (i: number, res: unknown) => act(async () => env.pages[i]!.answer(res));
const fail = (i: number) => act(async () => env.pages[i]!.fail());
const tryAgain = () =>
  act(async () => void fireEvent.click(screen.getByRole("button", { name: "Try again" })));
const settle = () => act(async () => {});

beforeEach(() => {
  env.search = {};
  env.user = { id: "me" };
  env.pages = [];
  vi.stubGlobal("IntersectionObserver", EndOnScreen);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("/highlights when the first page fails", () => {
  it("says so with Try again, never that there is nothing, and Try again loads the feed", async () => {
    render(<Page />);
    await fail(0);
    expect(screen.getByRole("alert").textContent).toContain(LOAD_FAILED);
    expect(document.body.textContent).not.toContain("xyz");
    expect(screen.queryByText(EMPTY)).toBeNull();
    expect(screen.queryByText(CAUGHT_UP)).toBeNull();
    expect(env.pages).toHaveLength(1);

    await tryAgain();
    expect(screen.queryByRole("alert")).toBeNull();
    await answer(1, PAGE_1);
    expect(screen.getByText("Reel one")).toBeTruthy();
  });

  it("keeps saying so when a live refresh fails too, and shows the feed when one answers", async () => {
    render(<Page />);
    await fail(0);
    act(() => env.liveChange());
    expect(screen.getByRole("alert")).toBeTruthy();
    await fail(1);
    expect(screen.getByRole("alert").textContent).toContain(LOAD_FAILED);
    expect(screen.queryByText(EMPTY)).toBeNull();

    act(() => env.liveChange());
    await answer(2, PAGE_1);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByText("Reel one")).toBeTruthy();
    // The feed goes on from there.
    expect(env.pages[3]).toMatchObject({ cursor: "c1" });
  });

  it("shows a signed-out visitor the error, not the samples", async () => {
    env.user = null;
    render(<Page />);
    await fail(0);
    expect(screen.getByRole("alert").textContent).toContain(LOAD_FAILED);
    expect(screen.queryByText("Sample highlights")).toBeNull();
  });

  it("tries once more when the device is back online", async () => {
    render(<Page />);
    await fail(0);
    await act(async () => void window.dispatchEvent(new Event("online")));
    expect(env.pages).toHaveLength(2);
    await answer(1, NONE);
    expect(screen.getByText(EMPTY)).toBeTruthy();
    await act(async () => void window.dispatchEvent(new Event("online")));
    expect(env.pages).toHaveLength(2);
  });
});

it("/highlights says there is nothing only after an empty answer", async () => {
  render(<Page />);
  await settle();
  expect(screen.queryByText(EMPTY)).toBeNull();
  await answer(0, NONE);
  expect(screen.getByText(EMPTY)).toBeTruthy();
  expect(screen.queryByRole("alert")).toBeNull();
});

describe("/highlights when a later page fails", () => {
  it("keeps the reels, asks no more by itself, and Try again goes on from the same place", async () => {
    render(<Page />);
    await answer(0, PAGE_1);
    expect(env.pages[1]).toMatchObject({ cursor: "c1" });
    await fail(1);
    expect(screen.getByText("Reel one")).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toContain(MORE_FAILED);
    expect(screen.queryByText(CAUGHT_UP)).toBeNull();
    await settle();
    await settle();
    expect(env.pages).toHaveLength(2);

    await tryAgain();
    expect(env.pages).toHaveLength(3);
    expect(env.pages[2]).toMatchObject({ cursor: "c1" });
    await answer(2, PAGE_2);
    expect(screen.getByText("Reel two")).toBeTruthy();
    expect(screen.getByText(CAUGHT_UP)).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("asks for that page again when the device is back online", async () => {
    render(<Page />);
    await answer(0, PAGE_1);
    await fail(1);
    await act(async () => void window.dispatchEvent(new Event("online")));
    expect(env.pages[2]).toMatchObject({ cursor: "c1" });
    await answer(2, PAGE_2);
    expect(screen.getByText("Reel two")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

describe("/highlights when another sport is picked while a page of the last one is out", () => {
  const pickSoccer = async (view: ReturnType<typeof render>) => {
    env.search = { sport: "Soccer" };
    view.rerender(<Page />);
    await settle();
    expect(env.pages.at(-1)).toMatchObject({ sport: "Soccer", cursor: null });
  };

  it("drops its first page", async () => {
    const view = render(<Page />);
    await pickSoccer(view);
    await answer(0, PAGE_1);
    expect(screen.queryByText("Reel one")).toBeNull();
    await answer(1, NONE);
    expect(screen.getByText(EMPTY)).toBeTruthy();
    expect(screen.queryByText("Reel one")).toBeNull();
  });

  it.each([
    ["answer", () => answer(1, PAGE_2)],
    ["failure", () => fail(1)],
  ])("drops a later page's %s", async (_kind, end) => {
    const view = render(<Page />);
    await answer(0, PAGE_1);
    await pickSoccer(view);
    await answer(2, { items: [reel("three", "2026-11-17T10:00:00Z")], nextCursor: null });
    await end();
    expect(screen.getAllByText(/^Reel /).map((title) => title.textContent)).toEqual(["Reel three"]);
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

it("/highlights shows what a live refresh brings before a slow first page, once", async () => {
  render(<Page />);
  act(() => env.liveChange());
  await answer(1, PAGE_1);
  expect(screen.getByText("Reel one")).toBeTruthy();
  await answer(0, PAGE_1);
  expect(screen.getAllByText("Reel one")).toHaveLength(1);
});
