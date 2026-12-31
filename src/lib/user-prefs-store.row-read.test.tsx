// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import type { User } from "@supabase/supabase-js";

/**
 * What the profile hook says about the stored profile, beside the profile itself.
 *
 * `profile.name` is never null: with no saved name it is a stand-in made from the sign-in details, in the end the
 * start of the email address (a saved name that is blank is passed on as it is). And until the row is read, the
 * profile is this browser's copy, which may be older than the row or hold nothing. So whatever states a fact about
 * the stored profile needs more answers: was the row really read (`rowRead`), what area does it hold (`rowCity`), and
 * what name was saved (`ownName`), if any.
 *
 * The real store and this browser's storage; the database is a stand-in.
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
    // The member's own session: an empty answer is believed only when it comes with one.
    auth: {
      getSession: async () => ({ data: { session: { user: { id: "u1" } } }, error: null }),
    },
  },
}));

import { forgetLoadedData } from "./per-user-state";
import { setProfileOverrides, useMyProfileState } from "./user-prefs-store";

const JANE = { id: "u1", email: "jane.doe83@example.com", user_metadata: {} } as unknown as User;
const state = () => renderHook(() => useMyProfileState(JANE)).result;
/** What this browser kept from an earlier visit. */
const keptHere = (copy: object) =>
  window.localStorage.setItem("openrun.profile.v2.u1", JSON.stringify(copy));
function heldRead() {
  let release = () => {};
  db.hold = new Promise<void>((resolve) => (release = resolve));
  return () => release();
}

beforeEach(() => {
  db.row = { display_name: "Jane D", city: "Buford, GA" };
  db.error = null;
  db.rowWithError = false;
  db.hold = null;
  db.reads = 0;
  window.localStorage.clear();
  forgetLoadedData();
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
    expect(result.current.rowCity).toBe("Buford, GA");
    expect(result.current.profile).toMatchObject({ name: "Jane D", city: "Buford, GA" });
  });

  it("before the answer: nothing is known, and the name shown is only a stand-in", async () => {
    const release = heldRead();
    const result = state();
    expect(result.current).toMatchObject({
      loaded: false,
      failed: false,
      rowRead: false,
      rowCity: null,
      ownName: null,
    });
    expect(result.current.profile?.name).toBe("jane.doe83");
    release();
    await waitFor(() => expect(result.current.ownName).toBe("Jane D"));
  });

  it("the read failed: it says so, the row was not read and no name is known", async () => {
    db.error = { message: "connection reset" };
    const result = state();
    await waitFor(() => expect(result.current.failed).toBe(true));
    expect(result.current.loaded).toBe(false);
    expect(result.current.rowRead).toBe(false);
    expect(result.current.ownName).toBeNull();
    expect(result.current.rowCity).toBeNull();
    // The stand-in and an empty area: neither says anything about the stored profile.
    expect(result.current.profile).toMatchObject({ name: "jane.doe83", city: "" });
    // And the hook does not read again by itself while it stays mounted.
    expect(db.reads).toBe(1);
  });

  it("a read that failed is not a row that was read, whatever came back with the failure", async () => {
    db.error = { message: "connection reset" };
    db.rowWithError = true;
    const result = state();
    await waitFor(() => expect(result.current.failed).toBe(true));
    expect(result.current.rowRead).toBe(false);
    // Nor is its name or its area taken for the stored one, here or in this browser's copy.
    expect(result.current.ownName).toBeNull();
    expect(result.current.rowCity).toBeNull();
    expect(result.current.profile?.city).toBe("");
    expect(window.localStorage.getItem("openrun.profile.v2.u1")).toBeNull();
  });

  it("after a failed read, reading again brings what the row holds", async () => {
    db.error = { message: "connection reset" };
    const result = state();
    await waitFor(() => expect(result.current.failed).toBe(true));
    db.error = null;
    act(() => result.current.retry());
    await waitFor(() => expect(result.current.rowRead).toBe(true));
    expect(result.current).toMatchObject({
      loaded: true,
      failed: false,
      ownName: "Jane D",
      rowCity: "Buford, GA",
    });
  });

  it("no row at all is not a row that was read", async () => {
    db.row = null;
    const result = state();
    await waitFor(() => expect(result.current.loaded).toBe(true));
    expect(result.current.failed).toBe(false);
    expect(result.current.rowRead).toBe(false);
    expect(result.current.ownName).toBeNull();
    expect(result.current.rowCity).toBeNull();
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

  it("a name this browser kept is the member's own, known before the row answers and after a failed read", async () => {
    keptHere({ name: "Jane Doe" });
    db.error = { message: "connection reset" };
    const result = state();
    expect(result.current.ownName).toBe("Jane Doe");
    await waitFor(() => expect(result.current.failed).toBe(true));
    expect(result.current.rowRead).toBe(false);
    expect(result.current.ownName).toBe("Jane Doe");
  });

  it("once the row is read its name is the one given: a name kept here may have been changed elsewhere", async () => {
    // Set up as "Jane Doe" in this browser; renamed "Jane D" on another device since. Other people see the row.
    keptHere({ name: "Jane Doe" });
    const release = heldRead();
    const result = state();
    expect(result.current.ownName).toBe("Jane Doe");
    release();
    await waitFor(() => expect(result.current.rowRead).toBe(true));
    expect(result.current.ownName).toBe("Jane D");
    // The read brought this browser's copy up to the row, so the profile shows the same name.
    expect(result.current.profile?.name).toBe("Jane D");
  });

  it("a name only this browser kept is not one the row holds: once the row is read, no name is given", async () => {
    // A row save that failed, on an earlier visit, left the name here alone.
    keptHere({ name: "Jane Doe" });
    db.row = { display_name: null, city: null };
    const result = state();
    await waitFor(() => expect(result.current.rowRead).toBe(true));
    expect(result.current.ownName).toBeNull();
    expect(result.current.profile?.name).toBe("jane.doe83");
  });

  it("a name saved while a read is out is the member's own: the older answer does not bring the old one back", async () => {
    const release = heldRead();
    const result = state();
    // Edit profile saved "Jane Doe", and the server accepted it, after this read was sent: the read answers "Jane D".
    act(() => setProfileOverrides("u1", { name: "Jane Doe" }));
    expect(result.current.ownName).toBe("Jane Doe");
    release();
    await waitFor(() => expect(result.current.rowRead).toBe(true));
    expect(result.current.ownName).toBe("Jane Doe");
    // The area was not saved, so the read still answers for it.
    expect(result.current.rowCity).toBe("Buford, GA");
  });

  it("an area left empty in this browser does not hide the row's: once read, the profile and the row agree", async () => {
    // Setup on this device saved no area; "Buford, GA" was added on another device since.
    keptHere({ city: "" });
    const release = heldRead();
    const result = state();
    expect(result.current.profile?.city).toBe("");
    // Not read yet: the empty area here says nothing about the stored one.
    expect(result.current.rowCity).toBeNull();
    release();
    await waitFor(() => expect(result.current.rowRead).toBe(true));
    expect(result.current.rowCity).toBe("Buford, GA");
    expect(result.current.profile?.city).toBe("Buford, GA");
  });

  it("an area saved while a read is out is the row's area: the older answer does not empty it", async () => {
    db.row = { display_name: "Jane D", city: null };
    const release = heldRead();
    const result = state();
    act(() => setProfileOverrides("u1", { city: "Atlanta, GA" }));
    release();
    await waitFor(() => expect(result.current.rowRead).toBe(true));
    expect(result.current.rowCity).toBe("Atlanta, GA");
  });

  it.each([null, "", "   "])(
    "a row with no area (%j): read, and its area is empty, not unknown",
    async (city) => {
      db.row = { display_name: "Jane D", city };
      const result = state();
      await waitFor(() => expect(result.current.rowRead).toBe(true));
      expect(result.current.rowCity).toBe("");
    },
  );

  it("signed out: nothing", () => {
    const { result } = renderHook(() => useMyProfileState(null));
    expect(result.current).toEqual({
      profile: null,
      saved: null,
      loaded: false,
      failed: false,
      retry: expect.any(Function),
      rowRead: false,
      rowCity: null,
      ownName: null,
    });
    expect(db.reads).toBe(0);
  });
});
