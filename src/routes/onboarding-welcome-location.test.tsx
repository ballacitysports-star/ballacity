// @vitest-environment jsdom
/**
 * Setup's last step for a player, "Where do you play?", with its real fields and its real save. One tap on "Use my
 * location" also finds the name of the city. A member who goes on while it is still being looked up used to lose it,
 * and was then asked again where they play, by the first post they made.
 */
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const env = vi.hoisted(() => ({
  navigate: vi.fn(),
  user: { id: "me", app_metadata: {} },
  profile: {} as Record<string, unknown>,
  /** What each save sent. */
  sent: [] as { city?: string }[],
  /** Answers the lookup of the city's name. */
  cityIs: null as null | ((city: string | null) => void),
}));

vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (opts: Record<string, unknown>) => ({
    options: opts,
    useSearch: () => ({}),
  }),
  useNavigate: () => env.navigate,
}));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock("@/lib/analytics", () => ({ trackEvent: vi.fn() }));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ user: env.user, loading: false }) }));
vi.mock("@/lib/birthday-lock", () => ({ useMyBirthdayLock: () => ({ data: null }) }));
vi.mock("@/components/child/GuardianProfileCard", () => ({
  useIsGuardianAccount: () => ({ isGuardian: false, loading: false }),
}));
vi.mock("@/lib/account-type", () => ({
  useAccountType: () => ({ accountType: "player", loading: false, refetch: vi.fn() }),
}));
vi.mock("@/lib/user-prefs-store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/user-prefs-store")>()),
  useMyProfileState: () => ({ profile: env.profile, saved: env.profile, failed: false }),
  setProfileOverrides: vi.fn(),
}));
vi.mock("@/lib/profile-payload", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/profile-payload")>()),
  saveProfileChanges: async (_client: unknown, _row: unknown, columns: object) => {
    env.sent.push(columns);
  },
}));
vi.mock("@/lib/area-point", () => ({
  cityAt: () => new Promise((resolve) => (env.cityIs = resolve)),
}));
vi.mock("@/components/profile/ProfileBasicsFields", () => ({ ProfileBasicsFields: () => null }));
vi.mock("@/components/sports/SportPicker", () => ({ SportPicker: () => null }));
vi.mock("@/components/profile/ProfileSportsFields", () => ({ ProfileSportsFields: () => null }));
vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    auth: {
      getSession: async () => ({ data: { session: { user: { id: "me" } } }, error: null }),
    },
  },
}));

import { Route } from "@/routes/onboarding.welcome";
import { __resetViewerLocationForTests } from "@/lib/geo";
import { DEFAULT_PREFS, getFeedPrefsSnapshot, setFeedPrefsFor } from "@/lib/user-prefs-store";

const OnboardingWelcome = (Route as unknown as { options: { component: () => ReactNode } }).options
  .component;

const button = (name: string) => screen.getByRole("button", { name });
const press = (name: string) => act(async () => void fireEvent.click(button(name)));
const city = () => screen.getByRole("textbox", { name: "City" }) as HTMLInputElement;
const wait = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
const cityIs = (name: string | null) => act(async () => env.cityIs!(name));

/** Opens setup and goes to its last step. */
async function openLocationStep() {
  const { unmount } = render(
    <QueryClientProvider client={new QueryClient()}>
      <OnboardingWelcome />
    </QueryClientProvider>,
  );
  await press("Continue");
  await press("Continue");
  screen.getByRole("heading", { name: "Where do you play?" });
  return unmount;
}

beforeEach(() => {
  vi.useFakeTimers();
  env.sent = [];
  env.cityIs = null;
  env.profile = {
    name: "Sam",
    username: "sam",
    avatar: "S",
    birthday: "1990-01-01",
    sports: [{ name: "Soccer", level: { system: "Level", tier: "Rec League" } }],
    links: [],
  };
  window.localStorage.clear();
  setFeedPrefsFor("me", DEFAULT_PREFS);
  __resetViewerLocationForTests();
  // jsdom scrolls nothing, and the slider measures its thumb.
  vi.stubGlobal("scrollTo", vi.fn());
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.stubGlobal("navigator", {
    language: "en-US",
    languages: ["en-US"],
    onLine: true,
    geolocation: {
      getCurrentPosition: (ok: PositionCallback) =>
        ok({ coords: { latitude: 40.68, longitude: -73.94 } } as GeolocationPosition),
      watchPosition: () => 1,
      clearWatch: () => {},
    },
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe("setup: going on while the city is being looked up", () => {
  it("waits for it and saves it with the distance", async () => {
    await openLocationStep();
    await press("Use my location");
    screen.getByText("Finding your city…");
    await press("Continue to feed");
    // Nothing is sent, and nothing can be pressed twice.
    expect(env.sent).toEqual([]);
    expect(button("Working…")).toHaveProperty("disabled", true);
    expect(button("Back")).toHaveProperty("disabled", true);
    expect(env.navigate).not.toHaveBeenCalled();
    await cityIs("Brooklyn, New York");
    expect(env.sent).toEqual([{ city: "Brooklyn, New York", search_radius_mi: 10 }]);
    expect(env.navigate).toHaveBeenCalledTimes(1);
  });

  it("goes on without it after three seconds", async () => {
    await openLocationStep();
    await press("Use my location");
    await press("Continue to feed");
    // The debounce saves what is there meanwhile.
    await wait(2_900);
    expect(env.navigate).not.toHaveBeenCalled();
    await wait(200);
    expect(env.sent).toEqual([{ search_radius_mi: 10 }]);
    expect(env.navigate).toHaveBeenCalledTimes(1);
  });

  it("goes on at once when the place has no name", async () => {
    await openLocationStep();
    await press("Use my location");
    await press("Continue to feed");
    await cityIs(null);
    expect(env.sent).toEqual([{ search_radius_mi: 10 }]);
    expect(env.navigate).toHaveBeenCalledTimes(1);
  });

  it("a city typed meanwhile is the one that is saved", async () => {
    await openLocationStep();
    await press("Use my location");
    fireEvent.change(city(), { target: { value: "Queens" } });
    await press("Continue to feed");
    expect(env.sent).toEqual([{ city: "Queens", search_radius_mi: 10 }]);
    expect(env.navigate).toHaveBeenCalledTimes(1);
    await cityIs("Brooklyn, New York");
    expect(city().value).toBe("Queens");
  });

  it("a city they took out again does not come back", async () => {
    await openLocationStep();
    await press("Use my location");
    await cityIs("Brooklyn, New York");
    expect(city().value).toBe("Brooklyn, New York");
    fireEvent.change(city(), { target: { value: "" } });
    await press("Continue to feed");
    expect(env.sent.at(-1)).toMatchObject({ search_radius_mi: 10 });
    expect(env.sent.some((columns) => columns.city)).toBe(false);
  });

  it("nobody who left is taken anywhere when the wait is over", async () => {
    const leave = await openLocationStep();
    await press("Use my location");
    await press("Continue to feed");
    leave();
    await cityIs("Brooklyn, New York");
    await wait(5_000);
    expect(env.navigate).not.toHaveBeenCalled();
    // The distance they had confirmed was saved as they left.
    expect(env.sent).toEqual([{ search_radius_mi: 10 }]);
  });
});

describe("setup: a member who comes back", () => {
  it("keeps the distance that setup used to save for everybody, and Home's filter with it", async () => {
    env.profile = { ...env.profile, city: "Queens", searchRadiusMi: 9 };
    await openLocationStep();
    // Home has no limit, so that is what it says, and not the nearest stop to a distance nobody chose.
    screen.getByText("Show games at any distance");
    await press("Continue to feed");
    expect(env.sent).toEqual([]);
    expect(getFeedPrefsSnapshot()).toMatchObject({ maxDistanceMi: null });
    expect(env.navigate).toHaveBeenCalledTimes(1);
  });

  it("a new member is offered 10 miles, for Home as well", async () => {
    await openLocationStep();
    screen.getByText("Show games within 10 mi");
    await press("Continue to feed");
    expect(env.sent).toEqual([{ search_radius_mi: 10 }]);
    expect(getFeedPrefsSnapshot()).toMatchObject({ maxDistanceMi: 10 });
  });
});
