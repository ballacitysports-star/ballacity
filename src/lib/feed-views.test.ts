import { describe, expect, it } from "vitest";
import {
  applyView,
  clearFilters,
  filterSnapshot,
  pickedFromLink,
  suggestViewName,
} from "@/lib/feed-views";
import { DEFAULT_FILTERS, normalizeFeedPrefs, type FeedView } from "@/lib/user-prefs-store";

const VIEW: FeedView = {
  id: "v1",
  name: "Free tennis",
  filters: { ...DEFAULT_FILTERS, preferredSports: ["Tennis"], moneyFilter: "free" },
  createdAt: "2026-11-01T10:00:00.000Z",
};
/** A feed that still follows the profile's sports, with a view saved and a section hidden. */
const FOLLOWING = normalizeFeedPrefs({
  preferredSports: ["Soccer"],
  maxDistanceMi: 10,
  sections: { showUrgent: false, showForYou: true },
  savedViews: [VIEW],
});

describe("choosing a saved view", () => {
  it("takes its filters, and its sports and its order are the person's own from then on", () => {
    expect(applyView(FOLLOWING, VIEW)).toEqual({
      ...FOLLOWING,
      ...VIEW.filters,
      sportsPicked: true,
      sortPicked: true,
      activeViewId: "v1",
    });
  });
});

describe("clearing the filters", () => {
  it("leaves every sport, soonest first, as the person's own choice, and keeps the saved views and the layout", () => {
    const nearest: FeedView = { ...VIEW, filters: { ...VIEW.filters, sortBy: "nearest" } };
    expect(clearFilters({ ...applyView(FOLLOWING, nearest), maxDistanceMi: 5 })).toEqual({
      ...FOLLOWING,
      ...DEFAULT_FILTERS,
      sortBy: "soonest",
      sportsPicked: true,
      sortPicked: true,
      activeViewId: null,
    });
  });
});

describe("what a saved view stores", () => {
  it("is the filters only, not that the sports or the order were picked", () => {
    expect(filterSnapshot(applyView(FOLLOWING, VIEW))).toEqual(VIEW.filters);
  });
});

describe("what a link asked for, once it is in a view the person saves", () => {
  it("is their own pick, but for the sections, which are in no view", () => {
    expect(
      pickedFromLink({
        preferredSports: ["Tennis"],
        sortBy: "nearest",
        maxDistanceMi: 3,
        showUrgent: false,
      }),
    ).toEqual({
      preferredSports: ["Tennis"],
      sportsPicked: true,
      sortBy: "nearest",
      sortPicked: true,
      maxDistanceMi: 3,
    });
    // What the link left alone is not picked with it.
    expect(pickedFromLink({ maxDistanceMi: 3 })).toEqual({ maxDistanceMi: 3 });
    expect(pickedFromLink({})).toEqual({});
  });
});

describe("the name offered for a view", () => {
  it("says the order only when it is not the one everyone starts with", () => {
    expect(suggestViewName(VIEW.filters, "mi")).toBe("Tennis · Free");
    expect(suggestViewName({ ...VIEW.filters, maxDistanceMi: 10, sortBy: "nearest" }, "mi")).toBe(
      "Tennis · 10 mi · Free · Nearest",
    );
    expect(suggestViewName(DEFAULT_FILTERS, "mi")).toBe("All games");
  });
});
