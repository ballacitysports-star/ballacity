import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  feedGamesFor,
  hasUpcomingOfMine,
  hiddenGamesRead,
  mineKnown,
  mineReadsToRetry,
  passesMineFilter,
} from "./feed-mine";
import { feedEmptyKind } from "./feed-empty";
import { countActiveFilters } from "./feed-views";
import { DEFAULT_FILTERS } from "./user-prefs-store";
import type { Game } from "./sample-data";

const base: Game = {
  id: "g",
  sport: "Basketball",
  title: "Run",
  host: { name: "H", username: "@h", avatar: "H", rating: 5 },
  date: new Date("2026-09-01T18:00:00Z").toISOString(),
  duration: "90 min",
  location: "Park",
  neighborhood: "",
  distanceMi: 1,
  lat: 50,
  lng: 50,
  maxPlayers: 10,
  joined: 0,
  skill: "All Levels",
  price: 0,
  indoor: false,
  isPrivate: false,
  image: "",
  description: "",
  equipment: [],
};
const NOW = +new Date("2026-08-26T12:00:00Z");
const ME = "me";

type TestGame = Game & { hostUserId?: string };
const game = (id: string, iso: string, more: Partial<TestGame> = {}): TestGame => ({
  ...base,
  id,
  date: iso,
  hostUserId: "someone-else",
  ...more,
});
const viewer = (joined: string[] = [], userId: string | undefined = ME) => ({
  userId,
  joinedIds: new Set(joined),
});
const ids = (games: TestGame[]) => games.map((g) => g.id);

describe("passesMineFilter", () => {
  const mine = game("mine", "2026-09-01T18:00:00Z", { hostUserId: ME });
  const theirs = game("theirs", "2026-09-01T18:00:00Z");

  it('"I host" keeps only the games the member hosts, not every hosted game', () => {
    expect(passesMineFilter("hosting", mine, viewer())).toBe(true);
    expect(passesMineFilter("hosting", theirs, viewer())).toBe(false);
    // Being in someone else's game is not hosting it.
    expect(passesMineFilter("hosting", theirs, viewer(["theirs"]))).toBe(false);
  });

  it('"I host" keeps nothing for a viewer who is not signed in', () => {
    const unowned = game("u", "2026-09-01T18:00:00Z", { hostUserId: undefined });
    expect(passesMineFilter("hosting", unowned, viewer([], undefined))).toBe(false);
  });

  it('"I joined" keeps the games the member is in', () => {
    expect(passesMineFilter("joined", theirs, viewer(["theirs"]))).toBe(true);
    expect(passesMineFilter("joined", theirs, viewer())).toBe(false);
  });

  it('"Everyone\'s" keeps every game', () => {
    expect(passesMineFilter("all", theirs, viewer())).toBe(true);
  });
});

describe("feedGamesFor", () => {
  const games = [
    game("past", "2026-08-20T18:00:00Z"),
    game("mine", "2026-09-01T18:00:00Z", { hostUserId: ME }),
    game("in", "2026-09-02T18:00:00Z"),
    game("other", "2026-09-03T18:00:00Z"),
  ];

  it("lists every upcoming game with no filter, and the finished ones in the finished view", () => {
    expect(ids(feedGamesFor(games, "upcoming", "all", viewer(["in"]), NOW))).toEqual([
      "mine",
      "in",
      "other",
    ]);
    expect(ids(feedGamesFor(games, "archive", "all", viewer(["in"]), NOW))).toEqual(["past"]);
  });

  it("narrows to the member's own games", () => {
    expect(ids(feedGamesFor(games, "upcoming", "hosting", viewer(["in"]), NOW))).toEqual(["mine"]);
    expect(ids(feedGamesFor(games, "upcoming", "joined", viewer(["in"]), NOW))).toEqual(["in"]);
    expect(ids(feedGamesFor(games, "archive", "joined", viewer(["past"]), NOW))).toEqual(["past"]);
  });

  it("still shows a series when the member joined only a later session of it", () => {
    const series = [
      game("s1", "2026-09-01T18:00:00Z", { seriesId: "ser" }),
      game("s2", "2026-09-03T18:00:00Z", { seriesId: "ser" }),
      game("s3", "2026-09-05T18:00:00Z", { seriesId: "ser" }),
    ];
    // Unfiltered, the series is its next session.
    expect(ids(feedGamesFor(series, "upcoming", "all", viewer(["s3"]), NOW))).toEqual(["s1"]);
    // Filtered to "I joined", it is the session they joined, not nothing.
    expect(ids(feedGamesFor(series, "upcoming", "joined", viewer(["s3"]), NOW))).toEqual(["s3"]);
  });
});

describe("hasUpcomingOfMine", () => {
  it("is about games still to come, before any other filter", () => {
    const games = [
      game("past", "2026-08-20T18:00:00Z", { hostUserId: ME }),
      game("in", "2026-09-02T18:00:00Z", { sport: "Soccer", price: 20 }),
    ];
    expect(hasUpcomingOfMine(games, "joined", viewer(["in"]), NOW)).toBe(true);
    expect(hasUpcomingOfMine(games, "joined", viewer(["past"]), NOW)).toBe(false);
    // The only game they host is over.
    expect(hasUpcomingOfMine(games, "hosting", viewer(), NOW)).toBe(false);
  });
});

describe("mineKnown", () => {
  // "I joined" on, the upcoming list, every read in, the member in three games, none of them on hand.
  const joined = {
    filter: "joined" as const,
    tab: "upcoming" as const,
    onHand: false,
    joinedCount: 3,
    games: "ready" as const,
    roster: "ready" as const,
    hidden: "ready" as const,
    hiddenHasOne: false,
  };
  const hosting = { ...joined, filter: "hosting" as const, joinedCount: 0 };

  it('is "some" whenever one of their games is on hand, whatever the reads say', () => {
    // A saved game counts: the list was showing it, so a search or another filter is what hid it.
    for (const state of ["loading", "ready", "error"] as const) {
      expect(mineKnown({ ...joined, onHand: true, roster: state })).toBe("some");
      expect(mineKnown({ ...joined, onHand: true, games: state })).toBe("some");
      expect(mineKnown({ ...joined, onHand: true, hidden: state })).toBe("some");
      expect(mineKnown({ ...hosting, onHand: true, games: state })).toBe("some");
    }
  });

  it('is "none" only once every read that could bring one has answered', () => {
    expect(mineKnown(joined)).toBe("none");
    expect(mineKnown(hosting)).toBe("none");
  });

  it("is still loading while any such read is out", () => {
    expect(mineKnown({ ...joined, roster: "loading" })).toBe("loading");
    // Their places are in, and a game they joined may be missing from the copy this device saved.
    expect(mineKnown({ ...joined, games: "loading" })).toBe("loading");
    // Or be one that is hidden from this list.
    expect(mineKnown({ ...joined, hidden: "loading" })).toBe("loading");
    expect(mineKnown({ ...hosting, games: "loading" })).toBe("loading");
    expect(mineKnown({ ...hosting, hidden: "loading" })).toBe("loading");
  });

  it("says so when one of them failed", () => {
    expect(mineKnown({ ...joined, roster: "error" })).toBe("error");
    expect(mineKnown({ ...joined, games: "error" })).toBe("error");
    expect(mineKnown({ ...joined, hidden: "error" })).toBe("error");
    expect(mineKnown({ ...hosting, games: "error" })).toBe("error");
    expect(mineKnown({ ...hosting, hidden: "error" })).toBe("error");
  });

  it("reports a read that failed at once, even while another is still out", () => {
    // The read still out may be a long way from answering (their places have no time limit of their own, and the
    // hidden games try twice), and placeholders offer no way out: the failure is said, with Try again.
    expect(mineKnown({ ...joined, hidden: "error", games: "loading" })).toBe("error");
    expect(mineKnown({ ...joined, roster: "error", hidden: "loading" })).toBe("error");
    expect(mineKnown({ ...joined, roster: "loading", hidden: "error" })).toBe("error");
    expect(mineKnown({ ...hosting, games: "error", hidden: "loading" })).toBe("error");
  });

  it("needs no other read once their places say they are in no game at all", () => {
    const inNone = { ...joined, joinedCount: 0 };
    expect(mineKnown({ ...inNone, games: "loading", hidden: "loading" })).toBe("none");
    expect(mineKnown({ ...inNone, games: "error", hidden: "error" })).toBe("none");
    // Not before their places are in: what this device saved can be out of date.
    expect(mineKnown({ ...inNone, roster: "loading" })).toBe("loading");
    expect(mineKnown({ ...inNone, roster: "error" })).toBe("error");
    // "I host" does not rest on their places: hosting no game is learned from the games.
    expect(mineKnown({ ...hosting, games: "loading" })).toBe("loading");
  });

  it('does not let their places decide "I host"', () => {
    expect(mineKnown({ ...hosting, roster: "loading" })).toBe("none");
    expect(mineKnown({ ...hosting, roster: "error" })).toBe("none");
  });

  it('is "some" when the only one still to come is hidden: this list leaves it out, and Me shows it', () => {
    expect(mineKnown({ ...joined, hiddenHasOne: true })).toBe("some");
    expect(mineKnown({ ...hosting, hiddenHasOne: true })).toBe("some");
  });

  it("does not ask about hidden games for finished ones, which never say the member has none", () => {
    const finished = { ...joined, tab: "archive" as const };
    expect(mineKnown({ ...finished, hidden: "loading" })).toBe("none");
    expect(mineKnown({ ...finished, hidden: "error" })).toBe("none");
    expect(mineKnown({ ...finished, hiddenHasOne: true })).toBe("none");
    // Their places and the games still count there: the filter narrows that list too.
    expect(mineKnown({ ...finished, roster: "loading" })).toBe("loading");
    expect(mineKnown({ ...finished, roster: "error" })).toBe("error");
    expect(mineKnown({ ...finished, games: "error" })).toBe("error");
  });
});

describe("the filter badge", () => {
  it("counts a price filter and a My games filter, as well as sports and distance", () => {
    expect(countActiveFilters(DEFAULT_FILTERS)).toBe(0);
    expect(countActiveFilters({ ...DEFAULT_FILTERS, moneyFilter: "free" })).toBe(1);
    expect(countActiveFilters({ ...DEFAULT_FILTERS, mineFilter: "joined" })).toBe(1);
    expect(countActiveFilters({ ...DEFAULT_FILTERS, mineFilter: "hosting" })).toBe(1);
    expect(
      countActiveFilters({
        ...DEFAULT_FILTERS,
        preferredSports: ["Basketball"],
        maxDistanceMi: 10,
        moneyFilter: "paid",
        mineFilter: "joined",
      }),
    ).toBe(4);
    // Sort order and the distance unit hide nothing.
    expect(countActiveFilters({ ...DEFAULT_FILTERS, sortBy: "soonest", distanceUnit: "km" })).toBe(
      0,
    );
  });
});

describe("hiddenGamesRead", () => {
  const idle = { data: undefined, isFetching: false, isError: false, isPaused: false };

  it("is loading while the first read is out", () => {
    expect(hiddenGamesRead({ ...idle, isFetching: true })).toBe("loading");
  });

  it("is ready once it answered, with or without a game", () => {
    expect(hiddenGamesRead({ ...idle, data: [] })).toBe("ready");
    expect(hiddenGamesRead({ ...idle, data: [game("h", "2026-09-01T18:00:00Z")] })).toBe("ready");
  });

  it("is an error when the first read failed", () => {
    expect(hiddenGamesRead({ ...idle, isError: true })).toBe("error");
  });

  it("is an error, not an empty answer, when the first read waits for a connection", () => {
    expect(hiddenGamesRead({ ...idle, isPaused: true })).toBe("error");
  });

  it("keeps the answer it holds while a later refresh is out, has failed, or waits for a connection", () => {
    const held = { ...idle, data: [game("h", "2026-09-01T18:00:00Z")] };
    expect(hiddenGamesRead({ ...held, isFetching: true })).toBe("ready");
    expect(hiddenGamesRead({ ...held, isError: true })).toBe("ready");
    expect(hiddenGamesRead({ ...held, isError: true, isFetching: true })).toBe("ready");
    expect(hiddenGamesRead({ ...held, isPaused: true })).toBe("ready");
    // "None hidden" is an answer too.
    expect(hiddenGamesRead({ ...idle, data: [], isError: true })).toBe("ready");
  });

  it("is loading again when a failed first read is being sent once more", () => {
    expect(hiddenGamesRead({ ...idle, isError: true, isFetching: true })).toBe("loading");
  });

  it("is loading before the read was ever sent", () => {
    expect(hiddenGamesRead(idle)).toBe("loading");
  });
});

describe("mineReadsToRetry", () => {
  const ready = {
    filter: "joined" as const,
    tab: "upcoming" as const,
    games: "ready" as const,
    roster: "ready" as const,
    hidden: "ready" as const,
    overdue: false,
  };
  const NONE = { games: false, roster: false, hidden: false };

  it("sends nothing again when every read answered", () => {
    expect(mineReadsToRetry(ready)).toEqual(NONE);
    expect(mineReadsToRetry({ ...ready, overdue: true })).toEqual(NONE);
  });

  it("sends each read that failed again, and only those", () => {
    expect(mineReadsToRetry({ ...ready, games: "error" })).toEqual({ ...NONE, games: true });
    expect(mineReadsToRetry({ ...ready, roster: "error" })).toEqual({ ...NONE, roster: true });
    expect(mineReadsToRetry({ ...ready, hidden: "error" })).toEqual({ ...NONE, hidden: true });
    expect(
      mineReadsToRetry({ ...ready, games: "error", roster: "error", hidden: "error" }),
    ).toEqual({ games: true, roster: true, hidden: true });
  });

  it("leaves a read that is still out alone while the wait has not run out", () => {
    expect(mineReadsToRetry({ ...ready, roster: "loading", hidden: "loading" })).toEqual(NONE);
    // A failed one beside it is still sent again.
    expect(mineReadsToRetry({ ...ready, roster: "loading", hidden: "error" })).toEqual({
      ...NONE,
      hidden: true,
    });
  });

  it("sends a read that never answered again once the wait ran out", () => {
    expect(mineReadsToRetry({ ...ready, roster: "loading", overdue: true })).toEqual({
      ...NONE,
      roster: true,
    });
    expect(mineReadsToRetry({ ...ready, hidden: "loading", overdue: true })).toEqual({
      ...NONE,
      hidden: true,
    });
  });

  it('does not send their places again for "I host", which does not rest on them', () => {
    const hosting = { ...ready, filter: "hosting" as const, overdue: true };
    expect(mineReadsToRetry({ ...hosting, roster: "loading", hidden: "loading" })).toEqual({
      ...NONE,
      hidden: true,
    });
    // Unless that read failed: a failed read is always sent again.
    expect(mineReadsToRetry({ ...hosting, roster: "error" })).toEqual({ ...NONE, roster: true });
  });

  it("does not send the hidden games again for finished games, which do not rest on them", () => {
    const archive = { ...ready, tab: "archive" as const, overdue: true };
    expect(mineReadsToRetry({ ...archive, hidden: "loading", roster: "loading" })).toEqual({
      ...NONE,
      roster: true,
    });
  });

  it("leaves the games to their own time limit: only a failed read of them is sent again", () => {
    expect(mineReadsToRetry({ ...ready, games: "loading", overdue: true })).toEqual(NONE);
  });
});

describe("a device whose saved copy holds only finished games", () => {
  // What Home passes the empty-list rules as "how many games this list holds": the list on screen before "My
  // games", the other filters and the search.
  const saved = [game("old-1", "2026-08-20T18:00:00Z"), game("old-2", "2026-08-21T18:00:00Z")];
  const upcoming = feedGamesFor(saved, "upcoming", "all", viewer(), NOW).length;
  const finished = feedGamesFor(saved, "archive", "all", viewer(), NOW).length;
  const ask = { query: "", filtersActive: false, loading: false, failed: false };

  it("holds no game for the list of games still to come", () => {
    expect(saved).toHaveLength(2);
    expect(upcoming).toBe(0);
    expect(finished).toBe(2);
  });

  it("says the read is out, or failed, rather than that no games are listed", () => {
    expect(feedEmptyKind({ ...ask, totalGames: upcoming, loading: true })).toBe("loading");
    expect(feedEmptyKind({ ...ask, totalGames: upcoming, failed: true })).toBe("error");
    // Counting every saved game instead, as the page once did, said "No games listed yet" both times.
    expect(feedEmptyKind({ ...ask, totalGames: saved.length, loading: true })).toBe("none-yet");
    expect(feedEmptyKind({ ...ask, totalGames: saved.length, failed: true })).toBe("none-yet");
  });

  it('says "No games listed yet" once the read answered with none still to come', () => {
    expect(feedEmptyKind({ ...ask, totalGames: upcoming })).toBe("none-yet");
  });

  it("does not blame a search or a filter for a list that holds nothing", () => {
    expect(feedEmptyKind({ ...ask, totalGames: upcoming, failed: true, query: "hoops" })).toBe(
      "error",
    );
    expect(
      feedEmptyKind({ ...ask, totalGames: upcoming, loading: true, filtersActive: true }),
    ).toBe("loading");
  });

  it("still blames the filters among the finished games, which are on hand", () => {
    expect(
      feedEmptyKind({
        ...ask,
        totalGames: finished,
        failed: true,
        filtersActive: true,
        tab: "archive",
      }),
    ).toBe("filters");
  });
});

describe("Home's games list (src/routes/_tabs.feed.tsx)", () => {
  const feed = readFileSync("src/routes/_tabs.feed.tsx", "utf8");
  const home = readFileSync("src/components/home/AvailabilityHome.tsx", "utf8");
  const sheet = readFileSync("src/components/feed/FeedPreferencesSheet.tsx", "utf8");

  it('never turns "I joined" on from a shortcut: "My games" is a link to Me', () => {
    expect(feed).not.toMatch(/mineFilter:\s*(which|"joined"|"hosting")/);
    expect(home).toContain('<Shortcut to="/profile" hash={MY_GAMES_HASH}');
    expect(home).not.toMatch(/onGames/);
  });

  it('shows everyone\'s games again from "Find games", and changes no other saved filter', () => {
    const find = feed.slice(feed.indexOf("onFindGames={() => {"));
    // The whole handler: up to the end of the element it is a prop of.
    const handler = find.slice(0, find.indexOf("/>"));
    // Through changePrefs (useShownFeedPrefs), so a link's sports stay for the visit and are not saved with it.
    expect(handler).toContain('changePrefs({ mineFilter: "all" });');
    // Its only write to the saved filters.
    expect(handler.match(/changePrefs\(/g)).toHaveLength(1);
  });

  it("counts the filters for the badge with countActiveFilters, and the position and the day the page holds", () => {
    // A saved distance with nothing to measure it from hides nothing, so it is not counted.
    expect(feed).toMatch(
      /const from = origin\?\.coords \?\? null;[\s\S]*const savedFilterCount =\s*countActiveFilters\(from \? prefs : \{ \.\.\.prefs, maxDistanceMi: null \}\) \+ \(positionFilter \? 1 : 0\);/,
    );
    expect(feed).toContain("const activeFilterCount = savedFilterCount + (shownDay ? 1 : 0);");
    // The bar draws the badge from this prop alone.
    expect(feed).toContain("activeFilterCount={activeFilterCount}");
  });

  it("applies the My games filter through feedGamesFor, before the series are collapsed", () => {
    expect(feed).toContain("feedGamesFor([...hosted, ...GAMES], tab, prefs.mineFilter, viewer)");
    expect(feed).not.toContain("hostedIds");
  });

  it("asks the empty-list rules with the My games filter, the list on screen and what is known of the member's games", () => {
    // Left out, each of these still type-checks, and the list would go back to blaming "your filters".
    expect(feed).toMatch(
      /feedEmptyKind\(\{[^}]*filtersActive: activeFilterCount > 0,\s*mine: mineFilter,\s*tab,\s*mineKnown: mineOverdue \? "error" : mineState,\s*otherDays: shownDay !== null && otherDays,\s*\}\)/,
    );
    // The filter narrows the finished games too, so it is passed for both lists (the rules keep "You haven't joined
    // a game yet" to the games still to come).
    expect(feed).toContain("const mineFilter = prefs.mineFilter;");
    expect(feed).not.toMatch(/tab === "upcoming" \? prefs\.mineFilter : "all"/);
    expect(feed).toMatch(
      /feedEmptyCopy\(emptyKind, \{\s*tab,\s*offline,\s*query: q,\s*mine: mineFilter,\s*upcomingOnMe,\s*day: shownDay,\s*filtersActive: savedFilterCount > 0,\s*\}\)/,
    );
  });

  it("counts the games of the list on screen, not every game this device saved, as what the list holds", () => {
    // Finished games are saved too: counted, they made an upcoming list with a read out or failed say "No games".
    expect(feed).toMatch(/feedEmptyKind\(\{[^}]*totalGames: tabGameCount,/);
    expect(feed).not.toMatch(/totalGames: hosted\.length/);
    expect(feed).toMatch(
      /const tabGameCount = useMemo\(\s*\(\) =>\s*prefs\.mineFilter === "all"\s*\? mineGames\.length\s*: feedGamesFor\(\[\.\.\.hosted, \.\.\.GAMES\], tab, "all", viewer\)\.length,/,
    );
  });

  it("sends a member to Upcoming on Me only when Me is known to have that list", () => {
    // Not for a guardian, a team, trainer or gym profile, or while either is not known (useParentMode's
    // upcomingOnMe, tested in use-parent-mode.test.tsx).
    expect(feed).toContain("const { upcomingOnMe } = useParentMode();");
    expect(feed).not.toContain("isGuardianAccount");
  });

  it("asks what is known of the member's games with every read that could bring one", () => {
    // Nobody signed in: it cannot be asked, and the filter is blamed.
    expect(feed).toContain('if (mineFilter === "all" || !viewer.userId) return null;');
    expect(feed).toMatch(
      /return mineKnown\(\{\s*filter: mineFilter,\s*tab,\s*onHand: mineGames\.length > 0,\s*joinedCount: viewer\.joinedIds\.size,\s*games: loadStatus,\s*roster: rosterLoad,\s*hidden: hiddenLoad,\s*hiddenHasOne:\s*hiddenAnswer !== undefined && hasUpcomingOfMine\(hiddenAnswer, mineFilter, viewer\),\s*\}\);/,
    );
    // "On hand" is the very list the page shows, before the day, the other filters and the search.
    expect(feed).toMatch(
      /const mineGames = useMemo\(\s*\(\) => feedGamesFor\(\[\.\.\.hosted, \.\.\.GAMES\], tab, prefs\.mineFilter, viewer\),/,
    );
    expect(feed).toMatch(
      /shownDay\s*\? feedGamesOn\(\[\.\.\.hosted, \.\.\.GAMES\], shownDay, today, prefs\.mineFilter, viewer\)\s*: mineGames,/,
    );
    expect(feed).toMatch(/const filtered = dayGames\s*\.filter\(matches\)/);
  });

  it("counts a hidden game before saying a member hosts or has joined nothing", () => {
    // Hidden games are left out of this list, and Me still lists them: the same read, under the same key.
    expect(feed).toContain("...myHiddenGamesQuery(viewer.userId),");
    expect(feed).toContain(
      'enabled: tab === "upcoming" && mineFilter !== "all" && !!viewer.userId,',
    );
    // How that read stands is hiddenGamesRead's (above): an answer held is kept through a failed refresh, and a
    // first read that is waiting for a connection has not answered.
    expect(feed).toContain("const hiddenAnswer = hiddenMine.data;");
    expect(feed).toContain("const hiddenLoad = hiddenGamesRead(hiddenMine);");
    expect(feed).not.toContain("hiddenMine.isSuccess");
  });

  it("stops waiting for the member's own games after the time the games themselves get", () => {
    // The games get that time for each page of them (hosted-games-store.pages.test.tsx), so the wait starts over
    // as each page is sent, as it does on Try again: use-waited-too-long.test.tsx has the restart.
    expect(feed).toContain("const gamePages = useHostedGamesPagesSent();");
    expect(feed).toMatch(
      /const mineOverdue = useWaitedTooLong\(\s*mineState === "loading",\s*HOSTED_GAMES_READ_DEADLINE_MS,\s*`\$\{mineTries\}:\$\{gamePages\}`,\s*\);/,
    );
  });

  it("reads again whichever of the member's reads failed, from the empty list", () => {
    expect(feed).toMatch(/emptyCopy\.action === "retry-mine"\s*\? retryMine/);
    // Which reads go again is mineReadsToRetry's (above); the wait then starts over. The hidden games go through
    // resendMyHiddenGames: the query's own refetch sends nothing while a first read is still out
    // (my-hidden-games-query.test.ts).
    expect(feed).not.toContain("hiddenMine.refetch()");
    expect(feed).toMatch(
      /const retryMine = \(\) => \{\s*const again = mineReadsToRetry\(\{\s*filter: mineFilter,\s*tab,\s*games: loadStatus,\s*roster: rosterLoad,\s*hidden: hiddenLoad,\s*overdue: mineOverdue,\s*\}\);\s*if \(again\.games\) retryHostedGames\(\);\s*if \(again\.roster\) retryRosterLoad\(\);\s*(?:\/\/[^\n]*\s*)?if \(again\.hidden\) void resendMyHiddenGames\(queryClient, viewer\.userId\);\s*setMineTries\(\(n\) => n \+ 1\);\s*\};/,
    );
  });

  it("uses one reset for the bar, the sheet, the empty list and the map", () => {
    // The bar's reset is the prop just above its chips.
    expect(feed).toMatch(/onReset=\{showAllGames\}\s*chips=\{/);
    expect(feed).toContain("<FeedPreferencesBody shown={shownPrefs} onClearAll={showAllGames} />");
    expect(feed).toContain(
      '<FiltersOnRow count={activeFilterCount} onReset={showAllGames} className="mb-2" />',
    );
    expect(feed).toMatch(
      /: emptyCopy\.action === "clear-search"\s*\? \(\) => setQ\(""\)\s*: emptyCopy\.action === "any-day"\s*\? \(\) => setDay\(null\)\s*: showAllGames/,
    );
    // Nothing else on the page clears the filters by itself, however it reads them: a second reset would leave the
    // position filter on.
    expect(feed.match(/clearFilters\(/g)).toHaveLength(1);
  });

  it("gives the sheet's own button the page's reset, and clears the saved filters alone without one", () => {
    // Left to itself the button uses clearFilters, which keeps the saved views (src/lib/feed-views.test.ts).
    expect(sheet).toContain("onClick={onClearAll ?? (() => patch(clearFilters(prefs)))}");
    expect(sheet).not.toContain("DEFAULT_PREFS");
  });

  it("leaves the empty list's words out while the list is being refreshed: placeholders stand there", () => {
    expect(feed).toContain("{!refreshing && filtered.length === 0 && emptyState}");
    expect(feed).toMatch(
      /\{refreshing && filtered\.length === 0\s*\? renderSkeletons\(3\)\s*: head\.map/,
    );
  });

  it("gives the map the list's words, or placeholders, when it has no game to pin", () => {
    // The map has no filter bar, and its own "pan or reset" changes no filter and reads nothing again. Which kinds
    // give way, and to what, is mapEmptyView's (tested in feed-empty.test.ts).
    expect(feed).toContain(
      'const mapShows = filtered.length === 0 ? mapEmptyView(emptyKind) : "map";',
    );
    expect(feed).toMatch(
      /\{mapShows === "placeholders" \? \(\s*<div className=\{listContainerClass\}>\{renderSkeletons\(3\)\}<\/div>\s*\) : mapShows === "words" \? \(\s*emptyState\s*\) : \(\s*<PlayMapView/,
    );
  });

  it("says above the map, as above the list, that the games shown are the saved copy", () => {
    const row = feed.slice(feed.indexOf("const savedCopyRow ="));
    expect(row.slice(0, row.indexOf(");"))).toContain(
      "Couldn't refresh games. Showing what's saved.",
    );
    // When it shows is showsSavedCopyNote's (feed-empty.test.ts): not above an empty list that says a read failed.
    expect(feed).toMatch(
      /const savedCopyRow = showsSavedCopyNote\(\{\s*failed: loadStatus === "error",\s*savedGames: hosted\.length,\s*shown: filtered\.length,\s*emptyKind,\s*\}\) && \(/,
    );
    // Once in each view.
    expect(feed.match(/\{savedCopyRow\}/g)).toHaveLength(2);
    const map = feed.slice(feed.indexOf('{viewMode === "map" ? ('));
    expect(map.indexOf("{savedCopyRow}")).toBeLessThan(map.indexOf("<PlayMapView"));
  });

  it('keeps the saved views when "Show all games" or "Clear all" resets the filters', () => {
    const reset = feed.slice(feed.indexOf("const showAllGames = "));
    const body = reset.slice(0, reset.indexOf("};"));
    // clearFilters keeps the saved views and the layout, and makes "all sports" the member's own choice, so their
    // profile's sports do not come back (src/lib/feed-views.test.ts). The position filter and the day are the page's.
    expect(body).toContain("changePrefs(clearFilters(prefs));");
    expect(body).toContain("setPositionFilter(null);");
    expect(body).toContain("setDay(null);");
    expect(body).not.toContain("DEFAULT_PREFS");
    // No other reset in the file wipes the whole preferences (which holds the saved views).
    expect(feed).not.toMatch(/(setFeedPrefs|changePrefs)\(DEFAULT_PREFS\)/);
  });
});
