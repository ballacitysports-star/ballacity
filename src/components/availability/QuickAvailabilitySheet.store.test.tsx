// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

/**
 * The sheet on the real profile store, the real posting check, its own real look at the row and the real save of a
 * level. Only the database is a stand-in.
 *
 * Each read of the profile sets this browser's copy by the saved row. A sheet opened before that read answers is
 * drawn from the copy, which can be older than the row: a level or a sport may have been taken off on another
 * device. The rule does not bend for that: nothing is posted for a profile with no sport and level.
 */
const db = vi.hoisted(() => ({
  /** The saved profile row. */
  row: {} as Record<string, unknown>,
  /** Held until released: the profile's own read has not answered yet. */
  profileHold: null as null | Promise<void>,
  /** The profile's own read fails. The sheet's look at the row is another request, and works. */
  profileError: null as null | { message: string },
  /** What was written to the row, and what was posted. */
  writes: [] as Record<string, unknown>[],
  posts: [] as Record<string, unknown>[],
}));
const user = { id: "me", email: "sam@example.test", user_metadata: {} };

vi.mock("@/hooks/use-auth", () => ({
  useAuth: () => ({ user, loading: false }),
  getCurrentUser: async () => user,
}));
vi.mock("@/lib/account-profiles", () => ({
  useMyProfiles: () => ({ active: { kind: "player" }, loading: false }),
}));
vi.mock("@/lib/player-stats", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/player-stats")>()),
  usePlayerActivityStats: () => ({ data: undefined }),
}));
// What the notice says and saves is tested in SeenAsNotice.test.tsx.
vi.mock("@/components/profile/SeenAsNotice", () => ({
  SeenAsNotice: () => null,
  SeenAsPointer: () => null,
}));
vi.mock("@/lib/availability", () => ({
  listMyAvailabilities: async () => [],
  createAvailability: async (payload: Record<string, unknown>) => {
    db.posts.push(payload);
    return "new-id";
  },
}));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    from: () => ({
      select: (columns: string) => ({
        eq: () => ({
          maybeSingle: async () => {
            // The profile store reads the whole profile; the sheet's look and the save read four columns.
            if (columns.startsWith("display_name")) {
              if (db.profileHold) await db.profileHold;
              if (db.profileError) return { data: null, error: db.profileError };
            }
            return { data: { ...db.row }, error: null };
          },
        }),
      }),
      update: (patch: Record<string, unknown>) => {
        const chain = {
          eq: () => chain,
          select: async () => {
            db.writes.push(patch);
            db.row = { ...db.row, ...patch };
            return { data: [{ id: "me" }], error: null };
          },
        };
        return chain;
      },
    }),
    rpc: async () => ({ data: null, error: null }),
    auth: { getSession: async () => ({ data: { session: { user } }, error: null }) },
  },
}));

import { forgetLoadedData } from "@/lib/per-user-state";
import { QuickAvailabilitySheet } from "./QuickAvailabilitySheet";

const REC = { system: "Level", tier: "Rec League" };
const COPY_KEY = "openrun.profile.v2.me";
const ROW = { display_name: "Sam", city: "Buford, GA", updated_at: "t0" };

/** What this browser last knew of the profile. */
const keptHere = (copy: Record<string, unknown>) =>
  window.localStorage.setItem(COPY_KEY, JSON.stringify({ name: "Sam", ...copy }));

/** Opens the sheet while the profile's read is still out. Returns what lets that read answer. */
function openBeforeTheAnswer() {
  let release = () => {};
  db.profileHold = new Promise<void>((resolve) => (release = resolve));
  render(
    <QueryClientProvider client={new QueryClient()}>
      <QuickAvailabilitySheet open onOpenChange={() => {}} onPosted={() => {}} />
    </QueryClientProvider>,
  );
  return release;
}

const sportChips = () =>
  within(screen.getByRole("group", { name: "Sport" }))
    .getAllByRole("button")
    .map((b) => b.textContent);
const post = () => fireEvent.click(screen.getByRole("button", { name: "Post availability" }));
const area = () => screen.getByPlaceholderText("City, e.g. Buford") as HTMLInputElement;

beforeEach(() => {
  db.profileHold = null;
  db.profileError = null;
  db.writes = [];
  db.posts = [];
  window.localStorage.clear();
  forgetLoadedData();
});
afterEach(cleanup);

describe("QuickAvailabilitySheet on the real profile store", () => {
  it("the level was taken off on another device: the sheet asks for one, and posts nothing without it", async () => {
    keptHere({ city: "Buford, GA", sports: [{ name: "Basketball", level: REC }] });
    db.row = { ...ROW, sport: "Basketball", sport_levels: {} };
    const release = openBeforeTheAnswer();
    // Drawn from this browser's copy: one sport with a level, so nothing is asked.
    expect(sportChips()).toEqual(["Basketball"]);
    expect(screen.queryByRole("group", { name: /What's your/ })).toBeNull();

    release();
    await screen.findByRole("group", { name: "What's your basketball level?" });
    fireEvent.click(screen.getByRole("button", { name: "Tomorrow" }));
    post();
    expect((await screen.findByRole("alert")).textContent).toBe(
      "Add your basketball level to post.",
    );
    expect(db.posts).toEqual([]);
    expect(db.writes).toEqual([]);

    // With a level picked, it is saved to the profile and the post carries it.
    fireEvent.click(screen.getByRole("button", { name: "Basketball Rec League" }));
    post();
    await waitFor(() => expect(db.posts).toHaveLength(1));
    expect(db.writes).toHaveLength(1);
    expect(db.writes[0].sport_levels).toMatchObject({ Basketball: { tier: "Rec League" } });
    expect(db.posts[0]).toMatchObject({ sports: ["Basketball"], skill_level: "Rec League" });
  });

  it("the sport was swapped on another device: the chips follow, and the post is for a sport the profile holds", async () => {
    keptHere({ city: "Buford, GA", sports: [{ name: "Basketball", level: REC }] });
    db.row = {
      ...ROW,
      sport: "Tennis",
      sport_levels: { Tennis: { system: "NTRP", tier: "3.5" } },
    };
    const release = openBeforeTheAnswer();
    expect(sportChips()).toEqual(["Basketball"]);

    release();
    await waitFor(() => expect(sportChips()).toEqual(["Tennis"]));
    expect(screen.queryByRole("group", { name: /What's your/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Tomorrow" }));
    post();
    await waitFor(() => expect(db.posts).toHaveLength(1));
    expect(db.posts[0]).toMatchObject({ sports: ["Tennis"], skill_level: "3.5" });
    expect(db.writes).toEqual([]);
  });

  it("the row is what this browser held: nothing moves, nothing is asked, nothing is saved", async () => {
    keptHere({ city: "Buford, GA", sports: [{ name: "Basketball", level: REC }] });
    db.row = { ...ROW, sport: "Basketball", sport_levels: { Basketball: REC } };
    const release = openBeforeTheAnswer();
    release();
    fireEvent.click(screen.getByRole("button", { name: "Tomorrow" }));
    post();
    await waitFor(() => expect(db.posts).toHaveLength(1));
    expect(sportChips()).toEqual(["Basketball"]);
    expect(screen.queryByRole("group", { name: /What's your/ })).toBeNull();
    expect(db.posts[0]).toMatchObject({
      sports: ["Basketball"],
      skill_level: "Rec League",
      city: "Buford, GA",
    });
    expect(db.writes).toEqual([]);
  });

  it("the profile cannot be read and the sheet's own look works: the area shown is the row's, not an older one kept here", async () => {
    // No level here, so the sheet looks at the row itself. The area was changed on another device since.
    keptHere({ city: "Duluth, GA", sports: [] });
    db.row = { ...ROW, sport: "Basketball", sport_levels: { Basketball: REC } };
    db.profileError = { message: "connection reset" };
    render(
      <QueryClientProvider client={new QueryClient()}>
        <QuickAvailabilitySheet open onOpenChange={() => {}} onPosted={() => {}} />
      </QueryClientProvider>,
    );
    await waitFor(() => expect(area().value).toBe("Buford, GA"));
    expect(sportChips()).toEqual(["Basketball"]);
  });
});
