import { describe, expect, it } from "vitest";
import { feedGamesOn, onFeedDay, parseFeedDay, type FeedDay } from "@/lib/feed-day";
import { dayNumber, formatGameWhen } from "@/lib/format";
import type { GameTiming } from "@/lib/game-time";
import type { Game } from "@/lib/sample-data";

const at = (iso: string) => new Date(iso).getTime();
const DAYS = ["today", "tomorrow", "weekend"] as const;
/** The days a game is listed under at that moment. */
const days = (game: GameTiming, now: string): FeedDay[] =>
  DAYS.filter((day) => onFeedDay(day, dayNumber(at(now)), at(now))(game));
const timed = (date: string, duration = "90 min", more: Partial<GameTiming> = {}): GameTiming => ({
  date,
  duration,
  ...more,
});

// New York is five hours behind UTC in December. 2026-12-17 is a Thursday.
const THURSDAY_NOON = "2026-12-17T17:00:00Z";
const SATURDAY_NOON = "2026-12-19T17:00:00Z";
const SUNDAY_NOON = "2026-12-20T17:00:00Z";

describe("which day a game is on", () => {
  it("goes by the calendar in New York, as the day on the card does", () => {
    // 8 PM on Thursday there is Friday in London.
    expect(days(timed("2026-12-18T01:00:00Z"), THURSDAY_NOON)).toEqual(["today"]);
    expect(days(timed("2026-12-18T17:00:00Z"), THURSDAY_NOON)).toEqual(["tomorrow"]);
    expect(days(timed("2026-12-21T17:00:00Z"), THURSDAY_NOON)).toEqual([]);
  });

  it("leaves a late game to the evening it starts on, though it ends past midnight", () => {
    // 11 PM to 12:30 AM tonight.
    expect(days(timed("2026-12-18T04:00:00Z"), THURSDAY_NOON)).toEqual(["today"]);
    // The same on Friday: no weekend game.
    expect(days(timed("2026-12-19T04:00:00Z"), THURSDAY_NOON)).toEqual(["tomorrow"]);
  });

  it("counts last night's game for today while it is still being played, and no longer", () => {
    // Friday, 11 PM to 1 AM.
    const late = timed("2026-12-19T04:00:00Z", "2 hours");
    expect(days(late, "2026-12-19T05:30:00Z")).toEqual(["today", "weekend"]);
    expect(days(late, "2026-12-19T06:05:00Z")).toEqual([]);
  });

  it("means the coming Saturday and Sunday on a weekday", () => {
    expect(days(timed("2026-12-19T15:00:00Z"), THURSDAY_NOON)).toEqual(["weekend"]);
    // Sunday, 8 PM.
    expect(days(timed("2026-12-21T01:00:00Z"), THURSDAY_NOON)).toEqual(["weekend"]);
    // Midnight as Monday begins.
    expect(days(timed("2026-12-21T05:00:00Z"), THURSDAY_NOON)).toEqual([]);
    // The weekend after.
    expect(days(timed("2026-12-26T15:00:00Z"), THURSDAY_NOON)).toEqual([]);
  });

  it("means what is left of this weekend on a Saturday and on a Sunday", () => {
    expect(days(timed("2026-12-19T22:00:00Z"), SATURDAY_NOON)).toEqual(["today", "weekend"]);
    expect(days(timed("2026-12-20T22:00:00Z"), SATURDAY_NOON)).toEqual(["tomorrow", "weekend"]);
    expect(days(timed("2026-12-20T22:00:00Z"), SUNDAY_NOON)).toEqual(["today", "weekend"]);
    expect(days(timed("2026-12-21T22:00:00Z"), SUNDAY_NOON)).toEqual(["tomorrow"]);
    expect(days(timed("2026-12-26T15:00:00Z"), SUNDAY_NOON)).toEqual([]);
  });

  it("counts an all-day game on each of its days", () => {
    // Friday to Sunday: three whole days from midnight in New York.
    const event = timed("2026-12-18T05:00:00Z", "3 days", {
      allDay: true,
      endsAt: "2026-12-21T05:00:00Z",
    });
    expect(days(event, THURSDAY_NOON)).toEqual(["tomorrow", "weekend"]);
    expect(days(event, SATURDAY_NOON)).toEqual(["today", "tomorrow", "weekend"]);
    expect(days(event, SUNDAY_NOON)).toEqual(["today", "weekend"]);
    // Its last day is the Sunday, not the Monday its stored end falls on.
    expect(days(event, "2026-12-21T17:00:00Z")).toEqual([]);
  });

  it("counts a timed event of whole days on the day it ends too, whatever the clock says", () => {
    // From Friday 6 PM to Saturday 6 PM, and to Sunday 6 PM.
    const oneDay = timed("2026-12-18T23:00:00Z", "1 day", { endsAt: "2026-12-19T23:00:00Z" });
    expect(days(oneDay, "2026-12-18T17:00:00Z")).toEqual(["today", "tomorrow", "weekend"]);
    const twoDays = timed("2026-12-18T23:00:00Z", "2 days", { endsAt: "2026-12-20T23:00:00Z" });
    expect(days(twoDays, SATURDAY_NOON)).toEqual(["today", "tomorrow", "weekend"]);
    expect(days(twoDays, SUNDAY_NOON)).toEqual(["today", "weekend"]);
  });

  it("counts a timed event of several days on each of them too", () => {
    // Friday 10 AM to Sunday 2 PM.
    const event = timed("2026-12-18T15:00:00Z", "2 days", { endsAt: "2026-12-20T19:00:00Z" });
    expect(days(event, THURSDAY_NOON)).toEqual(["tomorrow", "weekend"]);
    expect(days(event, SATURDAY_NOON)).toEqual(["today", "tomorrow", "weekend"]);
  });

  it("keeps the days apart on both nights the clocks change", () => {
    // Sunday 2026-11-01, clocks back: 12:30 AM is still UTC-4, 11:30 PM is UTC-5.
    expect(days(timed("2026-11-01T04:30:00Z"), "2026-10-31T17:00:00Z")).toEqual([
      "tomorrow",
      "weekend",
    ]);
    expect(days(timed("2026-11-02T04:30:00Z"), "2026-11-01T17:00:00Z")).toEqual([
      "today",
      "weekend",
    ]);
    // Sunday 2027-03-14, clocks forward: 11:30 PM is UTC-4.
    expect(days(timed("2027-03-15T03:30:00Z"), "2027-03-13T17:00:00Z")).toEqual([
      "tomorrow",
      "weekend",
    ]);
  });

  it("agrees with the day on the card, for a game at any half hour of a week", () => {
    const now = Date.now();
    const today = dayNumber(now);
    for (let i = 1; i < 7 * 48; i++) {
      const game = timed(new Date(now + i * 1_800_000).toISOString());
      const card = formatGameWhen(game).split(" · ")[0];
      expect(onFeedDay("today", today, now)(game), card).toBe(card === "Today");
      expect(onFeedDay("tomorrow", today, now)(game), card).toBe(card === "Tomorrow");
      if (onFeedDay("weekend", today, now)(game)) expect(card).toMatch(/^(Today|Tomorrow|Sat|Sun)/);
    }
  });

  it("leaves out a game whose date cannot be read", () => {
    expect(days(timed("soon"), THURSDAY_NOON)).toEqual([]);
  });
});

describe("feedGamesOn", () => {
  const nobody = { userId: "me", joinedIds: new Set<string>() };
  const THURSDAY = dayNumber(at(THURSDAY_NOON));
  const game = (id: string, date: string, more: Partial<Game & { hostUserId: string }> = {}) =>
    ({ id, date, duration: "90 min", ...more }) as Game & { hostUserId?: string };
  // A weekly run: this Thursday, this Saturday and the Saturday after.
  const series = [
    game("thu", "2026-12-18T01:00:00Z", { seriesId: "s" }),
    game("sat", "2026-12-19T15:00:00Z", { seriesId: "s" }),
    game("next", "2026-12-26T15:00:00Z", { seriesId: "s" }),
  ];

  it("shows a series as its session on that day, and still counts the whole series", () => {
    const on = (day: FeedDay) =>
      feedGamesOn(series, day, THURSDAY, "all", nobody, at(THURSDAY_NOON)).map((g) => [
        g.id,
        g.seriesCount,
      ]);
    expect(on("today")).toEqual([["thu", 3]]);
    expect(on("weekend")).toEqual([["sat", 3]]);
    expect(on("tomorrow")).toEqual([]);
  });

  it("counts only the member's own sessions while their own games are asked for", () => {
    const mine = { userId: "me", joinedIds: new Set(["sat", "next"]) };
    expect(
      feedGamesOn(series, "weekend", THURSDAY, "joined", mine, at(THURSDAY_NOON)).map((g) => [
        g.id,
        g.seriesCount,
      ]),
    ).toEqual([["sat", 2]]);
    expect(feedGamesOn(series, "today", THURSDAY, "joined", mine, at(THURSDAY_NOON))).toEqual([]);
  });

  it("leaves out a game that is over or called off, and says nothing of a series on a single game", () => {
    const now = at("2026-12-18T00:00:00Z");
    const games = [
      game("over", "2026-12-17T20:00:00Z"),
      game("off", "2026-12-18T02:00:00Z", { status: "cancelled" }),
      game("on", "2026-12-18T02:00:00Z"),
    ];
    const shown = feedGamesOn(games, "today", THURSDAY, "all", nobody, now);
    expect(shown.map((g) => g.id)).toEqual(["on"]);
    expect(shown[0].seriesCount).toBeUndefined();
  });
});

describe("parseFeedDay", () => {
  it("takes the three days and nothing else", () => {
    expect(DAYS.map(parseFeedDay)).toEqual([...DAYS]);
    expect(["", "Today", "friday", undefined, 5].map(parseFeedDay)).toEqual(Array(5).fill(null));
  });
});
