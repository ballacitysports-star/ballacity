import { describe, expect, it } from "vitest";
import { feedMatches, feedOrder } from "@/lib/feed-list";
import type { Game } from "@/lib/sample-data";
import { DEFAULT_PREFS, type FeedPrefs } from "@/lib/user-prefs-store";

const game = (id: string, more: Partial<Game> = {}) =>
  ({
    id,
    title: `Run ${id}`,
    location: "Prospect Park, Brooklyn",
    host: { name: "Maya" },
    sport: "Soccer",
    date: "2026-12-18T23:00:00Z",
    price: 0,
    joined: 4,
    maxPlayers: 10,
    ...more,
  }) as Game;
/** Miles to each game; a game that is not here cannot be measured. */
const MILES: Record<string, number> = { near: 1, far: 40 };
const distance = (g: Game) => MILES[g.id] ?? null;

describe("feedMatches", () => {
  const passes = (
    games: Game[],
    prefs: Partial<FeedPrefs> = {},
    { position = null, query = "" }: { position?: string | null; query?: string } = {},
  ) =>
    games
      .filter(feedMatches({ prefs: { ...DEFAULT_PREFS, ...prefs }, position, query, distance }))
      .map((g) => g.id);

  it("passes every game with nothing chosen", () => {
    expect(passes([game("a"), game("b", { sport: "Tennis", price: 12 })])).toEqual(["a", "b"]);
  });

  it("keeps the sports, the price and the position asked for", () => {
    const games = [
      game("free", { positionsNeeded: { Goalkeeper: 1 } }),
      game("paid", { price: 5, positionsNeeded: { Goalkeeper: 0 } }),
      game("tennis", { sport: "Tennis" }),
    ];
    expect(passes(games, { preferredSports: ["Tennis"] })).toEqual(["tennis"]);
    expect(passes(games, { moneyFilter: "free" })).toEqual(["free", "tennis"]);
    expect(passes(games, { moneyFilter: "paid" })).toEqual(["paid"]);
    expect(passes(games, {}, { position: "Goalkeeper" })).toEqual(["free"]);
  });

  it("hides what is measured farther than the limit, never a game it cannot measure", () => {
    const games = [game("near"), game("far"), game("unknown")];
    expect(passes(games, { maxDistanceMi: 25 })).toEqual(["near", "unknown"]);
    expect(passes(games, { maxDistanceMi: 1 })).toEqual(["near", "unknown"]);
    expect(passes(games)).toEqual(["near", "far", "unknown"]);
  });

  it("searches the title, the place, the neighborhood, the host and the sport, in any case", () => {
    const games = [game("a"), game("b", { neighborhood: "Harlem", location: "Court 3" })];
    for (const [query, ids] of [
      ["RUN A", ["a"]],
      ["brooklyn", ["a"]],
      ["harlem", ["b"]],
      ["maya", ["a", "b"]],
      ["soccer", ["a", "b"]],
      ["golf", []],
    ] as const)
      expect(passes(games, {}, { query }), query).toEqual(ids);
  });
});

describe("feedOrder", () => {
  const order = (games: Game[], prefs: Partial<FeedPrefs> = {}, finished = false) =>
    [...games]
      .sort(
        feedOrder({
          prefs: { ...DEFAULT_PREFS, ...prefs },
          finished,
          isLocal: (g) => g.location.includes("Brooklyn"),
          distance,
        }),
      )
      .map((g) => g.id);
  const friday = "2026-12-18T23:00:00Z";
  const saturday = "2026-12-19T15:00:00Z";
  const elsewhere = { location: "Court 3" };

  it("is soonest first, and the nearer of two at the same time", () => {
    expect(
      order([
        game("near", { date: saturday }),
        game("far", { date: friday }),
        game("unknown", { date: friday }),
      ]),
    ).toEqual(["far", "unknown", "near"]);
  });

  it("is nearest first where that was picked: the member's own city, then the distance, then the time", () => {
    const games = [
      game("unknown", { ...elsewhere, date: friday }),
      game("far", { ...elsewhere, date: friday }),
      game("near", { ...elsewhere, date: saturday }),
      game("late", { date: saturday }),
      game("soon", { date: friday }),
    ];
    expect(order(games, { sortBy: "nearest" })).toEqual(["soon", "late", "near", "far", "unknown"]);
  });

  it("puts a game that needs players now first, unless the member switched that off or it is full", () => {
    const games = [
      game("soon", { date: friday }),
      game("needs", { date: saturday, urgent: true }),
      game("full", { date: saturday, urgent: true, joined: 10 }),
    ];
    expect(order(games)).toEqual(["needs", "soon", "full"]);
    const off = { sections: { showUrgent: false, showForYou: true } };
    expect(order(games, off)).toEqual(["soon", "needs", "full"]);
  });

  it("lists finished games from the latest, whatever the order picked", () => {
    const games = [game("near", { date: friday, urgent: true }), game("b", { date: saturday })];
    expect(order(games, { sortBy: "nearest" }, true)).toEqual(["b", "near"]);
  });
});
