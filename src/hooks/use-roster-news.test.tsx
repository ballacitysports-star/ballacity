// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, renderHook } from "@testing-library/react";

const said = vi.hoisted(() => ({
  messages: [] as { text: string; id: unknown; description: unknown }[],
}));
vi.mock("sonner", () => ({
  toast: (text: string, opts: { id?: unknown; description?: unknown }) => {
    said.messages.push({ text, id: opts.id, description: opts.description });
  },
}));

import { ROSTER_NEWS_PAUSE_MS, useRosterNews } from "./use-roster-news";

type Input = Parameters<typeof useRosterNews>[0];
const p = (userId: string) => ({ userId, displayName: userId });

/** The page as a full answer leaves it: `who` on the roster, and in the answer. */
const answered = (who: string[], over: Partial<Input> = {}): Input => ({
  roster: who.map(p),
  answerIds: new Set(who),
  viewerId: "me",
  isHost: false,
  maxPlayers: 10,
  over: false,
  ...over,
});
const LOADING: Input = { ...answered([]), answerIds: null };

const open = (first: Input) =>
  renderHook((input: Input) => useRosterNews(input), {
    initialProps: first,
  });
const pause = (ms = ROSTER_NEWS_PAUSE_MS) => act(() => void vi.advanceTimersByTime(ms));
const texts = () => said.messages.map((m) => m.text);

beforeEach(() => {
  said.messages = [];
  vi.useFakeTimers();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("useRosterNews", () => {
  it("opening the page is silent, for a player and for the host", () => {
    const player = open(LOADING);
    player.rerender(answered(["me", "Sam", "Alex"]));
    pause();
    expect(texts()).toEqual([]);

    const host = open({ ...LOADING, isHost: true });
    pause();
    host.rerender(answered(["Sam", "Alex", "Kim", "Lee"], { isHost: true }));
    pause();
    expect(texts()).toEqual([]);
  });

  it("the viewer's own join is silent, though the whole roster appears with it", () => {
    const { rerender } = open(LOADING);
    // A visitor may not read the roster: the answer is empty.
    rerender(answered([]));
    pause();
    // Their row arrives on its own, then the read it makes possible.
    rerender({ ...answered(["me"]), answerIds: new Set() });
    pause();
    rerender(answered(["me", "Sam", "Alex", "Kim"]));
    pause();
    expect(texts()).toEqual([]);
    // From then on, changes are news.
    rerender(answered(["me", "Sam", "Alex", "Kim", "Lee"]));
    pause();
    expect(texts()).toEqual(["Lee joined the game"]);
  });

  it("the viewer's own leave is silent, and so is a leave that failed", () => {
    const { rerender } = open(answered(["me", "Sam"]));
    pause();
    rerender({ ...answered(["Sam"]), answerIds: new Set(["me", "Sam"]) });
    pause();
    rerender(answered([]));
    pause();
    rerender(answered(["me", "Sam"]));
    pause();
    expect(texts()).toEqual([]);
  });

  it("a host who takes a spot in their own game, or gives it up, does not hear about themselves", () => {
    const { rerender } = open(answered(["Sam"], { isHost: true }));
    pause();
    rerender(answered(["Sam", "me"], { isHost: true }));
    pause();
    rerender(answered(["Sam", "Alex"], { isHost: true }));
    pause();
    expect(texts()).toEqual(["Alex joined the game"]);
  });

  it("puts changes that come close together into one message, with the count", () => {
    const { rerender } = open(answered(["me", "Kim"]));
    pause();
    rerender(answered(["me", "Kim", "Sam"]));
    pause(ROSTER_NEWS_PAUSE_MS - 100);
    rerender(answered(["me", "Kim", "Sam", "Alex"]));
    pause(ROSTER_NEWS_PAUSE_MS - 100);
    expect(texts()).toEqual([]);
    pause(100);
    expect(said.messages).toEqual([
      {
        text: "Sam and Alex joined the game",
        id: "roster-news",
        description: "4 of 10 playing · 6 spots left",
      },
    ]);
    pause();
    rerender(answered(["me", "Sam", "Alex", "Lee"]));
    pause();
    expect(texts()[1]).toBe("Lee joined and 1 player left");
  });

  it("a player who came and went within the pause is no news", () => {
    const { rerender } = open(answered(["me"]));
    pause();
    rerender(answered(["me", "Sam"]));
    pause(200);
    rerender(answered(["me"]));
    pause();
    expect(texts()).toEqual([]);
  });

  it("the host hears the first real join of an empty game", () => {
    const { rerender } = open({ ...LOADING, isHost: true });
    rerender(answered([], { isHost: true }));
    pause();
    rerender(answered(["Sam"], { isHost: true }));
    pause();
    expect(texts()).toEqual(["Sam joined the game"]);
  });

  it("a host whose session ran out does not hear the whole game leave and come back", () => {
    const four = ["Sam", "Alex", "Kim", "Lee"];
    const { rerender } = open(answered(four, { isHost: true }));
    pause();
    rerender(answered([], { isHost: true }));
    pause();
    rerender(answered(four, { isHost: true }));
    pause();
    expect(texts()).toEqual([]);
  });

  it("the only player leaving is news to the host", () => {
    const { rerender } = open(answered(["Sam"], { isHost: true }));
    pause();
    rerender(answered([], { isHost: true }));
    pause();
    expect(texts()).toEqual(["A player left the game"]);
  });

  it("a removal by this host is not said again; a later return is news", () => {
    const { rerender, result } = open(answered(["Sam", "Alex"], { isHost: true }));
    pause();
    act(() => result.current.expect("Sam", "go"));
    // Someone else joins before the removal reaches the list.
    rerender(answered(["Sam", "Alex", "Kim"], { isHost: true }));
    pause();
    rerender(answered(["Alex", "Kim"], { isHost: true }));
    pause();
    expect(texts()).toEqual(["Kim joined the game"]);
    rerender(answered(["Alex", "Kim", "Sam"], { isHost: true }));
    pause();
    expect(texts()).toEqual(["Kim joined the game", "Sam joined the game"]);
  });

  it("a removal that failed brings the player back in silence", () => {
    const { rerender, result } = open(answered(["Sam", "Alex"], { isHost: true }));
    pause();
    act(() => result.current.expect("Sam", "go"));
    rerender({ ...answered(["Alex"], { isHost: true }), answerIds: new Set(["Sam", "Alex"]) });
    pause();
    act(() => result.current.expect("Sam", "stay"));
    rerender(answered(["Sam", "Alex"], { isHost: true }));
    pause();
    expect(texts()).toEqual([]);
    // And later, on their own, they leave.
    rerender(answered(["Alex"], { isHost: true }));
    pause();
    expect(texts()).toEqual(["A player left the game"]);
  });

  it("a removal that failed before the list changed leaves nothing expected", () => {
    const { rerender, result } = open(answered(["Sam", "Alex"], { isHost: true }));
    pause();
    act(() => result.current.expect("Sam", "go"));
    act(() => result.current.expect("Sam", "stay"));
    rerender(answered(["Alex"], { isHost: true }));
    pause();
    expect(texts()).toEqual(["A player left the game"]);
  });

  it("declining a request, or failing to, expects nothing: that player was not on the list", () => {
    const { rerender, result } = open(answered(["Alex"], { isHost: true }));
    pause();
    act(() => result.current.expect("Sam", "go"));
    rerender(answered(["Alex", "Sam"], { isHost: true }));
    pause();
    expect(texts()).toEqual(["Sam joined the game"]);

    act(() => result.current.expect("Kim", "go"));
    act(() => result.current.expect("Kim", "stay"));
    rerender(answered(["Alex", "Sam", "Kim"], { isHost: true }));
    pause();
    expect(texts()).toEqual(["Sam joined the game", "Kim joined the game"]);
  });

  it("a removed player who comes back is news again, then and later", () => {
    const { rerender, result } = open(answered(["Sam", "Alex"], { isHost: true }));
    pause();
    act(() => result.current.expect("Sam", "go"));
    rerender(answered(["Alex"], { isHost: true }));
    pause();
    rerender(answered(["Alex", "Sam"], { isHost: true }));
    pause();
    rerender(answered(["Alex"], { isHost: true }));
    pause();
    expect(texts()).toEqual(["Sam joined the game", "A player left the game"]);
  });

  it("says nothing on a game that is over, nor when it opens again", () => {
    const { rerender } = open(answered(["me", "Sam"], { over: true }));
    pause();
    rerender(answered(["me"], { over: true }));
    pause();
    rerender(answered(["me", "Sam", "Alex"]));
    pause();
    expect(texts()).toEqual([]);
  });

  it("a page that is closed says nothing", () => {
    const { rerender, unmount } = open(answered(["me"]));
    pause();
    rerender(answered(["me", "Sam"]));
    unmount();
    pause();
    expect(texts()).toEqual([]);
  });
});
