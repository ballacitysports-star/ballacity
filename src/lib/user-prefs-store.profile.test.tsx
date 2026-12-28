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
  },
}));

import { setProfileOverrides, useMyProfileState } from "@/lib/user-prefs-store";
import { forgetLoadedData } from "@/lib/per-user-state";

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
  env.rows = [row()];
  env.rowReads = 0;
  env.photoReads = 0;
  env.birthday = answers(null);
  env.photo = answers([]);
});
afterEach(() => {
  cleanup();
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

  it("keeps a member without a row as before: the copy over the account's own name", async () => {
    storeCopy({ bio: "Typed here" });
    env.rows = [answers(null)];
    const { result } = show();
    await waitFor(() => expect(result.current.loaded).toBe(true));
    expect(result.current.profile).toMatchObject({ name: "sam.local", bio: "Typed here" });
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
    const copy = {
      // The primary one, without a level: the row held it.
      sports: [{ name: "Running" }, { name: "Tennis", level: { system: "NTRP", tier: "3.0" } }],
    };
    const profile = await loadedWith(copy, {});
    expect(profile.sports).toEqual([{ name: "Soccer", level: soccer }]);
    cleanup();
    const none = await loadedWith(
      { sports: [{ name: "Soccer", level: soccer }, { name: "Running" }] },
      { sport: null, sport_levels: {} },
    );
    expect(none.sports).toEqual([]);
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
