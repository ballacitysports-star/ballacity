// @vitest-environment jsdom
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

/**
 * WP 4.1: "Complete my profile" -> Done (or Back) returns to posting. The edit screen leaves through `returnTo` with
 * `nav({ href })`, which keeps the `?compose=quick` the availability page opens the quick sheet from; without
 * `returnTo` both go to the profile as before. Rendered, not read from source: Done after a successful save, Back
 * (with and without the unsaved-changes confirm), and a failed save that stays put.
 *
 * Also what the screen's save writes into the feed's copy, with the real store: the sports and the distance changed
 * here, set on the copy as it is when written, for the signed-in account and only while the browser client holds it.
 */
const env = vi.hoisted(() => ({
  search: {} as { returnTo?: string },
  navigate: vi.fn(),
  flush: vi.fn(async () => true),
  saveStatus: "saved" as string,
  // Stable across renders, as the real hooks' values are (a new object each render would loop the screen's effects).
  user: { id: "me" },
  profile: {
    name: "Sam",
    username: "sam",
    avatar: "S",
    city: "",
    bio: "",
    searchRadiusMi: 12,
    sports: [],
    links: [],
  },
  orgs: [],
  profiles: { active: { kind: "player" }, loading: false },
  /** What the screen last passed to useAutosave: the value and its save (the screen's persist). */
  autosave: null as null | { value: unknown; save: (value: unknown) => Promise<void> },
  /** The account the browser client holds, which getSession answers with. */
  clientUserId: "me" as string | null,
  /** Runs while the profile row's save is out, before the rest of the screen's save. */
  duringProfileSave: null as null | (() => void),
}));

vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (opts: Record<string, unknown>) => ({
    options: opts,
    useSearch: () => env.search,
  }),
  useNavigate: () => env.navigate,
  Link: ({ children }: { children: ReactNode }) => <a href="#">{children}</a>,
}));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock("@/hooks/use-auth", () => ({
  useAuth: () => ({ user: env.user, loading: false }),
  getCurrentUser: async () => env.user,
}));
// The real store, feed copy included, but for the profile itself.
vi.mock("@/lib/user-prefs-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/user-prefs-store")>();
  return {
    ...actual,
    useMyProfileState: () => ({ profile: env.profile, loaded: true, failed: false }),
    setProfileOverrides: vi.fn(),
    setFeedPrefsWhileClientHolds: vi.fn(actual.setFeedPrefsWhileClientHolds),
  };
});
vi.mock("@/lib/profile-payload", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/profile-payload")>()),
  saveProfileChanges: vi.fn(async () => {
    env.duringProfileSave?.();
  }),
}));
vi.mock("@/lib/availability-sync", () => ({ syncAvailabilitiesFromProfile: vi.fn(async () => 0) }));
vi.mock("@/lib/org-store", () => ({ useMyOrgs: () => env.orgs }));
vi.mock("@/lib/trainer-orgs.functions", () => ({ listTrainerOrgs: async () => [] }));
vi.mock("@/lib/account-profiles", () => ({
  useMyProfiles: () => env.profiles,
}));
vi.mock("@/lib/birthday-lock", () => ({ useMyBirthdayLock: () => ({ data: null }) }));
vi.mock("@/lib/auth-return", () => ({ useAuthSearchHere: () => ({}) }));
vi.mock("@/hooks/use-autosave", () => ({
  useAutosave: (options: NonNullable<typeof env.autosave>) => {
    env.autosave = options;
    return { status: env.saveStatus, flush: env.flush };
  },
}));
vi.mock("@/components/SaveStatus", () => ({ SaveStatus: () => null }));
vi.mock("@/components/OrgCard", () => ({ OrgCard: () => null }));
vi.mock("@/components/profile/ProfileBasicsFields", () => ({
  ProfileBasicsFields: ({
    value,
    onChange,
  }: {
    value: { name: string };
    onChange: (patch: { bio: string }) => void;
  }) => (
    <button type="button" onClick={() => onChange({ bio: "New bio" })}>
      Change bio of {value.name}
    </button>
  ),
}));
vi.mock("@/components/profile/ProfileSportsFields", () => ({ ProfileSportsFields: () => null }));
vi.mock("@/components/profile/ProfileLocationFields", () => ({
  ProfileLocationFields: ({
    onChange,
  }: {
    onChange: (patch: { searchRadiusMi: number }) => void;
  }) => (
    <button type="button" onClick={() => onChange({ searchRadiusMi: 14 })}>
      Change radius
    </button>
  ),
}));
vi.mock("@/components/sports/SportPicker", () => ({ SportPicker: () => null }));
vi.mock("@/components/profile/ProfileLinksFields", () => ({
  ProfileLinksFields: () => null,
  cleanProfileLinks: (l: unknown) => l,
  validateProfileUrl: () => null,
}));
vi.mock("@/components/profile/ProfileFormPrimitives", () => ({
  Section: ({ right, children }: { right?: ReactNode; children: ReactNode }) => (
    <section>
      {right}
      {children}
    </section>
  ),
  Field: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  Input: () => null,
  Toggle: () => null,
  validateBirthday: () => null,
}));
vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    auth: {
      getSession: async () => ({
        data: { session: env.clientUserId ? { user: { id: env.clientUserId } } : null },
        error: null,
      }),
    },
  },
}));

import { Route } from "@/routes/profile.edit";
import { AVAILABILITY_POST_RETURN } from "@/lib/profile-return";
import {
  DEFAULT_PREFS,
  getFeedPrefsOwner,
  getFeedPrefsSnapshot,
  normalizeFeedPrefs,
  setFeedPrefsFor,
  setFeedPrefsWhileClientHolds,
} from "@/lib/user-prefs-store";
import { syncAvailabilitiesFromProfile } from "@/lib/availability-sync";
import { saveProfileChanges } from "@/lib/profile-payload";

const EditProfile = (Route as unknown as { options: { component: () => ReactNode } }).options
  .component;

const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
const page = () => (
  <QueryClientProvider client={qc}>
    <EditProfile />
  </QueryClientProvider>
);
const show = () => render(page());

const doneButton = () => screen.getAllByRole("button", { name: /Done/ })[0];

const PREFS_KEY = "openrun.feedPrefs.v1";

beforeEach(() => {
  env.search = {};
  env.flush.mockResolvedValue(true);
  env.saveStatus = "saved";
  env.autosave = null;
  env.clientUserId = "me";
  env.duringProfileSave = null;
  // A feed copy never synced for any account.
  setFeedPrefsFor(null, DEFAULT_PREFS);
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.restoreAllMocks();
});

describe("profile edit: leaving", () => {
  it("Done, after the save, goes back to posting with the quick sheet flag", async () => {
    env.search = { returnTo: AVAILABILITY_POST_RETURN };
    show();
    fireEvent.click(doneButton());
    await waitFor(() =>
      expect(env.navigate).toHaveBeenCalledWith({ href: "/availability?compose=quick" }),
    );
    expect(env.flush).toHaveBeenCalled();
    expect(env.navigate).not.toHaveBeenCalledWith({ to: "/profile" });
  });

  it("Back goes back to posting too", () => {
    env.search = { returnTo: AVAILABILITY_POST_RETURN };
    show();
    fireEvent.click(screen.getByRole("button", { name: "Back to profile" }));
    expect(env.navigate).toHaveBeenCalledWith({ href: "/availability?compose=quick" });
  });

  it("Back with unsaved changes asks first, then goes back to posting", () => {
    env.search = { returnTo: AVAILABILITY_POST_RETURN };
    env.saveStatus = "error";
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    show();
    fireEvent.click(screen.getByRole("button", { name: "Back to profile" }));
    expect(confirm).toHaveBeenCalled();
    expect(env.navigate).toHaveBeenCalledWith({ href: "/availability?compose=quick" });
  });

  it("Back with unsaved changes, answered No, stays", () => {
    env.search = { returnTo: AVAILABILITY_POST_RETURN };
    env.saveStatus = "error";
    vi.spyOn(window, "confirm").mockReturnValue(false);
    show();
    fireEvent.click(screen.getByRole("button", { name: "Back to profile" }));
    expect(env.navigate).not.toHaveBeenCalled();
  });

  it("Done with a failed save stays on the screen", async () => {
    env.search = { returnTo: AVAILABILITY_POST_RETURN };
    env.flush.mockResolvedValue(false);
    show();
    fireEvent.click(doneButton());
    await waitFor(() => expect(env.flush).toHaveBeenCalled());
    expect(env.navigate).not.toHaveBeenCalled();
  });

  it("without returnTo, Done and Back go to the profile as before", async () => {
    show();
    fireEvent.click(doneButton());
    await waitFor(() => expect(env.navigate).toHaveBeenCalledWith({ to: "/profile" }));
    env.navigate.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "Back to profile" }));
    expect(env.navigate).toHaveBeenCalledWith({ to: "/profile" });
  });
});

/** A saved view in the feed's copy. */
const view = (id: string) => ({
  id,
  name: id,
  filters: { ...DEFAULT_PREFS, sortBy: "soonest" as const },
  createdAt: "2026-11-01T10:00:00.000Z",
});
/** Another account's copy (C's): no sports, paid games only, 40 mi, and C's saved view applied. */
const C_COPY = normalizeFeedPrefs({
  ...DEFAULT_PREFS,
  maxDistanceMi: 40,
  moneyFilter: "paid",
  savedViews: [view("c-view")],
  activeViewId: "c-view",
});
/**
 * This account's copy, as its first read of its saved row sets it, with every field away from the defaults: Soccer,
 * 10 mi, km, soonest first, free games only, games it hosts, the urgent section hidden, and the second of its two
 * views applied.
 */
const MY_COPY = normalizeFeedPrefs({
  ...DEFAULT_PREFS,
  preferredSports: ["Soccer"],
  maxDistanceMi: 10,
  distanceUnit: "km",
  sortBy: "soonest",
  moneyFilter: "free",
  mineFilter: "hosting",
  sections: { showUrgent: false, showForYou: true },
  savedViews: [view("my-view"), view("my-view-2")],
  activeViewId: "my-view-2",
});

/** Runs the screen's save as its autosave does. */
async function save() {
  const autosave = env.autosave!;
  await act(async () => {
    await autosave.save(autosave.value);
  });
}
/** Picks Tennis in the screen's feed sports, then saves. */
async function pickTennisAndSave() {
  fireEvent.click(screen.getByRole("button", { name: /Tennis/ }));
  await save();
}

describe("profile edit: what the save writes into the feed's copy", () => {
  it("sets the sports picked and the distance changed here on the copy as it is when written, for the signed-in account", async () => {
    // When the screen opened, the copy was C's. While the profile row's save is out (as when the save runs as the
    // screen closes), the feed's first read for this account answers with this account's row.
    setFeedPrefsFor("C", C_COPY);
    env.duringProfileSave = () => setFeedPrefsFor("me", MY_COPY);
    show();
    fireEvent.click(screen.getByRole("button", { name: "Change radius" }));
    await pickTennisAndSave();
    expect(setFeedPrefsWhileClientHolds).toHaveBeenCalledTimes(1);
    expect(setFeedPrefsWhileClientHolds).toHaveBeenCalledWith("me", expect.any(Function));
    expect(getFeedPrefsOwner()).toBe("me");
    // The whole copy, as stored: this account's views, active view, filters and sections stay, only the sports and
    // the distance change, and none of C's copy comes back.
    expect(JSON.parse(window.localStorage.getItem(PREFS_KEY) ?? "null")).toEqual({
      ...MY_COPY,
      preferredSports: ["Tennis"],
      sportsPicked: true,
      maxDistanceMi: 14,
      syncedFor: "me",
    });
    expect(normalizeFeedPrefs(getFeedPrefsSnapshot())).toEqual({
      ...MY_COPY,
      preferredSports: ["Tennis"],
      sportsPicked: true,
      maxDistanceMi: 14,
    });
    expect(JSON.stringify(getFeedPrefsSnapshot())).not.toContain("c-view");
  });

  it("changes only the distance when only the radius changed here", async () => {
    show();
    // Another list than the one this screen was filled with: this save does not bring the older one back.
    setFeedPrefsFor("me", MY_COPY);
    fireEvent.click(screen.getByRole("button", { name: "Change radius" }));
    await save();
    expect(normalizeFeedPrefs(getFeedPrefsSnapshot())).toEqual({ ...MY_COPY, maxDistanceMi: 14 });
  });

  it("changes only the sports when only they were picked here, and nothing on the next save", async () => {
    setFeedPrefsFor("me", MY_COPY);
    show();
    await pickTennisAndSave();
    expect(getFeedPrefsSnapshot()).toMatchObject({
      preferredSports: ["Soccer", "Tennis"],
      maxDistanceMi: 10,
    });
    // Only the feed's sports changed: no profile is saved, so nothing else is.
    expect(saveProfileChanges).not.toHaveBeenCalled();
    expect(syncAvailabilitiesFromProfile).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: /Change bio/ }));
    await save();
    expect(saveProfileChanges).toHaveBeenCalledTimes(1);
    expect(setFeedPrefsWhileClientHolds).toHaveBeenCalledTimes(1);
  });

  it("writes nothing when only the bio changed", async () => {
    setFeedPrefsFor("me", MY_COPY);
    show();
    fireEvent.click(screen.getByRole("button", { name: /Change bio/ }));
    await save();
    expect(saveProfileChanges).toHaveBeenCalledTimes(1);
    expect(setFeedPrefsWhileClientHolds).not.toHaveBeenCalled();
    expect(syncAvailabilitiesFromProfile).not.toHaveBeenCalled();
    expect(normalizeFeedPrefs(getFeedPrefsSnapshot())).toEqual(MY_COPY);
  });

  it("Reset picks every sport", async () => {
    setFeedPrefsFor("me", MY_COPY);
    show();
    fireEvent.click(screen.getByRole("button", { name: "Reset" }));
    await save();
    expect(getFeedPrefsSnapshot()).toMatchObject({ preferredSports: [], sportsPicked: true });
  });

  it("leaves the copy as it is when the browser client no longer holds the account, and the rest of the save goes on", async () => {
    setFeedPrefsFor("C", C_COPY);
    env.clientUserId = "other";
    show();
    fireEvent.click(screen.getByRole("button", { name: "Change radius" }));
    await pickTennisAndSave();
    expect(setFeedPrefsWhileClientHolds).toHaveBeenCalledWith("me", expect.any(Function));
    expect(getFeedPrefsOwner()).toBe("C");
    expect(normalizeFeedPrefs(getFeedPrefsSnapshot())).toEqual(C_COPY);
    expect(syncAvailabilitiesFromProfile).toHaveBeenCalledTimes(1);
    expect(syncAvailabilitiesFromProfile).toHaveBeenCalledWith("me", { searchRadiusMi: 14 });

    // The next save writes what this one could not, though it only changed the bio, and the one after it nothing.
    setFeedPrefsFor("me", MY_COPY);
    env.clientUserId = "me";
    fireEvent.click(screen.getByRole("button", { name: /Change bio/ }));
    await save();
    expect(normalizeFeedPrefs(getFeedPrefsSnapshot())).toEqual({
      ...MY_COPY,
      preferredSports: ["Tennis"],
      sportsPicked: true,
      maxDistanceMi: 14,
    });
    await save();
    expect(setFeedPrefsWhileClientHolds).toHaveBeenCalledTimes(2);
  });
});

it("opens a new form when another account's profile takes the place of this one", () => {
  const { rerender } = show();
  screen.getByRole("button", { name: "Change bio of Sam" });
  const before = { user: env.user, profile: env.profile };
  Object.assign(env, { user: { id: "kid" }, profile: { ...env.profile, name: "Kid" } });
  rerender(page());
  Object.assign(env, before);
  screen.getByRole("button", { name: "Change bio of Kid" });
});
