// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";

/**
 * "I'm available" posts exactly what was picked, prefilled from the profile, and respects the posting gate.
 *
 * A member whose profile has no sport with a level is asked for one in the sheet, and it is saved to the profile
 * when they post. The rule is unchanged: nothing is posted without a level on the profile, and a member who already
 * has one is asked nothing new.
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
  profile: null as null | {
    name?: string;
    sports: { name: string; level?: unknown }[];
    city: string;
    searchRadiusMi?: number;
  },
  /** The stored profile has answered. False: `profile` is this browser's copy alone. */
  profileLoaded: true,
  /**
   * It answered with its row, and `profile` is that row from then on. Null: yes, whenever it has answered. False:
   * the read failed, and `profile` is still what this browser last knew.
   */
  profileRowRead: null as boolean | null,
  /** The member's name as saved. `profile.name` alone may be a guess from the sign-in details. */
  ownName: null as string | null,
  /** How many times something began reading the profile: once per mount of whoever calls the hook. */
  profileReads: 0,
  user: { id: "me" } as { id: string } | null,
  stored: { status: "idle", sports: null } as unknown,
  retry: vi.fn(),
  useStored: vi.fn(),
  save: vi.fn(),
  toastError: vi.fn(),
  /**
   * What use-posting-area.ts answers: is the location hidden, does a post wait for an area, does an area become the
   * city on the profile.
   */
  area: { hidden: false, required: true, becomesCity: false },
  /** The profile's city as the sheet tells it to that hook: null while it is not known. */
  profileCity: undefined as string | null | undefined,
  keepArea: vi.fn(),
}));
vi.mock("@/lib/availability", () => ({ createAvailability: mocks.createAvailability }));
vi.mock("@/lib/availability-gate", () => ({
  useAvailabilityGate: () => mocks.gate,
  availabilityGateMessage: () => "Finish your player profile first.",
}));
vi.mock("@/lib/user-prefs-store", async () => {
  const { useEffect } = await import("react");
  return {
    useMyProfileState: () => {
      // The real hook starts over (nothing loaded, the row read again) wherever it is mounted anew.
      useEffect(() => {
        mocks.profileReads += 1;
      }, []);
      const rowRead = mocks.profileRowRead ?? mocks.profileLoaded;
      return {
        profile: mocks.profile,
        // As the real hook: loaded only after a read that worked, and failed after one that did not.
        loaded: mocks.profileLoaded && rowRead,
        failed: mocks.profileLoaded && !rowRead,
        rowRead,
        ownName: mocks.ownName,
      };
    },
  };
});
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ user: mocks.user }) }));
// Whose area is kept, and when, is tested in use-posting-area.test.tsx.
vi.mock("@/hooks/use-posting-area", () => ({
  usePostingArea: (profileCity: string | null) => {
    mocks.profileCity = profileCity;
    return {
      hidden: mocks.area.hidden,
      required: mocks.area.required,
      becomesCity: () => mocks.area.becomesCity,
      keep: mocks.keepArea,
    };
  },
}));
vi.mock("@/integrations/supabase/client", () => ({ supabase: {} }));
// The reading and the saving are tested in profile-sport-level.test.ts. Here they are stand-ins; what the sheet
// knows and how it compares levels is the real code.
vi.mock("@/lib/profile-sport-level", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/profile-sport-level")>()),
  useStoredSportLevels: (userId: string | null, enabled: boolean) => {
    mocks.useStored(userId, enabled);
    return { ...(mocks.stored as Stored), retry: mocks.retry };
  },
  saveSportLevelToProfile: mocks.save,
}));
vi.mock("sonner", () => ({ toast: { error: mocks.toastError, success: vi.fn() } }));
vi.mock("@tanstack/react-router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tanstack/react-router")>()),
  Link: ({ to, children }: { to: string; children: React.ReactNode }) => (
    <a href={to}>{children}</a>
  ),
}));
// What the notice says and saves is tested in SeenAsNotice.test.tsx. Here: where it sits and what it is given.
vi.mock("@/components/profile/SeenAsNotice", () => ({
  SeenAsNotice: ({
    context,
    name,
    attention,
  }: {
    context: string;
    name?: string | null;
    attention?: number;
  }) => (
    <div
      data-testid="seen-as"
      data-context={context}
      data-name={name === undefined ? "(left out)" : String(name)}
      data-attention={String(attention ?? 0)}
    />
  ),
  // The real one shows itself only to a hidden member who has not answered; here it is always there.
  SeenAsPointer: ({ onChoose, className }: { onChoose: () => void; className?: string }) => (
    <button type="button" data-testid="seen-as-pointer" className={className} onClick={onChoose}>
      how others see this post
    </button>
  ),
}));

import { clearSportContext, rememberSportContext } from "@/lib/sport-hubs";
import { AREA_ANSWER_MS, CLOSE_HELD_MS, QuickAvailabilitySheet } from "./QuickAvailabilitySheet";

const LEVELED = {
  sports: [{ name: "Basketball", level: REC }],
  city: "Buford, GA",
};

beforeEach(() => {
  mocks.profile = LEVELED;
  mocks.profileLoaded = true;
  mocks.profileRowRead = null;
  mocks.ownName = null;
  mocks.profileReads = 0;
  mocks.user = { id: "me" };
  mocks.stored = { status: "idle", sports: null };
  mocks.gate.loading = false;
  mocks.gate.canPost = true;
  mocks.gate.canStartQuickPost = true;
  mocks.gate.reason = null;
  mocks.gate.missing = { name: false, sportLevel: false };
  mocks.area = { hidden: false, required: true, becomesCity: false };
  mocks.save.mockImplementation(async (input: { level: Level }) => input.level);
  clearSportContext();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  // Left over from a test that failed half way must not reach the next one.
  mocks.createAvailability.mockReset();
  mocks.createAvailability.mockImplementation(async () => "new-id");
  mocks.save.mockReset();
  delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView;
});

/** Lets promises that are already settled run their continuations, without waiting on a timer. */
const settle = () => act(async () => {});
const area = () => screen.getByLabelText("Where can you play?") as HTMLInputElement;
const postButton = () =>
  screen.getByRole("button", { name: /Post availability|Posting…|Getting your area…/ });

function sheet(props: Partial<Parameters<typeof QuickAvailabilitySheet>[0]> = {}) {
  return <QuickAvailabilitySheet open onOpenChange={() => {}} onPosted={() => {}} {...props} />;
}

function open(onPosted = vi.fn()) {
  render(sheet({ onPosted }));
  return onPosted;
}

/** A member with a name and no sport with a level anywhere: the stored profile was read and has none. */
function asNewcomer(own: Known[] = [], city = "Buford, GA") {
  mocks.profile = { sports: own, city };
  mocks.stored = { status: "ok", sports: own };
  mocks.gate.canPost = false;
  mocks.gate.reason = "incomplete_profile";
  mocks.gate.missing = { name: false, sportLevel: true };
}

const post = () => fireEvent.click(screen.getByRole("button", { name: "Post availability" }));
const sportChips = () =>
  within(screen.getByRole("group", { name: "Sport" }))
    .getAllByRole("button")
    .map((b) => b.textContent);

describe("QuickAvailabilitySheet", () => {
  it("tomorrow morning, every week: one weekly slot with the profile's sport, level and city", async () => {
    const onPosted = open();
    fireEvent.click(screen.getByRole("button", { name: "Tomorrow" }));
    fireEvent.click(screen.getByRole("button", { name: "Morning" }));
    fireEvent.click(screen.getByRole("switch"));
    post();
    await waitFor(() => expect(onPosted).toHaveBeenCalled());
    // The opening that sent the post is the one on screen: it is the caller's to close.
    expect(onPosted.mock.calls).toEqual([[true]]);

    const tomorrow = new Date();
    tomorrow.setDate(tomorrow.getDate() + 1);
    expect(mocks.createAvailability).toHaveBeenCalledWith({
      sports: ["Basketball"],
      skill_level: "Rec League",
      skill_levels: { Basketball: "Rec League" },
      looking_for: ["pickup"],
      time_slots: [{ weekday: tomorrow.getDay(), start: "06:00", end: "11:00" }],
      city: "Buford, GA",
      travel_radius_km: 40,
    });
  });

  it("shows the sport being posted even when the profile has only one", () => {
    open();
    expect(screen.getByRole("button", { name: "Basketball", pressed: true })).toBeTruthy();
  });

  it("a member who can already post is asked nothing new, and nothing is saved to the profile", async () => {
    const onPosted = open();
    // Their own sports only, no level question, and the stored profile is not even looked at.
    expect(sportChips()).toEqual(["Basketball"]);
    expect(screen.queryByRole("group", { name: /What's your/ })).toBeNull();
    expect(mocks.useStored).toHaveBeenLastCalledWith("me", false);
    fireEvent.click(screen.getByRole("button", { name: "Tomorrow" }));
    post();
    await waitFor(() => expect(onPosted).toHaveBeenCalled());
    expect(mocks.save).not.toHaveBeenCalled();
  });

  it("a sport on the profile without a level still posts as All Levels when another sport has one", async () => {
    mocks.profile = {
      sports: [{ name: "Soccer" }, { name: "Basketball", level: REC }],
      city: "Buford, GA",
    };
    open();
    expect(screen.getByRole("button", { name: "Soccer", pressed: true })).toBeTruthy();
    expect(screen.queryByRole("group", { name: /What's your/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Tomorrow" }));
    post();
    await waitFor(() => expect(mocks.createAvailability).toHaveBeenCalled());
    expect(mocks.createAvailability.mock.calls[0][0]).toMatchObject({
      sports: ["Soccer"],
      skill_level: "All Levels",
    });
    expect(mocks.save).not.toHaveBeenCalled();
  });

  it("intents can be changed: drop pickup, add guest", async () => {
    open();
    fireEvent.click(screen.getByRole("button", { name: "Tomorrow" }));
    fireEvent.click(screen.getByRole("button", { name: "Pickup" }));
    fireEvent.click(screen.getByRole("button", { name: "Guest player" }));
    post();
    await waitFor(() => expect(mocks.createAvailability).toHaveBeenCalled());
    expect(mocks.createAvailability.mock.calls[0][0]).toMatchObject({ looking_for: ["guest"] });
  });

  it("refuses when the posting gate is closed, without posting", async () => {
    mocks.gate.canPost = false;
    open();
    post();
    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith("Finish your player profile first."),
    );
    expect(mocks.createAvailability).not.toHaveBeenCalled();
  });

  it("refuses a member with no name: the sheet cannot fix that, and saves nothing", async () => {
    asNewcomer();
    mocks.gate.missing = { name: true, sportLevel: true };
    open();
    fireEvent.click(screen.getByRole("button", { name: "Basketball Rec League" }));
    post();
    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith("Finish your player profile first."),
    );
    expect(mocks.save).not.toHaveBeenCalled();
    expect(mocks.createAvailability).not.toHaveBeenCalled();
  });

  it("shows a database refusal in plain words and stays open", async () => {
    mocks.createAvailability.mockRejectedValueOnce(
      new Error('new row violates row-level security policy for table "player_availabilities"'),
    );
    const onPosted = open();
    fireEvent.click(screen.getByRole("button", { name: "Tomorrow" }));
    post();
    // WP 4.0: the generic permission sentence, never the raw database text.
    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith("You don't have permission to do that."),
    );
    expect(onPosted).not.toHaveBeenCalled();
  });

  it("falls back to a plain sentence for an unknown failure", async () => {
    mocks.createAvailability.mockRejectedValueOnce(new Error("Couldn't save"));
    open();
    fireEvent.click(screen.getByRole("button", { name: "Tomorrow" }));
    post();
    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith(
        "Couldn't post your availability. Please try again.",
      ),
    );
  });

  it("every opening starts fresh: nothing picked in the last one is left over", () => {
    const view = render(sheet());
    fireEvent.click(screen.getByRole("switch"));
    expect(screen.getByRole("switch").getAttribute("aria-checked")).toBe("true");
    view.rerender(sheet({ open: false }));
    view.rerender(sheet());
    expect(screen.getByRole("switch").getAttribute("aria-checked")).toBe("false");
  });

  it("closing is ignored while the post is on its way, so a second post cannot start beside it", async () => {
    let finish: (id: string) => void = () => {};
    mocks.createAvailability.mockImplementationOnce(
      () => new Promise<string>((resolve) => (finish = resolve)),
    );
    const onOpenChange = vi.fn();
    const onMoreOptions = vi.fn();
    render(sheet({ onOpenChange, onMoreOptions }));
    const moreOptions = () => screen.getByRole("button", { name: "More options" });
    expect(moreOptions()).toHaveProperty("disabled", false);
    fireEvent.click(screen.getByRole("button", { name: "Tomorrow" }));
    post();
    await waitFor(() => expect(mocks.createAvailability).toHaveBeenCalled());
    expect(screen.getByRole("button", { name: "Posting…" })).toHaveProperty("disabled", true);
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(onOpenChange).not.toHaveBeenCalled();
    // The other way out of the sheet, to the full form, would let a second post start beside this one.
    expect(moreOptions()).toHaveProperty("disabled", true);
    fireEvent.click(moreOptions());
    expect(onMoreOptions).not.toHaveBeenCalled();
    await act(async () => finish("new-id"));
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(onOpenChange).toHaveBeenCalledWith(false);
    fireEvent.click(moreOptions());
    expect(onMoreOptions).toHaveBeenCalledTimes(1);
  });

  it("a post that stalls does not hold the sheet shut for ever, and the next post is held afresh", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let finish: (id: string) => void = () => {};
    const never = () => new Promise<string>((resolve) => (finish = resolve));
    mocks.createAvailability.mockImplementationOnce(never);
    const onOpenChange = vi.fn();
    const onPosted = vi.fn();
    const onMoreOptions = vi.fn();
    const view = render(sheet({ onOpenChange, onPosted, onMoreOptions }));
    const close = () => fireEvent.click(screen.getByRole("button", { name: "Close" }));
    fireEvent.click(screen.getByRole("button", { name: "Tomorrow" }));
    post();
    await settle();
    expect(mocks.createAvailability).toHaveBeenCalledTimes(1);
    act(() => void vi.advanceTimersByTime(CLOSE_HELD_MS - 1));
    close();
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    expect(onOpenChange).not.toHaveBeenCalled();
    act(() => void vi.advanceTimersByTime(1));
    close();
    expect(onOpenChange).toHaveBeenCalledWith(false);

    // The post is still on its way. Where the sheet stays mounted, opening it again cannot start a second one.
    view.rerender(sheet({ open: false, onOpenChange, onPosted, onMoreOptions }));
    view.rerender(sheet({ onOpenChange, onPosted, onMoreOptions }));
    expect(postButton()).toHaveProperty("disabled", true);
    expect(postButton().textContent).toBe("Posting…");
    fireEvent.click(postButton());
    expect(mocks.createAvailability).toHaveBeenCalledTimes(1);
    // Nor can the full form be opened to send one from there.
    fireEvent.click(screen.getByRole("button", { name: "More options" }));
    expect(onMoreOptions).not.toHaveBeenCalled();
    // It ends, and says so, though the opening that started it is gone. It also says that it is gone: the sheet on
    // screen is a later opening, with choices of its own, and not this post's to close.
    await act(async () => finish("new-id"));
    expect(onPosted.mock.calls).toEqual([[false]]);
    expect(postButton()).toHaveProperty("disabled", false);

    // A new post is waited on from its own start, not let go because an earlier one was.
    onOpenChange.mockClear();
    mocks.createAvailability.mockImplementationOnce(never);
    fireEvent.click(screen.getByRole("button", { name: "Tomorrow" }));
    post();
    await settle();
    expect(mocks.createAvailability).toHaveBeenCalledTimes(2);
    close();
    expect(onOpenChange).not.toHaveBeenCalled();
    act(() => void vi.advanceTimersByTime(CLOSE_HELD_MS));
    close();
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("an earlier post's timer does not release the hold on a later post", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let finish: (id: string) => void = () => {};
    const never = () => new Promise<string>((resolve) => (finish = resolve));
    mocks.createAvailability.mockImplementationOnce(never);
    const onOpenChange = vi.fn();
    render(sheet({ onOpenChange }));
    fireEvent.click(screen.getByRole("button", { name: "Tomorrow" }));
    post();
    await settle();
    act(() => void vi.advanceTimersByTime(CLOSE_HELD_MS - 1000));
    await act(async () => finish("new-id"));
    // A second post, started 1 s before the first one's limit would have run out.
    mocks.createAvailability.mockImplementationOnce(never);
    post();
    await settle();
    act(() => void vi.advanceTimersByTime(1000));
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(onOpenChange).not.toHaveBeenCalled();
  });

  it("the profile is read where the sheet lives, once: a second opening does not start from nothing", () => {
    const view = render(sheet());
    expect(area().value).toBe("Buford, GA");
    view.rerender(sheet({ open: false }));
    view.rerender(sheet());
    view.rerender(sheet({ open: false }));
    view.rerender(sheet());
    expect(mocks.profileReads).toBe(1);
    expect(area().value).toBe("Buford, GA");
    expect(postButton()).toHaveProperty("disabled", false);
  });

  it("the title keeps a row of its own beside Close, outside the part that scrolls", () => {
    open();
    const title = screen.getByRole("heading", { name: "I'm available" });
    const scroller = area().closest(".overflow-y-auto")!;
    expect(scroller.contains(title)).toBe(false);
    const row = title.parentElement!;
    expect(row.nextElementSibling).toBe(scroller);
    expect(row.className).toContain("shrink-0");
    // Clear of Close, which is 44 px wide and 2 px in from the corner.
    expect(row.className).toContain("pr-14");
    // What the sheet is for still names the dialog, and scrolls with the form.
    const dialog = screen.getByRole("dialog", { name: "I'm available" });
    const description = screen.getByText("Players and hosts near you will see when you can play.");
    expect(scroller.contains(description)).toBe(true);
    expect(dialog.getAttribute("aria-describedby")).toBe(description.id);
  });

  it("the area follows the profile until the member types one", () => {
    mocks.profile = { sports: LEVELED.sports, city: "" };
    const view = render(sheet());
    expect(area().value).toBe("");
    // The profile arrives after the sheet opened.
    mocks.profile = LEVELED;
    view.rerender(sheet());
    expect(area().value).toBe("Buford, GA");
    fireEvent.change(area(), { target: { value: "Atlanta" } });
    mocks.profile = { sports: LEVELED.sports, city: "Duluth, GA" };
    view.rerender(sheet());
    expect(area().value).toBe("Atlanta");
  });
});

describe("QuickAvailabilitySheet: where can you play?", () => {
  const MISSING = "Where can you play? Add a city or neighborhood.";
  beforeEach(() => {
    mocks.profile = { sports: LEVELED.sports, city: "" };
  });

  it("without an area Post stops at the field and says so; with one it posts, and the area may be kept", async () => {
    const onPosted = open();
    fireEvent.click(screen.getByRole("button", { name: "Tomorrow" }));
    post();
    await settle();
    expect(mocks.createAvailability).not.toHaveBeenCalled();
    expect(screen.getByRole("alert").textContent).toBe(MISSING);
    expect(area().getAttribute("aria-invalid")).toBe("true");
    expect(document.activeElement).toBe(area());
    // Said once: the line that asks for an area gives way to it.
    expect(screen.queryByText("Add your area so players nearby can find you.")).toBeNull();

    fireEvent.change(area(), { target: { value: " Brooklyn " } });
    expect(screen.queryByRole("alert")).toBeNull();
    expect(area().getAttribute("aria-invalid")).toBeNull();
    expect(mocks.keepArea).not.toHaveBeenCalled();
    post();
    await waitFor(() => expect(onPosted).toHaveBeenCalled());
    expect(mocks.createAvailability.mock.calls[0][0]).toMatchObject({ city: "Brooklyn" });
    expect(mocks.keepArea.mock.calls).toEqual([[" Brooklyn "]]);
  });

  it("only spaces are no area", async () => {
    open();
    fireEvent.change(area(), { target: { value: "   " } });
    post();
    await settle();
    expect(screen.getByRole("alert").textContent).toBe(MISSING);
    expect(mocks.createAvailability).not.toHaveBeenCalled();
  });

  it("a post that failed keeps nothing", async () => {
    mocks.createAvailability.mockRejectedValueOnce(new Error("network down"));
    open();
    fireEvent.change(area(), { target: { value: "Brooklyn" } });
    fireEvent.click(screen.getByRole("button", { name: "Tomorrow" }));
    post();
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledTimes(1));
    expect(mocks.keepArea).not.toHaveBeenCalled();
  });

  it("the level is asked for first, and a post stopped for its area has saved none", async () => {
    asNewcomer([], "");
    open();
    post();
    expect(screen.getByRole("alert").textContent).toBe("Add your basketball level to post.");
    fireEvent.click(screen.getByRole("button", { name: "Basketball Rec League" }));
    post();
    await settle();
    expect(screen.getByRole("alert").textContent).toBe(MISSING);
    expect(mocks.save).not.toHaveBeenCalled();
    expect(mocks.createAvailability).not.toHaveBeenCalled();
  });

  it("says when the area will become the city on the profile, and not before there is one", () => {
    const LINE = "We'll save this as the city on your profile.";
    mocks.area.becomesCity = true;
    open();
    expect(screen.queryByText(LINE)).toBeNull();
    fireEvent.change(area(), { target: { value: "Brooklyn" } });
    expect(screen.getByText(LINE)).toBeTruthy();
    // The profile was read and has no city.
    expect(mocks.profileCity).toBe("");
  });

  it("while the profile has not answered, whether it has a city is not known", () => {
    mocks.profileLoaded = false;
    open();
    expect(mocks.profileCity).toBeNull();
  });

  it("a member who may be a minor is asked for nothing: the area stays optional, with no button to fill it in", async () => {
    mocks.area.required = false;
    const onPosted = open();
    expect(area().value).toBe("");
    expect(screen.getByText("Optional. It is shown on your post.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Use my location" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Tomorrow" }));
    post();
    await waitFor(() => expect(onPosted).toHaveBeenCalled());
    expect(mocks.createAvailability.mock.calls[0][0]).toMatchObject({ city: null });
  });

  it("a member whose location is hidden is asked for no area, told why, and their post is sent without one", async () => {
    mocks.area.hidden = true;
    mocks.area.required = false;
    mocks.profile = LEVELED;
    const onPosted = open();
    expect(screen.queryByLabelText("Where can you play?")).toBeNull();
    expect(screen.getByText(/Your location is hidden, so your post has no area/)).toBeTruthy();
    expect(screen.getByRole("link", { name: "Privacy settings" }).getAttribute("href")).toBe(
      "/account/privacy",
    );
    fireEvent.click(screen.getByRole("button", { name: "Tomorrow" }));
    post();
    await waitFor(() => expect(onPosted).toHaveBeenCalled());
    expect(mocks.createAvailability.mock.calls[0][0]).toMatchObject({ city: null });
  });

  it("a post says the distance the member chose on their profile", async () => {
    mocks.profile = { ...LEVELED, searchRadiusMi: 10 };
    open();
    fireEvent.click(screen.getByRole("button", { name: "Tomorrow" }));
    post();
    await waitFor(() => expect(mocks.createAvailability).toHaveBeenCalled());
    expect(mocks.createAvailability.mock.calls[0][0]).toMatchObject({ travel_radius_km: 16 });
  });
});

describe("QuickAvailabilitySheet: the area, when the profile has not answered yet", () => {
  // Home mounts the sheet at its first opening, so the profile is read then. A member whose browser holds no area of
  // its own would see an empty Area for a moment, and a quick Post would go out with no area at all.
  beforeEach(() => {
    mocks.profile = { sports: LEVELED.sports, city: "" };
    mocks.profileLoaded = false;
  });
  const arrives = (view: ReturnType<typeof render>, city = "Buford, GA") => {
    mocks.profile = { sports: LEVELED.sports, city };
    mocks.profileLoaded = true;
    view.rerender(sheet());
  };

  it("Post waits for it and says so; when it arrives the area is filled in and Post is ready", async () => {
    const view = render(sheet());
    expect(postButton()).toHaveProperty("disabled", true);
    // Said on the button itself: the line under Area is below the fold on a phone.
    expect(postButton().textContent).toBe("Getting your area…");
    expect(screen.getByRole("status").textContent).toBe("Getting your area from your profile…");
    expect(screen.queryByText(/Add your area|Add it here/)).toBeNull();
    fireEvent.click(postButton());
    expect(mocks.createAvailability).not.toHaveBeenCalled();
    // The profile has not answered, so the sheet has no reason yet to look at it itself.
    expect(mocks.useStored).toHaveBeenLastCalledWith("me", false);

    arrives(view);
    expect(area().value).toBe("Buford, GA");
    expect(screen.queryByRole("status")).toBeNull();
    expect(postButton()).toHaveProperty("disabled", false);
    expect(postButton().textContent).toBe("Post availability");
    fireEvent.click(screen.getByRole("button", { name: "Tomorrow" }));
    post();
    await waitFor(() => expect(mocks.createAvailability).toHaveBeenCalled());
    expect(mocks.createAvailability.mock.calls[0][0]).toMatchObject({ city: "Buford, GA" });
  });

  it("a profile that answers with no area: the usual hint, and Post is ready", () => {
    const view = render(sheet());
    arrives(view, "");
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.getByText("Add your area so players nearby can find you.")).toBeTruthy();
    expect(postButton()).toHaveProperty("disabled", false);
    expect(postButton().textContent).toBe("Post availability");
    // The row was read and holds no area: there is nothing more to look for.
    expect(mocks.useStored).toHaveBeenLastCalledWith("me", false);
  });

  it("typing an area ends the wait: it is the member's, and a late profile does not replace it", async () => {
    const view = render(sheet());
    fireEvent.change(area(), { target: { value: "Atlanta" } });
    expect(postButton()).toHaveProperty("disabled", false);
    expect(screen.queryByRole("status")).toBeNull();
    arrives(view);
    expect(area().value).toBe("Atlanta");
  });

  it("an area typed and cleared again before the profile answers is the member's choice: nothing waits again", () => {
    const view = render(sheet());
    fireEvent.change(area(), { target: { value: "Atlanta" } });
    fireEvent.change(area(), { target: { value: "" } });
    expect(postButton()).toHaveProperty("disabled", false);
    expect(screen.queryByRole("status")).toBeNull();
    // The profile is still being read: nothing has failed, and the hint does not say that anything did.
    expect(screen.getByText("Add your area so players nearby can find you.")).toBeTruthy();
    expect(screen.queryByText(/Couldn't get your area/)).toBeNull();
    arrives(view);
    expect(area().value).toBe("");
    expect(postButton()).toHaveProperty("disabled", false);
  });

  it("an area this browser already holds is not waited for", () => {
    mocks.profile = LEVELED;
    render(sheet());
    expect(area().value).toBe("Buford, GA");
    expect(postButton()).toHaveProperty("disabled", false);
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("an area added on another device arrives with the profile, and the sheet does not look a second time", async () => {
    // Setup on this device saved no area, so its copy holds none. One was added on another device since. The read
    // brings the row, and this browser's copy is the row from then on.
    const view = render(sheet());
    expect(postButton().textContent).toBe("Getting your area…");
    arrives(view, "Buford");
    expect(area().value).toBe("Buford");
    expect(screen.queryByText(/Add your area|Add it here/)).toBeNull();
    expect(postButton()).toHaveProperty("disabled", false);
    // The row was read: the sheet has no reason to look at the stored profile a second time.
    expect(mocks.useStored).toHaveBeenLastCalledWith("me", false);
    fireEvent.click(screen.getByRole("button", { name: "Tomorrow" }));
    post();
    await waitFor(() => expect(mocks.createAvailability).toHaveBeenCalled());
    expect(mocks.createAvailability.mock.calls[0][0]).toMatchObject({ city: "Buford" });
  });

  it("the profile's area, once shown, is the member's to clear: it does not come back", () => {
    mocks.profileLoaded = true;
    mocks.profile = { sports: LEVELED.sports, city: "Buford" };
    render(sheet());
    expect(area().value).toBe("Buford");
    fireEvent.change(area(), { target: { value: "" } });
    expect(area().value).toBe("");
    expect(screen.getByText("Add your area so players nearby can find you.")).toBeTruthy();
  });

  it("signed out, there is no profile to wait for", () => {
    mocks.user = null;
    mocks.profile = null;
    render(sheet());
    expect(postButton()).toHaveProperty("disabled", false);
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("the wait has an end; a tap on Post after it leaves the area open for the profile to fill in", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const view = render(sheet());
    act(() => void vi.advanceTimersByTime(AREA_ANSWER_MS - 1));
    expect(postButton()).toHaveProperty("disabled", true);
    act(() => void vi.advanceTimersByTime(1));
    expect(postButton()).toHaveProperty("disabled", false);
    expect(postButton().textContent).toBe("Post availability");
    // Nothing said the profile has no area: the hint does not pretend it did.
    expect(
      screen.getByText(
        "Couldn't get your area from your profile. Add it here so players nearby can find you.",
      ),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Tomorrow" }));
    post();
    await settle();
    // A post needs an area. The refusal does not say that the profile has none either.
    expect(mocks.createAvailability).not.toHaveBeenCalled();
    expect(screen.getByRole("alert").textContent).toBe(
      "Couldn't get your area from your profile. Where can you play? Add a city or neighborhood.",
    );
    // The profile answers at last: the area it holds is there for the second try, and nothing is missing any more.
    arrives(view);
    expect(area().value).toBe("Buford, GA");
    expect(screen.queryByRole("alert")).toBeNull();
    post();
    await settle();
    expect(mocks.createAvailability.mock.calls[0][0]).toMatchObject({ city: "Buford, GA" });
  });

  it("an area shown when Post was tapped stays for a second try, whatever the profile says later", async () => {
    // This browser's own copy holds an area; the stored profile has not answered.
    mocks.profile = LEVELED;
    mocks.createAvailability.mockRejectedValueOnce(new Error("network down"));
    const view = render(sheet());
    fireEvent.click(screen.getByRole("button", { name: "Tomorrow" }));
    post();
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledTimes(1));
    arrives(view, "Duluth, GA");
    expect(area().value).toBe("Buford, GA");
    post();
    await waitFor(() => expect(mocks.createAvailability).toHaveBeenCalledTimes(2));
    expect(mocks.createAvailability.mock.calls[1][0]).toMatchObject({ city: "Buford, GA" });
  });
});

describe("QuickAvailabilitySheet: the area, when the profile answered without its row", () => {
  // A read of the profile that failed still counts as an answer, with an empty area. That says nothing about the
  // stored area, and the profile is not read again while the page stays: the sheet's own look brings it.
  const HINT_NONE = "Add your area so players nearby can find you.";
  const HINT_NOT_READ =
    "Couldn't get your area from your profile. Add it here so players nearby can find you.";
  beforeEach(() => {
    mocks.profile = { sports: LEVELED.sports, city: "" };
    mocks.profileLoaded = true;
    mocks.profileRowRead = false;
  });

  it.each(["idle", "loading"] as const)(
    "the sheet looks at the stored profile itself, and Post waits for that look (%s)",
    (status) => {
      mocks.stored = { status, sports: null };
      render(sheet());
      expect(mocks.useStored).toHaveBeenLastCalledWith("me", true);
      expect(postButton()).toHaveProperty("disabled", true);
      expect(postButton().textContent).toBe("Getting your area…");
      expect(screen.getByRole("status").textContent).toBe("Getting your area from your profile…");
      // The sports this browser holds are the ones offered meanwhile: nothing is asked, nothing says "loading".
      expect(sportChips()).toEqual(["Basketball"]);
      expect(screen.queryByRole("group", { name: /What's your/ })).toBeNull();
    },
  );

  it("the stored area it brings is filled in and posted", async () => {
    mocks.stored = { status: "ok", sports: LEVELED.sports, city: "Buford, GA" };
    const onPosted = open();
    expect(area().value).toBe("Buford, GA");
    expect(screen.queryByText(/Add your area|Add it here/)).toBeNull();
    expect(postButton()).toHaveProperty("disabled", false);
    fireEvent.click(screen.getByRole("button", { name: "Tomorrow" }));
    post();
    await waitFor(() => expect(onPosted).toHaveBeenCalled());
    expect(mocks.createAvailability.mock.calls[0][0]).toMatchObject({
      sports: ["Basketball"],
      skill_level: "Rec League",
      city: "Buford, GA",
    });
    expect(mocks.save).not.toHaveBeenCalled();
  });

  it("the look answers that the profile has no area: the usual hint", () => {
    mocks.stored = { status: "ok", sports: LEVELED.sports, city: null };
    open();
    expect(area().value).toBe("");
    expect(screen.getByText(HINT_NONE)).toBeTruthy();
    expect(postButton()).toHaveProperty("disabled", false);
  });

  it("that look failed too: Post is ready, and the hint does not say the profile has no area", async () => {
    mocks.stored = { status: "failed", sports: null };
    open();
    expect(postButton()).toHaveProperty("disabled", false);
    expect(postButton().textContent).toBe("Post availability");
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.getByText(HINT_NOT_READ)).toBeTruthy();
    expect(screen.queryByText(HINT_NONE)).toBeNull();
    // This browser knows the sports and the level: the failed look is no reason to stop the member posting.
    expect(screen.queryByRole("alert")).toBeNull();
    expect(sportChips()).toEqual(["Basketball"]);
    // An area typed here is the one posted.
    fireEvent.change(area(), { target: { value: "Atlanta" } });
    expect(screen.queryByText(HINT_NOT_READ)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Tomorrow" }));
    post();
    await waitFor(() => expect(mocks.createAvailability).toHaveBeenCalled());
    expect(mocks.createAvailability.mock.calls[0][0]).toMatchObject({ city: "Atlanta" });
  });

  it("the wait for that look has the same end as the wait for the profile", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    mocks.stored = { status: "loading", sports: null };
    open();
    act(() => void vi.advanceTimersByTime(AREA_ANSWER_MS - 1));
    expect(postButton()).toHaveProperty("disabled", true);
    act(() => void vi.advanceTimersByTime(1));
    expect(postButton()).toHaveProperty("disabled", false);
    expect(screen.getByText(HINT_NOT_READ)).toBeTruthy();
  });

  it("an area this browser holds is not looked for", () => {
    mocks.profile = LEVELED;
    open();
    expect(mocks.useStored).toHaveBeenLastCalledWith("me", false);
    expect(area().value).toBe("Buford, GA");
    expect(postButton()).toHaveProperty("disabled", false);
  });

  it("an area this browser holds and the member clears: the hint does not say the profile could not be read", () => {
    // The area was there, from this browser's copy. Emptying it is the member's doing, not a failed read.
    mocks.profile = LEVELED;
    open();
    fireEvent.change(area(), { target: { value: "" } });
    expect(screen.getByText(HINT_NONE)).toBeTruthy();
    expect(screen.queryByText(HINT_NOT_READ)).toBeNull();
  });

  it("while the sheet's own look is still out, a typed and cleared area is not called a failed read", () => {
    mocks.stored = { status: "loading", sports: null };
    const view = render(sheet());
    fireEvent.change(area(), { target: { value: "Atlanta" } });
    fireEvent.change(area(), { target: { value: "" } });
    expect(screen.getByText(HINT_NONE)).toBeTruthy();
    expect(screen.queryByText(HINT_NOT_READ)).toBeNull();
    // The look then fails: now there is no answer to come, and the hint says so.
    mocks.stored = { status: "failed", sports: null };
    view.rerender(sheet());
    expect(screen.getByText(HINT_NOT_READ)).toBeTruthy();
    expect(screen.queryByText(HINT_NONE)).toBeNull();
  });

  it("the area the sheet's own look brings comes before the one this browser last knew", () => {
    // The profile could not be read, so this browser's copy is only what it last knew. A member with no level here
    // is looked up anyway, and that look worked: the area was changed on another device since.
    mocks.profile = { sports: [], city: "Duluth, GA" };
    mocks.stored = { status: "ok", sports: LEVELED.sports, city: "Buford, GA" };
    open();
    expect(area().value).toBe("Buford, GA");
  });

  it("an area taken off the profile since is not shown either", () => {
    mocks.profile = { sports: [], city: "Duluth, GA" };
    mocks.stored = { status: "ok", sports: LEVELED.sports, city: null };
    open();
    expect(area().value).toBe("");
    expect(screen.getByText(HINT_NONE)).toBeTruthy();
  });

  it("while that look is out, or after it failed, the area this browser last knew is shown", () => {
    mocks.profile = { sports: [], city: "Duluth, GA" };
    mocks.stored = { status: "loading", sports: null };
    const view = render(sheet());
    expect(area().value).toBe("Duluth, GA");
    mocks.stored = { status: "failed", sports: null };
    view.rerender(sheet());
    expect(area().value).toBe("Duluth, GA");
  });

  it("once the profile's own read has worked, its area is the one shown", () => {
    // The copy is the row then. An earlier look by the sheet is not newer than it.
    mocks.profileRowRead = null;
    mocks.profile = { sports: [], city: "Duluth, GA" };
    mocks.stored = { status: "ok", sports: LEVELED.sports, city: "Buford, GA" };
    open();
    expect(area().value).toBe("Duluth, GA");
  });
});

describe("QuickAvailabilitySheet: a member with no sport and level yet", () => {
  it("asks for the sport, Basketball first, and its level, in the sheet", () => {
    asNewcomer();
    open();
    expect(mocks.useStored).toHaveBeenLastCalledWith("me", true);
    expect(sportChips()).toEqual([
      "Basketball",
      "Baseball",
      "Soccer",
      "Pickleball",
      "Volleyball",
      "Softball",
      "Football",
      "Tennis",
      "Running",
    ]);
    expect(screen.getByRole("button", { name: "Basketball", pressed: true })).toBeTruthy();
    const question = screen.getByRole("group", { name: "What's your basketball level?" });
    expect(question.textContent).toContain("Pick one or more. We'll save it to your profile.");
    // The level chips are full-size tap targets, each named with its sport.
    const chip = within(question).getByRole("button", { name: "Basketball Rec League" });
    expect(chip.className).toContain("min-h-11");
    expect(chip.getAttribute("aria-pressed")).toBe("false");
  });

  it("Post without a level: nothing is saved or posted, the question says what is missing and takes focus", async () => {
    asNewcomer();
    const onPosted = open();
    post();
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe("Add your basketball level to post.");
    const question = screen.getByRole("group", { name: "What's your basketball level?" });
    expect(document.activeElement).toBe(question);
    expect(question.getAttribute("aria-describedby")).toContain(alert.id);
    // The message is part of the question that comes into view: it is drawn before the question is scrolled to.
    expect(question.contains(alert)).toBe(true);
    expect(mocks.save).not.toHaveBeenCalled();
    expect(mocks.createAvailability).not.toHaveBeenCalled();
    expect(onPosted).not.toHaveBeenCalled();
    expect(mocks.toastError).not.toHaveBeenCalled();

    // A second refused tap says it again as a new message, so it is read out again.
    post();
    await waitFor(() => expect(screen.getByRole("alert")).not.toBe(alert));
    // Picking a level clears it.
    fireEvent.click(screen.getByRole("button", { name: "Basketball Rec League" }));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  describe("where a refused Post leaves the screen", () => {
    const refuse = (sizes: { question: number; room: number }) => {
      const scrolled = vi.fn();
      Element.prototype.scrollIntoView = scrolled;
      const focused = vi.spyOn(HTMLElement.prototype, "focus");
      vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (
        this: HTMLElement,
      ) {
        return this.tagName === "FIELDSET" ? sizes.question : 0;
      });
      vi.spyOn(Element.prototype, "clientHeight", "get").mockImplementation(function (
        this: Element,
      ) {
        return this.classList.contains("overflow-y-auto") ? sizes.room : 0;
      });
      asNewcomer();
      open();
      focused.mockClear();
      post();
      const question = screen.getByRole("group", { name: "What's your basketball level?" });
      return { scrolled, focused, question };
    };

    it("a question that fits moves no more than it must, and the keyboard goes to it without a jump of its own", () => {
      const { scrolled, focused, question } = refuse({ question: 180, room: 300 });
      expect(focused).toHaveBeenCalledTimes(1);
      expect(focused.mock.contexts[0]).toBe(question);
      expect(focused).toHaveBeenCalledWith({ preventScroll: true });
      expect(scrolled).toHaveBeenCalledTimes(1);
      expect(scrolled.mock.contexts[0]).toBe(question);
      expect(scrolled).toHaveBeenCalledWith({ block: "nearest", behavior: "smooth" });
      // The message was already drawn when the question was scrolled to.
      expect(within(question).getByRole("alert")).toBeTruthy();
    });

    it("a question taller than the part that scrolls is shown from its top, where it says what is missing", () => {
      const { scrolled, question } = refuse({ question: 420, room: 300 });
      expect(scrolled).toHaveBeenCalledWith({ block: "start", behavior: "smooth" });
      // With a little room above it, so its first line is not cut by the edge.
      expect(question.className).toContain("scroll-mt-2");
    });

    it("exactly as tall as the room still fits", () => {
      const { scrolled } = refuse({ question: 300, room: 300 });
      expect(scrolled).toHaveBeenCalledWith({ block: "nearest", behavior: "smooth" });
    });

    it("each refusal brings it back, and picking a level does not scroll anything", () => {
      const { scrolled } = refuse({ question: 420, room: 300 });
      post();
      expect(scrolled).toHaveBeenCalledTimes(2);
      fireEvent.click(screen.getByRole("button", { name: "Basketball Rec League" }));
      expect(scrolled).toHaveBeenCalledTimes(2);
    });

    it("no animation for a member who asked for less motion", () => {
      vi.stubGlobal(
        "matchMedia",
        vi.fn((query: string) => ({ matches: query.includes("reduce") })),
      );
      const { scrolled } = refuse({ question: 420, room: 300 });
      expect(scrolled).toHaveBeenCalledWith({ block: "start", behavior: "auto" });
    });
  });

  it("with a level: saves that one sport and level to the profile, then posts with it", async () => {
    asNewcomer();
    const onPosted = open();
    fireEvent.click(screen.getByRole("button", { name: "Basketball Rec League" }));
    expect(
      screen.getByRole("button", { name: "Basketball Rec League" }).getAttribute("aria-pressed"),
    ).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: "Tomorrow" }));
    post();
    await waitFor(() => expect(onPosted).toHaveBeenCalled());
    expect(mocks.save).toHaveBeenCalledTimes(1);
    expect(mocks.save).toHaveBeenCalledWith({
      userId: "me",
      sport: "Basketball",
      level: REC_PICKED,
      replaces: [],
    });
    expect(mocks.createAvailability.mock.calls[0][0]).toMatchObject({
      sports: ["Basketball"],
      skill_level: "Rec League",
      skill_levels: { Basketball: "Rec League" },
    });
    // The level went to the profile first: a post is never made on a level the profile does not hold.
    expect(mocks.save.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.createAvailability.mock.invocationCallOrder[0],
    );
  });

  it("posts the level as the profile holds it after the save, not only what was tapped", async () => {
    asNewcomer();
    // Another device added a tier meanwhile: the save keeps it and reports both.
    mocks.save.mockResolvedValueOnce({
      system: "Level",
      tier: "High School",
      tiers: ["Rec League", "High School"],
    });
    open();
    fireEvent.click(screen.getByRole("button", { name: "Basketball Rec League" }));
    fireEvent.click(screen.getByRole("button", { name: "Tomorrow" }));
    post();
    await waitFor(() => expect(mocks.createAvailability).toHaveBeenCalled());
    expect(mocks.createAvailability.mock.calls[0][0]).toMatchObject({
      skill_levels: { Basketball: "Rec League · High School" },
    });
  });

  it("the level could not be saved: says so, posts nothing, and stays open with the answer kept", async () => {
    asNewcomer();
    mocks.save.mockRejectedValueOnce(new Error("permission denied for table profiles"));
    const onPosted = open();
    fireEvent.click(screen.getByRole("button", { name: "Basketball Rec League" }));
    fireEvent.click(screen.getByRole("button", { name: "Tomorrow" }));
    post();
    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith("Couldn't save your level. Please try again."),
    );
    expect(mocks.createAvailability).not.toHaveBeenCalled();
    expect(onPosted).not.toHaveBeenCalled();
    expect(
      screen.getByRole("button", { name: "Basketball Rec League" }).getAttribute("aria-pressed"),
    ).toBe("true");
    // Trying again saves and posts.
    post();
    await waitFor(() => expect(onPosted).toHaveBeenCalled());
    expect(mocks.save).toHaveBeenCalledTimes(2);
  });

  it("saved, but the post failed: trying again posts without saving the level a second time", async () => {
    asNewcomer();
    mocks.createAvailability.mockRejectedValueOnce(new Error("network down"));
    const onPosted = open();
    fireEvent.click(screen.getByRole("button", { name: "Basketball Rec League" }));
    fireEvent.click(screen.getByRole("button", { name: "Tomorrow" }));
    post();
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalled());
    expect(mocks.save).toHaveBeenCalledTimes(1);
    // The question stays, with the saved answer shown.
    expect(screen.getByRole("group", { name: "What's your basketball level?" })).toBeTruthy();
    post();
    await waitFor(() => expect(onPosted).toHaveBeenCalled());
    expect(mocks.save).toHaveBeenCalledTimes(1);
    expect(mocks.createAvailability).toHaveBeenCalledTimes(2);
  });

  it("saved, the post failed, and the member changed the answer: the save may take off what this opening sent", async () => {
    asNewcomer();
    mocks.createAvailability.mockRejectedValueOnce(new Error("network down"));
    open();
    fireEvent.click(screen.getByRole("button", { name: "Basketball Rec League" }));
    fireEvent.click(screen.getByRole("button", { name: "Tomorrow" }));
    post();
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalled());
    fireEvent.click(screen.getByRole("button", { name: "Basketball Rec League" }));
    fireEvent.click(screen.getByRole("button", { name: "Basketball High School" }));
    post();
    await waitFor(() => expect(mocks.save).toHaveBeenCalledTimes(2));
    expect(mocks.save.mock.calls[1][0]).toMatchObject({
      level: { system: "Level", tier: "High School", tiers: ["High School"] },
      replaces: ["Rec League"],
    });
  });

  it("a level whose save was never answered is still told to the next save: it may have reached the profile", async () => {
    asNewcomer();
    // The save reached the profile and its answer was lost on the way: the sheet only knows it failed.
    mocks.save.mockRejectedValueOnce(new Error("Failed to fetch"));
    mocks.save.mockRejectedValueOnce(new Error("Failed to fetch"));
    open();
    fireEvent.click(screen.getByRole("button", { name: "Basketball Rec League" }));
    fireEvent.click(screen.getByRole("button", { name: "Tomorrow" }));
    post();
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledTimes(1));
    expect(mocks.save.mock.calls[0][0]).toMatchObject({ replaces: [] });
    // The member changes the answer before trying again.
    fireEvent.click(screen.getByRole("button", { name: "Basketball Rec League" }));
    fireEvent.click(screen.getByRole("button", { name: "Basketball High School" }));
    post();
    await waitFor(() => expect(mocks.save).toHaveBeenCalledTimes(2));
    expect(mocks.save.mock.calls[1][0]).toMatchObject({
      level: { system: "Level", tier: "High School", tiers: ["High School"] },
      replaces: ["Rec League"],
    });
    // And again: everything this opening has sent for the sport, never another sport's.
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledTimes(2));
    fireEvent.click(screen.getByRole("button", { name: "Basketball High School" }));
    fireEvent.click(screen.getByRole("button", { name: "Basketball AAU / Travel" }));
    post();
    await waitFor(() => expect(mocks.save).toHaveBeenCalledTimes(3));
    expect(mocks.save.mock.calls[2][0].replaces).toEqual(["Rec League", "High School"]);
    await settle();
    fireEvent.click(screen.getByRole("button", { name: "Soccer" }));
    fireEvent.click(screen.getByRole("button", { name: "Soccer Rec League" }));
    post();
    await waitFor(() => expect(mocks.save).toHaveBeenCalledTimes(4));
    expect(mocks.save.mock.calls[3][0]).toMatchObject({ sport: "Soccer", replaces: [] });
  });

  it("a tier the save found on the profile and showed as picked can be taken off again", async () => {
    asNewcomer();
    // Another device added High School meanwhile: the save keeps it, reports both, and both show as picked.
    mocks.save.mockResolvedValueOnce({
      system: "Level",
      tier: "Rec League",
      tiers: ["Rec League", "High School"],
    });
    mocks.createAvailability.mockRejectedValueOnce(new Error("network down"));
    const onPosted = open();
    const chip = (tier: string) => screen.getByRole("button", { name: `Basketball ${tier}` });
    fireEvent.click(chip("Rec League"));
    fireEvent.click(screen.getByRole("button", { name: "Tomorrow" }));
    post();
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledTimes(1));
    expect(mocks.save.mock.calls[0][0]).toMatchObject({ replaces: [] });
    expect(chip("High School").getAttribute("aria-pressed")).toBe("true");
    // The member takes it off and tries again: the save is told it may go, or it would be kept and posted again.
    fireEvent.click(chip("High School"));
    post();
    await waitFor(() => expect(onPosted).toHaveBeenCalled());
    expect(mocks.save).toHaveBeenCalledTimes(2);
    expect(mocks.save.mock.calls[1][0].level).toMatchObject({ tiers: ["Rec League"] });
    expect(mocks.save.mock.calls[1][0].replaces).toEqual(["Rec League", "High School"]);
    expect(chip("High School").getAttribute("aria-pressed")).toBe("false");
    expect(mocks.createAvailability.mock.calls[1][0]).toMatchObject({
      skill_levels: { Basketball: "Rec League" },
    });
  });

  it("a save that was never answered is undone when the member goes back to the answer saved before it", async () => {
    asNewcomer();
    mocks.createAvailability.mockRejectedValueOnce(new Error("network down"));
    const onPosted = open();
    const chip = (tier: string) => screen.getByRole("button", { name: `Basketball ${tier}` });
    fireEvent.click(chip("Rec League"));
    fireEvent.click(screen.getByRole("button", { name: "Tomorrow" }));
    post();
    // Saved and answered; the post itself failed.
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledTimes(1));
    expect(mocks.save).toHaveBeenCalledTimes(1);
    // A second tier is added, and that save's answer is lost on the way: it may have reached the profile.
    mocks.save.mockRejectedValueOnce(new Error("Failed to fetch"));
    fireEvent.click(chip("High School"));
    post();
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledTimes(2));
    expect(mocks.save).toHaveBeenCalledTimes(2);
    // Back to the first answer. It is what the sheet last heard was saved, and it is saved again all the same, so
    // the profile does not keep a tier the post will not carry.
    fireEvent.click(chip("High School"));
    post();
    await waitFor(() => expect(onPosted).toHaveBeenCalled());
    expect(mocks.save).toHaveBeenCalledTimes(3);
    expect(mocks.save.mock.calls[2][0].level).toMatchObject({ tiers: ["Rec League"] });
    expect(mocks.save.mock.calls[2][0].replaces).toEqual(["Rec League", "High School"]);
    expect(mocks.createAvailability).toHaveBeenCalledTimes(2);
  });

  it("once a save has been answered, nothing sent before it is saved over again", async () => {
    asNewcomer();
    // The first save's answer is lost; the second is answered and stores exactly what is picked.
    mocks.save.mockRejectedValueOnce(new Error("Failed to fetch"));
    mocks.createAvailability.mockRejectedValueOnce(new Error("network down"));
    const onPosted = open();
    const chip = (tier: string) => screen.getByRole("button", { name: `Basketball ${tier}` });
    fireEvent.click(chip("Rec League"));
    fireEvent.click(screen.getByRole("button", { name: "Tomorrow" }));
    post();
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledTimes(1));
    fireEvent.click(chip("Rec League"));
    fireEvent.click(chip("High School"));
    post();
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledTimes(2));
    expect(mocks.save).toHaveBeenCalledTimes(2);
    expect(mocks.save.mock.calls[1][0].replaces).toEqual(["Rec League"]);
    // The post failed, the level is saved: trying again only posts.
    post();
    await waitFor(() => expect(onPosted).toHaveBeenCalled());
    expect(mocks.save).toHaveBeenCalledTimes(2);
  });

  it("a time that has passed is refused before anything is saved to the profile", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2026, 5, 10, 22, 0, 0));
    asNewcomer();
    open();
    fireEvent.click(screen.getByRole("button", { name: "Basketball Rec League" }));
    fireEvent.click(screen.getByRole("button", { name: "Today" }));
    fireEvent.click(screen.getByRole("button", { name: "Morning" }));
    post();
    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith(
        "Morning has already passed today. Pick another time or day.",
      ),
    );
    expect(mocks.save).not.toHaveBeenCalled();
    expect(mocks.createAvailability).not.toHaveBeenCalled();
  });

  it("each sport keeps its own answer, and the sport posted is the one whose level was picked", async () => {
    asNewcomer();
    open();
    fireEvent.click(screen.getByRole("button", { name: "Basketball Rec League" }));
    fireEvent.click(screen.getByRole("button", { name: "Soccer" }));
    const question = screen.getByRole("group", { name: "What's your soccer level?" });
    expect(
      within(question)
        .getAllByRole("button")
        .every((b) => b.getAttribute("aria-pressed") === "false"),
    ).toBe(true);
    post();
    expect((await screen.findByRole("alert")).textContent).toBe("Add your soccer level to post.");
    fireEvent.click(screen.getByRole("button", { name: "Soccer Club / Travel" }));
    fireEvent.click(screen.getByRole("button", { name: "Tomorrow" }));
    post();
    await waitFor(() => expect(mocks.createAvailability).toHaveBeenCalled());
    expect(mocks.save).toHaveBeenCalledWith(
      expect.objectContaining({
        sport: "Soccer",
        level: { system: "Level", tier: "Club / Travel", tiers: ["Club / Travel"] },
      }),
    );
    expect(mocks.createAvailability.mock.calls[0][0]).toMatchObject({ sports: ["Soccer"] });
  });

  it("a sport already on the profile comes first and is the one asked about", () => {
    asNewcomer([{ name: "Soccer", level: null }]);
    open();
    expect(sportChips().slice(0, 3)).toEqual(["Soccer", "Basketball", "Baseball"]);
    expect(sportChips()).toHaveLength(9);
    expect(screen.getByRole("button", { name: "Soccer", pressed: true })).toBeTruthy();
    expect(screen.getByRole("group", { name: "What's your soccer level?" })).toBeTruthy();
  });

  it("with no sport on the profile, the sport page they came through is the one preselected", () => {
    rememberSportContext("Pickleball");
    asNewcomer();
    open();
    expect(screen.getByRole("button", { name: "Pickleball", pressed: true })).toBeTruthy();
    expect(screen.getByRole("group", { name: "What's your pickleball level?" })).toBeTruthy();
  });

  it("running is asked as a pace, and a scale that already says how many to pick is not told twice", () => {
    asNewcomer();
    open();
    fireEvent.click(screen.getByRole("button", { name: "Running" }));
    expect(screen.getByRole("group", { name: "What's your running pace?" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Football" }));
    const football = screen.getByRole("group", { name: "What's your football level?" });
    expect(football.textContent).toContain("We'll save it to your profile.");
    expect(football.textContent).not.toContain("Pick one or more.");
    expect(football.textContent).toContain("you can choose more than one");
  });

  it("More options is not offered until the profile has a level: the full form could not save", () => {
    asNewcomer();
    const onMoreOptions = vi.fn();
    const view = render(sheet({ onMoreOptions }));
    expect(screen.queryByRole("button", { name: "More options" })).toBeNull();
    mocks.gate.canPost = true;
    mocks.gate.reason = null;
    view.rerender(sheet({ onMoreOptions }));
    fireEvent.click(screen.getByRole("button", { name: "More options" }));
    expect(onMoreOptions).toHaveBeenCalled();
  });

  it("the question stays for the whole opening, even once the saved level reaches this browser's profile", async () => {
    asNewcomer();
    mocks.createAvailability.mockRejectedValueOnce(new Error("network down"));
    const view = render(sheet());
    fireEvent.click(screen.getByRole("button", { name: "Basketball Rec League" }));
    fireEvent.click(screen.getByRole("button", { name: "Tomorrow" }));
    post();
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalled());
    // The save wrote this browser's copy: the profile now has the level, and the check passes.
    mocks.profile = LEVELED;
    mocks.gate.canPost = true;
    mocks.gate.reason = null;
    view.rerender(sheet());
    expect(screen.getByRole("group", { name: "What's your basketball level?" })).toBeTruthy();
    expect(sportChips()).toHaveLength(9);
    expect(screen.getByRole("button", { name: "Basketball", pressed: true })).toBeTruthy();
  });

  it("the sports keep their order for the whole opening: a saved sport does not jump to the front", async () => {
    asNewcomer();
    mocks.createAvailability.mockRejectedValueOnce(new Error("network down"));
    const view = render(sheet());
    const before = sportChips();
    fireEvent.click(screen.getByRole("button", { name: "Soccer" }));
    fireEvent.click(screen.getByRole("button", { name: "Soccer Rec League" }));
    fireEvent.click(screen.getByRole("button", { name: "Tomorrow" }));
    post();
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalled());
    // Saved, and this browser's copy now lists Soccer as the member's own sport.
    expect(sportChips()).toEqual(before);
    mocks.profile = { sports: [{ name: "Soccer", level: REC }], city: "" };
    view.rerender(sheet());
    expect(sportChips()).toEqual(before);
    expect(screen.getByRole("button", { name: "Soccer", pressed: true })).toBeTruthy();
  });

  it("a second sport saved in the same opening is saved by itself: the row says what else the profile holds", async () => {
    asNewcomer();
    mocks.createAvailability.mockRejectedValue(new Error("network down"));
    open();
    fireEvent.click(screen.getByRole("button", { name: "Basketball Rec League" }));
    fireEvent.click(screen.getByRole("button", { name: "Tomorrow" }));
    post();
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole("button", { name: "Soccer" }));
    fireEvent.click(screen.getByRole("button", { name: "Soccer Rec League" }));
    post();
    await waitFor(() => expect(mocks.save).toHaveBeenCalledTimes(2));
    // Nothing of what the sheet read when it opened goes with the save: this browser's copy is built from the row.
    expect(mocks.save.mock.calls[1][0]).toEqual({
      userId: "me",
      sport: "Soccer",
      level: REC_PICKED,
      replaces: [],
    });
  });

  it("a level this browser comes to know for another sport is drawn as picked, and can be taken off", async () => {
    // Tennis 4.0 was saved on another device while this sheet was open and asking.
    const TENNIS_40 = { system: "NTRP", tier: "4.0", tiers: ["4.0"] };
    asNewcomer();
    mocks.createAvailability.mockRejectedValueOnce(new Error("network down"));
    const onPosted = vi.fn();
    const view = render(sheet({ onPosted }));
    fireEvent.click(screen.getByRole("button", { name: "Basketball Rec League" }));
    fireEvent.click(screen.getByRole("button", { name: "Tomorrow" }));
    post();
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledTimes(1));
    // The save worked and brought this browser's copy up to the row: Tennis is in it now.
    mocks.profile = {
      sports: [
        { name: "Basketball", level: REC_PICKED },
        { name: "Tennis", level: TENNIS_40 },
      ],
      city: "",
    };
    view.rerender(sheet({ onPosted }));
    fireEvent.click(screen.getByRole("button", { name: "Tennis" }));
    const chip = (tier: string) => screen.getByRole("button", { name: `Tennis ${tier}` });
    expect(chip("4.0").getAttribute("aria-pressed")).toBe("true");
    // The member swaps it for 3.5. The save must be told that 4.0 may go, or it would keep it beside 3.5, post
    // both, and draw 4.0 as picked again.
    fireEvent.click(chip("3.5"));
    fireEvent.click(chip("4.0"));
    expect(chip("4.0").getAttribute("aria-pressed")).toBe("false");
    post();
    await waitFor(() => expect(onPosted).toHaveBeenCalled());
    expect(mocks.save).toHaveBeenCalledTimes(2);
    expect(mocks.save.mock.calls[1][0]).toMatchObject({
      sport: "Tennis",
      level: { system: "NTRP", tier: "3.5", tiers: ["3.5"] },
    });
    expect(mocks.save.mock.calls[1][0].replaces).toContain("4.0");
    expect(mocks.createAvailability.mock.calls[1][0]).toMatchObject({
      sports: ["Tennis"],
      skill_levels: { Tennis: "3.5" },
    });
  });

  it("a level shown from the profile and left as it is: nothing is saved, and nothing is told to go", async () => {
    const TENNIS_40 = { system: "NTRP", tier: "4.0", tiers: ["4.0"] };
    asNewcomer();
    mocks.createAvailability.mockRejectedValueOnce(new Error("network down"));
    const onPosted = vi.fn();
    const view = render(sheet({ onPosted }));
    fireEvent.click(screen.getByRole("button", { name: "Basketball Rec League" }));
    fireEvent.click(screen.getByRole("button", { name: "Tomorrow" }));
    post();
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledTimes(1));
    mocks.profile = {
      sports: [
        { name: "Basketball", level: REC_PICKED },
        { name: "Tennis", level: TENNIS_40 },
      ],
      city: "",
    };
    view.rerender(sheet({ onPosted }));
    fireEvent.click(screen.getByRole("button", { name: "Tennis" }));
    post();
    await waitFor(() => expect(onPosted).toHaveBeenCalled());
    // The profile already holds what is picked.
    expect(mocks.save).toHaveBeenCalledTimes(1);
    expect(mocks.createAvailability.mock.calls[1][0]).toMatchObject({
      sports: ["Tennis"],
      skill_levels: { Tennis: "4.0" },
    });
  });
});

describe("QuickAvailabilitySheet: before the profile is known", () => {
  beforeEach(() => {
    mocks.profile = { sports: [], city: "" };
    mocks.gate.canPost = false;
    mocks.gate.reason = "incomplete_profile";
    mocks.gate.missing = { name: false, sportLevel: true };
  });

  it("while the stored profile is being read: no question yet, and Post waits", () => {
    mocks.stored = { status: "loading", sports: null };
    open();
    expect(screen.getByRole("status", { name: "Loading your sports" })).toBeTruthy();
    expect(screen.queryByRole("group", { name: "Sport" })).toBeNull();
    expect(screen.queryByRole("group", { name: /What's your/ })).toBeNull();
    expect(screen.getByRole("button", { name: "Post availability" })).toHaveProperty(
      "disabled",
      true,
    );
    // The rest can be filled in meanwhile.
    expect(screen.getByRole("button", { name: "Tomorrow" })).toBeTruthy();
  });

  it("the first moment, before the read has started, already waits: no flash of a sheet that could post", () => {
    mocks.stored = { status: "idle", sports: null };
    open();
    expect(screen.getByRole("status", { name: "Loading your sports" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Post availability" })).toHaveProperty(
      "disabled",
      true,
    );
  });

  it("the profile could not be read: says so with Try again, and never asks as if there were no sport", () => {
    mocks.stored = { status: "failed", sports: null };
    open();
    const alert = screen.getByRole("alert");
    expect(alert.textContent).toContain("Couldn't load your sports.");
    expect(screen.queryByRole("group", { name: /What's your/ })).toBeNull();
    expect(screen.queryByRole("group", { name: "Sport" })).toBeNull();
    expect(screen.getByRole("button", { name: "Post availability" })).toHaveProperty(
      "disabled",
      true,
    );
    fireEvent.click(within(alert).getByRole("button", { name: "Try again" }));
    expect(mocks.retry).toHaveBeenCalledTimes(1);
    expect(mocks.save).not.toHaveBeenCalled();
  });

  it("the profile's own read failed as well: Try again brings the sports and the area back together", async () => {
    // Both reads failed in the same blip. The profile is not read again while the page stays.
    mocks.profileRowRead = false;
    mocks.stored = { status: "failed", sports: null };
    const view = render(sheet());
    const alert = screen.getByRole("alert");
    expect(alert.textContent).toContain("Couldn't load your sports.");
    // An empty Area is not said to be what the profile holds.
    expect(screen.queryByText("Add your area so players nearby can find you.")).toBeNull();
    expect(screen.getByText(/^Couldn't get your area from your profile\./)).toBeTruthy();
    fireEvent.click(within(alert).getByRole("button", { name: "Try again" }));
    expect(mocks.retry).toHaveBeenCalledTimes(1);
    mocks.stored = {
      status: "ok",
      sports: [{ name: "Tennis", level: { system: "NTRP", tier: "3.5" } }],
      city: "Buford",
    };
    view.rerender(sheet());
    expect(area().value).toBe("Buford");
    fireEvent.click(screen.getByRole("button", { name: "Tomorrow" }));
    post();
    await waitFor(() => expect(mocks.createAvailability).toHaveBeenCalled());
    expect(mocks.createAvailability.mock.calls[0][0]).toMatchObject({
      sports: ["Tennis"],
      skill_level: "3.5",
      city: "Buford",
    });
  });

  it("the stored profile has a level this browser's copy lacks: posts with it, asks nothing, saves nothing", async () => {
    mocks.stored = {
      status: "ok",
      sports: [{ name: "Tennis", level: { system: "NTRP", tier: "3.5" } }],
    };
    mocks.profile = { sports: [], city: "Buford, GA" };
    const onPosted = open();
    expect(sportChips()).toEqual(["Tennis"]);
    expect(screen.queryByRole("group", { name: /What's your/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Tomorrow" }));
    post();
    await waitFor(() => expect(onPosted).toHaveBeenCalled());
    expect(mocks.save).not.toHaveBeenCalled();
    expect(mocks.createAvailability.mock.calls[0][0]).toMatchObject({
      sports: ["Tennis"],
      skill_level: "3.5",
    });
    expect(mocks.toastError).not.toHaveBeenCalled();
  });

  it("the sports and the one picked stay put when the profile answers after the sheet's own look, in another order", async () => {
    const NTRP = { system: "NTRP", tier: "3.5" };
    mocks.gate.canPost = true;
    mocks.gate.reason = null;
    mocks.gate.missing = { name: false, sportLevel: false };
    mocks.profileLoaded = false;
    // The sheet's own look answers first: the main sport, then the rest.
    mocks.stored = {
      status: "ok",
      sports: [
        { name: "Tennis", level: NTRP },
        { name: "Soccer", level: REC },
      ],
    };
    const view = render(sheet());
    expect(sportChips()).toEqual(["Tennis", "Soccer"]);
    expect(screen.getByRole("button", { name: "Tennis", pressed: true })).toBeTruthy();
    // Then the profile itself, which lists the same sports the other way round.
    mocks.profile = {
      sports: [
        { name: "Soccer", level: REC },
        { name: "Tennis", level: NTRP },
      ],
      city: "Buford, GA",
    };
    mocks.profileLoaded = true;
    view.rerender(sheet());
    expect(sportChips()).toEqual(["Tennis", "Soccer"]);
    expect(screen.getByRole("button", { name: "Tennis", pressed: true })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Tomorrow" }));
    post();
    await waitFor(() => expect(mocks.createAvailability).toHaveBeenCalled());
    expect(mocks.createAvailability.mock.calls[0][0]).toMatchObject({
      sports: ["Tennis"],
      skill_level: "3.5",
      city: "Buford, GA",
    });
    expect(mocks.save).not.toHaveBeenCalled();
  });

  it("signed out (never opened that way): the sheet as it always was, and the gate refuses", async () => {
    mocks.user = null;
    mocks.gate.reason = "signed_out";
    mocks.gate.missing = { name: false, sportLevel: false };
    open();
    expect(mocks.useStored).toHaveBeenLastCalledWith(null, true);
    expect(sportChips()).toEqual(["Basketball"]);
    post();
    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith("Finish your player profile first."),
    );
    expect(mocks.createAvailability).not.toHaveBeenCalled();
  });
});

describe("QuickAvailabilitySheet: how others will see the post", () => {
  const follows = (first: Element, second: Element) =>
    !!(first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING);

  it("says it once, after the questions and before Post, with the name the profile holds", () => {
    mocks.profile = { ...LEVELED, name: "Dana Lee" };
    mocks.ownName = "Dana Lee";
    open();
    const notices = screen.getAllByTestId("seen-as");
    expect(notices).toHaveLength(1);
    expect(notices[0].getAttribute("data-context")).toBe("post");
    expect(notices[0].getAttribute("data-name")).toBe("Dana Lee");
    expect(follows(area(), notices[0])).toBe(true);
    expect(follows(notices[0], screen.getByRole("button", { name: "Post availability" }))).toBe(
      true,
    );
  });

  it("gives no name while the saved one is not known, so the notice says your name and never guesses", () => {
    // Until the row is read (and for good after a read that failed) the profile's name is a stand-in made from the
    // sign-in details, in the end the start of the email address. Nobody else sees that.
    mocks.profile = { ...LEVELED, name: "jane.doe83" };
    mocks.profileLoaded = false;
    const view = render(sheet());
    expect(screen.getByTestId("seen-as").getAttribute("data-name")).toBe("null");
    mocks.profileLoaded = true;
    mocks.profileRowRead = false;
    view.rerender(sheet());
    expect(screen.getByTestId("seen-as").getAttribute("data-name")).toBe("null");
    // The saved name, once known, is the one given.
    mocks.ownName = "Jane D";
    view.rerender(sheet());
    expect(screen.getByTestId("seen-as").getAttribute("data-name")).toBe("Jane D");
  });

  it("is there for a member who is also asked for a sport and level", () => {
    asNewcomer();
    open();
    expect(screen.getByRole("group", { name: "Sport" })).toBeTruthy();
    expect(screen.getByTestId("seen-as").getAttribute("data-context")).toBe("post");
  });

  // The notice ends a form that is longer than a phone's screen (measured: 600 px below the fold at 360 x 640), so
  // a member could pick a time and post without coming past it. One line beside the Post button, which never
  // scrolls away, says it too and leads to the notice.
  it("the line beside Post sits with the button, outside the part that scrolls", () => {
    mocks.profile = { ...LEVELED, name: "Dana Lee" };
    open();
    const pointer = screen.getByTestId("seen-as-pointer");
    const postButton = screen.getByRole("button", { name: "Post availability" });
    expect(screen.getAllByTestId("seen-as-pointer")).toHaveLength(1);
    expect(pointer.parentElement).toBe(postButton.parentElement);
    expect(follows(pointer, postButton)).toBe(true);
    const scroller = screen.getByTestId("seen-as").closest(".overflow-y-auto");
    expect(scroller).toBeTruthy();
    expect(scroller!.contains(pointer)).toBe(false);
    expect(scroller!.contains(postButton)).toBe(false);
  });

  it("the notice is left alone when the sheet opens, and each tap on the line calls it into view", () => {
    mocks.profile = { ...LEVELED, name: "Dana Lee" };
    open();
    const attention = () => screen.getByTestId("seen-as").getAttribute("data-attention");
    expect(attention()).toBe("0");
    fireEvent.click(screen.getByTestId("seen-as-pointer"));
    expect(attention()).toBe("1");
    fireEvent.click(screen.getByTestId("seen-as-pointer"));
    expect(attention()).toBe("2");
    // It leads to the notice and does nothing else: nothing is posted or saved.
    expect(mocks.createAvailability).not.toHaveBeenCalled();
    expect(mocks.save).not.toHaveBeenCalled();
  });

  it("a new opening starts over: the notice is not called into view by an earlier tap", () => {
    mocks.profile = { ...LEVELED, name: "Dana Lee" };
    const view = render(sheet({ open: true }));
    fireEvent.click(screen.getByTestId("seen-as-pointer"));
    expect(screen.getByTestId("seen-as").getAttribute("data-attention")).toBe("1");
    view.rerender(sheet({ open: false }));
    view.rerender(sheet({ open: true }));
    expect(screen.getByTestId("seen-as").getAttribute("data-attention")).toBe("0");
  });
});
