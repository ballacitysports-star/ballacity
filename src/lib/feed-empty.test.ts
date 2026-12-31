import { describe, expect, it } from "vitest";
import {
  feedEmptyCopy,
  feedEmptyKind,
  mapEmptyView,
  showsSavedCopyNote,
  type FeedEmptyKind,
} from "./feed-empty";

const base = { loading: false, failed: false, totalGames: 12, query: "", filtersActive: false };

describe("feedEmptyKind", () => {
  it("is loading, not empty, until the first load finishes", () => {
    expect(feedEmptyKind({ ...base, loading: true, totalGames: 0 })).toBe("loading");
  });

  it("is an error when the first load failed and nothing is cached", () => {
    expect(feedEmptyKind({ ...base, failed: true, totalGames: 0 })).toBe("error");
    // A failure beats 'still loading': the retry has already given up.
    expect(feedEmptyKind({ ...base, failed: true, loading: true, totalGames: 0 })).toBe("error");
  });

  it("says there are no games yet when none exist at all", () => {
    expect(feedEmptyKind({ ...base, totalGames: 0 })).toBe("none-yet");
  });

  it("blames the search when there is one, and the filters only when some are on", () => {
    expect(feedEmptyKind({ ...base, query: "hoops", filtersActive: true })).toBe("search");
    expect(feedEmptyKind({ ...base, filtersActive: true })).toBe("filters");
  });

  it("does not blame filters that are not on", () => {
    expect(feedEmptyKind({ ...base, filtersActive: false })).toBe("none-yet");
  });

  it("never reports an error or loading once games are on hand", () => {
    expect(feedEmptyKind({ ...base, failed: true, filtersActive: true })).toBe("filters");
    expect(feedEmptyKind({ ...base, loading: true, query: "x" })).toBe("search");
  });

  it("treats a blank search as no search", () => {
    expect(feedEmptyKind({ ...base, query: "   ", filtersActive: true })).toBe("filters");
  });

  describe('with "I joined" or "I host" on', () => {
    const joined = { ...base, filtersActive: true, mine: "joined" as const };
    const hosting = { ...base, filtersActive: true, mine: "hosting" as const };

    it("says which it is when the member has no such game", () => {
      expect(feedEmptyKind({ ...joined, mineKnown: "none" })).toBe("not-joined");
      expect(feedEmptyKind({ ...hosting, mineKnown: "none" })).toBe("not-hosting");
    });

    it("blames the filters when they have such a game and another filter hides it", () => {
      expect(feedEmptyKind({ ...joined, mineKnown: "some" })).toBe("filters");
      expect(feedEmptyKind({ ...hosting, mineKnown: "some" })).toBe("filters");
    });

    it("blames the filters, never the member, when it cannot be asked (nobody is signed in)", () => {
      expect(feedEmptyKind({ ...joined, mineKnown: null })).toBe("filters");
      expect(feedEmptyKind({ ...joined })).toBe("filters");
      expect(feedEmptyKind({ ...hosting, mineKnown: null })).toBe("filters");
    });

    it("still puts a search, a failed load and a first load ahead of it", () => {
      expect(feedEmptyKind({ ...joined, mineKnown: "none", query: "hoops" })).toBe("search");
      expect(feedEmptyKind({ ...joined, mineKnown: "none", totalGames: 0, failed: true })).toBe(
        "error",
      );
      expect(feedEmptyKind({ ...joined, mineKnown: "none", totalGames: 0, loading: true })).toBe(
        "loading",
      );
    });

    it("says the same over a list that holds no game at all: the filter is still on", () => {
      // No game still to come is listed (finished ones may be saved). "No games listed yet" with "Host a game"
      // would leave the filter on and unsaid, hiding the games other people list later.
      expect(feedEmptyKind({ ...joined, mineKnown: "none", totalGames: 0 })).toBe("not-joined");
      expect(feedEmptyKind({ ...joined, mine: "hosting", mineKnown: "none", totalGames: 0 })).toBe(
        "not-hosting",
      );
      // Whatever was typed: a search hides nothing in a list that holds nothing.
      expect(feedEmptyKind({ ...joined, mineKnown: "none", totalGames: 0, query: "hoops" })).toBe(
        "not-joined",
      );
    });

    it('does not tell a member whose own game is hidden from this list to "be the first to host one"', () => {
      // "some" with nothing listed: a hidden game of theirs exists (Me lists it). Their filter came up empty.
      expect(feedEmptyKind({ ...joined, mine: "hosting", mineKnown: "some", totalGames: 0 })).toBe(
        "filters",
      );
      expect(feedEmptyKind({ ...joined, mineKnown: "some", totalGames: 0 })).toBe("filters");
    });

    it("says there are no games yet over a list that holds nothing when it cannot be asked about the member", () => {
      // Nobody is signed in (mineKnown null): no filter hides a game in a list that holds none.
      expect(feedEmptyKind({ ...joined, mineKnown: null, totalGames: 0 })).toBe("none-yet");
      expect(feedEmptyKind({ ...joined, totalGames: 0 })).toBe("none-yet");
    });
  });

  describe("with one of those filters on and a read that could bring the member's games not in", () => {
    const joined = { ...base, filtersActive: true, mine: "joined" as const };
    const hosting = { ...base, filtersActive: true, mine: "hosting" as const };

    it("is still loading while that read is out, not a list no game matches", () => {
      expect(feedEmptyKind({ ...joined, mineKnown: "loading" })).toBe("loading");
      expect(feedEmptyKind({ ...hosting, mineKnown: "loading" })).toBe("loading");
    });

    it("says the read failed, with nothing blamed on the filters or the member", () => {
      expect(feedEmptyKind({ ...joined, mineKnown: "error" })).toBe("mine-error");
      expect(feedEmptyKind({ ...hosting, mineKnown: "error" })).toBe("mine-error");
    });

    it("puts both ahead of a search: none of their games is on hand, so the search emptied nothing", () => {
      expect(feedEmptyKind({ ...joined, mineKnown: "error", query: "hoops" })).toBe("mine-error");
      expect(feedEmptyKind({ ...joined, mineKnown: "loading", query: "hoops" })).toBe("loading");
    });

    it("blames the search or the filters once one of their saved games is on hand", () => {
      // The read of their places failed, and this device still holds two games they joined: the list showed them
      // until "tennis" was typed. The search is what hid them, not the failed read.
      expect(feedEmptyKind({ ...joined, mineKnown: "some", query: "tennis" })).toBe("search");
      expect(feedEmptyKind({ ...joined, mineKnown: "some" })).toBe("filters");
    });

    it("goes back to the usual answers once the reads are in", () => {
      expect(feedEmptyKind({ ...joined, mineKnown: "none" })).toBe("not-joined");
      expect(feedEmptyKind({ ...joined, mineKnown: "some" })).toBe("filters");
    });

    it("leaves a list with neither filter on alone", () => {
      expect(feedEmptyKind({ ...base, mine: "all", mineKnown: "error" })).toBe("none-yet");
      expect(feedEmptyKind({ ...base, filtersActive: true, mineKnown: "loading" })).toBe("filters");
    });

    it("says so over a list that holds no game at all, too", () => {
      // Whether the member has one that this list leaves out is not known: neither "no games" nor "you joined none".
      expect(feedEmptyKind({ ...joined, mineKnown: "error", totalGames: 0 })).toBe("mine-error");
      expect(feedEmptyKind({ ...hosting, mineKnown: "loading", totalGames: 0 })).toBe("loading");
    });

    it("reports the games themselves first when their read is out or failed and none is on hand", () => {
      expect(feedEmptyKind({ ...joined, mineKnown: "error", totalGames: 0, failed: true })).toBe(
        "error",
      );
      expect(feedEmptyKind({ ...joined, mineKnown: "loading", totalGames: 0, loading: true })).toBe(
        "loading",
      );
      expect(feedEmptyKind({ ...joined, mineKnown: "none", totalGames: 0, failed: true })).toBe(
        "error",
      );
    });
  });

  describe("in finished games", () => {
    const joined = {
      ...base,
      filtersActive: true,
      mine: "joined" as const,
      tab: "archive" as const,
    };

    it('never says "You haven\'t joined a game yet": that is about games still to come', () => {
      expect(feedEmptyKind({ ...joined, mineKnown: "none" })).toBe("filters");
      expect(feedEmptyKind({ ...joined, mine: "hosting", mineKnown: "none" })).toBe("filters");
    });

    it("still waits for, and reports, a read of the member's games: the filter narrows this list too", () => {
      expect(feedEmptyKind({ ...joined, mineKnown: "loading" })).toBe("loading");
      expect(feedEmptyKind({ ...joined, mineKnown: "error" })).toBe("mine-error");
    });

    it('says "No finished games yet" when no game has finished at all', () => {
      expect(feedEmptyKind({ ...joined, mineKnown: "none", totalGames: 0 })).toBe("none-yet");
      expect(feedEmptyKind({ ...joined, mine: "hosting", mineKnown: "none", totalGames: 0 })).toBe(
        "none-yet",
      );
    });
  });

  describe("with a day chosen that leaves nothing", () => {
    it("says so when the games there are fall on other days, whatever else is on", () => {
      expect(feedEmptyKind({ ...base, otherDays: true })).toBe("day");
      expect(feedEmptyKind({ ...base, otherDays: true, query: "park", filtersActive: true })).toBe(
        "day",
      );
      // One of the games they joined is on another day: they did join one.
      expect(
        feedEmptyKind({
          ...base,
          otherDays: true,
          filtersActive: true,
          mine: "joined",
          mineKnown: "some",
        }),
      ).toBe("day");
    });

    it("gives the usual reason when no day would have shown one either", () => {
      const day = { ...base, otherDays: false };
      expect(feedEmptyKind({ ...day, query: "park" })).toBe("search");
      expect(feedEmptyKind({ ...day, filtersActive: true })).toBe("filters");
      expect(feedEmptyKind({ ...day, totalGames: 0 })).toBe("none-yet");
      expect(feedEmptyKind({ ...day, mine: "joined", mineKnown: "none" })).toBe("not-joined");
    });

    it("waits while the games are still coming in: one on that day may be among them", () => {
      expect(feedEmptyKind({ ...base, otherDays: true, loading: true })).toBe("loading");
      // A refresh that failed brings none: what is saved has nothing on that day.
      expect(feedEmptyKind({ ...base, otherDays: true, failed: true })).toBe("day");
    });
  });

  it("does not blame a search for a list that holds no game at all", () => {
    expect(feedEmptyKind({ ...base, totalGames: 0, query: "hoops" })).toBe("none-yet");
    expect(feedEmptyKind({ ...base, totalGames: 0, query: "hoops", filtersActive: true })).toBe(
      "none-yet",
    );
  });

  it("ignores what the member has when neither filter is on", () => {
    expect(feedEmptyKind({ ...base, mine: "all", mineKnown: "none" })).toBe("none-yet");
    expect(feedEmptyKind({ ...base, mine: "all", mineKnown: "none", filtersActive: true })).toBe(
      "filters",
    );
  });
});

describe("mapEmptyView", () => {
  const all: FeedEmptyKind[] = [
    "loading",
    "error",
    "none-yet",
    "search",
    "filters",
    "not-joined",
    "not-hosting",
    "mine-error",
    "day",
  ];

  it("keeps the map, and its own words about the area, only when nothing but the area can be why", () => {
    expect(all.filter((kind) => mapEmptyView(kind) === "map")).toEqual(["none-yet"]);
  });

  it("shows placeholders while a read is out: an empty map would say there are no games here", () => {
    expect(mapEmptyView("loading")).toBe("placeholders");
  });

  it("gives way to the list's words and button for a filter, a search or a read that failed", () => {
    expect(all.filter((kind) => mapEmptyView(kind) === "words")).toEqual([
      "error",
      "search",
      "filters",
      "not-joined",
      "not-hosting",
      "mine-error",
      "day",
    ]);
  });
});

describe("feedEmptyCopy", () => {
  const ctx = {
    tab: "upcoming" as const,
    offline: false,
    query: "",
    mine: "joined" as const,
    upcomingOnMe: true,
    day: null,
    filtersActive: false,
  };

  it("names the day that has none, and offers the others", () => {
    const today = { ...ctx, day: "today" as const };
    expect(feedEmptyCopy("day", today)).toEqual({
      title: "No games today",
      description: "There are games on other days.",
      action: "any-day",
      actionLabel: "Any day",
    });
    expect(feedEmptyCopy("day", { ...ctx, day: "tomorrow" }).title).toBe("No games tomorrow");
    expect(feedEmptyCopy("day", { ...ctx, day: "weekend" }).title).toBe("No games this weekend");
  });

  it("says that a filter or a search is on as well: only games that match are on other days", () => {
    const filtered = feedEmptyCopy("day", { ...ctx, day: "weekend", filtersActive: true });
    expect(filtered.title).toBe("No games this weekend match your filters");
    expect(filtered.description).toBe("Games that match are on other days.");
    const searched = { ...ctx, day: "today" as const, query: "park", filtersActive: true };
    expect(feedEmptyCopy("day", searched)).toMatchObject({
      title: 'No games today match "park"',
      description: "Games that match are on other days.",
    });
  });

  it('says "You haven\'t joined a game yet" for "I joined", with Show all games', () => {
    expect(feedEmptyCopy("not-joined", ctx)).toEqual({
      title: "You haven't joined a game yet",
      description:
        "This list is set to games you joined. Games you join show up here and under Upcoming on Me.",
      action: "show-all",
      actionLabel: "Show all games",
    });
  });

  it('says "You aren\'t hosting a game yet" for "I host", with Show all games', () => {
    expect(feedEmptyCopy("not-hosting", ctx)).toEqual({
      title: "You aren't hosting a game yet",
      description:
        "This list is set to games you host. Games you host show up here and under Upcoming on Me.",
      action: "show-all",
      actionLabel: "Show all games",
    });
  });

  it('keeps the usual "No games match your filters" for price and every other filter', () => {
    const copy = feedEmptyCopy("filters", ctx);
    expect(copy.title).toBe("No games match your filters");
    expect(copy.description).toContain("price");
    expect([copy.action, copy.actionLabel]).toEqual(["show-all", "Show all games"]);
    expect(feedEmptyCopy("filters", { ...ctx, tab: "archive" }).title).toBe(
      "No finished games match your filters",
    );
  });

  it("says a failed read of the member's games failed, and offers to read them again", () => {
    expect(feedEmptyCopy("mine-error", ctx)).toEqual({
      title: "Couldn't load the games you joined",
      description: "Check your connection and try again.",
      action: "retry-mine",
      actionLabel: "Try again",
    });
    expect(feedEmptyCopy("mine-error", { ...ctx, offline: true })).toEqual({
      title: "You're offline",
      description: "Reconnect and the games you joined will load.",
      action: "retry-mine",
      actionLabel: "Try again",
    });
  });

  it('names the games "I host" is about when that is the filter', () => {
    const hosting = { ...ctx, mine: "hosting" as const };
    expect(feedEmptyCopy("mine-error", hosting).title).toBe("Couldn't load the games you host");
    expect(feedEmptyCopy("mine-error", { ...hosting, offline: true }).description).toBe(
      "Reconnect and the games you host will load.",
    );
  });

  it("does not send a guardian to an Upcoming list their account does not have", () => {
    // A guardian's Profile tab is the Parent Center. The same Home list and filters are theirs to use.
    const guardian = { ...ctx, upcomingOnMe: false };
    expect(feedEmptyCopy("not-joined", guardian)).toEqual({
      title: "You haven't joined a game yet",
      description: "This list is set to games you joined. Games you join show up here.",
      action: "show-all",
      actionLabel: "Show all games",
    });
    expect(feedEmptyCopy("not-hosting", guardian).description).toBe(
      "This list is set to games you host. Games you host show up here.",
    );
    for (const kind of ["not-joined", "not-hosting", "filters", "mine-error"] as const) {
      expect(feedEmptyCopy(kind, guardian).description).not.toContain("Me");
    }
  });

  it("keeps the wording of a failed load, a search and an area with no games", () => {
    expect(feedEmptyCopy("error", ctx)).toEqual({
      title: "Couldn't load games",
      description: "Check your connection and try again.",
      action: "retry",
      actionLabel: "Try again",
    });
    expect(feedEmptyCopy("error", { ...ctx, offline: true })).toEqual({
      title: "You're offline",
      description: "Reconnect and your games will load.",
      action: "retry",
      actionLabel: "Try again",
    });
    expect(feedEmptyCopy("search", { ...ctx, query: "hoops" })).toEqual({
      title: 'No games match "hoops"',
      description: "Try a shorter search, or a different sport or city name.",
      action: "clear-search",
      actionLabel: "Clear search",
    });
    expect(feedEmptyCopy("none-yet", ctx)).toEqual({
      title: "No games listed yet",
      description: "Be the first to host one in your area.",
      action: "host",
      actionLabel: "Host a game",
    });
    expect(feedEmptyCopy("none-yet", { ...ctx, tab: "archive" }).title).toBe(
      "No finished games yet",
    );
  });

  it("never tells a member who set a filter that they have no games, or the reverse", () => {
    // The three "Show all games" answers must stay three different sentences.
    const titles = (["not-joined", "not-hosting", "filters"] as const).map(
      (kind) => feedEmptyCopy(kind, ctx).title,
    );
    expect(new Set(titles).size).toBe(3);
  });
});

describe("showsSavedCopyNote", () => {
  // The read that refreshes the games failed, this device has a copy, and the list shows some of it.
  const shown = { failed: true, savedGames: 8, shown: 5, emptyKind: "none-yet" as FeedEmptyKind };

  it("says the games shown are the saved copy when the refresh failed", () => {
    expect(showsSavedCopyNote(shown)).toBe(true);
  });

  it("says nothing while the read is fine, or when this device saved nothing", () => {
    expect(showsSavedCopyNote({ ...shown, failed: false })).toBe(false);
    expect(showsSavedCopyNote({ ...shown, savedGames: 0, shown: 0 })).toBe(false);
  });

  it("is not said a second time above an empty list that already says a read failed", () => {
    // "I joined" or "I host" with none of the member's games on hand: offline, "You're offline" stood there twice,
    // the second time over a list said to be showing saved games.
    expect(showsSavedCopyNote({ ...shown, shown: 0, emptyKind: "mine-error" })).toBe(false);
    // Only finished games saved, and the list of games still to come says the games could not be loaded.
    expect(showsSavedCopyNote({ ...shown, shown: 0, emptyKind: "error" })).toBe(false);
  });

  it("stays above an empty list that a search or a filter emptied: the saved copy is what was searched", () => {
    for (const emptyKind of [
      "search",
      "filters",
      "not-joined",
      "not-hosting",
      "none-yet",
    ] as const) {
      expect(showsSavedCopyNote({ ...shown, shown: 0, emptyKind })).toBe(true);
    }
  });

  it("goes by the list on screen, not by what an empty list would have said", () => {
    // Games are shown: whatever kind was worked out for an empty list does not matter.
    expect(showsSavedCopyNote({ ...shown, emptyKind: "mine-error" })).toBe(true);
    expect(showsSavedCopyNote({ ...shown, emptyKind: "error" })).toBe(true);
  });
});
