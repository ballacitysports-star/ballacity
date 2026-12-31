import { describe, expect, it, vi } from "vitest";

// mergeFirstRead is pure; the hook's own imports are stubbed so that loading its module reaches no client.
vi.mock("@/hooks/use-auth", () => ({
  useAuth: () => ({ user: null, session: null, loading: true }),
}));
vi.mock("@/lib/feed-prefs.functions", () => ({}));
vi.mock("@/integrations/supabase/client", () => ({ supabase: {} }));

const { mergeFirstRead } = await import("@/hooks/use-feed-prefs-sync");
const { DEFAULT_FILTERS, DEFAULT_PREFS, normalizeFeedPrefs } =
  await import("@/lib/user-prefs-store");

type Prefs = typeof DEFAULT_PREFS;

const WEEKEND_VIEW = {
  id: "v1",
  name: "Weekend",
  filters: { ...DEFAULT_PREFS, preferredSports: ["Soccer"], sortBy: "nearest" },
  createdAt: "2026-11-01T10:00:00.000Z",
};
/** Account A's saved row: Soccer, nearest first, within 10 mi, one saved view. */
const A_ROW = {
  prefs: {
    ...DEFAULT_PREFS,
    preferredSports: ["Soccer"],
    sortBy: "nearest",
    sortPicked: true,
    maxDistanceMi: 10,
  },
  saved_views: [WEEKEND_VIEW],
  updated_at: "2026-12-01T10:00:00.000Z",
};

describe("mergeFirstRead", () => {
  const saved = normalizeFeedPrefs({ ...A_ROW.prefs, savedViews: [WEEKEND_VIEW] });

  it("is the saved row exactly when nothing changed during the read", () => {
    const sent = { ...DEFAULT_PREFS, preferredSports: ["Golf"] };
    expect(mergeFirstRead(saved, sent, { ...sent })).toEqual(saved);
  });

  it("keeps each field changed during the read and takes every other one from the saved row", () => {
    const sent = { ...DEFAULT_PREFS };
    const now = { ...DEFAULT_PREFS, preferredSports: ["Golf"], distanceUnit: "km" };
    expect(mergeFirstRead(saved, sent, now)).toEqual({
      ...saved,
      preferredSports: ["Golf"],
      distanceUnit: "km",
    });
  });

  it("keeps that the sports were picked, wherever that happened, and never says so otherwise", () => {
    const sent = { ...DEFAULT_PREFS };
    const picked = { ...saved, sportsPicked: true as const };
    // Picked on another device: the row says so.
    expect(mergeFirstRead(picked, sent, sent)).toEqual(picked);
    // Picked here: with the list that was picked, also "All sports" on a copy that had no filter before.
    expect(mergeFirstRead(saved, sent, { ...sent, sportsPicked: true })).toEqual({
      ...picked,
      preferredSports: [],
    });
    expect(
      mergeFirstRead(saved, sent, { ...sent, preferredSports: ["Golf"], sportsPicked: true }),
    ).toEqual({ ...picked, preferredSports: ["Golf"] });
    // A list set without saying it was picked is no pick.
    expect(mergeFirstRead(saved, sent, { ...sent, preferredSports: ["Golf"] })).not.toHaveProperty(
      "sportsPicked",
    );
  });

  describe("the order goes with whether it was picked, as the sports do", () => {
    type Sort = Prefs["sortBy"];
    /** What the account, this device when the read was sent, and this device now hold: an order, picked or not. */
    const order = (sortBy: Sort, picked = false) =>
      normalizeFeedPrefs({ ...DEFAULT_PREFS, sortBy, ...(picked ? { sortPicked: true } : {}) });
    const after = (row: Prefs, sent: Prefs, now: Prefs = sent) => {
      const merged = mergeFirstRead(row, sent, { ...now });
      return [merged.sortBy, "sortPicked" in merged];
    };

    it("takes the one picked on another device, on a device where none was", () => {
      expect(after(order("nearest", true), order("soonest"))).toEqual(["nearest", true]);
    });

    it("keeps the one picked here, when the account's was saved before orders were marked", () => {
      expect(after(order("soonest"), order("nearest", true))).toEqual(["nearest", true]);
    });

    it("takes the account's where both were picked, unless this device's changed", () => {
      const [nearest, soonest] = [order("nearest", true), order("soonest", true)];
      expect(after(soonest, nearest)).toEqual(["soonest", true]);
      expect(after(soonest, soonest, nearest)).toEqual(["nearest", true]);
    });

    it("keeps the default picked while the read was out: Clear all, on a copy that had it already", () => {
      expect(after(order("nearest", true), order("soonest"), order("soonest", true))).toEqual([
        "soonest",
        true,
      ]);
    });

    it("says of nobody who picked none that they did", () => {
      expect(after(order("nearest"), order("nearest"))).toEqual(["soonest", false]);
    });
  });

  const view = (id: string, sport: string) => ({
    id,
    name: `View ${id}`,
    filters: { ...DEFAULT_FILTERS, preferredSports: [sport] },
    createdAt: "2026-11-01T10:00:00.000Z",
  });
  const viewSports = (prefs: Prefs) =>
    prefs.savedViews.map((v) => `${v.id}:${v.filters.preferredSports.join("+")}`);

  it("merges saved views by id: adds one saved here, drops one deleted here, takes one edited here", () => {
    const account = normalizeFeedPrefs({
      ...A_ROW.prefs,
      savedViews: [view("a", "Soccer"), view("b", "Tennis"), view("c", "Golf")],
    });
    // Before the read this device had b, c and its own older view d, which the account does not have.
    const sent = {
      ...DEFAULT_PREFS,
      savedViews: [view("b", "Tennis"), view("c", "Golf"), view("d", "Running")],
    };
    // During the read: b edited, c deleted, e saved; d left alone.
    const now = {
      ...DEFAULT_PREFS,
      savedViews: [view("b", "Baseball"), view("d", "Running"), view("e", "Softball")],
    };
    const merged = mergeFirstRead(account, sent, now);
    // d was not touched here, so the account's list decides and it is not added, as before.
    expect(viewSports(merged)).toEqual(["a:Soccer", "b:Baseball", "e:Softball"]);
    expect({ ...merged, savedViews: [] }).toEqual({ ...account, savedViews: [] });
  });

  it("caps the merged views at 12, dropping the oldest, as the sheet does when a view is saved", () => {
    const twelve = Array.from({ length: 12 }, (_, i) => view(`a${i}`, "Soccer"));
    const account = normalizeFeedPrefs({ ...A_ROW.prefs, savedViews: twelve });
    const merged = mergeFirstRead(account, DEFAULT_PREFS, {
      ...DEFAULT_PREFS,
      savedViews: [view("new", "Tennis")],
    });
    expect(merged.savedViews.map((v) => v.id)).toEqual([
      ...twelve.slice(1).map((v) => v.id),
      "new",
    ]);
    // With no view saved, edited or deleted here, the account's list is kept exactly, however long it is.
    const thirteen = normalizeFeedPrefs({
      ...A_ROW.prefs,
      savedViews: [...twelve, view("x", "Golf")],
    });
    expect(mergeFirstRead(thirteen, DEFAULT_PREFS, { ...DEFAULT_PREFS }).savedViews).toHaveLength(
      13,
    );
  });

  it("does not count the same preferences written back in normalized form as a change", () => {
    // A copy stored by an older version: a legacy section key, a saved view with no creation time and partial filters.
    const legacyView = { id: "old", name: "Old view", filters: { preferredSports: ["Golf"] } };
    const stored = {
      ...DEFAULT_PREFS,
      sections: { showUrgent: true, showForYou: true, freeOnly: false },
      savedViews: [legacyView],
    };
    // The feed's URL hydration writes { ...useFeedPrefs(), ...patch }: the normalized copy, one field changed.
    const rewritten = { ...normalizeFeedPrefs(stored), preferredSports: ["Basketball"] };
    expect(mergeFirstRead(saved, stored, rewritten)).toEqual({
      ...saved,
      preferredSports: ["Basketball"],
    });
  });

  describe("with the copy's synced value", () => {
    // What the account's row held when the copy last matched it: no sport, soonest first, and views b and c.
    const synced = normalizeFeedPrefs({
      ...DEFAULT_PREFS,
      savedViews: [view("b", "Tennis"), view("c", "Golf")],
    });
    // Another device has since set the sports, the sort and the distance, and edited b and c.
    const account = normalizeFeedPrefs({
      ...DEFAULT_PREFS,
      preferredSports: ["Soccer"],
      sortBy: "nearest",
      sortPicked: true,
      maxDistanceMi: 25,
      savedViews: [view("b", "Rugby"), view("c", "Cricket")],
    });

    it("is the saved row exactly when the copy is the synced value and nothing changed during the read", () => {
      expect(mergeFirstRead(account, synced, { ...synced }, synced)).toEqual(account);
    });

    it("keeps a field changed since the synced value, or during the read, and takes every other from the row", () => {
      // On an earlier page, whose save never reached the account: Basketball tapped and the distance set to 5 mi.
      // During the read: the distance set back to none, the value the row last held. The sort was never changed here.
      const sent = { ...synced, preferredSports: ["Basketball"], maxDistanceMi: 5 };
      const now = { ...synced, preferredSports: ["Basketball"], maxDistanceMi: null };
      expect(mergeFirstRead(account, sent, now, synced)).toEqual({
        ...account,
        preferredSports: ["Basketball"],
        maxDistanceMi: null,
      });
      // Without the synced value only the distance counts: the sports were the same when the read was sent.
      expect(mergeFirstRead(account, sent, now)).toEqual({ ...account, maxDistanceMi: null });
      // With only the synced value the distance would not count: it is back to the value the row last held.
      expect(mergeFirstRead(account, synced, now, synced)).toEqual({
        ...account,
        preferredSports: ["Basketball"],
      });
    });

    it("merges views against both: one deleted or edited since the synced value, or during the read", () => {
      // Before the read: b deleted and d saved here. During the read: c edited back to its synced form, d deleted.
      const sent = { ...synced, savedViews: [view("c", "Darts"), view("d", "Running")] };
      const now = { ...synced, savedViews: [view("c", "Golf"), view("e", "Softball")] };
      expect(viewSports(mergeFirstRead(account, sent, now, synced))).toEqual([
        "c:Golf",
        "e:Softball",
      ]);
      // A view every baseline has in the form the copy has is the account's to decide.
      expect(viewSports(mergeFirstRead(account, synced, { ...synced }, synced))).toEqual([
        "b:Rugby",
        "c:Cricket",
      ]);
    });
  });

  it("does not count a stored saved view with no creation time as changed", () => {
    // Normalizing such a view stamps the current time, which differs from call to call.
    let tick = 0;
    const iso = vi
      .spyOn(Date.prototype, "toISOString")
      .mockImplementation(() => `2026-12-14T00:00:0${tick++ % 10}.000Z`);
    try {
      const legacyView = { id: "old", name: "Old view", filters: {} };
      const stored = { ...DEFAULT_PREFS, savedViews: [legacyView] };
      expect(mergeFirstRead(saved, stored, JSON.parse(JSON.stringify(stored)))).toEqual(saved);
    } finally {
      iso.mockRestore();
    }
  });
});
