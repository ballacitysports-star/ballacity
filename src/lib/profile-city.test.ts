// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The first area a member posts with becomes the city on their profile. It only ever fills a gap: a city already there
 * stays, and what does not read as a city is not kept.
 */
const db = vi.hoisted(() => ({
  sessionUser: "me" as string | null,
  /** Whether the profile still has no city when the write arrives. */
  empty: true,
  error: null as null | { message: string },
  breaks: false,
  writes: [] as { patch: unknown; id: unknown; or: string }[],
  overrides: vi.fn(),
}));
vi.mock("@/lib/user-prefs-store", () => ({ setProfileOverrides: db.overrides }));
vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    auth: {
      getSession: async () => ({
        data: { session: db.sessionUser ? { user: { id: db.sessionUser } } : null },
      }),
    },
    from: (table: string) => ({
      update: (patch: unknown) => ({
        eq: (column: string, id: unknown) => ({
          or: (filter: string) => ({
            select: async () => {
              if (db.breaks) throw new Error("network down");
              db.writes.push({ patch: { table, column, ...(patch as object) }, id, or: filter });
              if (db.error) return { data: null, error: db.error };
              return { data: db.empty ? [{ id }] : [], error: null };
            },
          }),
        }),
      }),
    }),
  },
}));

import { readsAsCity, saveCityIfNone } from "./profile-city";

beforeEach(() => {
  db.sessionUser = "me";
  db.empty = true;
  db.error = null;
  db.breaks = false;
  db.writes = [];
  db.overrides.mockClear();
});

describe("readsAsCity", () => {
  it("a city or a neighborhood", () => {
    for (const area of ["Brooklyn", " Brooklyn, New York ", "Bed-Stuy", "St. George", "São Paulo"])
      expect(readsAsCity(area)).toBe(true);
  });

  it("not an address, a court with a number, one letter, or more than a profile holds", () => {
    for (const area of ["", " ", "B", "350 5th Ave", "PS 118 gym", "x".repeat(81)])
      expect(readsAsCity(area)).toBe(false);
  });
});

describe("saveCityIfNone", () => {
  it("writes the city alone, only where the profile has none, and this browser knows it at once", async () => {
    await saveCityIfNone("me", " Brooklyn ");
    expect(db.writes).toEqual([
      {
        patch: { table: "profiles", column: "id", city: "Brooklyn" },
        id: "me",
        or: 'city.is.null,city.eq.""',
      },
    ]);
    expect(db.overrides).toHaveBeenCalledWith("me", { city: "Brooklyn" });
  });

  it("a city added somewhere else in the meantime stays, here too", async () => {
    db.empty = false;
    await saveCityIfNone("me", "Brooklyn");
    expect(db.overrides).not.toHaveBeenCalled();
  });

  it("writes nothing for an account that is no longer the one signed in", async () => {
    db.sessionUser = "someone-else";
    await saveCityIfNone("me", "Brooklyn");
    db.sessionUser = null;
    await saveCityIfNone("me", "Brooklyn");
    expect(db.writes).toEqual([]);
  });

  it("a save that fails is not the post's problem", async () => {
    db.error = { message: "permission denied" };
    await expect(saveCityIfNone("me", "Brooklyn")).resolves.toBeUndefined();
    db.breaks = true;
    await expect(saveCityIfNone("me", "Brooklyn")).resolves.toBeUndefined();
    expect(db.overrides).not.toHaveBeenCalled();
  });
});
