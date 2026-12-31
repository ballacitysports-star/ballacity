import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  describeConflict,
  findSlotConflicts,
  gameToBusyBlocks,
  suggestSlotFixes,
} from "@/lib/availability-conflicts";
import { buildCityJsonLd, toPublicGameSeo, type CityGameRow } from "@/lib/city-seo";
import { formatGameEnds, gameStartDate } from "@/lib/format";
import { gamePageHead } from "@/lib/game-head";
import { resolveGameStatus } from "@/lib/game-status";
import { pendingFor, type GameInviteWithGame } from "@/lib/game-invites";
import { gameEndsAt, isGameFinished } from "@/lib/game-time";
import { inviteSearchFor } from "@/lib/host-invites";
import { inviteLinkExpired, joinPreflightRefusal } from "@/lib/join-preflight";
import { nextKidsGames } from "@/lib/kids-upcoming";
import { computeLiveStatus, resolveJoinGate, type JoinState } from "@/lib/live-status";
import { listingStatus } from "@/lib/live-listings";
import { buildNeedsAction, type TodayGame } from "@/lib/needs-action";
import { payEntryBlock, type PayEntryInput } from "@/lib/pay-entry-gate";
import { holdExpiresAt, holdsReleaseUntil } from "@/lib/payment-hold";
import type { Game } from "@/lib/sample-data";

/** New York is five hours behind UTC on these days. */
const ny = (day: number, time: string) => Date.parse(`2026-12-${day}T${time}:00-05:00`);

/** Saturday, December 19: created all-day, so from midnight for whole days. */
const ALL_DAY = {
  id: "g1",
  title: "Open run",
  date: "2026-12-19T05:00:00.000Z",
  duration: "1440 min",
  endsAt: "2026-12-20T05:00:00.000Z",
  allDay: true,
  timezone: "America/New_York",
} as unknown as Game;
const TWO_DAYS = {
  ...ALL_DAY,
  duration: "2880 min",
  endsAt: "2026-12-21T05:00:00.000Z",
} as Game;
/** The same day as a timed game, 6 to 7 PM, and that one made all-day with its old times left in place. */
const TIMED = {
  ...ALL_DAY,
  allDay: false,
  date: "2026-12-19T23:00:00.000Z",
  duration: "60 min",
  endsAt: "2026-12-20T00:00:00.000Z",
} as Game;
const OLD_TIMES = { ...TIMED, allDay: true } as Game;

const iso = (at: number) => new Date(at).toISOString();

describe("when an all-day game is over", () => {
  it.each<[string, Partial<Game>, number]>([
    ["created all-day", ALL_DAY, ny(20, "00:00")],
    ["two days", TWO_DAYS, ny(21, "00:00")],
    ["without a stored end", { ...ALL_DAY, endsAt: null }, ny(20, "00:00")],
    ["made all-day with its evening times left", OLD_TIMES, ny(20, "00:00")],
    ["made all-day, 6 PM to 1 AM", { ...OLD_TIMES, endsAt: iso(ny(20, "01:00")) }, ny(20, "00:00")],
    [
      "made all-day, to Sunday 5 PM",
      { ...OLD_TIMES, endsAt: iso(ny(20, "17:00")) },
      ny(21, "00:00"),
    ],
    ["with a zone nobody knows", { ...OLD_TIMES, timezone: "Not/AZone" }, ny(20, "00:00")],
    ["without a zone", { ...OLD_TIMES, timezone: null }, ny(20, "00:00")],
    [
      "in Los Angeles",
      { ...OLD_TIMES, timezone: "America/Los_Angeles" },
      Date.parse("2026-12-20T08:00:00Z"),
    ],
  ])("%s: at the end of its last day", (_n, game, end) => {
    expect(iso(gameEndsAt(game as Game))).toBe(iso(end));
  });

  it("knows the length of the day the clocks change", () => {
    // Sunday, November 1, 2026 has 25 hours in New York, Sunday, March 8 has 23.
    const evening = (date: string) => ({ ...OLD_TIMES, date, endsAt: null }) as Game;
    expect(iso(gameEndsAt(evening("2026-11-01T23:00:00.000Z")))).toBe("2026-11-02T05:00:00.000Z");
    expect(iso(gameEndsAt(evening("2026-03-07T22:00:00.000Z")))).toBe("2026-03-08T05:00:00.000Z");
    expect(iso(gameEndsAt(evening("2026-03-08T22:00:00.000Z")))).toBe("2026-03-09T04:00:00.000Z");
  });

  it("leaves a timed game's end as it was", () => {
    expect(gameEndsAt(TIMED)).toBe(ny(19, "19:00"));
    expect(isGameFinished(OLD_TIMES, ny(19, "23:00"))).toBe(false);
    expect(isGameFinished(TIMED, ny(19, "23:00"))).toBe(true);
  });
});

describe("signing up for an all-day game", () => {
  const at = (game: Partial<Game>, now: number, spotsLeft = 4) =>
    resolveJoinGate({ ...ALL_DAY, ...game } as Game, now, { spotsLeft });

  it.each<[string, Partial<Game>, number, JoinState]>([
    ["the night before", {}, ny(18, "23:00"), "open"],
    ["on its day at 9 AM", {}, ny(19, "09:00"), "open"],
    ["late on its day", {}, ny(19, "23:59"), "open"],
    ["on the second of two days", TWO_DAYS, ny(20, "15:00"), "open"],
    ["after its last day", {}, ny(20, "00:00"), "completed"],
    ["past the host's cutoff", { signupCutoffMin: 60 }, ny(18, "23:00"), "closed_cutoff"],
    ["on its day with a cutoff", { signupCutoffMin: 60 }, ny(19, "09:00"), "closed_cutoff"],
    ["closed by the host", { joinsClosed: true }, ny(19, "09:00"), "closed_by_host"],
    ["started by the host", { status: "in_progress" }, ny(19, "09:00"), "in_progress"],
    ["with its old times, before the old end", OLD_TIMES, ny(19, "18:30"), "open"],
    ["with its old times, after the old end", OLD_TIMES, ny(19, "19:30"), "open"],
    ["a timed game before its start", TIMED, ny(19, "09:00"), "open"],
    ["a timed game being played", TIMED, ny(19, "18:30"), "in_progress"],
    ["a timed game after its end", TIMED, ny(19, "19:30"), "completed"],
  ])("%s", (_n, game, now, state) => {
    const gate = at(game, now);
    expect(gate.joinState).toBe(state);
    expect(gate.locked).toBe(state !== "open");
  });

  it("keeps the waitlist open when it is full on its day", () => {
    expect(at({}, ny(19, "09:00"), 0)).toMatchObject({
      joinState: "roster_full",
      locked: true,
      waitlistOpen: true,
    });
  });

  it("still starts at midnight for the host's tools", () => {
    expect(computeLiveStatus(ALL_DAY, ny(18, "23:59"))).toBe("scheduled");
    expect(computeLiveStatus(ALL_DAY, ny(19, "00:00"))).toBe("in_progress");
    expect(computeLiveStatus(ALL_DAY, ny(20, "00:00"))).toBe("completed");
  });

  /** What a tap on the game page's button is refused with, or null when it goes ahead. */
  const tap = (over: { asksHost?: boolean; asksParent?: boolean }, now: number, game = ALL_DAY) => {
    const gate = resolveJoinGate(game, now, { spotsLeft: 4 });
    // An invite link sent before the day, which names its midnight.
    const link = { exp: Date.parse(game.date) };
    return (
      joinPreflightRefusal({
        inviteExpired: inviteLinkExpired(link, game, now),
        locked: gate.locked,
        lockedReason: gate.reason,
        spotsLeft: 4,
        asksParent: false,
        goesToPayment: false,
        asksHost: false,
        requestHostId: "host",
        isInvite: true,
        inviteFrom: "host",
        ...over,
      })?.kind ?? null
    );
  };

  it.each([
    ["joining", {}],
    ["asking the host", { asksHost: true }],
    ["asking a parent", { asksParent: true }],
  ])("%s goes ahead on its day, also through an old invite link", (_n, step) => {
    expect(tap(step, ny(19, "09:00"))).toBeNull();
    expect(tap(step, ny(19, "20:00"), OLD_TIMES)).toBeNull();
    expect(tap(step, ny(20, "00:01"))).toBe("invite_expired");
    expect(tap(step, ny(19, "18:30"), TIMED)).toBe("invite_expired");
  });

  it("takes payments until its last day is over", () => {
    const pay = (game: Game, now: number, holdsPlace = false) =>
      payEntryBlock({
        holdsPlace,
        paymentIn: false,
        approved: false,
        gate: resolveJoinGate(game, now),
        participation: { allowed: true },
        payments: { allowed: true },
        guardianReady: true,
      } as unknown as PayEntryInput);
    expect(pay(ALL_DAY, ny(19, "09:00"))).toBeNull();
    expect(pay(TIMED, ny(19, "18:30"))?.kind).toBe("locked");
    expect(pay(OLD_TIMES, ny(19, "20:00"))).toBeNull();
    expect(pay(OLD_TIMES, ny(20, "00:01"))?.kind).toBe("locked");
    expect(pay(OLD_TIMES, ny(20, "00:01"), true)).toBeNull();
  });

  it("counts down a hold that runs out before its last day is over", () => {
    const left = (game: Partial<Game>, approvedAt: number) =>
      holdExpiresAt({
        approvedAt: iso(approvedAt),
        holdMinutes: 60,
        gameStartsAt: holdsReleaseUntil({ ...ALL_DAY, ...game } as Game),
      })?.getTime() ?? null;
    expect(left({}, ny(19, "09:00"))).toBe(ny(19, "10:00"));
    expect(left({}, ny(18, "23:30"))).toBe(ny(19, "00:30"));
    expect(left({}, ny(19, "23:30"))).toBeNull();
    expect(left({ status: "in_progress" }, ny(19, "09:00"))).toBeNull();
    expect(left(TIMED, ny(19, "16:30"))).toBe(ny(19, "17:30"));
    expect(left(TIMED, ny(19, "17:30"))).toBeNull();
  });

  it.each<[string, Partial<Game>]>([
    ["completed", { status: "completed" }],
    ["completed, by its time", { completedAt: iso(ny(19, "11:00")) }],
    ["cancelled", { status: "cancelled" }],
    ["cancelled, by its time", { cancelledAt: iso(ny(19, "11:00")) }],
  ])("counts down no hold in a game its host has %s", (_name, state) => {
    const left = (game: Partial<Game>) =>
      holdExpiresAt({
        approvedAt: iso(ny(19, "09:00")),
        holdMinutes: 240,
        gameStartsAt: holdsReleaseUntil({ ...game, ...state } as Game),
      });
    expect(left(ALL_DAY)).toBeNull();
    expect(left({ ...TIMED, date: iso(ny(19, "20:00")) })).toBeNull();
  });
});

describe("inviting to an all-day game", () => {
  const PLACE = { sport: "Basketball", lat: 40.7, lng: -74 };
  const search = (game: Partial<Game>, now: number) => {
    const s = inviteSearchFor({ ...ALL_DAY, ...PLACE, ...game } as Game, new Date(now));
    return s.ok ? [s.query.from, s.query.to] : s.reason;
  };

  it("offers players for what is left of its days", () => {
    expect(search({}, ny(18, "09:00"))).toEqual([ALL_DAY.date, ALL_DAY.endsAt]);
    expect(search({}, ny(19, "09:20"))).toEqual([iso(ny(19, "09:00")), ALL_DAY.endsAt]);
    expect(search({}, ny(20, "00:01"))).toBe("finished");
    expect(search({ status: "in_progress" }, ny(19, "09:20"))).toBe("finished");
    expect(search(TIMED, ny(19, "18:30"))).toBe("finished");
  });

  it("keeps an invitation open to answer until it is over", () => {
    const waiting = (game: Partial<Game>, now: number) => {
      const { date, duration, endsAt, allDay, status } = { ...ALL_DAY, ...game } as Game;
      const row = { date, duration, ends_at: endsAt, all_day: allDay, status, timezone: null };
      const invites = [{ status: "pending", game: row }] as unknown as GameInviteWithGame[];
      return pendingFor(invites, new Date(now)).length === 1;
    };
    expect(waiting({}, ny(19, "09:00"))).toBe(true);
    expect(waiting(TWO_DAYS, ny(20, "15:00"))).toBe(true);
    expect(waiting(OLD_TIMES, ny(19, "20:00"))).toBe(true);
    expect(waiting({}, ny(20, "00:01"))).toBe(false);
    expect(waiting({ status: "in_progress" }, ny(19, "09:00"))).toBe(false);
    expect(waiting(TIMED, ny(19, "18:30"))).toBe(false);
  });
});

describe("the status line of an all-day game", () => {
  const status = (game: Game, now: number) => resolveGameStatus(game, { spotsLeft: 3, now }).status;

  it("is never 'Starting soon', nor closed on its day", () => {
    expect(status(ALL_DAY, ny(18, "23:30"))).toBe("open");
    expect(status(ALL_DAY, ny(19, "15:00"))).toBe("open");
    expect(status(ALL_DAY, ny(20, "00:01"))).toBe("completed");
    expect(status({ ...ALL_DAY, status: "in_progress" } as Game, ny(19, "15:00"))).toBe(
      "in_progress",
    );
    expect(status(OLD_TIMES, ny(19, "20:00"))).toBe("open");
  });

  it("is as before for a timed game", () => {
    expect(status(TIMED, ny(19, "17:30"))).toBe("starting_soon");
    expect(status(TIMED, ny(19, "18:30"))).toBe("in_progress");
  });

  it("is still on for the superadmin list until its last day is over", () => {
    const row = { all_day: true, date: OLD_TIMES.date, duration: "60 min", ends_at: null };
    expect(listingStatus("games", row, ny(19, "23:00"))).toBe("active");
    expect(listingStatus("games", row, ny(20, "00:01"))).toBe("completed");
    expect(listingStatus("games", { ...row, all_day: false }, ny(19, "23:00"))).toBe("completed");
  });
});

describe("Home's today row", () => {
  const detail = (game: Partial<TodayGame>, now: number) =>
    buildNeedsAction(
      {
        hostRequests: { count: 0, oldestGameId: null, oldestGameTitle: null },
        unreadMessages: 0,
        messageRequests: 0,
        gamesToday: [
          {
            id: "g1",
            title: "Open run",
            startsAt: ALL_DAY.date,
            allDay: true,
            role: "player",
            ...game,
          },
        ],
      },
      new Date(now),
    )[0]!.detail;

  it.each([
    ["the day before", ny(18, "15:00"), "Tomorrow · All day · you're in"],
    ["at 1 AM", ny(19, "01:00"), "Today · All day · you're in"],
    ["at 3 PM", ny(19, "15:00"), "Today · All day · you're in"],
    ["on the second day", ny(20, "15:00"), "Today · All day · you're in"],
  ])("says %s", (_n, now, words) => {
    expect(detail({}, now)).toBe(words);
  });

  it("keeps a timed game's start time", () => {
    expect(detail({ allDay: false, startsAt: TIMED.date }, ny(19, "15:00"))).toMatch(/^6:00 PM/);
  });

  describe("with more than one game", () => {
    /** A camp from Monday the 14th to Sunday the 20th, and games around it, as the read gives them: by stored start. */
    const CAMP: TodayGame = {
      id: "camp",
      title: "Week camp",
      startsAt: iso(ny(14, "00:00")),
      allDay: true,
      role: "player",
    };
    const timed = (id: string, day: number, time: string): TodayGame => ({
      id,
      title: id,
      startsAt: iso(ny(day, time)),
      role: "player",
    });
    const row = (games: TodayGame[], now: number) => {
      const [today] = buildNeedsAction(
        {
          hostRequests: { count: 0, oldestGameId: null, oldestGameTitle: null },
          unreadMessages: 0,
          messageRequests: 0,
          gamesToday: games,
        },
        new Date(now),
      );
      return `${today!.label}: ${today!.detail}`;
    };

    it("names tonight's game before an all-day event that runs all week", () => {
      expect(row([CAMP, timed("Thursday run", 17, "18:00")], ny(17, "15:00"))).toMatch(
        /^Thursday run: 6:00 PM( EST)? · you're in · \+1 more game$/,
      );
    });

    it("names a game that is on before the all-day event of the same day", () => {
      expect(row([CAMP, timed("Noon run", 17, "12:00")], ny(17, "13:00"))).toMatch(/^Noon run: /);
    });

    it("names the earlier of two timed games, and the all-day event last", () => {
      const games = [CAMP, timed("Noon run", 17, "12:00"), timed("Late run", 17, "21:00")];
      expect(row(games, ny(17, "09:00"))).toMatch(/^Noon run: .* · \+2 more games$/);
    });

    it("names today's all-day event before a game of tomorrow", () => {
      expect(row([CAMP, timed("Friday run", 18, "09:00")], ny(17, "15:00"))).toBe(
        "Week camp: Today · All day · you're in · +1 more game",
      );
    });

    it("names tomorrow's game before the all-day event that starts tomorrow", () => {
      const opens = { ...CAMP, startsAt: iso(ny(18, "00:00")) };
      expect(row([opens, timed("Friday run", 18, "09:00")], ny(17, "15:00"))).toMatch(
        /^Friday run: Tomorrow 9:00 AM/,
      );
    });

    it("names the all-day event that started first", () => {
      const second = { ...CAMP, id: "cup", title: "Cup", startsAt: iso(ny(16, "00:00")) };
      expect(row([second, CAMP], ny(17, "15:00"))).toMatch(/^Week camp: Today · All day/);
    });
  });
});

describe("an all-day game on the availability calendar", () => {
  const row = (game: Game) => ({
    id: game.id,
    title: game.title,
    date: game.date,
    duration: game.duration,
    ends_at: game.endsAt ?? null,
    all_day: !!game.allDay,
  });

  it.each<[string, Game, string[]]>([
    ["one day", ALL_DAY, ["2026-12-19"]],
    ["two days", TWO_DAYS, ["2026-12-19", "2026-12-20"]],
    ["old evening times", OLD_TIMES, ["2026-12-19"]],
  ])("blocks each day whole: %s", (_n, game, days) => {
    const blocks = gameToBusyBlocks(row(game), "joined");
    expect(blocks.map((b) => [b.date, b.start, b.end, b.allDay])).toEqual(
      days.map((d) => [d, "00:00", "24:00", true]),
    );
    expect(new Set(blocks.map((b) => b.id)).size).toBe(days.length);
  });

  it("says 'all day', and offers only to remove the window", () => {
    const busy = gameToBusyBlocks(row(TWO_DAYS), "hosting");
    const [clash] = findSlotConflicts([{ date: "2026-12-20", start: "18:00", end: "20:00" }], busy);
    expect(describeConflict(clash!)).toMatch(/overlaps “Open run” \(all day\)$/);
    expect(suggestSlotFixes(clash!).map((f) => f.id)).toEqual(["remove"]);
  });

  it("keeps a timed game to its hours", () => {
    const [block, ...rest] = gameToBusyBlocks(row(TIMED), "joined");
    expect(rest).toEqual([]);
    expect(block!.allDay).toBeUndefined();
  });
});

describe("a guardian's next games", () => {
  it("keep an all-day game on its day, and drop a timed one that started", () => {
    const game = (gameId: string, date: string, allDay: boolean) => ({ gameId, date, allDay });
    const kids = [
      { name: "Maya", childUserId: "k1", upcoming: [game("a", ALL_DAY.date, true)] },
      { name: "Leo", childUserId: "k2", upcoming: [game("t", ALL_DAY.date, false)] },
    ] as unknown as Parameters<typeof nextKidsGames>[0];
    expect(nextKidsGames(kids, ny(19, "15:00")).map((g) => g.game.gameId)).toEqual(["a"]);
  });
});

describe("what search engines and link previews read", () => {
  it("shows an all-day game to signed-out visitors until it is over", () => {
    const shown = (over: Partial<CityGameRow>, now: number) =>
      !!toPublicGameSeo(
        {
          id: "g1",
          title: "Open run",
          date: ALL_DAY.date,
          duration: "2880 min",
          ends_at: null,
          all_day: true,
          min_age: 18,
          max_age: null,
          ...over,
        } as never,
        new Date(now),
      );
    expect(shown({}, ny(19, "10:00"))).toBe(true);
    expect(shown({}, ny(20, "22:00"))).toBe(true);
    expect(shown({}, ny(21, "00:01"))).toBe(false);
    expect(shown({ status: "completed" }, ny(19, "10:00"))).toBe(false);
    expect(shown({ cancelled_at: ALL_DAY.date }, ny(19, "10:00"))).toBe(false);
    expect(shown({ min_age: 16 }, ny(19, "10:00"))).toBe(false);
    expect(shown({ all_day: false }, ny(19, "10:00"))).toBe(false);
  });

  it("gives an all-day game's day, without a clock time", () => {
    expect(gameStartDate({ date: ALL_DAY.date, allDay: true })).toBe("2026-12-19");
    expect(gameStartDate({ date: OLD_TIMES.date, allDay: true })).toBe("2026-12-19");
    expect(gameStartDate({ date: TIMED.date })).toBe(TIMED.date);

    const city = { slug: "nyc", city: "New York", state: "NY" } as unknown as Parameters<
      typeof buildCityJsonLd
    >[0];
    const listings = {
      games: [{ id: "g1", title: "Open run", date: ALL_DAY.date, all_day: true, location: "Gym" }],
      teams: [],
      gyms: [],
      trainers: [],
    } as unknown as Parameters<typeof buildCityJsonLd>[1];
    expect(JSON.stringify(buildCityJsonLd(city, listings, "/x"))).toContain(
      '"startDate":"2026-12-19"',
    );

    const seo = { title: "Open run", date: ALL_DAY.date, allDay: true, location: "Gym" };
    expect(JSON.stringify(gamePageHead("g1", seo as never))).toContain("2026-12-19");
    expect(JSON.stringify(gamePageHead("g1", seo as never))).not.toContain(ALL_DAY.date);
  });
});

describe.each(["America/Los_Angeles", "Asia/Tokyo", "Pacific/Kiritimati"])(
  "for someone in %s",
  (zone) => {
    const tz = process.env.TZ;
    beforeEach(() => {
      process.env.TZ = zone;
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(ny(10, "12:00"));
    });
    afterEach(() => {
      vi.useRealTimers();
      if (tz === undefined) delete process.env.TZ;
      else process.env.TZ = tz;
    });

    it("is on the same days", () => {
      expect(new Date(ALL_DAY.date).getHours()).not.toBe(0);
      expect(iso(gameEndsAt(OLD_TIMES))).toBe(iso(ny(20, "00:00")));
      expect(formatGameEnds(TWO_DAYS)).toBe("Sun, Dec 20");
      expect(gameStartDate(ALL_DAY)).toBe("2026-12-19");
      const blocks = gameToBusyBlocks(
        {
          id: "g",
          title: "t",
          date: ALL_DAY.date,
          duration: "1440 min",
          all_day: true,
          ends_at: null,
        },
        "joined",
      );
      expect(blocks.map((b) => b.date)).toEqual(["2026-12-19"]);
    });
  },
);
