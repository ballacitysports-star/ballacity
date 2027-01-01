// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import type { User } from "@supabase/supabase-js";

/**
 * The sheet's save of one sport and level, together with the real profile store.
 *
 * The save tells the store that the sports were saved, and only the sports. A read of the profile that was already
 * out when the save was accepted is then older than the save for the sports alone: it must not bring the old sports
 * back, and it still answers for every other field (a name changed on another device, say).
 *
 * The database is a stand-in.
 */
const db = vi.hoisted(() => ({
  row: {} as Record<string, unknown>,
  /** Held until released: the profile's own read has not answered yet. The save's reads are not held. */
  profileHold: null as null | Promise<void>,
}));

vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ user: null, loading: false }) }));
vi.mock("@/lib/player-stats", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/player-stats")>()),
  usePlayerActivityStats: () => ({ data: undefined }),
}));
vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    from: () => ({
      select: (columns: string) => ({
        eq: () => ({
          maybeSingle: async () => {
            // The row as it is when the request is served; the profile's own answer then waits on its way back.
            const data = { ...db.row };
            if (columns.startsWith("display_name") && db.profileHold) await db.profileHold;
            return { data, error: null };
          },
        }),
      }),
      update: (patch: Record<string, unknown>) => {
        const chain = {
          eq: () => chain,
          select: async () => {
            db.row = { ...db.row, ...patch };
            return { data: [{ id: "me" }], error: null };
          },
        };
        return chain;
      },
    }),
    rpc: async () => ({ data: null, error: null }),
    auth: { getSession: async () => ({ data: { session: { user: { id: "me" } } }, error: null }) },
  },
}));

import { forgetLoadedData } from "@/lib/per-user-state";
import { saveSportLevelToProfile } from "./profile-sport-level";
import { useMyProfileState } from "./user-prefs-store";

const REC = { system: "Level", tier: "Rec League" };
const ME = { id: "me", email: "sam@example.test", user_metadata: {} } as unknown as User;

beforeEach(() => {
  db.profileHold = null;
  window.localStorage.clear();
  forgetLoadedData();
});
afterEach(cleanup);

describe("saveSportLevelToProfile and a read of the profile that was already out", () => {
  it("the older answer does not take the saved level away, and still brings every other field", async () => {
    // This browser last knew the member as "Old" with no sport. They were renamed "New" on another device since.
    window.localStorage.setItem(
      "openrun.profile.v2.me",
      JSON.stringify({ name: "Old", sports: [] }),
    );
    db.row = { display_name: "New", city: "Buford, GA", sport: null, sport_levels: {} };
    let release = () => {};
    db.profileHold = new Promise<void>((resolve) => (release = resolve));
    const { result } = renderHook(() => useMyProfileState(ME));
    expect(result.current.ownName).toBe("Old");

    // The read is out, served before the save: its answer holds no sport. The save is accepted meanwhile.
    await act(async () => {
      await saveSportLevelToProfile({ userId: "me", sport: "Basketball", level: REC });
    });
    expect(result.current.profile?.sports).toEqual([{ name: "Basketball", level: REC }]);

    release();
    await waitFor(() => expect(result.current.rowRead).toBe(true));
    // The level just saved is still there: for the sports, that answer was older than the save.
    expect(result.current.profile?.sports).toEqual([{ name: "Basketball", level: REC }]);
    // Nothing else was saved, so the answer stands for the rest: the name and the area are the row's.
    expect(result.current.ownName).toBe("New");
    expect(result.current.profile).toMatchObject({ name: "New", city: "Buford, GA" });
  });
});
