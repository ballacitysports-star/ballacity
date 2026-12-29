// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";

/**
 * The one sport and level the "I'm available" sheet saves. It must only ever add: every other sport stays as it is
 * stored, a profile it could not read is never written over, and a failed write is reported, never passed off as
 * saved.
 */
type Row = { sport: string | null; sport_levels: unknown; updated_at: string | null };
type Write = { patch: Record<string, unknown>; filters: Record<string, unknown> };

const db = vi.hoisted(() => ({
  sessionUser: "me" as string | null,
  row: null as null | Record<string, unknown>,
  readError: null as null | { message: string },
  /** Never answers: the read hangs. */
  readHangs: false,
  /** Called after each read, to change the row "from another device" before the write. */
  afterRead: null as null | ((n: number) => void),
  updateError: null as null | { message: string },
  /** The `updated_at` filter matches nothing, whatever it says. */
  guardNeverMatches: false,
  reads: 0,
  /** The columns each read asked for. */
  selects: [] as string[],
  writes: [] as unknown[],
}));

vi.mock("@/integrations/supabase/client", () => {
  const from = (table: string) => {
    if (table !== "profiles") throw new Error(`unexpected table ${table}`);
    return {
      select: (columns: string) => ({
        eq: (_column: string, _id: string) => ({
          maybeSingle: async () => {
            if (db.readHangs) return new Promise(() => {});
            db.reads += 1;
            db.selects.push(columns);
            if (db.readError) return { data: null, error: db.readError };
            const data = db.row ? { ...db.row } : null;
            db.afterRead?.(db.reads);
            return { data, error: null };
          },
        }),
      }),
      update: (patch: Record<string, unknown>) => {
        const filters: Record<string, unknown> = {};
        const chain = {
          eq: (column: string, value: unknown) => {
            filters[column] = value;
            return chain;
          },
          select: async (_columns: string) => {
            db.writes.push({ patch, filters: { ...filters } });
            if (db.updateError) return { data: null, error: db.updateError };
            const guarded = "updated_at" in filters;
            const matches =
              !!db.row &&
              filters.id === "me" &&
              db.sessionUser === "me" &&
              (!guarded || (!db.guardNeverMatches && filters.updated_at === db.row.updated_at));
            if (!matches) return { data: [], error: null };
            db.row = { ...db.row, ...patch, updated_at: `t${db.writes.length}` };
            return { data: [{ id: "me" }], error: null };
          },
        };
        return chain;
      },
    };
  };
  return {
    supabase: {
      from,
      auth: {
        getSession: async () => ({
          data: { session: db.sessionUser ? { user: { id: db.sessionUser } } : null },
        }),
      },
    },
  };
});

import {
  STORED_SPORTS_ANSWER_MS,
  mergeKnownSports,
  sameLevel,
  saveSportLevelToProfile,
  sportsForLocalCopy,
  sportsFromRow,
  useStoredSportLevels,
} from "./profile-sport-level";
import { onboardingSaveKey } from "./profile-payload";
import { readOverrides, setProfileOverrides } from "./user-prefs-store";

const REC = { system: "Level", tier: "Rec League" };
const HIGH = { system: "Level", tier: "High School" };
const NTRP_35 = { system: "NTRP", tier: "3.5" };
const NTRP_40 = { system: "NTRP", tier: "4.0" };
const writes = () => db.writes as Write[];
const row = () => db.row as Row;

beforeEach(() => {
  db.sessionUser = "me";
  db.row = { sport: null, sport_levels: {}, updated_at: "t0" };
  db.readError = null;
  db.readHangs = false;
  db.afterRead = null;
  db.updateError = null;
  db.guardNeverMatches = false;
  db.reads = 0;
  db.selects = [];
  db.writes = [];
  window.localStorage.clear();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const save = (over: Partial<Parameters<typeof saveSportLevelToProfile>[0]> = {}) =>
  saveSportLevelToProfile({ userId: "me", sport: "Basketball", level: REC, ...over });

describe("saveSportLevelToProfile", () => {
  it("writes the sport and its level to an empty profile, and only those two columns", async () => {
    await expect(save()).resolves.toEqual(REC);
    expect(writes()).toHaveLength(1);
    expect(writes()[0].patch).toEqual({ sport_levels: { Basketball: REC }, sport: "Basketball" });
    // Named by the member's own id, and by the row as it was read.
    expect(writes()[0].filters).toEqual({ id: "me", updated_at: "t0" });
    expect(row().sport).toBe("Basketball");
  });

  it("leaves every other stored sport exactly as it is stored", async () => {
    const tennis = { system: "NTRP", tier: "3.5", note: "kept as stored, unknown keys and all" };
    db.row = { sport: "Tennis", sport_levels: { Tennis: tennis, Old: "legacy" }, updated_at: "t0" };
    await save();
    expect(writes()[0].patch).toEqual({
      sport_levels: { Tennis: tennis, Old: "legacy", Basketball: REC },
    });
    // The primary sport is the member's choice: it is set only when there is none.
    expect("sport" in writes()[0].patch).toBe(false);
    expect(row().sport).toBe("Tennis");
  });

  it("keeps tiers already stored for the sport beside the ones picked, and returns what is stored", async () => {
    db.row = {
      sport: "Basketball",
      sport_levels: { Basketball: { system: "Level", tier: "AAU / Travel" } },
      updated_at: "t0",
    };
    const stored = await save();
    // In the scale's order, the highest as the primary tier.
    expect(stored).toEqual({
      system: "Level",
      tier: "AAU / Travel",
      tiers: ["Rec League", "AAU / Travel"],
    });
    expect(writes()[0].patch.sport_levels).toEqual({ Basketball: stored });
  });

  it("may take off what this same opening sent a moment ago, and nothing else", async () => {
    db.row = {
      sport: "Basketball",
      sport_levels: {
        Basketball: {
          system: "Level",
          tier: "AAU / Travel",
          tiers: ["Rec League", "AAU / Travel"],
        },
      },
      updated_at: "t0",
    };
    // This opening sent Rec League; the member now picks High School instead. AAU came from elsewhere and stays.
    const stored = await save({ level: HIGH, replaces: ["Rec League"] });
    expect(stored).toEqual({
      system: "Level",
      tier: "AAU / Travel",
      tiers: ["High School", "AAU / Travel"],
    });
  });

  it("a tier that was sent, stored, and never answered for is taken off like one that was", async () => {
    // The first save reached the profile and lost its answer on the way: the sheet was told it failed.
    db.row = { sport: "Basketball", sport_levels: { Basketball: HIGH }, updated_at: "t0" };
    const stored = await save({ level: REC, replaces: ["High School"] });
    expect(stored).toEqual(REC);
    expect(row().sport_levels).toEqual({ Basketball: REC });
  });

  it("a tier picked again is kept, though it is among those already sent", async () => {
    db.row = { sport: "Basketball", sport_levels: { Basketball: REC }, updated_at: "t0" };
    const stored = await save({ level: REC, replaces: ["Rec League", "High School"] });
    expect(stored).toEqual(REC);
  });

  it("a profile that could not be read is never written", async () => {
    db.readError = { message: "connection reset" };
    await expect(save()).rejects.toBeTruthy();
    expect(writes()).toHaveLength(0);
    expect(readOverrides("me")).toEqual({});
  });

  it("no profile row: fails, writes nothing", async () => {
    db.row = null;
    await expect(save()).rejects.toThrow();
    expect(writes()).toHaveLength(0);
  });

  it("another account's session: refused before anything is read or written", async () => {
    db.sessionUser = "someone-else";
    await expect(save()).rejects.toThrow();
    expect(db.reads).toBe(0);
    expect(writes()).toHaveLength(0);
    db.sessionUser = null;
    await expect(save()).rejects.toThrow();
    expect(db.reads).toBe(0);
  });

  it("stored levels that are not a map are treated as none, not spread into the new map", async () => {
    for (const odd of [null, "oops", ["a", "b"], 7]) {
      db.row = { sport: null, sport_levels: odd, updated_at: "t0" };
      db.writes = [];
      await save();
      expect(writes()[0].patch.sport_levels).toEqual({ Basketball: REC });
    }
  });

  it("a refused write is a failure, and this browser's copy is left alone", async () => {
    db.updateError = { message: "permission denied for table profiles" };
    await expect(save()).rejects.toBeTruthy();
    expect(readOverrides("me")).toEqual({});
  });

  it("the profile changed between the read and the write: nothing is written over it, and the save starts again", async () => {
    // Another device adds Soccer right after the first read.
    db.afterRead = (n) => {
      if (n !== 1) return;
      db.row = {
        ...db.row,
        sport: "Soccer",
        sport_levels: { Soccer: { system: "Level", tier: "Rec League" } },
        updated_at: "t-other",
      };
    };
    await expect(save()).resolves.toEqual(REC);
    expect(db.reads).toBe(2);
    expect(writes()).toHaveLength(2);
    expect(writes()[0].filters).toEqual({ id: "me", updated_at: "t0" });
    expect(writes()[1].filters).toEqual({ id: "me", updated_at: "t-other" });
    // The second try was built on the row as the other device left it.
    expect(writes()[1].patch).toEqual({
      sport_levels: { Soccer: { system: "Level", tier: "Rec League" }, Basketball: REC },
    });
    expect(row().sport).toBe("Soccer");
    // And this browser's copy is brought up to that row, not to what the sheet knew when it opened: a copy without
    // Soccer would hide it here, and the next whole-profile save from this browser would take it off the profile.
    expect(readOverrides("me").sports).toEqual([
      { name: "Soccer", level: { system: "Level", tier: "Rec League" } },
      { name: "Basketball", level: REC },
    ]);
  });

  it("this browser's copy gains a sport the stored profile holds and this browser did not list", async () => {
    db.row = {
      sport: "Tennis",
      sport_levels: { Tennis: { system: "NTRP", tier: "3.5" } },
      updated_at: "t0",
    };
    setProfileOverrides("me", { sports: [{ name: "Soccer", level: null }] });
    await save();
    expect(readOverrides("me").sports).toEqual([
      { name: "Soccer", level: null },
      { name: "Tennis", level: { system: "NTRP", tier: "3.5" } },
      { name: "Basketball", level: REC },
    ]);
  });

  it("a row with no main sport: the sport just saved leads this browser's copy, as it now leads the row", async () => {
    db.row = {
      sport: null,
      sport_levels: { Tennis: { system: "NTRP", tier: "3.5" } },
      updated_at: "t0",
    };
    await save();
    expect(row().sport).toBe("Basketball");
    expect(readOverrides("me").sports).toEqual([
      { name: "Basketball", level: REC },
      { name: "Tennis", level: { system: "NTRP", tier: "3.5" } },
    ]);
  });

  it("a row whose time stamp never matches still gets saved: the last try names the row alone", async () => {
    db.guardNeverMatches = true;
    await expect(save()).resolves.toEqual(REC);
    expect(writes().map((w) => "updated_at" in w.filters)).toEqual([true, true, false]);
    expect(db.reads).toBe(3);
    expect(row().sport_levels).toEqual({ Basketball: REC });
  });

  it("a row with no time stamp is written by id at once", async () => {
    db.row = { sport: null, sport_levels: {}, updated_at: null };
    await save();
    expect(writes()).toHaveLength(1);
    expect(writes()[0].filters).toEqual({ id: "me" });
  });

  it("a write that changes no row, even by id alone, is a failure", async () => {
    db.row = { sport: null, sport_levels: {}, updated_at: null };
    // Signed in as "me" for the first check, but the database sees another session.
    const real = db.sessionUser;
    db.afterRead = () => {
      db.sessionUser = "someone-else";
    };
    await expect(save()).rejects.toThrow("The level was not saved.");
    db.sessionUser = real;
    expect(readOverrides("me")).toEqual({});
  });

  it("then tells this browser: the sport and level join its copy, and setup's saved mark is cleared", async () => {
    setProfileOverrides("me", { name: "Sam", city: "Buford, GA" });
    window.localStorage.setItem(onboardingSaveKey("me"), "fingerprint");
    await save();
    expect(readOverrides("me")).toEqual({
      name: "Sam",
      city: "Buford, GA",
      sports: [{ name: "Basketball", level: REC }],
    });
    expect(window.localStorage.getItem(onboardingSaveKey("me"))).toBeNull();
  });

  it("this browser's copy keeps its own entries whole, in its order, then the row's sports with its main one first", async () => {
    // The row lists Tennis before Golf in its levels, and names Golf as the main sport.
    db.row = {
      sport: "Golf",
      sport_levels: { Tennis: NTRP_35, Golf: { system: "Handicap", tier: "Scratch" } },
      updated_at: "t0",
    };
    setProfileOverrides("me", {
      sports: [{ name: "Soccer", positions: ["Midfielder"], level: null }],
    });
    await save();
    // Its own entry first and untouched, then the row's main sport, then the row's others in the row's order.
    expect(readOverrides("me").sports).toEqual([
      { name: "Soccer", positions: ["Midfielder"], level: null },
      { name: "Golf", level: { system: "Handicap", tier: "Scratch" } },
      { name: "Tennis", level: NTRP_35 },
      { name: "Basketball", level: REC },
    ]);
  });

  it("a browser with no copy: the profile's main sport comes first, whatever the levels list first", async () => {
    // Tennis was made the main sport on another device while this sheet was open; Soccer was kept, and its level
    // is still listed first. The first sport of this browser's copy is what its next whole-profile save writes as
    // the main sport: Soccer there would undo the change.
    db.row = {
      sport: "Tennis",
      sport_levels: { Soccer: { system: "Level", tier: "Rec League" }, Tennis: NTRP_35 },
      updated_at: "t0",
    };
    await save();
    expect(row().sport).toBe("Tennis");
    expect(readOverrides("me").sports).toEqual([
      { name: "Tennis", level: NTRP_35 },
      { name: "Soccer", level: { system: "Level", tier: "Rec League" } },
      { name: "Basketball", level: REC },
    ]);
  });

  it("only what the row holds joins the copy, with the row's levels", async () => {
    // Whatever the sheet read when it opened (a sport since taken off, an older level) is not asked: the row as it
    // was just written is.
    db.row = { sport: "Tennis", sport_levels: { Tennis: NTRP_40 }, updated_at: "t0" };
    await save();
    expect(row().sport).toBe("Tennis");
    expect(readOverrides("me").sports).toEqual([
      { name: "Tennis", level: NTRP_40 },
      { name: "Basketball", level: REC },
    ]);
  });

  it("but what this browser saved itself stays as it is, though the profile no longer holds it", async () => {
    db.row = { sport: "Tennis", sport_levels: { Tennis: NTRP_40 }, updated_at: "t0" };
    setProfileOverrides("me", {
      sports: [
        { name: "Soccer", level: null },
        { name: "Tennis", level: NTRP_35 },
      ],
    });
    await save();
    expect(readOverrides("me").sports).toEqual([
      { name: "Soccer", level: null },
      { name: "Tennis", level: NTRP_35 },
      { name: "Basketball", level: REC },
    ]);
  });

  it("storage that is full or switched off does not fail the save: the row holds the level", async () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("The quota has been exceeded.", "QuotaExceededError");
    });
    vi.spyOn(Storage.prototype, "removeItem").mockImplementation(() => {
      throw new Error("storage is off");
    });
    await expect(save()).resolves.toEqual(REC);
    expect(row().sport_levels).toEqual({ Basketball: REC });
  });
});

describe("what the sheet knows", () => {
  it("sportsFromRow: the primary sport first, then the stored ones, each with its level or none", () => {
    expect(
      sportsFromRow({ sport: "Soccer", sport_levels: { Basketball: REC, Soccer: null } }),
    ).toEqual([
      { name: "Soccer", level: null },
      { name: "Basketball", level: REC },
    ]);
    expect(sportsFromRow({ sport: null, sport_levels: {} })).toEqual([]);
    expect(sportsFromRow({ sport: "  ", sport_levels: "broken" })).toEqual([]);
    expect(sportsFromRow({ sport: "Tennis", sport_levels: { Tennis: REC } })).toEqual([
      { name: "Tennis", level: REC },
    ]);
  });

  it("mergeKnownSports: this browser's order first, a stored level filling a sport it lists without one", () => {
    expect(
      mergeKnownSports(
        [{ name: "Soccer" }, { name: "Basketball", level: REC }, { name: "Soccer" }, { name: "" }],
        [
          { name: "Basketball", level: HIGH },
          { name: "Tennis", level: null },
          { name: "Soccer", level: HIGH },
        ],
      ),
    ).toEqual([
      { name: "Soccer", level: HIGH },
      { name: "Basketball", level: REC },
      { name: "Tennis", level: null },
    ]);
    expect(mergeKnownSports([{ name: "Soccer", level: null }], null)).toEqual([
      { name: "Soccer", level: null },
    ]);
    expect(mergeKnownSports([], [])).toEqual([]);
  });

  it("sameLevel compares the tiers, whatever their order or the primary", () => {
    expect(sameLevel(REC, { system: "", tier: "Rec League", tiers: ["Rec League"] })).toBe(true);
    expect(
      sameLevel(
        { system: "Level", tier: "High School", tiers: ["Rec League", "High School"] },
        { system: "Level", tier: "Rec League", tiers: ["High School", "Rec League"] },
      ),
    ).toBe(true);
    expect(sameLevel(REC, HIGH)).toBe(false);
    expect(sameLevel(REC, null)).toBe(false);
    expect(sameLevel(null, undefined)).toBe(true);
  });

  it("sportsForLocalCopy replaces the level of a sport already listed, without touching the others", () => {
    const current = [
      { name: "Basketball" as const, positions: ["Guard"], level: null },
      { name: "Soccer" as const, level: HIGH },
    ];
    const next = sportsForLocalCopy(current, [], "Basketball", REC);
    expect(next).toEqual([
      { name: "Basketball", positions: ["Guard"], level: REC },
      { name: "Soccer", level: HIGH },
    ]);
    // The list handed in is not changed.
    expect(current[0].level).toBeNull();
  });
});

describe("useStoredSportLevels", () => {
  it("answers ok with the stored sports once the profile has been read", async () => {
    db.row = { sport: "Soccer", sport_levels: { Basketball: REC }, updated_at: "t0" };
    const { result } = renderHook(() => useStoredSportLevels("me", true));
    await waitFor(() => expect(result.current.status).toBe("ok"));
    expect(result.current.sports).toEqual([
      { name: "Soccer", level: null },
      { name: "Basketball", level: REC },
    ]);
  });

  it("and with the stored area, for a sheet whose profile could not be read any other way", async () => {
    db.row = { sport: "Soccer", sport_levels: {}, updated_at: "t0", city: "Buford, GA" };
    const { result } = renderHook(() => useStoredSportLevels("me", true));
    await waitFor(() => expect(result.current.status).toBe("ok"));
    expect(result.current).toMatchObject({ status: "ok", city: "Buford, GA" });
    // The one read brings both: "Try again" in the sheet restores the sports and the area together.
    expect(db.reads).toBe(1);
    expect(db.selects[0].split(", ")).toContain("city");
  });

  it("a profile with no area answers ok with none", async () => {
    db.row = { sport: "Soccer", sport_levels: {}, updated_at: "t0", city: null };
    const { result } = renderHook(() => useStoredSportLevels("me", true));
    await waitFor(() => expect(result.current.status).toBe("ok"));
    expect(result.current).toMatchObject({ status: "ok", city: null });
  });

  it("a failed read answers nothing about the area", async () => {
    db.readError = { message: "connection reset" };
    const { result } = renderHook(() => useStoredSportLevels("me", true));
    await waitFor(() => expect(result.current.status).toBe("failed"));
    expect("city" in result.current).toBe(false);
  });

  it("a read that failed is 'failed', never an empty profile; Try again reads once more", async () => {
    db.readError = { message: "connection reset" };
    const { result } = renderHook(() => useStoredSportLevels("me", true));
    await waitFor(() => expect(result.current.status).toBe("failed"));
    expect(result.current.sports).toBeNull();
    db.readError = null;
    act(() => result.current.retry());
    await waitFor(() => expect(result.current.status).toBe("ok"));
    expect(result.current.sports).toEqual([]);
    expect(db.reads).toBe(2);
  });

  it("a missing row is a failure too", async () => {
    db.row = null;
    const { result } = renderHook(() => useStoredSportLevels("me", true));
    await waitFor(() => expect(result.current.status).toBe("failed"));
  });

  it("a read that never answers gives up after ten seconds", async () => {
    vi.useFakeTimers();
    db.readHangs = true;
    const { result } = renderHook(() => useStoredSportLevels("me", true));
    expect(result.current.status).toBe("loading");
    await act(async () => {
      vi.advanceTimersByTime(STORED_SPORTS_ANSWER_MS - 1);
    });
    expect(result.current.status).toBe("loading");
    await act(async () => {
      vi.advanceTimersByTime(1);
    });
    expect(result.current.status).toBe("failed");
  });

  it("reads nothing while switched off or signed out, and keeps its last answer when switched off", async () => {
    const off = renderHook(() => useStoredSportLevels("me", false));
    expect(off.result.current.status).toBe("idle");
    const out = renderHook(() => useStoredSportLevels(null, true));
    expect(out.result.current.status).toBe("idle");
    expect(db.reads).toBe(0);

    const { result, rerender } = renderHook(
      ({ on }: { on: boolean }) => useStoredSportLevels("me", on),
      { initialProps: { on: true } },
    );
    await waitFor(() => expect(result.current.status).toBe("ok"));
    rerender({ on: false });
    expect(result.current.status).toBe("ok");
    expect(db.reads).toBe(1);
  });
});
