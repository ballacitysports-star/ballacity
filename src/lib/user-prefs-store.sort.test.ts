import { describe, expect, it } from "vitest";
import {
  DEFAULT_FILTERS,
  DEFAULT_PREFS,
  normalizeFeedPrefs,
  type FeedView,
} from "@/lib/user-prefs-store";

const view = (id: string, sortBy: "nearest" | "soonest"): FeedView => ({
  id,
  name: id,
  filters: { ...DEFAULT_FILTERS, sortBy },
  createdAt: "2026-11-01T10:00:00.000Z",
});
const order = (stored: object) => {
  const prefs = normalizeFeedPrefs(stored);
  return [prefs.sortBy, prefs.sortPicked];
};

describe("the order of Home's games", () => {
  it("is soonest first for everyone who has not picked another", () => {
    expect(order({})).toEqual(["soonest", undefined]);
    expect(DEFAULT_PREFS).not.toHaveProperty("sortPicked");
    // Every feed saved before orders were marked holds "nearest", the default of that time, picked or not.
    expect(order({ ...DEFAULT_PREFS, sortBy: "nearest" })).toEqual(["soonest", undefined]);
    expect(order({ sortBy: "alphabetical" })).toEqual(["soonest", undefined]);
  });

  it("is the one picked, for as long as the person keeps it", () => {
    expect(order({ sortBy: "nearest", sortPicked: true })).toEqual(["nearest", true]);
    expect(order({ sortBy: "soonest", sortPicked: true })).toEqual(["soonest", true]);
    // Anything else than the mark this app writes is no mark.
    expect(order({ sortBy: "nearest", sortPicked: "yes" })).toEqual(["soonest", undefined]);
  });

  it("stays nearest first while a saved view that says so is in use, and counts as picked from then on", () => {
    const savedViews = [view("near", "nearest"), view("soon", "soonest")];
    const stored = { sortBy: "nearest", savedViews };
    expect(order({ ...stored, activeViewId: "near" })).toEqual(["nearest", true]);
    // With another view in use, or none, it was not that view's.
    expect(order({ ...stored, activeViewId: "soon" })).toEqual(["soonest", undefined]);
    expect(order({ ...stored, activeViewId: "gone" })).toEqual(["soonest", undefined]);
    expect(order({ ...stored, activeViewId: null })).toEqual(["soonest", undefined]);
    // The view in use, with the order changed since: what was picked last holds.
    expect(order({ sortBy: "soonest", savedViews, activeViewId: "near" })).toEqual([
      "soonest",
      undefined,
    ]);
  });

  it("is kept in the views themselves, old ones too", () => {
    const { savedViews } = normalizeFeedPrefs({
      savedViews: [view("near", "nearest"), view("soon", "soonest")],
    });
    expect(savedViews.map((v) => v.filters.sortBy)).toEqual(["nearest", "soonest"]);
  });
});
