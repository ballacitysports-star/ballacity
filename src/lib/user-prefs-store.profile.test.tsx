// @vitest-environment jsdom
/**
 * useMyProfileState: the saved `profiles` row is the truth on every device. This device's copy shows until the row is
 * read, and after that it adds only what the row has no place for. Real store and storage; Supabase is stubbed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";

type Answer = { data: unknown; error: unknown };
const env = vi.hoisted(() => ({
  user: { id: "me", email: "sam.local@example.test", user_metadata: {} },
  /** Whose session the client holds. */
  session: "me" as string | null,
  /** What each read of the row answers, in the order they are sent; the last one stays. */
  rows: [] as Array<() => Promise<unknown>>,
  rowReads: 0,
  birthday: (async () => ({ data: null, error: null })) as () => Promise<unknown>,
  photo: (async () => ({ data: [], error: null })) as () => Promise<unknown>,
  photoReads: 0,
}));

vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ user: env.user, loading: false }) }));
vi.mock("@/lib/player-stats", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/player-stats")>()),
  usePlayerActivityStats: () => ({ data: undefined }),
}));
vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    from: () => {
      const query = {
        select: () => query,
        eq: () => query,
        maybeSingle: () => {
          env.rowReads += 1;
          return (env.rows.length > 1 ? env.rows.shift()! : env.rows[0]!)();
        },
      };
      return query;
    },
    rpc: (name: string) => {
      if (name === "get_my_birthday") return env.birthday();
      env.photoReads += 1;
      return env.photo();
    },
    auth: {
      getSession: async () => ({
        data: { session: env.session ? { user: { id: env.session } } : null },
        error: null,
      }),
    },
  },
}));

import { setProfileOverrides, useMyProfileState } from "@/lib/user-prefs-store";
import { forgetLoadedData } from "@/lib/per-user-state";

const ME_USER = env.user;
const KID = { id: "kid", email: "kid@example.test", user_metadata: {} };
const KEY = "openrun.profile.v2.me";
const KID_KEY = "openrun.profile.v2.kid";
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
  graduating_class: 2010,
  search_radius_mi: 30,
  links: [{ type: "hudl", url: "https://hudl.com/new" }],
  sport: "Soccer",
  sport_levels: { Soccer: soccer },
};
const OLD_COPY = {
  name: "Old Name",
  username: "@old",
  avatar: "OO",
  avatarUrl: "https://x.test/old.png",
  coverUrl: "https://x.test/old-cover.png",
  bio: "Old bio",
  city: "Boston",
  graduatingClass: 1999,
  searchRadiusMi: 5,
  sports: [{ name: "Soccer", level: null, positions: ["Goalkeeper"] }],
  badges: ["founder"],
  links: [{ type: "hudl", url: "https://hudl.com/old" }],
};

const answers =
  (data: unknown, error: unknown = null) =>
  async (): Promise<Answer> => ({
    data,
    error,
  });
const row = (over: Record<string, unknown> = {}) => answers({ ...ROW, ...over });
function later() {
  let answer!: (a: Answer) => void;
  const promise = new Promise<Answer>((r) => (answer = r));
  return { read: () => promise, answer };
}
const storeCopy = (copy: object) => window.localStorage.setItem(KEY, JSON.stringify(copy));
const storedCopy = () => JSON.parse(window.localStorage.getItem(KEY) ?? "null");
const show = () => renderHook(() => useMyProfileState());
async function loadedWith(copy: object, over: Record<string, unknown>) {
  storeCopy(copy);
  env.rows = [row(over)];
  const { result } = show();
  await waitFor(() => expect(result.current.loaded).toBe(true));
  return result.current.profile!;
}

beforeEach(() => {
  window.localStorage.clear();
  forgetLoadedData();
  env.user = ME_USER;
  env.session = "me";
  env.rows = [row()];
  env.rowReads = 0;
  env.photoReads = 0;
  env.birthday = answers(null);
  env.photo = answers([]);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("the saved row and this device's copy", () => {
  it("shows the copy first, then the row in its place, and keeps the row for the next first paint", async () => {
    storeCopy(OLD_COPY);
    const { result } = show();
    expect(result.current).toMatchObject({ loaded: false, failed: false });
    expect(result.current.profile).toMatchObject({ name: "Old Name", bio: "Old bio" });

    await waitFor(() => expect(result.current.loaded).toBe(true));
    expect(result.current.profile).toMatchObject({
      name: "New Name",
      username: "@new",
      avatar: "NN",
      avatarUrl: "https://x.test/new.png",
      bio: "New bio",
      city: "Austin",
      graduatingClass: 2010,
      searchRadiusMi: 30,
      links: ROW.links,
      badges: ["founder"],
    });
    expect(storedCopy()).toMatchObject({ name: "New Name", bio: "New bio", links: ROW.links });
  });

  it("shows a field emptied on another device as empty, not the copy's", async () => {
    const profile = await loadedWith(OLD_COPY, {
      bio: null,
      city: null,
      avatar_url: null,
      graduating_class: null,
      search_radius_mi: null,
      links: [],
    });
    expect(profile).toMatchObject({ bio: "", city: "", links: [] });
    expect(profile.avatarUrl).toBeUndefined();
    expect(profile.coverUrl).toBeUndefined();
    expect(profile.graduatingClass).toBeUndefined();
    expect(profile.searchRadiusMi).toBeUndefined();
  });

  it("shows no username when the saved one is empty, now and at the next first paint", async () => {
    expect((await loadedWith(OLD_COPY, { username: null })).username).toBe("");
    cleanup();
    env.rows = [later().read];
    expect(show().result.current.profile?.username).toBe("");
  });

  it("says what is saved without the suggestions made for an empty field", async () => {
    storeCopy({ name: "Old Name", username: "@old", bio: "Old bio" });
    env.rows = [answers({ display_name: null, username: null, bio: null, links: null })];
    const { result } = show();
    expect(result.current.saved).toBeNull();
    await waitFor(() => expect(result.current.loaded).toBe(true));
    expect(result.current.profile).toMatchObject({ name: "sam.local", bio: "" });
    expect(result.current.saved?.name).toBeUndefined();
    expect(result.current.saved?.bio).toBeUndefined();
    expect(result.current.saved?.username).toBe("");
  });

  it("gets the owner's own photo when it is not shown to everyone", async () => {
    env.photo = answers([{ id: "me", avatar_url: "https://x.test/hidden.png" }]);
    const hidden = { avatar_url: null, avatar_visibility: "members" };
    expect((await loadedWith(OLD_COPY, hidden)).avatarUrl).toBe("https://x.test/hidden.png");
    cleanup();
    // The photo's own read failed: not a removed photo.
    env.photo = answers(null, { message: "timeout" });
    expect((await loadedWith(OLD_COPY, hidden)).avatarUrl).toBe("https://x.test/old.png");
    cleanup();
    env.photoReads = 0;
    expect((await loadedWith(OLD_COPY, { avatar_url: null })).avatarUrl).toBeUndefined();
    expect(env.photoReads).toBe(0);
  });

  it("keeps the copy's birthday when only the birthday could not be read", async () => {
    env.birthday = answers(null, { message: "timeout" });
    const copy = { ...OLD_COPY, birthday: "1990-01-02" };
    expect(await loadedWith(copy, {})).toMatchObject({ name: "New Name", birthday: "1990-01-02" });
    cleanup();
    env.birthday = answers("1991-03-04");
    expect((await loadedWith(copy, {})).birthday).toBe("1991-03-04");
  });
});

it("removes what earlier versions kept from profile setup, of every account", async () => {
  window.localStorage.setItem("openrun.onboarding_saved.me", "details");
  window.localStorage.setItem("openrun.onboarding_saved.kid", "details");
  await loadedWith(OLD_COPY, {});
  expect(Object.keys(window.localStorage)).toEqual([KEY]);
});

describe("sports", () => {
  it("adds positions and sports without a level from the copy, the primary sport first", async () => {
    const profile = await loadedWith(
      {
        sports: [
          { name: "Tennis", level: { system: "NTRP", tier: "3.0" }, positions: ["Singles"] },
          { name: "Running" },
          { name: "Soccer", level: null, positions: ["Goalkeeper"] },
        ],
      },
      { sport_levels: { Soccer: soccer, Tennis: { system: "NTRP", tier: "4.0" } } },
    );
    expect(profile.sports).toEqual([
      { name: "Soccer", level: soccer, positions: ["Goalkeeper"] },
      { name: "Tennis", level: { system: "NTRP", tier: "4.0" }, positions: ["Singles"] },
      { name: "Running", level: null },
    ]);
  });

  it("does not bring back a sport removed on another device", async () => {
    const tennis = { system: "NTRP", tier: "3.0" };
    // The row held Tennis, with its level, and holds it no more. Running has no level: it may just have moved to
    // second place.
    const copy = { sports: [{ name: "Running" }, { name: "Tennis", level: tennis }] };
    const profile = await loadedWith(copy, {});
    expect(profile.sports).toEqual([
      { name: "Soccer", level: soccer },
      { name: "Running", level: null },
    ]);
    cleanup();
    const none = await loadedWith(
      { sports: [{ name: "Soccer", level: soccer }, { name: "Running" }] },
      { sport: null, sport_levels: {} },
    );
    expect(none.sports).toEqual([]);
    cleanup();
    // No primary sport in the row: the one this device had first, without a level, was removed.
    const noPrimary = await loadedWith(
      { sports: [{ name: "Running" }, { name: "Tennis", level: tennis }, { name: "Golf" }] },
      { sport: null, sport_levels: { Tennis: tennis } },
    );
    expect(noPrimary.sports).toEqual([
      { name: "Tennis", level: tennis },
      { name: "Golf", level: null },
    ]);
  });

  it("keeps a primary sport without a level, with its positions, when another one was made primary elsewhere", async () => {
    const profile = await loadedWith(
      { sports: [{ name: "Soccer", positions: ["Goalkeeper"] }, { name: "Golf" }] },
      { sport: "Golf", sport_levels: {} },
    );
    expect(profile.sports).toEqual([
      { name: "Golf", level: null },
      { name: "Soccer", level: null, positions: ["Goalkeeper"] },
    ]);
    expect(storedCopy().sports).toEqual(profile.sports);
  });
});

describe("a save on this page", () => {
  it("shows at once in every mounted hook, without another read", async () => {
    const header = show();
    const avatar = show();
    await waitFor(() => expect(header.result.current.loaded).toBe(true));
    await waitFor(() => expect(avatar.result.current.loaded).toBe(true));
    const reads = env.rowReads;
    act(() => setProfileOverrides("me", { name: "Saved", bio: undefined }));
    for (const { result } of [header, avatar]) {
      expect(result.current.profile).toMatchObject({ name: "Saved", bio: "", city: "Austin" });
    }
    expect(env.rowReads).toBe(reads);
  });

  it("wins over a read sent before it, for the saved fields only", async () => {
    const slow = later();
    env.rows = [slow.read];
    const { result } = show();
    act(() => setProfileOverrides("me", { bio: "Saved here" }));
    await act(async () => slow.answer({ data: ROW, error: null }));
    await waitFor(() => expect(result.current.loaded).toBe(true));
    expect(result.current.profile).toMatchObject({ name: "New Name", bio: "Saved here" });
  });

  it("gives way to a read sent after it", async () => {
    act(() => setProfileOverrides("me", { bio: "Saved here" }));
    const { result } = show();
    await waitFor(() => expect(result.current.profile?.bio).toBe("New bio"));
  });

  it("still shows when this browser refuses to store it", async () => {
    const { result } = show();
    await waitFor(() => expect(result.current.loaded).toBe(true));
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("full", "QuotaExceededError");
    });
    act(() => setProfileOverrides("me", { name: "Saved" }));
    expect(result.current.profile?.name).toBe("Saved");
  });
});

it("an older read that answers last does not replace a newer one's answer", async () => {
  const slow = later();
  env.rows = [slow.read, row()];
  const first = show();
  const second = show();
  await waitFor(() => expect(second.result.current.loaded).toBe(true));
  await act(async () => slow.answer({ data: { ...ROW, name: "x", bio: "Older" }, error: null }));
  await waitFor(() => expect(first.result.current.loaded).toBe(true));
  expect(first.result.current.profile?.bio).toBe("New bio");
});

describe("a read that failed", () => {
  it.each([
    ["an error", answers(null, { message: "timeout" })],
    ["a thrown request", () => Promise.reject(new TypeError("Failed to fetch"))],
  ])("%s: not loaded, the copy stays, and retry reads again", async (_name, failing) => {
    storeCopy(OLD_COPY);
    env.rows = [failing, row()];
    const { result } = show();
    await waitFor(() => expect(result.current.failed).toBe(true));
    expect(result.current.loaded).toBe(false);
    expect(result.current.profile).toMatchObject({ name: "Old Name", bio: "Old bio" });
    expect(storedCopy()).toEqual(OLD_COPY);

    act(() => result.current.retry());
    await waitFor(() => expect(result.current.loaded).toBe(true));
    expect(result.current.failed).toBe(false);
    expect(result.current.profile?.name).toBe("New Name");
  });
});

describe("an answer without a profile", () => {
  it("without the member's session is a failed read, not a member without a profile", async () => {
    storeCopy(OLD_COPY);
    for (const session of [null, "parent"]) {
      env.session = session;
      env.rowReads = 0;
      env.rows = [answers(null)];
      const { result } = show();
      await waitFor(() => expect(result.current.failed).toBe(true));
      expect(result.current).toMatchObject({ loaded: false, saved: null });
      expect(env.rowReads).toBe(1);
      cleanup();
    }
    expect(storedCopy()).toEqual(OLD_COPY);
  });

  it("is asked for again with the session, and only then means there is none", async () => {
    storeCopy({ bio: "Typed here" });
    const second = later();
    env.rows = [answers(null), second.read];
    const { result } = show();
    await waitFor(() => expect(env.rowReads).toBe(2));
    expect(result.current).toMatchObject({ loaded: false, failed: false });
    await act(async () => second.answer({ data: null, error: null }));
    expect(result.current).toMatchObject({ loaded: true, saved: {} });
    // The copy stays, over the account's own name.
    expect(result.current.profile).toMatchObject({
      name: "sam.local",
      username: "@sam.local",
      bio: "Typed here",
    });
  });

  it("gives way to the profile the second read finds, and to its error", async () => {
    env.rows = [answers(null), row()];
    const { result } = show();
    await waitFor(() => expect(result.current.loaded).toBe(true));
    expect(result.current.saved).toMatchObject({ name: "New Name", bio: "New bio" });
    cleanup();
    env.rows = [answers(null), answers(null, { message: "timeout" })];
    const failing = show();
    await waitFor(() => expect(failing.result.current.failed).toBe(true));
  });
});

describe("a read that does not answer", () => {
  const advance = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));

  it("counts as failed after 15 seconds, and as loaded when the answer still comes", async () => {
    vi.useFakeTimers();
    const slow = later();
    env.rows = [slow.read];
    const { result } = show();
    await advance(14_900);
    expect(result.current).toMatchObject({ loaded: false, failed: false });
    await advance(200);
    expect(result.current).toMatchObject({ loaded: false, failed: true });
    await act(async () => slow.answer({ data: ROW, error: null }));
    await advance(0);
    expect(result.current).toMatchObject({ loaded: true, failed: false });
    expect(result.current.profile?.name).toBe("New Name");
  });

  it("waits again after Try again, and an answer in time stays", async () => {
    vi.useFakeTimers();
    env.rows = [later().read, row()];
    const { result } = show();
    await advance(15_100);
    expect(result.current.failed).toBe(true);
    act(() => result.current.retry());
    await advance(0);
    expect(result.current.loaded).toBe(true);
    await advance(60_000);
    expect(result.current).toMatchObject({ loaded: true, failed: false });
  });
});

describe("another account signs in", () => {
  it("an answer that comes after the switch is kept for neither account", async () => {
    const slow = later();
    env.rows = [slow.read, later().read];
    const { rerender } = show();
    // From here on the birthday is the new account's.
    env.birthday = answers("2016-05-06");
    env.user = KID;
    env.session = "kid";
    rerender();
    await act(async () => slow.answer({ data: ROW, error: null }));
    await act(async () => void (await new Promise((r) => setTimeout(r, 20))));
    expect(storedCopy()).toBeNull();
    expect(window.localStorage.getItem(KID_KEY)).toBeNull();
  });

  it("a birthday that comes after the switch is kept for neither account", async () => {
    const slow = later();
    env.rows = [row(), later().read];
    env.birthday = slow.read;
    storeCopy(OLD_COPY);
    window.localStorage.setItem(KID_KEY, JSON.stringify({ name: "Kid" }));
    const { rerender } = show();
    await act(async () => void (await new Promise((r) => setTimeout(r, 20))));
    env.user = KID;
    env.session = "kid";
    rerender();
    // The answer is that of whoever is signed in by now.
    await act(async () => slow.answer({ data: "2016-05-06", error: null }));
    await act(async () => void (await new Promise((r) => setTimeout(r, 20))));
    expect(storedCopy()).toEqual(OLD_COPY);
    expect(JSON.parse(window.localStorage.getItem(KID_KEY)!)).toEqual({ name: "Kid" });
  });

  it("is not loaded with the previous account's answer, not even for one render", async () => {
    const seen: { user: string; loaded: boolean; saved: unknown }[] = [];
    env.rows = [row(), later().read];
    const { result, rerender } = renderHook(() => {
      const state = useMyProfileState();
      seen.push({ user: env.user.id, loaded: state.loaded, saved: state.saved });
      return state;
    });
    await waitFor(() => expect(result.current.loaded).toBe(true));
    env.user = KID;
    rerender();
    const kid = seen.filter((s) => s.user === "kid");
    expect(kid.length).toBeGreaterThan(0);
    for (const s of kid) expect(s).toEqual({ user: "kid", loaded: false, saved: null });
  });

  it("what this page kept in memory is gone after a sign-out", async () => {
    const { result } = show();
    await waitFor(() => expect(result.current.loaded).toBe(true));
    const refused = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("full", "QuotaExceededError");
    });
    act(() => setProfileOverrides("me", { bio: "Kept in memory" }));
    expect(result.current.profile?.bio).toBe("Kept in memory");
    cleanup();
    refused.mockRestore();
    forgetLoadedData();
    env.rows = [later().read];
    expect(show().result.current.profile?.bio).toBe("New bio");
  });
});
