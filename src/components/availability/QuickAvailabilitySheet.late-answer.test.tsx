// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";

/**
 * "I'm available" when what the sheet was drawn from turns out not to be what the profile holds.
 *
 * Each read of the profile sets this browser's copy by the saved row, so a sheet opened before the read answered can
 * see a level or a sport go. And where the profile could not be read at all, the sheet's own look at the row says
 * more than the copy does. The rule stays whole through both: nothing is posted for a profile with no sport and
 * level, and the sport posted is one the profile holds.
 *
 * The profile, the posting check and the sheet's look are stand-ins here, as in QuickAvailabilitySheet.test.tsx.
 * QuickAvailabilitySheet.store.test.tsx runs the same cases on the real store.
 */
type Level = { system: string; tier: string; tiers?: string[] };
type Known = { name: string; level: Level | null };
type Stored =
  | { status: "idle" | "loading" | "failed"; sports: null }
  | { status: "ok"; sports: Known[]; city?: string | null };

const REC: Level = { system: "Level", tier: "Rec League" };
/** The same level as the chips build it: every scale lets a member pick more than one tier. */
const REC_PICKED: Level = { system: "Level", tier: "Rec League", tiers: ["Rec League"] };

const mocks = vi.hoisted(() => ({
  createAvailability: vi.fn(async (_payload: unknown) => "new-id"),
  gate: {
    loading: false,
    canPost: true,
    canStartQuickPost: true,
    reason: null as string | null,
    missing: { name: false, sportLevel: false },
  },
  profile: null as null | { sports: { name: string; level?: unknown }[]; city: string },
  /** The stored profile has answered. False: `profile` is this browser's copy alone. */
  profileLoaded: true,
  /** It answered with its row. Null: yes, whenever it has answered. False: the read failed. */
  profileRowRead: null as boolean | null,
  stored: { status: "idle", sports: null } as unknown,
  retry: vi.fn(),
  useStored: vi.fn(),
  save: vi.fn(),
}));
vi.mock("@/lib/availability", () => ({ createAvailability: mocks.createAvailability }));
vi.mock("@/lib/availability-gate", () => ({
  useAvailabilityGate: () => mocks.gate,
  availabilityGateMessage: () => "Finish your player profile first.",
}));
vi.mock("@/lib/user-prefs-store", () => ({
  useMyProfileState: () => {
    const rowRead = mocks.profileRowRead ?? mocks.profileLoaded;
    return {
      profile: mocks.profile,
      // As the real hook: loaded only after a read that worked, and failed after one that did not.
      loaded: mocks.profileLoaded && rowRead,
      failed: mocks.profileLoaded && !rowRead,
      rowRead,
      ownName: null,
    };
  },
}));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ user: { id: "me" } }) }));
vi.mock("@/hooks/use-posting-area", () => ({
  usePostingArea: () => ({
    hidden: false,
    required: true,
    becomesCity: () => false,
    keep: () => {},
  }),
}));
vi.mock("@/integrations/supabase/client", () => ({ supabase: {} }));
vi.mock("@/lib/profile-sport-level", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/profile-sport-level")>()),
  useStoredSportLevels: (userId: string | null, enabled: boolean) => {
    mocks.useStored(userId, enabled);
    return { ...(mocks.stored as Stored), retry: mocks.retry };
  },
  saveSportLevelToProfile: mocks.save,
}));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock("@/components/profile/SeenAsNotice", () => ({
  SeenAsNotice: () => null,
  SeenAsPointer: () => null,
}));

import { clearSportContext } from "@/lib/sport-hubs";
import { QuickAvailabilitySheet } from "./QuickAvailabilitySheet";

const LEVELED = {
  sports: [{ name: "Basketball", level: REC }],
  city: "Buford, GA",
};

beforeEach(() => {
  mocks.profile = LEVELED;
  mocks.profileLoaded = true;
  mocks.profileRowRead = null;
  mocks.stored = { status: "idle", sports: null };
  mocks.gate.loading = false;
  mocks.gate.canPost = true;
  mocks.gate.canStartQuickPost = true;
  mocks.gate.reason = null;
  mocks.gate.missing = { name: false, sportLevel: false };
  mocks.save.mockImplementation(async (input: { level: Level }) => input.level);
  clearSportContext();
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  mocks.save.mockReset();
});

const postButton = () =>
  screen.getByRole("button", { name: /Post availability|Posting…|Getting your area…/ });
const sheet = () => <QuickAvailabilitySheet open onOpenChange={() => {}} onPosted={() => {}} />;
const open = () => void render(sheet());
const post = () => fireEvent.click(screen.getByRole("button", { name: "Post availability" }));
const sportChips = () =>
  within(screen.getByRole("group", { name: "Sport" }))
    .getAllByRole("button")
    .map((b) => b.textContent);

describe("QuickAvailabilitySheet: the profile answers after the sheet opened, and is not what this browser held", () => {
  // Each read of the profile sets this browser's copy by the row. A sheet opened before the read answered was drawn
  // from the copy, and the row may say something else: a level or a sport was taken off on another device.
  const NO_LEVEL: Known[] = [{ name: "Basketball", level: null }];
  const TENNIS: Level = { system: "NTRP", tier: "3.5" };
  beforeEach(() => {
    mocks.profile = LEVELED;
    mocks.profileLoaded = false;
  });
  /** The read answers with these sports: they are this browser's copy from then on, and the posting check's. */
  const answers = (view: ReturnType<typeof render>, sports: Known[], stored: Stored) => {
    mocks.profile = { sports, city: "Buford, GA" };
    mocks.profileLoaded = true;
    mocks.stored = stored;
    if (!sports.some((s) => s.level)) {
      mocks.gate.canPost = false;
      mocks.gate.reason = "incomplete_profile";
      mocks.gate.missing = { name: false, sportLevel: true };
    }
    view.rerender(sheet());
  };

  it("the level is gone: the sheet looks at the row itself, and Post waits for that look", () => {
    const view = render(sheet());
    expect(sportChips()).toEqual(["Basketball"]);
    expect(mocks.useStored).toHaveBeenLastCalledWith("me", false);

    answers(view, NO_LEVEL, { status: "loading", sports: null });
    expect(mocks.useStored).toHaveBeenLastCalledWith("me", true);
    expect(screen.getByRole("status", { name: "Loading your sports" })).toBeTruthy();
    expect(screen.queryByRole("group", { name: "Sport" })).toBeNull();
    expect(postButton()).toHaveProperty("disabled", true);
    fireEvent.click(postButton());
    expect(mocks.createAvailability).not.toHaveBeenCalled();
  });

  it("the row has no level either: the sheet asks after all, and posts nothing without one", async () => {
    const view = render(sheet());
    answers(view, NO_LEVEL, { status: "ok", sports: NO_LEVEL, city: "Buford, GA" });
    expect(screen.getByRole("group", { name: "What's your basketball level?" })).toBeTruthy();
    // Asking for a sport offers every sport, the member's own first.
    expect(sportChips().slice(0, 2)).toEqual(["Basketball", "Baseball"]);
    fireEvent.click(screen.getByRole("button", { name: "Tomorrow" }));
    post();
    expect(screen.getByRole("alert").textContent).toBe("Add your basketball level to post.");
    expect(mocks.createAvailability).not.toHaveBeenCalled();

    // With a level picked, it is saved to the profile and the post carries it.
    fireEvent.click(screen.getByRole("button", { name: "Basketball Rec League" }));
    post();
    await waitFor(() => expect(mocks.createAvailability).toHaveBeenCalled());
    expect(mocks.save).toHaveBeenCalledWith(
      expect.objectContaining({ userId: "me", sport: "Basketball", level: REC_PICKED }),
    );
    expect(mocks.createAvailability.mock.calls[0][0]).toMatchObject({
      sports: ["Basketball"],
      skill_level: "Rec League",
    });
  });

  it("the look could not read the row: the sheet says so, offers Try again, and posts nothing", () => {
    const view = render(sheet());
    answers(view, NO_LEVEL, { status: "failed", sports: null });
    expect(screen.getByRole("alert").textContent).toContain("Couldn't load your sports.");
    expect(postButton()).toHaveProperty("disabled", true);
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(mocks.retry).toHaveBeenCalledTimes(1);
    expect(mocks.createAvailability).not.toHaveBeenCalled();
  });

  it("the look finds a level after all: no question, and the post carries that level", async () => {
    const view = render(sheet());
    answers(view, NO_LEVEL, { status: "ok", sports: LEVELED.sports, city: "Buford, GA" });
    expect(screen.queryByRole("group", { name: /What's your/ })).toBeNull();
    expect(sportChips()).toEqual(["Basketball"]);
    fireEvent.click(screen.getByRole("button", { name: "Tomorrow" }));
    post();
    await waitFor(() => expect(mocks.createAvailability).toHaveBeenCalled());
    expect(mocks.createAvailability.mock.calls[0][0]).toMatchObject({ skill_level: "Rec League" });
  });

  it("once the sheet asks it goes on asking, also when a level turns up afterwards", () => {
    const view = render(sheet());
    answers(view, NO_LEVEL, { status: "ok", sports: NO_LEVEL, city: "Buford, GA" });
    mocks.profile = LEVELED;
    view.rerender(sheet());
    expect(screen.getByRole("group", { name: "What's your basketball level?" })).toBeTruthy();
    // It is shown as picked, and is the member's to change.
    expect(
      screen.getByRole("button", { name: "Basketball Rec League", pressed: true }),
    ).toBeTruthy();
  });

  it("the sport is gone and another has a level: the chips follow, and the post is for a sport the profile holds", async () => {
    const view = render(sheet());
    expect(sportChips()).toEqual(["Basketball"]);
    answers(view, [{ name: "Tennis", level: TENNIS }], { status: "idle", sports: null });
    expect(sportChips()).toEqual(["Tennis"]);
    expect(screen.getByRole("button", { name: "Tennis", pressed: true })).toBeTruthy();
    expect(screen.queryByRole("group", { name: /What's your/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Tomorrow" }));
    post();
    await waitFor(() => expect(mocks.createAvailability).toHaveBeenCalled());
    expect(mocks.createAvailability.mock.calls[0][0]).toMatchObject({
      sports: ["Tennis"],
      skill_level: "3.5",
    });
  });

  it("a sport the member picked that the profile no longer holds is not posted: the first one left is", () => {
    mocks.profile = {
      sports: [...LEVELED.sports, { name: "Soccer", level: null }],
      city: "Buford, GA",
    };
    const view = render(sheet());
    fireEvent.click(screen.getByRole("button", { name: "Soccer" }));
    expect(screen.getByRole("button", { name: "Soccer", pressed: true })).toBeTruthy();
    answers(view, LEVELED.sports, { status: "idle", sports: null });
    expect(sportChips()).toEqual(["Basketball"]);
    expect(screen.getByRole("button", { name: "Basketball", pressed: true })).toBeTruthy();
  });

  it("a sport added on another device goes last: the chips already there keep their place and the pick stays", () => {
    mocks.profile = {
      sports: [...LEVELED.sports, { name: "Soccer", level: null }],
      city: "Buford, GA",
    };
    const view = render(sheet());
    fireEvent.click(screen.getByRole("button", { name: "Soccer" }));
    answers(
      view,
      [{ name: "Tennis", level: TENNIS }, ...LEVELED.sports, { name: "Soccer", level: null }],
      { status: "idle", sports: null },
    );
    expect(sportChips()).toEqual(["Basketball", "Soccer", "Tennis"]);
    expect(screen.getByRole("button", { name: "Soccer", pressed: true })).toBeTruthy();
  });

  it("the same sports in another order move nothing", () => {
    mocks.profile = {
      sports: [...LEVELED.sports, { name: "Soccer", level: null }],
      city: "Buford, GA",
    };
    const view = render(sheet());
    answers(view, [{ name: "Soccer", level: null }, ...LEVELED.sports], {
      status: "idle",
      sports: null,
    });
    expect(sportChips()).toEqual(["Basketball", "Soccer"]);
    expect(screen.getByRole("button", { name: "Basketball", pressed: true })).toBeTruthy();
  });
});

describe("QuickAvailabilitySheet: a profile that could not be read, and a look at the row that worked", () => {
  // After a read that failed, the copy is only what this browser last knew. The sheet's own look at the row says
  // more: a level or a sport the row no longer holds does not count.
  beforeEach(() => {
    mocks.profile = { sports: LEVELED.sports, city: "" };
    mocks.profileLoaded = true;
    mocks.profileRowRead = false;
  });

  it("a level this browser last knew that the row no longer holds: the sheet asks", () => {
    mocks.stored = {
      status: "ok",
      sports: [{ name: "Basketball", level: null }],
      city: "Buford, GA",
    };
    open();
    expect(screen.getByRole("group", { name: "What's your basketball level?" })).toBeTruthy();
    expect(
      screen.getByRole("button", { name: "Basketball Rec League", pressed: false }),
    ).toBeTruthy();
    post();
    expect(mocks.createAvailability).not.toHaveBeenCalled();
  });

  it("a sport this browser last knew that the row no longer holds is not offered", () => {
    mocks.stored = {
      status: "ok",
      sports: [{ name: "Tennis", level: { system: "NTRP", tier: "3.5" } }],
      city: "Buford, GA",
    };
    open();
    expect(sportChips()).toEqual(["Tennis"]);
  });

  it("while that look is out, the sports this browser last knew are the ones offered", () => {
    mocks.stored = { status: "loading", sports: null };
    open();
    expect(sportChips()).toEqual(["Basketball"]);
    expect(screen.queryByRole("group", { name: /What's your/ })).toBeNull();
  });
});
