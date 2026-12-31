// @vitest-environment jsdom
/**
 * Profile setup, rendered with the real store, autosave and save: no form until the saved profile is read (an empty
 * one would be saved over it), a save sends only what the form shows differently from the row, and this device keeps a
 * copy only of what the server accepted. Supabase is a stub that records every write.
 */
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

type Basics = {
  name: string;
  username: string;
  avatar: string;
  avatarUrl?: string;
  city: string;
  bio: string;
};
const env = vi.hoisted(() => ({
  user: { id: "me", email: "sam.local@example.test", user_metadata: {} },
  row: null as Record<string, unknown> | null,
  readError: null as unknown,
  writeError: null as unknown,
  /** Each write of the row: how, and what it sent. */
  writes: [] as [string, Record<string, unknown>][],
  /** Holds back the answer to a write until it is released. */
  hold: null as Promise<void> | null,
  radius: null as null | ((mi: number | null) => void),
  /** The distance the slider shows. */
  offered: null as number | null,
  basics: null as null | { value: Basics; onChange: (patch: Partial<Basics>) => void },
}));

vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (opts: Record<string, unknown>) => ({
    options: opts,
    useSearch: () => ({}),
  }),
  useNavigate: () => vi.fn(),
}));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock("@/lib/analytics", () => ({ trackEvent: vi.fn() }));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ user: env.user, loading: false }) }));
vi.mock("@/lib/birthday-lock", () => ({ useMyBirthdayLock: () => ({ data: null }) }));
vi.mock("@/lib/player-stats", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/player-stats")>()),
  usePlayerActivityStats: () => ({ data: undefined }),
}));
vi.mock("@/components/child/GuardianProfileCard", () => ({
  useIsGuardianAccount: () => ({ isGuardian: false, loading: false }),
}));
vi.mock("@/lib/account-type", () => ({
  useAccountType: () => ({ accountType: "player", loading: false, refetch: vi.fn() }),
}));
vi.mock("@/components/DistanceSlider", () => ({
  DistanceSlider: (props: { valueMi: number | null; onChange: (mi: number | null) => void }) => {
    env.radius = props.onChange;
    env.offered = props.valueMi;
    return null;
  },
}));
vi.mock("@/components/LocationAutocomplete", () => ({ LocationAutocomplete: () => null }));
vi.mock("@/components/profile/ProfileBasicsFields", () => ({
  ProfileBasicsFields: (props: NonNullable<typeof env.basics>) => {
    env.basics = props;
    return null;
  },
}));
const write = async (kind: string, value: Record<string, unknown>) => {
  env.writes.push([kind, value]);
  await env.hold;
  if (env.writeError) return { data: null, error: env.writeError };
  if (kind === "update" && !env.row) return { data: [], error: null };
  env.row = { ...env.row, ...value };
  return { data: [{ ...env.row }], error: null };
};
vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    from: () => {
      const query = {
        select: () => query,
        eq: () => query,
        maybeSingle: async () => ({ data: env.readError ? null : env.row, error: env.readError }),
        update: (value: Record<string, unknown>) => ({
          eq: () => ({ select: async () => write("update", value) }),
        }),
        upsert: async (value: Record<string, unknown>) => write("upsert", value),
      };
      return query;
    },
    rpc: async () => ({ data: null, error: null }),
    auth: {
      getSession: async () => ({ data: { session: { user: { id: env.user.id } } }, error: null }),
    },
  },
}));

import { Route } from "@/routes/onboarding.welcome";
import { rememberSportContext } from "@/lib/sport-hubs";
import { DEFAULT_PREFS, getFeedPrefsSnapshot, setFeedPrefsFor } from "@/lib/user-prefs-store";

const Welcome = (Route as unknown as { options: { component: () => ReactNode } }).options.component;
const ME_USER = env.user;
const KEY = "openrun.profile.v2.me";
const soccer = { system: "Level", tier: "High School" };
const ROW = {
  display_name: "Saved Name",
  username: "saved",
  avatar_initials: "SN",
  bio: "Saved bio",
  city: "Austin",
  avatar_url: "https://x.test/saved.png",
  avatar_visibility: "public",
  cover_url: null,
  graduating_class: null,
  search_radius_mi: 30,
  links: [{ url: "https://hudl.com/saved", type: "hudl" }],
  sport: "Soccer",
  sport_levels: { Soccer: soccer },
};

const advance = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
const client = new QueryClient();
const page = () => (
  <QueryClientProvider client={client}>
    <Welcome />
  </QueryClientProvider>
);
async function open() {
  const shown = render(page());
  await advance(0);
  return shown;
}
async function change(patch: Partial<Basics>) {
  act(() => env.basics!.onChange(patch));
  await advance(1000);
}
const storedCopy = () => JSON.parse(window.localStorage.getItem(KEY) ?? "null");

beforeEach(async () => {
  // Loaded once with real timers, so a save never waits on a module.
  await import("@/lib/profile-payload");
  vi.useFakeTimers();
  window.localStorage.clear();
  window.sessionStorage.clear();
  setFeedPrefsFor("me", { ...DEFAULT_PREFS, preferredSports: ["Volleyball"], maxDistanceMi: 7 });
  Object.assign(env, {
    user: ME_USER,
    row: null,
    readError: null,
    writeError: null,
    writes: [],
    hold: null,
    radius: null,
    offered: null,
    basics: null,
  });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("profile setup and the saved profile", () => {
  it("shows no form when the saved profile could not be loaded, and Try again fills it", async () => {
    env.readError = { message: "permission denied for table profiles" };
    await open();
    expect(screen.getByRole("alert").textContent).toContain("Couldn't load your profile.");
    expect(document.body.textContent).not.toContain("permission denied");
    expect(env.basics).toBeNull();
    expect(screen.queryByRole("button", { name: "Continue" })).toBeNull();

    env.readError = null;
    env.row = { display_name: "Saved Name", bio: "Saved bio" };
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await advance(5000);
    expect(env.basics!.value).toMatchObject({ name: "Saved Name", bio: "Saved bio" });
    expect(env.writes).toEqual([]);
  });

  it("opens for a member without a row, and keeps a copy once the save is accepted", async () => {
    await open();
    expect(env.basics!.value.name).toBe("sam.local");
    await change({ name: "Sam" });
    expect(env.writes.map(([kind]) => kind)).toEqual(["update", "upsert"]);
    expect(env.writes[1]![1]).toMatchObject({
      id: "me",
      display_name: "Sam",
      username: "sam.local",
    });
    expect(storedCopy()).toMatchObject({ name: "Sam", username: "@sam.local" });
  });

  it("leaves no copy on this device after a refused save", async () => {
    env.writeError = { message: "minor_handle_unsafe" };
    await open();
    await change({ name: "Sam" });
    expect(env.writes).toHaveLength(1);
    expect(storedCopy()).toBeNull();
  });
});

describe("a save in profile setup", () => {
  it("stores what the form shows a new member: name, initials, username and sport", async () => {
    // As an account starts: a row with a name and initials only.
    env.row = Object.fromEntries(Object.keys(ROW).map((column) => [column, null]));
    Object.assign(env.row, { display_name: "sam.local", avatar_initials: "SA" });
    rememberSportContext("Tennis");
    await open();
    expect(env.basics!.value).toMatchObject({ name: "sam.local", username: "@sam.local" });
    expect(env.writes).toEqual([]);
    await change({ city: "Austin" });
    // No distance: nobody has chosen one yet, and it would hide games on Home.
    expect(env.writes).toEqual([
      ["update", { username: "sam.local", city: "Austin", sport: "Tennis" }],
    ]);
    expect(getFeedPrefsSnapshot()).toMatchObject({
      preferredSports: ["Tennis", "Volleyball"],
      maxDistanceMi: 7,
    });
  });

  it("fills in the name and initials of a row that has none", async () => {
    env.row = { ...ROW, display_name: null };
    await open();
    await change({ bio: "Edited" });
    expect(env.writes).toEqual([["update", { display_name: "sam.local", bio: "Edited" }]]);
    cleanup();
    env.row = { ...ROW, display_name: "Sam", avatar_initials: null };
    await open();
    await change({ bio: "Edited" });
    expect(env.writes.at(-1)).toEqual(["update", { avatar_initials: "SA", bio: "Edited" }]);
  });

  it("from a tab left open sends only what changed there, and leaves the feed alone", async () => {
    env.row = { ...ROW };
    await open();
    // Saved on another device since.
    Object.assign(env.row, { display_name: "Newer", city: "Dallas", avatar_url: null, links: [] });
    await change({ bio: "Edited" });
    expect(env.writes).toEqual([["update", { bio: "Edited" }]]);
    expect(env.row).toMatchObject({ display_name: "Newer", city: "Dallas" });
    expect(getFeedPrefsSnapshot()).toMatchObject({
      preferredSports: ["Volleyball"],
      maxDistanceMi: 7,
    });
  });

  it("sends an earlier value again when another device changed the row since", async () => {
    env.row = { ...ROW };
    await open();
    await change({ city: "Boston" });
    cleanup();
    env.row = { ...env.row, city: "Dallas" };
    await open();
    await change({ city: "Boston" });
    expect(env.writes).toEqual([
      ["update", { city: "Boston" }],
      ["update", { city: "Boston" }],
    ]);
    expect(env.row.city).toBe("Boston");
  });

  it("sends the columns of a refused save again", async () => {
    env.row = { ...ROW };
    await open();
    env.writeError = { message: "timeout" };
    await change({ city: "Boston" });
    env.writeError = null;
    await change({ city: "Austin", bio: "Edited" });
    expect(env.writes.at(-1)).toEqual(["update", { city: "Austin", bio: "Edited" }]);
  });

  it("writes nothing for Continue and double taps without a change", async () => {
    env.row = { ...ROW };
    await open();
    for (let tap = 0; tap < 4; tap++) {
      const button = screen.getByRole("button", { name: /^Continue/ });
      fireEvent.click(button);
      fireEvent.click(button);
      await advance(1000);
    }
    expect(env.writes).toEqual([]);
  });

  /** A member in setup for the first time: a row without sports, city or distance. */
  const newcomer = () => {
    env.row = { ...ROW, city: null, search_radius_mi: null, sport: null, sport_levels: {} };
  };
  const press = async (name: RegExp) => {
    fireEvent.click(screen.getByRole("button", { name }));
    await advance(0);
  };
  /** Past the sports, which ask for a level once, to "Where do you play?". */
  const toLocation = async () => {
    for (let step = 0; step < 3; step++) await press(/^Continue$/);
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Where do you play?");
  };

  it("takes the distance that is offered when the member goes on from there, on the profile and on Home", async () => {
    newcomer();
    await open();
    await toLocation();
    await advance(1000);
    expect(env.offered).toBe(10);
    expect(env.writes).toEqual([]);
    await press(/^Continue to feed$/);
    expect(env.writes).toEqual([["update", { search_radius_mi: 10 }]]);
    expect(getFeedPrefsSnapshot().maxDistanceMi).toBe(10);
  });

  it("saves a distance as soon as the slider is moved, and any distance as no limit on Home", async () => {
    newcomer();
    await open();
    await toLocation();
    act(() => env.radius!(25));
    await advance(1000);
    expect(env.writes).toEqual([["update", { search_radius_mi: 25 }]]);
    expect(getFeedPrefsSnapshot().maxDistanceMi).toBe(25);
    act(() => env.radius!(null));
    await advance(1000);
    expect(env.writes.at(-1)).toEqual(["update", { search_radius_mi: 12500 }]);
    expect(getFeedPrefsSnapshot().maxDistanceMi).toBeNull();
  });

  it("does not take the distance of whoever set up on this browser before", async () => {
    window.localStorage.setItem("openrun.default_radius_km", "80");
    newcomer();
    await open();
    await toLocation();
    expect(env.offered).toBe(10);
  });

  it("sends a radius set while the save that Continue started was still out", async () => {
    env.row = { ...ROW };
    await open();
    act(() => env.basics!.onChange({ bio: "Edited" }));
    for (let step = 0; step < 2; step++) {
      fireEvent.click(screen.getByRole("button", { name: /^Continue/ }));
      await advance(0);
    }
    let release!: () => void;
    env.hold = new Promise((r) => (release = r));
    fireEvent.click(screen.getByRole("button", { name: /^(Continue|Finish|Done|Go)/ }));
    await advance(0);
    expect(env.writes).toEqual([["update", { bio: "Edited" }]]);
    act(() => env.radius!(50));
    await advance(1000);
    expect(env.writes).toHaveLength(1);
    await act(async () => release());
    await advance(1000);
    expect(env.writes.slice(1)).toEqual([["update", { search_radius_mi: 50 }]]);
  });

  it("keeps the sports and links another device added since", async () => {
    env.row = { ...ROW, sport: null, sport_levels: {} };
    rememberSportContext("Tennis");
    await open();
    const link = { url: "https://x.com/there", type: "twitter" };
    Object.assign(env.row, {
      sport: "Soccer",
      sport_levels: { Soccer: soccer },
      links: [...ROW.links, link],
    });
    fireEvent.click(screen.getByRole("button", { name: "Remove link" }));
    await advance(1000);
    // The sport the setup suggested is this form's own change, the primary one too.
    expect(env.row).toMatchObject({ sport: "Tennis", sport_levels: { Soccer: soccer } });
    expect(env.row!.links).toEqual([link]);
    expect(storedCopy().sports.map((s: { name: string }) => s.name)).toEqual(["Tennis", "Soccer"]);
  });

  it("never saves what one account typed for the next one", async () => {
    env.row = { ...ROW };
    const { rerender } = await open();
    await change({ city: "Boston" });
    env.user = { id: "kid", email: "kid@example.test", user_metadata: {} };
    env.row = { ...ROW, display_name: "Kid", city: "Paris" };
    rerender(page());
    await advance(0);
    expect(env.basics!.value).toMatchObject({ name: "Kid", city: "Paris" });
    await change({ bio: "Edited" });
    expect(env.writes.at(-1)).toEqual(["update", { bio: "Edited" }]);
  });
});
