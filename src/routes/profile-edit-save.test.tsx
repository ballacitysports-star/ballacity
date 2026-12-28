// @vitest-environment jsdom
/**
 * Edit profile, rendered with the real store, autosave and save: the form opens only on the saved profile, opening it
 * writes nothing, and a save sends only what the member changed: to the row, to the open availability posts and to the
 * feed's preferences. Supabase is a stub that records every write and lets a session change its own row only.
 */
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

type Basics = {
  name: string;
  username: string;
  city: string;
  bio: string;
  avatarUrl?: string;
  birthday: string;
};
type Sports = { name: string; level?: unknown; positions?: string[] }[];
const env = vi.hoisted(() => ({
  user: { id: "me", email: "sam.local@example.test", user_metadata: {} },
  /** Whose session the client holds: not always the page's account, right after a switch. */
  session: "me" as string,
  row: null as Record<string, unknown> | null,
  readError: null as unknown,
  /** The next writes' errors, in order. */
  writeErrors: [] as unknown[],
  writes: [] as unknown[][],
  basics: null as null | { value: Basics; onChange: (patch: Partial<Basics>) => void },
  sports: null as null | { sports: Sports; onChange: (next: Sports) => void },
  location: null as null | { onChange: (patch: { searchRadiusMi: number }) => void },
  /** The signed-in member's availability posts. */
  posts: [] as Record<string, unknown>[],
}));

vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (opts: Record<string, unknown>) => ({
    options: opts,
    useSearch: () => ({}),
  }),
  useNavigate: () => vi.fn(),
  Link: ({ children }: { children: ReactNode }) => <a href="#">{children}</a>,
}));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock("@/hooks/use-auth", () => ({
  useAuth: () => ({ user: env.user, loading: false }),
  getCurrentUser: async () => env.user,
}));
vi.mock("@/lib/player-stats", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/player-stats")>()),
  usePlayerActivityStats: () => ({ data: undefined }),
}));
vi.mock("@/lib/user-avatars", () => ({ invalidateUserAvatar: vi.fn() }));
vi.mock("@/lib/availability", () => ({
  listMyAvailabilities: vi.fn(async () => env.posts),
  updateAvailability: vi.fn(async () => {}),
}));
vi.mock("@/lib/org-store", () => ({ useMyOrgs: () => [] }));
vi.mock("@/lib/trainer-orgs.functions", () => ({ listTrainerOrgs: async () => [] }));
vi.mock("@/lib/account-profiles", () => ({
  useMyProfiles: () => ({ active: { kind: "player" }, loading: false }),
}));
vi.mock("@/lib/birthday-lock", () => ({ useMyBirthdayLock: () => ({ data: null }) }));
vi.mock("@/lib/auth-return", () => ({ useAuthSearchHere: () => ({}) }));
vi.mock("@/components/OrgCard", () => ({ OrgCard: () => null }));
vi.mock("@/components/profile/ProfileBasicsFields", () => ({
  ProfileBasicsFields: (props: NonNullable<typeof env.basics>) => {
    env.basics = props;
    return <p>{props.value.name}</p>;
  },
}));
vi.mock("@/components/sports/SportPicker", () => ({
  SportPicker: (props: NonNullable<typeof env.sports>) => {
    env.sports = props;
    return null;
  },
}));
vi.mock("@/components/profile/ProfileSportsFields", () => ({ ProfileSportsFields: () => null }));
vi.mock("@/components/profile/ProfileLocationFields", () => ({
  ProfileLocationFields: (props: NonNullable<typeof env.location>) => {
    env.location = props;
    return null;
  },
}));
vi.mock("@/integrations/supabase/client", () => {
  const write = (kind: string, table: string, value: Record<string, unknown>) => {
    env.writes.push([kind, table, value]);
    const mine = env.session === "me";
    const refused = kind === "upsert" && !mine ? { message: "row-level security" } : null;
    const error = env.writeErrors.shift() ?? refused;
    const found = mine && (kind === "upsert" || env.row !== null);
    if (!error && found) env.row = { ...env.row, ...value };
    const answer = { data: error || !found ? null : [{ ...env.row }], error };
    return Object.assign(Promise.resolve(answer), {
      eq: () => ({ select: async () => answer }),
    });
  };
  return {
    supabase: {
      from: (table: string) => {
        const query = {
          select: () => query,
          eq: () => query,
          maybeSingle: async () =>
            env.readError
              ? { data: null, error: env.readError }
              : { data: env.row && { ...env.row }, error: null },
          update: (value: Record<string, unknown>) => write("update", table, value),
          upsert: (value: Record<string, unknown>) => write("upsert", table, value),
        };
        return query;
      },
      rpc: async (name: string, args?: unknown) => {
        if (name === "get_my_birthday") return { data: "1990-01-02", error: null };
        env.writes.push(["rpc", name, args]);
        return { data: null, error: null };
      },
      auth: {
        getSession: async () => ({ data: { session: { user: { id: env.session } } }, error: null }),
      },
    },
  };
});

import { Route } from "@/routes/profile.edit";
import { listMyAvailabilities, updateAvailability } from "@/lib/availability";
import { invalidateUserAvatar } from "@/lib/user-avatars";
import { DEFAULT_PREFS, getFeedPrefsSnapshot, setFeedPrefsFor } from "@/lib/user-prefs-store";

const EditProfile = (Route as unknown as { options: { component: () => ReactNode } }).options
  .component;
const ME_USER = env.user;
const KEY = "openrun.profile.v2.me";
const soccer = { system: "Level", tier: "High School" };
const ROW = {
  display_name: "New Name",
  username: "new",
  avatar_initials: "NN",
  bio: "New bio",
  city: "Austin",
  avatar_url: "https://x.test/new.png",
  avatar_visibility: "public",
  cover_url: null,
  graduating_class: null,
  search_radius_mi: 30,
  links: [{ url: "https://hudl.com/new", type: "hudl" }],
  sport: "Soccer",
  sport_levels: { Soccer: soccer },
};

/** An open post that lists a sport no device but the one it was made on knows: it has no level. */
const POST = {
  id: "post",
  user_id: "me",
  status: "open",
  sports: ["Soccer", "Running"],
  skill_level: "High School",
  skill_levels: {},
  city: "Austin",
  travel_radius_km: 48,
};
/** What the saves so far changed on the member's posts. */
const postChanges = () => vi.mocked(updateAvailability).mock.calls;

const advance = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
async function open() {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <EditProfile />
    </QueryClientProvider>,
  );
  await advance(0);
}
/** One change by the member, and the wait after which it is saved by itself. */
async function change(patch: Partial<Basics>) {
  act(() => env.basics!.onChange(patch));
  await advance(1000);
}
async function changeSports(next: Sports) {
  act(() => env.sports!.onChange(next));
  await advance(1000);
}
const storedCopy = () => JSON.parse(window.localStorage.getItem(KEY) ?? "null");

beforeEach(async () => {
  // Loaded once with real timers, so a save never waits on a module.
  await import("@/lib/profile-payload");
  await import("@/lib/availability-sync");
  vi.useFakeTimers();
  window.localStorage.clear();
  Object.assign(env, { row: { ...ROW }, readError: null, basics: null, sports: null });
  Object.assign(env, { user: ME_USER, session: "me", posts: [POST], location: null });
  setFeedPrefsFor("me", { ...DEFAULT_PREFS, preferredSports: ["Tennis"], maxDistanceMi: 7 });
  env.writeErrors = [];
  env.writes = [];
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.useRealTimers();
});

describe("opening Edit profile", () => {
  it("on a device with an old copy shows the saved profile and writes nothing, on leaving neither", async () => {
    window.localStorage.setItem(
      KEY,
      JSON.stringify({ name: "Old Name", bio: "Old bio", links: [], sports: [{ name: "Tennis" }] }),
    );
    render(
      <QueryClientProvider client={new QueryClient()}>
        <EditProfile />
      </QueryClientProvider>,
    );
    expect(screen.getByRole("status").textContent).toContain("Loading your profile…");
    expect(env.basics).toBeNull();
    await advance(5000);
    expect(env.basics!.value).toMatchObject({ name: "New Name", bio: "New bio" });
    cleanup();
    await advance(5000);
    expect(env.writes).toEqual([]);
  });

  it("says so when the profile could not be loaded, and Try again opens it", async () => {
    window.localStorage.setItem(KEY, JSON.stringify({ name: "Old Name" }));
    env.readError = { message: "permission denied for table profiles" };
    await open();
    expect(screen.getByRole("alert").textContent).toContain("Couldn't load your profile.");
    expect(document.body.textContent).not.toContain("permission denied");
    expect(env.basics).toBeNull();

    env.readError = null;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await advance(5000);
    expect(env.basics!.value.name).toBe("New Name");
    expect(env.writes).toEqual([]);
  });
});

describe("a save in Edit profile", () => {
  it("sends only what changed since the last one", async () => {
    await open();
    await change({ bio: "Edited" });
    expect(env.writes).toEqual([["update", "profiles", { bio: "Edited" }]]);
    expect(storedCopy()).toMatchObject({ name: "New Name", bio: "Edited" });
    expect(invalidateUserAvatar).not.toHaveBeenCalled();

    await change({ name: "Edited Name" });
    expect(env.writes.slice(1)).toEqual([["update", "profiles", { display_name: "Edited Name" }]]);
    expect(invalidateUserAvatar).toHaveBeenCalledWith("me");
  });

  it("sends the columns of a failed save again, even when they are back to what they were", async () => {
    await open();
    env.writeErrors = [{ message: "timeout" }];
    await change({ bio: "Edited" });
    expect(storedCopy().bio).toBe("New bio");
    await change({ bio: "New bio" });
    expect(env.writes).toEqual([
      ["update", "profiles", { bio: "Edited" }],
      ["update", "profiles", { bio: "New bio" }],
    ]);
  });

  it("saves a new birthday through its own routine, and nothing else", async () => {
    await open();
    await change({ birthday: "1991-03-04" });
    expect(env.writes).toEqual([
      ["update", "profiles", { id: "me" }],
      ["rpc", "set_my_birthday", { _dob: "1991-03-04" }],
    ]);
  });

  it("does not save a birthday for whoever is signed in when the member's own row is refused", async () => {
    await open();
    env.writeErrors = [{ message: "permission denied" }];
    await change({ birthday: "1991-03-04" });
    expect(env.writes).toEqual([["update", "profiles", { id: "me" }]]);
  });

  it("keeps positions on this device, with nothing to send", async () => {
    await open();
    await changeSports([{ name: "Soccer", level: soccer, positions: ["Goalkeeper"] }]);
    expect(env.writes).toEqual([]);
    expect(listMyAvailabilities).not.toHaveBeenCalled();
    expect(getFeedPrefsSnapshot().maxDistanceMi).toBe(7);
    expect(storedCopy().sports).toEqual([
      { name: "Soccer", level: soccer, positions: ["Goalkeeper"] },
    ]);
  });

  it("saves the whole profile for a member who has no row yet", async () => {
    env.row = null;
    await open();
    await change({ bio: "First bio" });
    expect(env.writes.map(([kind]) => kind)).toEqual(["update", "upsert", "rpc"]);
    expect(env.writes[1]![2]).toMatchObject({
      id: "me",
      display_name: "sam.local",
      bio: "First bio",
    });
  });

  it("removes a photo that is not shown to everyone for good", async () => {
    env.row = { ...ROW, avatar_visibility: "members" };
    await open();
    await change({ avatarUrl: undefined });
    expect(env.writes).toEqual([
      ["update", "profiles", { avatar_url: null }],
      ["update", "profiles", { avatar_url: "" }],
    ]);
  });
});

describe("what a save changes beside the profile", () => {
  it("nothing when only the bio changed, on a phone left open with an older city, sports and radius", async () => {
    await open();
    env.posts = [{ ...POST, city: "Dallas", sports: ["Tennis"], travel_radius_km: 10 }];
    await change({ bio: "Edited" });
    expect(env.writes).toEqual([["update", "profiles", { bio: "Edited" }]]);
    expect(listMyAvailabilities).not.toHaveBeenCalled();
    expect(getFeedPrefsSnapshot()).toMatchObject({ preferredSports: ["Tennis"], maxDistanceMi: 7 });
  });

  it("only the city on the open posts when the city changed", async () => {
    await open();
    env.posts = [{ ...POST, sports: ["Tennis"], travel_radius_km: 10 }];
    await change({ city: "Dallas" });
    expect(postChanges()).toEqual([["post", { city: "Dallas" }]]);
    expect(getFeedPrefsSnapshot().maxDistanceMi).toBe(7);
  });

  it("the radius on the open posts and in the feed when the radius changed", async () => {
    await open();
    act(() => env.location!.onChange({ searchRadiusMi: 10 }));
    await advance(1000);
    expect(postChanges()).toEqual([["post", { travel_radius_km: 16 }]]);
    expect(getFeedPrefsSnapshot()).toMatchObject({
      preferredSports: ["Tennis"],
      maxDistanceMi: 10,
    });
  });

  it("a changed level's skill, and not the post's other sport this device does not know", async () => {
    await open();
    expect(env.sports!.sports.map((s) => s.name)).toEqual(["Soccer"]);
    await changeSports([{ name: "Soccer", level: { system: "Level", tier: "Rec League" } }]);
    expect(postChanges()).toEqual([["post", { skill_level: "Rec League" }]]);
  });

  it("nothing on the posts when the save was refused, and the change with the save that is accepted", async () => {
    await open();
    env.writeErrors = [{ message: "timeout" }];
    await change({ city: "Dallas" });
    expect(listMyAvailabilities).not.toHaveBeenCalled();
    await change({ bio: "Edited" });
    expect(postChanges()).toEqual([["post", { city: "Dallas" }]]);
  });

  it("a removed sport the row never held, only while the row is still this session's", async () => {
    window.localStorage.setItem(
      KEY,
      JSON.stringify({ sports: [{ name: "Soccer", level: soccer }, { name: "Running" }] }),
    );
    await open();
    env.session = "parent";
    await changeSports([{ name: "Soccer", level: soccer }]);
    expect(listMyAvailabilities).not.toHaveBeenCalled();

    env.session = "me";
    await change({ bio: "Edited" });
    expect(postChanges()).toEqual([["post", { sports: ["Soccer"] }]]);
  });
});

describe("the username", () => {
  it("cleared here stays cleared, with no name made from the email in its place", async () => {
    await open();
    await change({ username: "" });
    expect(env.writes).toEqual([["update", "profiles", { username: null }]]);
    cleanup();
    await open();
    expect(env.basics!.value.username).toBe("");
    expect(env.writes).toHaveLength(1);
  });
});

it("positions changed right before another account takes over stay with the account they belong to", async () => {
  const client = new QueryClient();
  const page = () => (
    <QueryClientProvider client={client}>
      <EditProfile />
    </QueryClientProvider>
  );
  const { rerender } = render(page());
  await advance(0);
  act(() => env.sports!.onChange([{ name: "Soccer", level: soccer, positions: ["Goalkeeper"] }]));
  env.user = { id: "kid", email: "kid@example.test", user_metadata: {} };
  env.session = "kid";
  rerender(page());
  await advance(5000);
  expect(storedCopy().sports[0].positions).toEqual(["Goalkeeper"]);
  const kid = JSON.parse(window.localStorage.getItem("openrun.profile.v2.kid") ?? "{}");
  expect(JSON.stringify(kid)).not.toContain("Goalkeeper");
  expect(env.writes).toEqual([]);
  expect(listMyAvailabilities).not.toHaveBeenCalled();
});
