// @vitest-environment jsdom
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

/**
 * What onboarding's save writes into the feed's copy, rendered with the real store: the sports it added to the
 * copy's sports and a changed radius as the copy's distance, on the copy as it is when written, for the signed-in
 * account. A save that changed neither writes nothing there.
 * The screen's other parts (fields, shell, account lookups) are stubbed; the save runs as its autosave runs it.
 */
const env = vi.hoisted(() => ({
  navigate: vi.fn(),
  toastError: vi.fn(),
  // Stable across renders, as the real hooks' values are (a new object each render would loop the screen's effects).
  user: { id: "me" },
  profile: {
    name: "Sam",
    username: "sam",
    avatar: "S",
    city: "",
    bio: "",
    searchRadiusMi: 10,
    sports: [{ name: "Soccer" }, { name: "Tennis" }],
    links: [],
  },
  /** The account the browser client holds. */
  clientUserId: "me",
  /** What the saved row holds: nothing, for a new member. */
  saved: {} as Record<string, unknown>,
  /** What the screen last passed to useAutosave: the value and its save. */
  autosave: null as null | { value: unknown; save: (value: unknown) => Promise<void> },
  /** Runs while the profile row's save is out, before the rest of the screen's save. */
  duringProfileSave: null as null | (() => void),
}));

vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (opts: Record<string, unknown>) => ({
    options: opts,
    useSearch: () => ({}),
  }),
  useNavigate: () => env.navigate,
}));
vi.mock("sonner", () => ({ toast: { error: env.toastError, success: vi.fn() } }));
vi.mock("@/lib/analytics", () => ({ trackEvent: vi.fn() }));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ user: env.user, loading: false }) }));
vi.mock("@/lib/birthday-lock", () => ({ useMyBirthdayLock: () => ({ data: null }) }));
vi.mock("@/components/child/GuardianProfileCard", () => ({
  useIsGuardianAccount: () => ({ isGuardian: false, loading: false }),
}));
vi.mock("@/lib/account-type", () => ({
  useAccountType: () => ({ accountType: "player", loading: false, refetch: vi.fn() }),
}));
// The real store, feed copy included, but for the profile itself.
vi.mock("@/lib/user-prefs-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/user-prefs-store")>();
  return {
    ...actual,
    useMyProfileState: () => ({ profile: env.profile, saved: env.saved, loaded: true }),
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
vi.mock("@/hooks/use-autosave", () => ({
  useAutosave: (options: NonNullable<typeof env.autosave>) => {
    env.autosave = options;
    return { status: "saved", flush: vi.fn(async () => true) };
  },
}));
vi.mock("@/lib/sport-hubs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/sport-hubs")>()),
  readSportContext: () => null,
  clearSportContext: vi.fn(),
}));
vi.mock("@/components/SaveStatus", () => ({ SaveStatus: () => null }));
vi.mock("@/components/ui/loading-state", () => ({ LoadingState: () => null }));
vi.mock("@/components/onboarding/OnboardingShell", () => ({
  OnboardingShell: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));
vi.mock("@/components/PrimaryCTA", () => ({
  PrimaryCTA: ({ children }: { children: ReactNode }) => <button type="button">{children}</button>,
}));
vi.mock("@/components/profile/ProfileFormPrimitives", () => ({
  Section: ({ children }: { children: ReactNode }) => <section>{children}</section>,
  validateBirthday: () => null,
}));
vi.mock("@/components/profile/ProfileBasicsFields", () => ({ ProfileBasicsFields: () => null }));
vi.mock("@/components/profile/ProfileSportsFields", () => ({ ProfileSportsFields: () => null }));
vi.mock("@/components/profile/ProfileLocationFields", () => ({
  ProfileLocationFields: () => null,
}));
vi.mock("@/components/sports/SportPicker", () => ({ SportPicker: () => null }));
vi.mock("@/components/profile/ProfileLinksFields", () => ({
  ProfileLinksFields: () => null,
  cleanProfileLinks: (l: unknown) => l,
  validateProfileUrl: () => null,
}));
vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    // The sports and links as saved, which a save reads again before it changes them.
    from: () => {
      const data = env.saved.sports ? { sport: "Soccer", sport_levels: {}, links: [] } : null;
      const query = {
        select: () => query,
        eq: () => query,
        maybeSingle: async () => ({ data, error: null }),
      };
      return query;
    },
    auth: {
      getSession: async () => ({
        data: { session: { user: { id: env.clientUserId } } },
        error: null,
      }),
    },
  },
}));

import { Route } from "@/routes/onboarding.welcome";
import { saveProfileChanges } from "@/lib/profile-payload";
import {
  DEFAULT_PREFS,
  getFeedPrefsOwner,
  getFeedPrefsSnapshot,
  normalizeFeedPrefs,
  setFeedPrefsFor,
  setFeedPrefsWhileClientHolds,
  type FeedPrefs,
} from "@/lib/user-prefs-store";

const OnboardingWelcome = (Route as unknown as { options: { component: () => ReactNode } }).options
  .component;

const PREFS_KEY = "openrun.feedPrefs.v1";

/** Runs the screen's save as its autosave does, and returns whether the save went through. */
async function save(): Promise<boolean> {
  const autosave = env.autosave!;
  let saved = false;
  await act(async () => {
    saved = await autosave.save(autosave.value).then(
      () => true,
      () => false,
    );
  });
  return saved;
}

/** Renders onboarding, then runs its save. */
async function renderAndSave(): Promise<boolean> {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <OnboardingWelcome />
    </QueryClientProvider>,
  );
  return save();
}

/** The copy this browser stores, with the account it was last synced for. */
const storedCopy = () => JSON.parse(window.localStorage.getItem(PREFS_KEY) ?? "null") as unknown;

/** A saved view in the feed's copy. */
const view = (id: string) => ({
  id,
  name: id,
  filters: { ...DEFAULT_PREFS, sortBy: "soonest" as const },
  createdAt: "2026-11-01T10:00:00.000Z",
});
/**
 * This account's copy, as its first read of its saved row sets it, with every field away from the defaults:
 * Basketball, 40 mi, km, soonest first, free games only, games it hosts, the urgent section hidden, and the second of
 * its two views applied.
 */
const MY_COPY = normalizeFeedPrefs({
  ...DEFAULT_PREFS,
  preferredSports: ["Basketball"],
  maxDistanceMi: 40,
  distanceUnit: "km",
  sortBy: "soonest",
  moneyFilter: "free",
  mineFilter: "hosting",
  sections: { showUrgent: false, showForYou: true },
  savedViews: [view("my-view"), view("my-view-2")],
  activeViewId: "my-view-2",
});
/** MY_COPY after the save: the save's sports added to the copy's, and the radius (10 mi) as the distance. */
const MY_COPY_SAVED = {
  ...MY_COPY,
  preferredSports: ["Soccer", "Tennis", "Basketball"],
  maxDistanceMi: 10,
};

beforeEach(() => {
  env.autosave = null;
  env.duringProfileSave = null;
  env.saved = {};
  env.clientUserId = "me";
  window.localStorage.clear();
  // A feed copy never synced for any account.
  setFeedPrefsFor(null, DEFAULT_PREFS);
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("onboarding: what the save writes into the feed's copy", () => {
  it("adds the save's sports to the copy's sports and sets the copy's distance to the save's radius", async () => {
    // While the profile row's save is out, the feed's first read for this account answers with this account's row.
    env.duringProfileSave = () => setFeedPrefsFor("me", MY_COPY);
    expect(await renderAndSave()).toBe(true);
    expect(setFeedPrefsWhileClientHolds).toHaveBeenCalledTimes(1);
    expect(setFeedPrefsWhileClientHolds).toHaveBeenCalledWith("me", expect.any(Function));
    expect(getFeedPrefsOwner()).toBe("me");
    // The whole copy as it is when written, as stored: only its sports and distance change.
    expect(storedCopy()).toEqual({ ...MY_COPY_SAVED, syncedFor: "me" });
    expect(normalizeFeedPrefs(getFeedPrefsSnapshot())).toEqual(MY_COPY_SAVED);
    expect(env.toastError).not.toHaveBeenCalled();
  });

  it("writes nothing when the same save runs again: the feed's own sports and distance stay", async () => {
    expect(await renderAndSave()).toBe(true);
    // The feed's read sets the copy to this account's row; the same save runs again ("Continue" without a change).
    setFeedPrefsFor("me", MY_COPY);
    expect(await save()).toBe(true);
    expect(saveProfileChanges).toHaveBeenCalledTimes(1);
    expect(setFeedPrefsWhileClientHolds).toHaveBeenCalledTimes(1);
    expect(normalizeFeedPrefs(getFeedPrefsSnapshot())).toEqual(MY_COPY);
  });

  it("adds only the sport the saved profile did not have, and leaves the distance with a radius already saved", async () => {
    env.saved = { sports: [{ name: "Soccer" }], searchRadiusMi: 10 };
    env.duringProfileSave = () => setFeedPrefsFor("me", MY_COPY);
    expect(await renderAndSave()).toBe(true);
    expect(normalizeFeedPrefs(getFeedPrefsSnapshot())).toEqual({
      ...MY_COPY,
      preferredSports: ["Tennis", "Basketball"],
    });
  });

  it("writes what an earlier save could not write, with the next one", async () => {
    setFeedPrefsFor("me", MY_COPY);
    env.clientUserId = "other";
    expect(await renderAndSave()).toBe(true);
    expect(normalizeFeedPrefs(getFeedPrefsSnapshot())).toEqual(MY_COPY);
    env.clientUserId = "me";
    expect(await save()).toBe(true);
    expect(normalizeFeedPrefs(getFeedPrefsSnapshot())).toEqual(MY_COPY_SAVED);
    expect(await save()).toBe(true);
    expect(setFeedPrefsWhileClientHolds).toHaveBeenCalledTimes(2);
  });

  it("writes only the save's sports, never a stored string split into letters, when the copy's sports are not a list", async () => {
    for (const sports of ["Golf", null, {}]) {
      cleanup();
      window.localStorage.clear();
      setFeedPrefsFor(null, { ...MY_COPY, preferredSports: sports } as unknown as FeedPrefs);
      expect(await renderAndSave(), JSON.stringify(sports)).toBe(true);
      expect(env.toastError).not.toHaveBeenCalled();
      expect(storedCopy(), JSON.stringify(sports)).toEqual({
        ...MY_COPY,
        preferredSports: ["Soccer", "Tennis"],
        maxDistanceMi: 10,
        syncedFor: "me",
      });
    }
  });
});
