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
  filters: { ...DEFAULT_PREFS, preferredSports: ["Soccer"], sortBy: "soonest" },
  createdAt: "2026-11-01T10:00:00.000Z",
};
/** Account A's saved row: Soccer, soonest first, within 10 mi, one saved view. */
const A_ROW = {
  prefs: { ...DEFAULT_PREFS, preferredSports: ["Soccer"], sortBy: "soonest", maxDistanceMi: 10 },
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
