import { describe, expect, it } from "vitest";
import { applyView, clearFilters, filterSnapshot } from "@/lib/feed-views";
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
  it("takes its filters, and its sports are the person's own from then on", () => {
    expect(applyView(FOLLOWING, VIEW)).toEqual({
      ...FOLLOWING,
      ...VIEW.filters,
      sportsPicked: true,
      activeViewId: "v1",
    });
  });
});

describe("clearing the filters", () => {
  it("leaves every sport, as the person's own choice, and keeps the saved views and the layout", () => {
    expect(clearFilters({ ...applyView(FOLLOWING, VIEW), maxDistanceMi: 5 })).toEqual({
      ...FOLLOWING,
      ...DEFAULT_FILTERS,
      sportsPicked: true,
      activeViewId: null,
    });
  });
});

describe("what a saved view stores", () => {
  it("is the filters only, not that the sports were picked", () => {
    expect(filterSnapshot(applyView(FOLLOWING, VIEW))).toEqual(VIEW.filters);
  });
});
