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
  /** The member's stored date of birth. */
  birthday: "1990-01-02",
  readError: null as unknown,
  /** The next writes' errors, in order. */
  writeErrors: [] as unknown[],
  /** Holds back the answers to writes until it is released. */
  hold: null as Promise<void> | null,
  writes: [] as unknown[][],
  basics: null as null | { value: Basics; onChange: (patch: Partial<Basics>) => void },
  sports: null as null | { sports: Sports; onChange: (next: Sports) => void },
  location: null as null | { onChange: (patch: { searchRadiusMi: number }) => void },
  /** The module that updates the posts cannot be loaded. */
  syncGone: false,
  /** The signed-in member's availability posts. */
  posts: [] as Record<string, unknown>[],
  /** Where the page goes: leaving the editor is a call of this. */
  navigate: vi.fn(),
}));

vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (opts: Record<string, unknown>) => ({
    options: opts,
    useSearch: () => ({}),
  }),
  useNavigate: () => env.navigate,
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
vi.mock("@/lib/availability-sync", async (importOriginal) => {
  const { syncAvailabilitiesFromProfile } =
    await importOriginal<typeof import("@/lib/availability-sync")>();
  return {
    get syncAvailabilitiesFromProfile() {
      if (env.syncGone) throw new Error("Failed to fetch dynamically imported module");
      return syncAvailabilitiesFromProfile;
    },
  };
});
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
    const answered = async () => {
      await env.hold;
      return answer;
    };
    return Object.assign(answered(), { eq: () => ({ select: answered }) });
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
        if (name === "get_my_birthday") return { data: env.birthday, error: null };
        env.writes.push(["rpc", name, args]);
        return { data: null, error: null };
      },
      auth: {
        getSession: async () => ({ data: { session: { user: { id: env.session } } }, error: null }),
      },
    },
  };
});

import { toast } from "sonner";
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
/** What the database answers when another member has the username. */
const TAKEN = {
  code: "23505",
  message: 'duplicate key value violates unique constraint "profiles_username_key"',
};
const OFFLINE = { message: "TypeError: Failed to fetch" };
const NO_CONNECTION = "We couldn't connect. Check your internet connection and try again.";
/** What the pill under the title says. */
const pill = () =>
  screen
    .getAllByRole("status")
    .map((el) => el.textContent)
    .join(" ");
/** Presses "Done". What it says comes once the saves under way are answered. */
const pressDone = () => fireEvent.click(screen.getAllByRole("button", { name: "Done" })[0]!);
/** Holds back the answers to the writes from here on. Returns what lets them through. */
function holdWrites() {
  let release!: () => void;
  env.hold = new Promise((r) => (release = r));
  return async () => {
    env.hold = null;
    await act(async () => release());
    await advance(1000);
  };
}

beforeEach(async () => {
  // Loaded once with real timers, so a save never waits on a module.
  await import("@/lib/profile-payload");
  await import("@/lib/availability-sync");
  vi.useFakeTimers();
  window.localStorage.clear();
  Object.assign(env, { row: { ...ROW }, readError: null, basics: null, sports: null });
  Object.assign(env, { user: ME_USER, session: "me", posts: [POST], location: null });
  setFeedPrefsFor("me", { ...DEFAULT_PREFS, preferredSports: ["Tennis"], maxDistanceMi: 7 });
  env.syncGone = false;
  env.birthday = "1990-01-02";
  env.writeErrors = [];
  env.writes = [];
  env.hold = null;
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

describe("sports and links another device changed since the form was opened", () => {
  const rec = { system: "Level", tier: "Rec League" };
  const ntrp = { system: "NTRP", tier: "4.0" };
  const names = () => storedCopy().sports.map((s: { name: string }) => s.name);
  const elsewhere = (value: Record<string, unknown>) => (env.row = { ...env.row, ...value });
  const type = async (label: string, url: string) => {
    fireEvent.click(screen.getByRole("button", { name: label }));
    const fields = document.querySelectorAll('input[placeholder$="..."], input[placeholder*="/"]');
    fireEvent.change(fields[fields.length - 1]!, { target: { value: url } });
    await advance(1000);
  };
  const urls = () => (env.row!.links as { url: string }[]).map((l) => l.url);

  it("a level changed here keeps the sport added there, on this device and in later saves too", async () => {
    await open();
    elsewhere({ sport_levels: { Soccer: soccer, Tennis: ntrp } });
    await changeSports([{ name: "Soccer", level: rec }]);
    expect(env.row).toMatchObject({
      sport: "Soccer",
      sport_levels: { Soccer: rec, Tennis: ntrp },
    });
    expect(names()).toEqual(["Soccer", "Tennis"]);
    // The open form does not know it, which is not the same as having removed it.
    expect(env.sports!.sports.map((s) => s.name)).toEqual(["Soccer"]);
    await changeSports([{ name: "Soccer", level: soccer, positions: ["Goalkeeper"] }]);
    expect(env.row!.sport_levels).toEqual({ Soccer: soccer, Tennis: ntrp });
    await changeSports([{ name: "Soccer", level: soccer, positions: ["Defender"] }]);
    expect(names()).toEqual(["Soccer", "Tennis"]);
  });

  it("a level changed here leaves this device its positions and its sports without a level", async () => {
    env.row = { ...ROW, sport_levels: { Soccer: soccer, Tennis: ntrp } };
    const copy = [
      { name: "Soccer", level: soccer, positions: ["Goalkeeper"] },
      { name: "Tennis", level: ntrp, positions: ["Singles"] },
      { name: "Golf", level: null },
    ];
    window.localStorage.setItem(KEY, JSON.stringify({ sports: copy }));
    await open();
    await changeSports(
      env.sports!.sports.map((s) => (s.name === "Soccer" ? { ...s, level: rec } : s)),
    );
    expect(env.row!.sport_levels).toEqual({ Soccer: rec, Tennis: ntrp });
    expect(storedCopy().sports).toEqual([{ ...copy[0], level: rec }, copy[1], copy[2]]);
  });

  it("a sport added here and one added there are both kept, and neither level goes back", async () => {
    await open();
    elsewhere({ sport_levels: { Soccer: rec, Tennis: ntrp } });
    const golf = { system: "Self-rated", tier: "Casual" };
    await changeSports([...env.sports!.sports, { name: "Golf", level: golf }]);
    expect(env.row!.sport_levels).toEqual({ Soccer: rec, Golf: golf, Tennis: ntrp });
    expect(storedCopy().sports[0]).toMatchObject({ name: "Soccer", level: rec });
  });

  it("a sport removed here goes, one removed there does not come back", async () => {
    env.row = { ...ROW, sport_levels: { Soccer: soccer, Tennis: ntrp, Running: rec } };
    await open();
    elsewhere({ sport_levels: { Soccer: soccer, Running: rec, Volleyball: rec } });
    await changeSports(env.sports!.sports.filter((s) => s.name !== "Running"));
    expect(env.row!.sport_levels).toEqual({ Soccer: soccer, Volleyball: rec });
    expect(names()).toEqual(["Soccer", "Volleyball"]);
  });

  it("a sport without a level removed here goes, also when it got a level or was made primary there", async () => {
    const copy = {
      sports: [{ name: "Soccer", level: soccer }, { name: "Golf" }, { name: "Running" }],
    };
    window.localStorage.setItem(KEY, JSON.stringify(copy));
    await open();
    elsewhere({ sport_levels: { Soccer: soccer, Golf: { system: "Self-rated", tier: "Casual" } } });
    await changeSports(env.sports!.sports.filter((s) => s.name !== "Golf"));
    expect(env.row!.sport_levels).toEqual({ Soccer: soccer });
    expect(names()).toEqual(["Soccer", "Running"]);

    elsewhere({ sport: "Running" });
    await changeSports(env.sports!.sports.filter((s) => s.name !== "Running"));
    expect(env.row).toMatchObject({ sport: "Soccer", sport_levels: { Soccer: soccer } });
    expect(names()).toEqual(["Soccer"]);
  });

  it("the level of a sport changed on both devices is the one set here", async () => {
    await open();
    elsewhere({ sport_levels: { Soccer: { system: "Level", tier: "Club / Travel" } } });
    await changeSports([{ name: "Soccer", level: rec }]);
    expect(env.row!.sport_levels).toEqual({ Soccer: rec });
  });

  it("the primary sport is the one set there, unless it was changed here", async () => {
    env.row = { ...ROW, sport_levels: { Soccer: soccer, Tennis: ntrp } };
    await open();
    elsewhere({ sport: "Tennis" });
    const [first, second] = env.sports!.sports;
    await changeSports([{ ...first!, level: rec }, second!]);
    expect(env.row!.sport).toBe("Tennis");
    expect(names()).toEqual(["Tennis", "Soccer"]);

    elsewhere({ sport: "Running", sport_levels: { Running: rec, Soccer: rec, Tennis: ntrp } });
    await changeSports([second!, { ...first!, level: rec }]);
    expect(env.row!.sport).toBe("Tennis");
  });

  it("the primary sport is never one that is gone", async () => {
    env.row = { ...ROW, sport_levels: { Soccer: soccer, Tennis: ntrp, Running: rec } };
    await open();
    // Made primary there, removed here.
    elsewhere({ sport: "Tennis" });
    await changeSports(env.sports!.sports.filter((s) => s.name !== "Tennis"));
    expect(env.row).toMatchObject({ sport: "Soccer", sport_levels: { Soccer: soccer } });
    // Removed there.
    elsewhere({ sport: "Running", sport_levels: { Running: rec } });
    const [first, second] = env.sports!.sports;
    await changeSports([first!, { ...second!, level: soccer }]);
    expect(env.row).toMatchObject({ sport: "Running", sport_levels: { Running: soccer } });
  });

  it("links added on both sides are kept, and one removed here goes", async () => {
    await open();
    elsewhere({ links: [...ROW.links, { url: "https://x.com/there", type: "twitter" }] });
    await type("Instagram", "instagram.com/here");
    expect(urls()).toEqual([
      "https://hudl.com/new",
      "https://instagram.com/here",
      "https://x.com/there",
    ]);
    expect(storedCopy().links).toHaveLength(3);
    fireEvent.click(screen.getAllByRole("button", { name: "Remove link" })[0]!);
    await advance(1000);
    expect(urls()).toEqual(["https://instagram.com/here", "https://x.com/there"]);
    expect(env.writes.map(([, , value]) => Object.keys(value as object))).toEqual([
      ["links"],
      ["links"],
    ]);
  });

  it("writes nothing when they could not be read again, and Try again saves", async () => {
    await open();
    elsewhere({ sport_levels: { Soccer: soccer, Tennis: ntrp } });
    env.readError = { message: "timeout" };
    await changeSports([{ name: "Soccer", level: rec }]);
    expect(env.writes).toEqual([]);
    expect(names()).toEqual(["Soccer"]);

    env.readError = null;
    fireEvent.click(screen.getAllByRole("button", { name: "Retry" })[0]!);
    await advance(0);
    expect(env.row!.sport_levels).toEqual({ Soccer: rec, Tennis: ntrp });
  });

  it("writes nothing when the saved profile is gone, but saves all of a member's who had none", async () => {
    await open();
    env.row = null;
    await changeSports([{ name: "Soccer", level: rec }]);
    expect(env.writes).toEqual([]);
    cleanup();
    window.localStorage.clear();
    env.writes = [];
    await open();
    env.readError = { message: "timeout" };
    await changeSports([{ name: "Soccer", level: rec }]);
    expect(env.writes).toEqual([]);
    env.readError = null;
    await change({ bio: "Edited" });
    expect(env.row).toMatchObject({ sport: "Soccer", sport_levels: { Soccer: rec } });
  });

  it("a sport removed again after a failed save that was stored all the same is removed there too", async () => {
    await open();
    env.writeErrors = [{ message: "timeout" }];
    await changeSports([
      { name: "Soccer", level: soccer },
      { name: "Tennis", level: ntrp },
    ]);
    elsewhere({ sport_levels: { Soccer: soccer, Tennis: ntrp } });
    await changeSports([{ name: "Soccer", level: soccer }]);
    expect(env.row!.sport_levels).toEqual({ Soccer: soccer });
  });

  it("a primary sport without a level stays, with its positions, when the answer to making another one primary was lost", async () => {
    env.row = { ...ROW, sport_levels: {} };
    const copy = { sports: [{ name: "Soccer", positions: ["Goalkeeper"] }, { name: "Golf" }] };
    window.localStorage.setItem(KEY, JSON.stringify(copy));
    await open();
    const [first, second] = env.sports!.sports;
    env.writeErrors = [{ message: "timeout" }];
    await changeSports([second!, first!]);
    // Stored all the same.
    elsewhere({ sport: "Golf" });
    fireEvent.click(screen.getAllByRole("button", { name: "Retry" })[0]!);
    await advance(0);
    const kept = [
      { name: "Golf", level: null },
      { name: "Soccer", level: null, positions: ["Goalkeeper"] },
    ];
    expect(storedCopy().sports).toEqual(kept);
    cleanup();
    await open();
    expect(env.sports!.sports).toEqual(kept);
    expect(env.row).toMatchObject({ sport: "Golf", sport_levels: {} });
  });
});

describe("what a save changes beside the profile", () => {
  it("a post update that failed goes with the next save, which only changed the bio", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await open();
    vi.mocked(updateAvailability).mockRejectedValueOnce(new Error("Failed to fetch"));
    await change({ city: "Dallas" });
    vi.mocked(updateAvailability).mockClear();
    await advance(60_000);
    expect(updateAvailability).not.toHaveBeenCalled();
    await change({ bio: "Edited" });
    expect(postChanges()).toEqual([["post", { city: "Dallas" }]]);
    // Done now: not sent once more.
    await change({ bio: "Edited again" });
    expect(postChanges()).toHaveLength(1);
  });

  it("failed post updates go together with later changes, without a sport that is back", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    env.row = { ...ROW, sport_levels: { Soccer: soccer, Running: soccer } };
    await open();
    const both = env.sports!.sports;
    vi.mocked(listMyAvailabilities).mockRejectedValueOnce(new Error("Failed to fetch"));
    await changeSports([both[0]!]);
    vi.mocked(listMyAvailabilities).mockRejectedValueOnce(new Error("Failed to fetch"));
    await changeSports([{ name: "Soccer", level: { system: "Level", tier: "Rec League" } }]);
    vi.mocked(listMyAvailabilities).mockRejectedValueOnce(new Error("Failed to fetch"));
    await change({ city: "Dallas" });
    expect(postChanges()).toEqual([]);
    act(() => env.location!.onChange({ searchRadiusMi: 10 }));
    await changeSports([...env.sports!.sports, { name: "Running" }]);
    expect(postChanges()).toEqual([
      ["post", { skill_level: "Rec League", city: "Dallas", travel_radius_km: 16 }],
    ]);
  });

  it("the posts also follow when the part that updates them could not be loaded, with Try again", async () => {
    await open();
    env.syncGone = true;
    await change({ city: "Dallas" });
    env.syncGone = false;
    expect(env.row!.city).toBe("Dallas");
    fireEvent.click(screen.getAllByRole("button", { name: "Retry" })[0]!);
    await advance(0);
    expect(postChanges()).toEqual([["post", { city: "Dallas" }]]);
    expect(env.writes).toHaveLength(1);
  });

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

  it("that another member has is said as that, and nothing of that save counts as saved", async () => {
    await open();
    env.writeErrors = [TAKEN];
    await change({ username: "@taken", bio: "Edited" });
    expect(pill()).toContain("That username is taken.");
    expect(pill()).not.toContain("already exists");
    expect(storedCopy().bio).toBe("New bio");

    await change({ username: "@free" });
    expect(env.writes.at(-1)).toEqual(["update", "profiles", { username: "free", bio: "Edited" }]);
    expect(storedCopy()).toMatchObject({ username: "@free", bio: "Edited" });
  });

  it("is not blamed for another rule of the database", async () => {
    await open();
    env.writeErrors = [{ ...TAKEN, message: TAKEN.message.replace("username_key", "pkey") }];
    await change({ bio: "Edited" });
    expect(pill()).toContain("That already exists.");
    expect(pill()).not.toContain("username");
  });
});

describe("Done after a save that was not accepted", () => {
  const said = () => vi.mocked(toast.error).mock.calls.map(([text]) => text);
  /** Done did not leave the editor: leaving would drop what was not saved. */
  const stayed = () => expect(env.navigate).not.toHaveBeenCalled();

  it("leaves once the save it starts is accepted, so staying below means something", async () => {
    await open();
    act(() => env.basics!.onChange({ bio: "Edited" }));
    pressDone();
    await advance(1000);
    expect(env.writes).toEqual([["update", "profiles", { bio: "Edited" }]]);
    expect(said()).toEqual([]);
    expect(env.navigate.mock.calls).toEqual([[{ to: "/profile" }]]);
  });

  it("says that the username is taken", async () => {
    await open();
    env.writeErrors = [TAKEN, TAKEN];
    await change({ username: "@taken" });
    pressDone();
    await advance(1000);
    expect(said()).toEqual(["That username is taken."]);
    expect(env.writes).toHaveLength(2);
    stayed();
  });

  it("says that there is no connection", async () => {
    await open();
    env.writeErrors = [OFFLINE, OFFLINE];
    await change({ bio: "Edited" });
    pressDone();
    await advance(1000);
    expect(said()).toEqual([NO_CONNECTION]);
    stayed();
  });

  it("says no more than that it was not saved, when it cannot tell why", async () => {
    await open();
    env.writeErrors = [{ message: "boom" }, { message: "boom" }];
    await change({ bio: "Edited" });
    pressDone();
    await advance(1000);
    expect(said()).toEqual([
      "Your changes couldn't be saved. Check your connection and try again.",
    ]);
    stayed();
  });

  it("says what the form lacks, and sends nothing", async () => {
    await open();
    await change({ name: " " });
    pressDone();
    await advance(1000);
    expect(said()).toEqual(["Not saved: name is required."]);
    expect(env.writes).toEqual([]);
    stayed();
  });

  it("says what the form lacks now, not why an earlier save failed", async () => {
    await open();
    env.writeErrors = [TAKEN];
    await change({ username: "@taken" });
    await change({ username: "@free" });
    expect(storedCopy().username).toBe("@free");
    await change({ name: " " });
    pressDone();
    await advance(1000);
    expect(said()).toEqual(["Not saved: name is required."]);
    stayed();
  });

  it("says what the form lacks by the time the save before it is answered", async () => {
    await open();
    const release = holdWrites();
    await change({ bio: "Edited" });
    pressDone();
    act(() => env.basics!.onChange({ name: " " }));
    await release();
    expect(said()).toEqual(["Not saved: name is required."]);
    expect(env.writes).toEqual([["update", "profiles", { bio: "Edited" }]]);
    stayed();
  });

  describe("for a member under 18 whose username the form refused as unsafe", () => {
    /** Opens the form, types the username, and hands back what the form said as it refused it. */
    async function refuseUsername() {
      env.birthday = `${new Date().getFullYear() - 14}-01-02`;
      await open();
      await change({ username: "@sam@example.test" });
      const refusal = said();
      expect(refusal).toHaveLength(1);
      expect(refusal[0]).toMatch(/^Pick a different username/);
      vi.mocked(toast.error).mockClear();
      return refusal;
    }

    it("says that once more, and nothing about the connection", async () => {
      const refusal = await refuseUsername();
      pressDone();
      await advance(1000);
      expect(said()).toEqual(refusal);
      expect(env.writes).toEqual([]);
      stayed();
    });

    it("says what the form lacks since", async () => {
      await refuseUsername();
      await change({ name: " " });
      pressDone();
      await advance(1000);
      expect(said()).toEqual(["Not saved: name is required."]);
      stayed();
    });

    it("says why a later save of a safe username failed", async () => {
      await refuseUsername();
      env.writeErrors = [OFFLINE, OFFLINE];
      await change({ username: "@hooper" });
      pressDone();
      await advance(1000);
      expect(said()).toEqual([NO_CONNECTION]);
      stayed();
    });
  });

  it("does not blame a name that was typed back before the save failed", async () => {
    await open();
    await change({ name: " " });
    env.writeErrors = [OFFLINE, OFFLINE];
    const release = holdWrites();
    act(() => env.basics!.onChange({ name: "New Name", bio: "Edited" }));
    await advance(1000);
    act(() => env.basics!.onChange({ name: " " }));
    pressDone();
    act(() => env.basics!.onChange({ name: "New Name", bio: "Edited again" }));
    await release();
    expect(said()).toEqual([NO_CONNECTION]);
    stayed();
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
