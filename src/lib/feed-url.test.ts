import { describe, expect, it } from "vitest";
import { feedSearchSchema } from "@/lib/feed-search";
import { feedAddress, feedAddressDiffers, settingsInAddress } from "@/lib/feed-url";
import { DEFAULT_PREFS } from "@/lib/user-prefs-store";

/** An address as the page reads it: the router fills in the defaults, and keeps what the schema does not know. */
const address = (search: Record<string, unknown> = {}) => ({
  ...search,
  ...feedSearchSchema.parse(search),
});

describe("feedAddress", () => {
  const home = {
    q: "",
    prefs: DEFAULT_PREFS,
    link: {},
    position: null,
    day: null,
    view: "list",
    tab: "upcoming",
    type: "all",
  } as const;

  it("is empty for Home with nothing chosen", () => {
    expect(feedAddress(home)).toEqual({});
  });

  it("names every choice, and reads back as it was written", () => {
    const next = feedAddress({
      q: "park",
      prefs: {
        ...DEFAULT_PREFS,
        preferredSports: ["Tennis", "Soccer"],
        sortBy: "nearest",
        maxDistanceMi: 25,
        sections: { showUrgent: false, showForYou: true },
      },
      link: {},
      position: "Goalkeeper",
      day: "weekend",
      view: "map",
      tab: "archive",
      type: "pickup",
    });
    expect(next).toEqual({
      q: "park",
      sport: "Tennis,Soccer",
      sort: "nearest",
      dist: 25,
      pos: "Goalkeeper",
      day: "weekend",
      view: "map",
      tab: "archive",
      type: "pickup",
      urgent: false,
    });
    expect(feedSearchSchema.parse(next)).toMatchObject(next);
  });

  it("names what a link asked for also where it is the default: it holds while the address says it", () => {
    const link = { sortBy: "soonest", showUrgent: true, showForYou: true } as const;
    const next = feedAddress({ ...home, link });
    expect(next).toEqual({ sort: "soonest", urgent: true, foryou: true });
    expect(settingsInAddress(feedSearchSchema.parse(next))).toEqual(link);
  });
});

describe("settingsInAddress", () => {
  const named = (search: Record<string, unknown>) =>
    settingsInAddress(feedSearchSchema.parse(search));

  it("finds every setting that an address names, and none in one that names none", () => {
    expect(
      named({ sport: "Tennis,Soccer", sort: "nearest", dist: 3, urgent: false, foryou: true }),
    ).toEqual({
      preferredSports: ["Tennis", "Soccer"],
      sortBy: "nearest",
      maxDistanceMi: 3,
      showUrgent: false,
      showForYou: true,
    });
    expect(named({ q: "park", day: "today", view: "map" })).toEqual({});
  });

  it.each([
    ["an order there is not", { sort: "cheapest" }],
    ["no distance", { dist: 0 }],
    ["any distance", { dist: 12500 }],
    ["a distance that is none", { dist: "near" }],
    ["what no filter reads any more", { hosted: true, free: true }],
  ])("takes %s for no wish", (_, search) => {
    expect(named(search)).toEqual({});
  });
});

describe("feedAddressDiffers", () => {
  it("finds nothing to write on Home with nothing chosen", () => {
    expect(feedAddressDiffers(address(), {})).toBe(false);
  });

  it("finds nothing to write once a choice is in the address", () => {
    const chosen = { sport: "Tennis,Soccer", dist: 25, day: "today", view: "map", q: "park" };
    expect(feedAddressDiffers(address(chosen), chosen)).toBe(false);
    expect(feedAddressDiffers(address({ urgent: false }), { urgent: false })).toBe(false);
  });

  it("sees a choice that is new, changed or gone", () => {
    expect(feedAddressDiffers(address(), { day: "today" })).toBe(true);
    // The router fills in no default for this one: the address does not have the key at all.
    expect(feedAddressDiffers(address(), { urgent: false })).toBe(true);
    expect(feedAddressDiffers(address({ day: "today" }), { day: "weekend" })).toBe(true);
    expect(feedAddressDiffers(address({ day: "today" }), {})).toBe(true);
    expect(feedAddressDiffers(address({ dist: 25 }), {})).toBe(true);
    expect(feedAddressDiffers(address({ urgent: false }), {})).toBe(true);
  });

  it("writes away what an old link or a campaign put there", () => {
    expect(feedAddressDiffers(address({ hosted: true }), {})).toBe(true);
    expect(feedAddressDiffers(address({ src: "flyer" }), {})).toBe(true);
  });
});
