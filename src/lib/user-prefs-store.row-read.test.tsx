// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, renderHook, waitFor } from "@testing-library/react";
import type { User } from "@supabase/supabase-js";

/**
 * What the profile hook says about the stored profile, beside the profile itself.
 *
 * `loaded` turns true after a read that failed, too, and `profile.name` is never empty: without a saved name it is a
 * stand-in made from the sign-in details, in the end the start of the email address. So whatever states a fact about
 * the stored profile needs two more answers: was the row really read (`rowRead`), and what name was saved
 * (`ownName`), if any.
 */
const db = vi.hoisted(() => ({
  row: null as null | Record<string, unknown>,
  error: null as null | { message: string },
  /** The failed read hands the row back all the same. The real client does not; the hook must not rely on that. */
  rowWithError: false,
  /** Held until released: the read has not answered yet. */
  hold: null as null | Promise<void>,
  reads: 0,
}));

vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ user: null }) }));
vi.mock("@/lib/player-stats", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/player-stats")>()),
  usePlayerActivityStats: () => ({ data: undefined }),
}));
vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    from: (table: string) => {
      if (table !== "profiles") throw new Error(`unexpected table ${table}`);
      return {
        select: () => ({
          eq: () => ({
            maybeSingle: async () => {
              db.reads += 1;
              await db.hold;
              if (db.error) return { data: db.rowWithError ? db.row : null, error: db.error };
              return { data: db.row, error: null };
            },
          }),
        }),
      };
    },
    rpc: async () => ({ data: null, error: null }),
  },
}));

import { setProfileOverrides, useMyProfileState } from "./user-prefs-store";

const JANE = { id: "u1", email: "jane.doe83@example.com", user_metadata: {} } as unknown as User;
const state = () => renderHook(() => useMyProfileState(JANE)).result;

beforeEach(() => {
  db.row = { display_name: "Jane D", city: "Buford, GA" };
  db.error = null;
  db.rowWithError = false;
  db.hold = null;
  db.reads = 0;
  window.localStorage.clear();
});
afterEach(() => {
  cleanup();
});

describe("useMyProfileState: what is known about the stored profile", () => {
  it("the row was read: its name and area are the member's", async () => {
    const result = state();
    await waitFor(() => expect(result.current.loaded).toBe(true));
    expect(result.current.rowRead).toBe(true);
    expect(result.current.ownName).toBe("Jane D");
    expect(result.current.profile).toMatchObject({ name: "Jane D", city: "Buford, GA" });
  });

  it("before the answer: nothing is known, and the name shown is only a stand-in", async () => {
    let release = () => {};
    db.hold = new Promise<void>((resolve) => (release = resolve));
    const result = state();
    expect(result.current).toMatchObject({ loaded: false, rowRead: false, ownName: null });
    expect(result.current.profile?.name).toBe("jane.doe83");
    release();
    await waitFor(() => expect(result.current.ownName).toBe("Jane D"));
  });

  it("the read failed: it has answered, but the row was not read and no name is known", async () => {
    db.error = { message: "connection reset" };
    const result = state();
    await waitFor(() => expect(result.current.loaded).toBe(true));
    expect(result.current.rowRead).toBe(false);
    expect(result.current.ownName).toBeNull();
    // The stand-in and an empty area: neither says anything about the stored profile.
    expect(result.current.profile).toMatchObject({ name: "jane.doe83", city: "" });
    // And the hook does not read again while it stays mounted.
    expect(db.reads).toBe(1);
  });

  it("a read that failed is not a row that was read, whatever came back with the failure", async () => {
    db.error = { message: "connection reset" };
    db.rowWithError = true;
    const result = state();
    await waitFor(() => expect(result.current.loaded).toBe(true));
    expect(result.current.rowRead).toBe(false);
  });

  it("no row at all is not a row that was read", async () => {
    db.row = null;
    const result = state();
    await waitFor(() => expect(result.current.loaded).toBe(true));
    expect(result.current.rowRead).toBe(false);
    expect(result.current.ownName).toBeNull();
  });

  it("a row with no name saved: read, and still no name of the member's own", async () => {
    db.row = { display_name: null, city: "Buford, GA" };
    const result = state();
    await waitFor(() => expect(result.current.loaded).toBe(true));
    expect(result.current.rowRead).toBe(true);
    expect(result.current.ownName).toBeNull();
    expect(result.current.profile?.name).toBe("jane.doe83");
  });

  it("a blank saved name is no name", async () => {
    db.row = { display_name: "   ", city: null };
    const result = state();
    await waitFor(() => expect(result.current.loaded).toBe(true));
    expect(result.current.ownName).toBeNull();
  });

  it("a name saved in this browser is the member's own, known before the row answers and after a failed read", async () => {
    setProfileOverrides("u1", { name: "Jane Doe" });
    db.error = { message: "connection reset" };
    const result = state();
    expect(result.current.ownName).toBe("Jane Doe");
    await waitFor(() => expect(result.current.loaded).toBe(true));
    expect(result.current.rowRead).toBe(false);
    expect(result.current.ownName).toBe("Jane Doe");
  });

  it("signed out: nothing", () => {
    const { result } = renderHook(() => useMyProfileState(null));
    expect(result.current).toEqual({ profile: null, loaded: false, rowRead: false, ownName: null });
    expect(db.reads).toBe(0);
  });
});
