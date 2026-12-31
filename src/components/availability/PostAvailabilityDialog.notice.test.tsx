// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

/**
 * The full availability form says, above its fields, why saving would be refused and how to fix it.
 *
 * It must not say "add your sports and level" on the word of this browser's copy of the profile alone. A member with
 * a level who opens the form on a second phone has no copy there before its first read, and a profile that could not
 * be read is not a profile without a level. So a missing level is said only after the stored profile was read and
 * holds none.
 */
type Known = { name: string; level: { system: string; tier: string } | null };
const env = vi.hoisted(() => ({
  gate: {
    loading: false,
    canPost: false,
    reason: "incomplete_profile" as string | null,
    missing: { name: false, sportLevel: true },
    profilePending: false,
  },
  stored: { status: "idle", sports: null } as
    { status: "idle" | "loading" | "failed"; sports: null } | { status: "ok"; sports: Known[] },
  useStored: vi.fn(),
  toastError: vi.fn(),
  create: vi.fn(async () => "new-id"),
  /** The member's name as saved, or null while it is not known. */
  ownName: "Sam Okafor" as string | null,
  /** The profile's area and distance, and whether the profile has answered with them. */
  profile: { city: "Brooklyn, New York", searchRadiusMi: undefined as number | undefined },
  loaded: true,
  /** What use-posting-area.ts answers. */
  hidden: false,
  required: true,
  becomesCity: false,
  keepArea: vi.fn(),
  update: vi.fn(async () => {}),
}));

vi.mock("sonner", () => ({ toast: { error: env.toastError, success: vi.fn() } }));
vi.mock("@tanstack/react-router", () => ({
  Link: ({ to, children }: { to: string; children: React.ReactNode }) => (
    <a href={to}>{children}</a>
  ),
}));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ user: { id: "me" } }) }));
vi.mock("@/hooks/use-posting-area", () => ({
  usePostingArea: () => ({
    hidden: env.hidden,
    required: env.required,
    becomesCity: () => env.becomesCity,
    keep: env.keepArea,
  }),
}));
vi.mock("@/lib/availability-gate", () => ({
  useAvailabilityGate: () => env.gate,
  availabilityGateMessage: (reason: string, missing: { name: boolean; sportLevel: boolean }) =>
    `refused: ${reason} name=${missing.name} level=${missing.sportLevel}`,
}));
vi.mock("@/lib/profile-sport-level", () => ({
  useStoredSportLevels: (userId: string | undefined, enabled: boolean) => {
    env.useStored(userId, enabled);
    return { ...env.stored, retry: vi.fn() };
  },
}));
vi.mock("@/lib/user-prefs-store", () => ({
  // `profile.name` is never null: with no saved name it is a stand-in made from the sign-in details.
  useMyProfileState: () => ({
    profile: { name: "sam.okafor7", sports: [], ...env.profile },
    loaded: env.loaded,
    rowRead: env.ownName !== null,
    ownName: env.ownName,
  }),
  useDistanceUnit: () => "mi",
}));
vi.mock("@/lib/default-sports", () => ({ useDefaultSports: () => ({ sports: [] }) }));
vi.mock("@/lib/availability-conflicts", () => ({ useMyBusyBlocks: () => ({ data: [] }) }));
vi.mock("@/lib/availability", () => ({
  createAvailability: env.create,
  updateAvailability: env.update,
}));
vi.mock("@/components/availability/AvailabilitySchedulePicker", () => ({
  AvailabilitySchedulePicker: () => null,
}));
vi.mock("@/components/DistanceSlider", () => ({ DistanceSlider: () => null }));
vi.mock("@/components/profile/SeenAsNotice", () => ({
  SeenAsNotice: ({ context, name }: { context: string; name?: string | null }) => (
    <div
      data-testid="seen-as"
      data-context={context}
      data-name={name === undefined ? "(left out)" : String(name)}
    />
  ),
}));
vi.mock("@/components/availability/AvailabilityRequiredNotice", () => ({
  AvailabilityRequiredNotice: ({
    reason,
    missing,
    returnTo,
  }: {
    reason: string;
    missing: { name: boolean; sportLevel: boolean };
    returnTo: string;
  }) => (
    <p data-testid="notice">
      {reason} name={String(missing.name)} level={String(missing.sportLevel)} back={returnTo}
    </p>
  ),
}));

import type { PlayerAvailability } from "@/lib/availability";
import { PostAvailabilityDialog } from "./PostAvailabilityDialog";

const REC = { system: "Level", tier: "Rec League" };
const form = (initial?: PlayerAvailability) =>
  render(<PostAvailabilityDialog initial={initial} onClose={() => {}} onPosted={() => {}} />);
const notice = () => screen.queryByTestId("notice");

beforeEach(() => {
  env.gate = {
    loading: false,
    canPost: false,
    reason: "incomplete_profile",
    missing: { name: false, sportLevel: true },
    profilePending: false,
  };
  env.stored = { status: "idle", sports: null };
  env.ownName = "Sam Okafor";
  env.profile = { city: "Brooklyn, New York", searchRadiusMi: undefined };
  env.loaded = true;
  env.hidden = false;
  env.required = true;
  env.becomesCity = false;
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("the full availability form: why saving would be refused", () => {
  it("a missing level is not said while the stored profile is being read", () => {
    env.stored = { status: "loading", sports: null };
    form();
    expect(notice()).toBeNull();
    // It is asked for, for this member.
    expect(env.useStored).toHaveBeenLastCalledWith("me", true);
  });

  it("nor before that read has started", () => {
    form();
    expect(notice()).toBeNull();
  });

  it("nor when the stored profile could not be read: that is not a profile without a level", () => {
    env.stored = { status: "failed", sports: null };
    form();
    expect(notice()).toBeNull();
  });

  it("nor when the stored profile holds a level this browser's copy lacks", () => {
    env.stored = { status: "ok", sports: [{ name: "Tennis", level: REC }] };
    form();
    expect(notice()).toBeNull();
  });

  it("read, and it holds no level: says so, and a new post comes back to posting", () => {
    env.stored = { status: "ok", sports: [{ name: "Soccer", level: null }] };
    form();
    expect(notice()!.textContent).toBe(
      "incomplete_profile name=false level=true back=/availability?compose=quick",
    );
  });

  it("an edited post comes back to My availability", () => {
    env.stored = { status: "ok", sports: [] };
    form({ id: "a1", sports: ["Soccer"], time_slots: [] } as unknown as PlayerAvailability);
    expect(notice()!.textContent).toContain("level=true back=/availability");
    expect(notice()!.textContent).not.toContain("compose");
  });

  it("a missing name is said at once, and the level is added to it only when the read confirms it", () => {
    env.gate.missing = { name: true, sportLevel: true };
    env.stored = { status: "loading", sports: null };
    const view = form();
    expect(notice()!.textContent).toContain("name=true level=false");
    env.stored = { status: "ok", sports: [] };
    view.rerender(<PostAvailabilityDialog onClose={() => {}} onPosted={() => {}} />);
    expect(notice()!.textContent).toContain("name=true level=true");
  });

  // Before the stored profile answers, the copy usually has a name (from the sign-in details) and no level. A copy
  // with no name either is rare: those details would have to hold a blank one.
  it.each([
    ["no level", { name: false, sportLevel: true }],
    ["no name and no level", { name: true, sportLevel: true }],
  ])(
    "nothing about the profile is said on this browser's copy alone (%s), before the stored profile answers",
    (_what, missing) => {
      env.gate.missing = missing;
      env.gate.profilePending = true;
      env.stored = { status: "ok", sports: [] };
      form();
      expect(notice()).toBeNull();
    },
  );

  it("another profile is said at once, with no look at the stored sports", () => {
    env.gate.reason = "wrong_profile";
    env.gate.missing = { name: false, sportLevel: false };
    form();
    expect(notice()!.textContent).toContain("wrong_profile name=false level=false");
    expect(env.useStored).toHaveBeenLastCalledWith("me", false);
  });

  it("a member who may post sees no notice, and the stored sports are not read for it", () => {
    env.gate.canPost = true;
    env.gate.reason = null;
    env.gate.missing = { name: false, sportLevel: false };
    form();
    expect(notice()).toBeNull();
    expect(env.useStored).toHaveBeenLastCalledWith("me", false);
  });

  it("while the check itself loads: no notice and no read", () => {
    env.gate.loading = true;
    env.stored = { status: "ok", sports: [] };
    form();
    expect(notice()).toBeNull();
    expect(env.useStored).toHaveBeenLastCalledWith("me", false);
  });

  // A check still loading can already name a reason: "signed out" until the session is read, or a level this
  // browser's copy lacks. Neither is said before the check has its answer.
  it.each([
    ["signed_out", { name: false, sportLevel: false }],
    ["wrong_profile", { name: false, sportLevel: false }],
    ["incomplete_profile", { name: false, sportLevel: true }],
    ["incomplete_profile", { name: true, sportLevel: true }],
  ])("while the check loads, the reason it holds so far (%s) is not said", (reason, missing) => {
    env.gate.loading = true;
    env.gate.reason = reason;
    env.gate.missing = missing;
    form();
    expect(notice()).toBeNull();
  });

  it("saving stays refused without a level, whatever the notice shows: the form has no level question", () => {
    env.stored = { status: "failed", sports: null };
    form();
    fireEvent.click(screen.getByRole("button", { name: "Post" }));
    expect(env.toastError).toHaveBeenCalledWith(
      "refused: incomplete_profile name=false level=true",
    );
    expect(env.create).not.toHaveBeenCalled();
  });
});

describe("the full availability form: how others will see the post", () => {
  it("gives the notice the member's saved name", () => {
    form();
    const seenAs = screen.getByTestId("seen-as");
    expect(seenAs.getAttribute("data-context")).toBe("post");
    expect(seenAs.getAttribute("data-name")).toBe("Sam Okafor");
  });

  it("and no name while the saved one is not known: the profile's stand-in name is a guess", () => {
    env.ownName = null;
    form();
    expect(screen.getByTestId("seen-as").getAttribute("data-name")).toBe("null");
  });

  it("an edit shows no notice: it tells the people who showed interest, by the member's name", () => {
    form({ id: "a1", sports: ["Basketball"], time_slots: [] } as unknown as PlayerAvailability);
    expect(screen.queryByTestId("seen-as")).toBeNull();
  });
});

describe("the full availability form: where can you play?", () => {
  const MISSING = "Where can you play? Add a city or neighborhood.";
  const POST = {
    id: "a1",
    sports: ["Basketball"],
    time_slots: [],
    city: "Astoria",
    lat: 40.77,
    lng: -73.93,
    travel_radius_km: 16,
  } as unknown as PlayerAvailability;
  const area = () => screen.getByLabelText("Where can you play?") as HTMLInputElement;
  const press = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
  const pickBasketball = () => fireEvent.click(screen.getByText("Basketball"));
  const sent = (call: typeof env.create | typeof env.update) =>
    (call.mock.calls as unknown[][])[0].at(-1) as Record<string, unknown>;

  beforeEach(() => {
    env.gate.canPost = true;
    env.gate.reason = null;
    env.gate.missing = { name: false, sportLevel: false };
  });

  it("a new post starts from the profile's area and distance", async () => {
    env.profile.searchRadiusMi = 10;
    form();
    expect(area().value).toBe("Brooklyn, New York");
    pickBasketball();
    press("Post");
    await waitFor(() => expect(env.create).toHaveBeenCalled());
    expect(sent(env.create)).toMatchObject({ city: "Brooklyn, New York", travel_radius_km: 16 });
    await waitFor(() => expect(env.keepArea).toHaveBeenCalledWith("Brooklyn, New York"));
  });

  it("a profile that answers after the form opened still fills the area in, until the member types one", () => {
    env.profile.city = "";
    env.loaded = false;
    const view = form();
    expect(screen.getByRole("status").textContent).toBe("Getting your area from your profile…");
    env.profile.city = "Brooklyn";
    env.loaded = true;
    view.rerender(<PostAvailabilityDialog onClose={() => {}} onPosted={() => {}} />);
    expect(area().value).toBe("Brooklyn");
    fireEvent.change(area(), { target: { value: "Queens" } });
    env.profile.city = "Harlem";
    view.rerender(<PostAvailabilityDialog onClose={() => {}} onPosted={() => {}} />);
    expect(area().value).toBe("Queens");
  });

  it("without an area Post stops at the field", async () => {
    env.profile.city = "";
    form();
    pickBasketball();
    press("Post");
    expect(screen.getByRole("alert").textContent).toBe(MISSING);
    expect(document.activeElement).toBe(area());
    expect(env.create).not.toHaveBeenCalled();
    fireEvent.change(area(), { target: { value: "Brooklyn" } });
    press("Post");
    await waitFor(() => expect(env.create).toHaveBeenCalled());
  });

  it("an edit that leaves the area alone does not send it, so the post keeps its point", async () => {
    form(POST);
    expect(area().value).toBe("Astoria");
    press("Save");
    await waitFor(() => expect(env.update).toHaveBeenCalled());
    expect(sent(env.update)).not.toHaveProperty("city");
    expect(sent(env.update)).toMatchObject({ travel_radius_km: 16 });
  });

  it("an edit sends a changed area, and also the same one while the post has no point yet", async () => {
    form(POST);
    fireEvent.change(area(), { target: { value: "Harlem" } });
    press("Save");
    await waitFor(() => expect(env.update).toHaveBeenCalled());
    expect(sent(env.update)).toMatchObject({ city: "Harlem" });
    cleanup();
    env.update.mockClear();
    form({ ...POST, lat: null, lng: null });
    press("Save");
    await waitFor(() => expect(env.update).toHaveBeenCalled());
    expect(sent(env.update)).toMatchObject({ city: "Astoria" });
  });

  it("an old post without an area is asked for one, and is not given the profile's unasked", () => {
    form({ ...POST, city: null, lat: null, lng: null });
    expect(area().value).toBe("");
    press("Save");
    expect(screen.getByRole("alert").textContent).toBe(MISSING);
    expect(env.update).not.toHaveBeenCalled();
  });

  it("a member who may be a minor posts without one unless they type it, and is not urged to", async () => {
    env.required = false;
    env.loaded = false;
    const view = form();
    expect(screen.getByText("Optional. It is shown on your post.")).toBeTruthy();
    env.loaded = true;
    view.rerender(<PostAvailabilityDialog onClose={() => {}} onPosted={() => {}} />);
    // The profile has one: it does not go on the post by itself.
    expect(env.profile.city).not.toBe("");
    expect(area().value).toBe("");
    expect(screen.getByText("Optional. It is shown on your post.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Use my location" })).toBeNull();
    pickBasketball();
    press("Post");
    await waitFor(() => expect(env.create).toHaveBeenCalled());
    expect(sent(env.create)).toMatchObject({ city: "" });
  });

  it("a member whose location is hidden posts without an area", async () => {
    env.hidden = true;
    env.required = false;
    form();
    expect(screen.queryByLabelText("Where can you play?")).toBeNull();
    pickBasketball();
    press("Post");
    await waitFor(() => expect(env.create).toHaveBeenCalled());
    expect(sent(env.create)).toMatchObject({ city: null });
  });
});
