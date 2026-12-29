// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import {
  QueryClient,
  QueryClientProvider,
  QueryObserver,
  onlineManager,
} from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router";

/**
 * The two forms that save a member's profile, as the app runs them: their real routes in a real router, with the app's
 * query cache, over a profile that is stored the way the database does it. The header shows the profile as other screens
 * do.
 */
type Row = Record<string, unknown>;
const h = vi.hoisted(() => ({
  /** The stored profile. */
  row: null as null | Record<string, unknown>,
  /** The setup reads the account type before the profile. Null: it can't be read. */
  accountType: "player" as string | null,
  /** The photo while not everyone may see it. The profile leaves it out then. */
  hiddenPhoto: null as string | null,
  birthday: null as string | null,
  /** What each save sent. */
  saves: [] as Record<string, unknown>[],
  birthdaysSent: [] as string[],
  /** While set, saves wait for it before they are stored. */
  hold: null as Promise<void> | null,
  /** The reads that fail, by the name of what they ask for. */
  unreadable: null as RegExp | null,
  /** While set, reads wait for it before they are answered with what was stored when they were sent. */
  holdReads: null as Promise<void> | null,
  /** What happens to saves: they can be refused, or stored without an answer. */
  saving: "works" as
    | "works"
    | "never arrives"
    | "birthday lost"
    | "refused"
    | "username taken"
    | "answer lost"
    | "photo stays",
}));

vi.mock("@/integrations/supabase/client", () => {
  const lost = { data: null, error: { message: "TypeError: Failed to fetch" } };
  const answer = async (name: string, data: unknown) => {
    const found = structuredClone(data);
    await h.holdReads;
    return h.unreadable?.test(name) ? lost : { data: found, error: null };
  };
  const accountType = async () =>
    h.accountType ? { data: { account_type: h.accountType }, error: null } : lost;
  const store = ({ avatar_url: photo, ...values }: Row) => {
    h.row = { ...h.row, ...values };
    if (photo === undefined) return;
    if (h.row.avatar_visibility === "public") h.row.avatar_url = photo;
    else if (photo !== null) h.hiddenPhoto = String(photo) || null;
  };
  const from = (table: string) => {
    let columns: string[] = [];
    let sent: Row | null = null;
    const picked = () => h.row && Object.fromEntries(columns.map((c) => [c, h.row![c] ?? null]));
    const query = {
      select: (names: string) => ((columns = names.split(/, */)), query),
      eq: () => query,
      abortSignal: () => query,
      maybeSingle: () => (columns[0] === "account_type" ? accountType() : answer(table, picked())),
      upsert: (values: Row) => ((sent = structuredClone(values)), query),
      update: (values: Row) => ((sent = structuredClone(values)), query),
      neq: async (column: string, value: unknown) => {
        if (h.saving === "photo stays") return lost;
        if (h.row![column] !== value) store(sent!);
        return { data: null, error: null };
      },
      single: async () => {
        await h.hold;
        h.saves.push(sent!);
        if (h.saving === "never arrives") return lost;
        if (h.saving === "refused") {
          return { data: null, error: { message: "Too many changes. Try again later." } };
        }
        if (h.saving === "username taken" && sent!.username) {
          const message = 'duplicate key value violates unique constraint "profiles_username_key"';
          return { data: null, error: { code: "23505", message } };
        }
        if (!Number.isInteger(sent!.search_radius_mi ?? 0)) {
          return { data: null, error: { message: "invalid input syntax for type integer" } };
        }
        store(sent!);
        return h.saving === "answer lost" ? lost : { data: structuredClone(picked()), error: null };
      },
    };
    return query;
  };
  const rpc = (name: string, args?: Row) => {
    const run = async () => {
      if (name === "get_my_birthday") return answer(name, h.birthday);
      if (name === "visible_avatars") return answer(name, [{ avatar_url: h.hiddenPhoto }]);
      if (name !== "set_my_birthday") return { data: null, error: null };
      const sent = String(args!._dob);
      h.birthdaysSent.push(sent);
      if (h.saving === "birthday lost") return { error: { message: "TypeError: Failed to fetch" } };
      const error = h.birthday && h.birthday !== sent ? { message: "BIRTHDAY_LOCKED" } : null;
      h.birthday ??= sent;
      return { data: null, error };
    };
    const call = {
      abortSignal: () => call,
      then: (ok: (value: unknown) => unknown, no: (error: unknown) => unknown) =>
        run().then(ok, no),
    };
    return call;
  };
  const getSession = async () => ({ data: { session: { user: { id: "u-1" } } }, error: null });
  return { supabase: { from, rpc, auth: { getSession } } };
});
const signedIn = vi.hoisted(() => ({
  user: { id: "u-1", email: "sam@example.com", user_metadata: {} },
  screens: new Set<() => void>(),
}));
vi.mock("@/hooks/use-auth", async () => {
  const { useSyncExternalStore } = await import("react");
  const follow = (screen: () => void) => {
    signedIn.screens.add(screen);
    return () => signedIn.screens.delete(screen);
  };
  return {
    useAuth: () => ({ user: useSyncExternalStore(follow, () => signedIn.user), loading: false }),
    getCurrentUser: async () => signedIn.user,
  };
});
vi.mock("@/components/child/GuardianProfileCard", () => ({
  useIsGuardianAccount: () => ({ isGuardian: false, loading: false, isError: false }),
}));
const player = vi.hoisted(() => ({ active: { kind: "player" }, loading: false, orgs: [] }));
vi.mock("@/lib/account-profiles", () => ({ useMyProfiles: () => player }));
vi.mock("@/lib/org-store", () => ({ useMyOrgs: () => player.orgs }));
vi.mock("@/lib/trainer-orgs.functions", () => ({ listTrainerOrgs: async () => [] }));
vi.mock("@/lib/availability-sync", () => ({ syncAvailabilitiesFromProfile: vi.fn(async () => 0) }));
vi.mock("@/lib/analytics", () => ({ trackEvent: vi.fn() }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("@/components/DistanceSlider", () => ({
  DistanceSlider: (p: { onChange: (miles: number) => void }) => (
    <button onClick={() => p.onChange(60)}>Up to 60 mi</button>
  ),
}));
vi.mock("@/components/LocationAutocomplete", () => ({
  LocationAutocomplete: (p: { value: string; onChange: (value: string) => void }) => (
    <input aria-label="City" value={p.value} onChange={(e) => p.onChange(e.target.value)} />
  ),
}));
vi.mock("@/components/ImageUploader", () => ({
  ImageUploader: (p: {
    kind: string;
    value: string;
    onChange: (url: string) => void;
    onClear: () => void;
  }) => (
    <div>
      <output aria-label={p.kind}>{p.value}</output>
      <button onClick={() => p.onChange("https://img.test/new.png")}>New {p.kind}</button>
      <button onClick={p.onClear}>Remove {p.kind}</button>
    </div>
  ),
}));

import { Route as Editor } from "@/routes/profile.edit";
import { Route as Welcome } from "@/routes/onboarding.welcome";
import { toast } from "sonner";
import { syncAvailabilitiesFromProfile } from "@/lib/availability-sync";
import {
  DEFAULT_PREFS,
  getFeedPrefsSnapshot,
  setFeedPrefsFor,
  useMyProfileState,
} from "@/lib/user-prefs-store";

const rec = { system: "Level", tier: "Rec League" };
/** A profile with every detail filled in. */
const profile = (over: Row = {}): Row => ({
  id: "u-1",
  display_name: "Samantha Rivera",
  username: "samrivera",
  avatar_initials: "SR",
  avatar_url: "https://img.test/me.png",
  avatar_visibility: "public",
  cover_url: "https://img.test/cover.png",
  bio: "Point guard.",
  city: "Atlanta, GA, USA",
  graduating_class: 2027,
  search_radius_mi: 40,
  sport: "Basketball",
  sport_levels: { Basketball: rec },
  links: [{ type: "website", url: "https://example.com" }],
  ...over,
});
/** A profile as sign-up creates it: no username and no distance yet. */
const justSignedUp = (): Row => ({
  id: "u-1",
  display_name: "Sam",
  avatar_initials: "SA",
  avatar_visibility: "public",
  sport_levels: {},
  links: [],
});
const COPY = "openrun.profile.v2.u-1";
/** What this browser saved some time ago. */
const olderCopy = {
  name: "Sam R",
  username: "@samr",
  avatar: "S",
  avatarUrl: "https://img.test/old.png",
  coverUrl: "https://img.test/old-cover.png",
  bio: "New here.",
  city: "Boston, MA, USA",
  graduatingClass: 2026,
  searchRadiusMi: 10,
  sports: [{ name: "Tennis", level: null }],
  links: [],
};

const slow = { timeout: 5000 };
// One test can need several of those.
vi.setConfig({ testTimeout: 25_000 });
const pause = (ms: number) => act(() => new Promise<void>((resolve) => setTimeout(resolve, ms)));
const type = (field: HTMLElement, value: string) => fireEvent.change(field, { target: { value } });
const showing = (value: string) => screen.findByDisplayValue<HTMLInputElement>(value, {}, slow);
const city = () => screen.getByLabelText<HTMLInputElement>("City");
const press = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
/** The editor has one at the top and one at the bottom. */
const pressDone = () => fireEvent.click(screen.getAllByRole("button", { name: "Done" })[0]);
const NO_CONNECTION = "We couldn't connect. Check your internet connection and try again.";
const header = () => screen.getByRole("banner").textContent;
const copy = () => JSON.parse(window.localStorage.getItem(COPY) ?? "null") as Row | null;

function Header() {
  const { profile: me, loaded } = useMyProfileState();
  return <header aria-busy={!loaded}>{[me?.name, me?.city, me?.avatarUrl].join(" · ")}</header>;
}

const Reader = () => <p>Read by {useMyProfileState().profile?.name}</p>;

function open(path: string) {
  const client = new QueryClient();
  const root = createRootRoute({
    component: () => (
      <>
        <Header />
        <Outlet />
      </>
    ),
  });
  const forms = [
    Editor.update({
      id: "/profile/edit",
      path: "/profile/edit",
      getParentRoute: () => root,
    } as never),
    Welcome.update({
      id: "/onboarding/welcome",
      path: "/onboarding/welcome",
      getParentRoute: () => root,
    } as never),
  ] as never[];
  const elsewhere = createRoute({
    getParentRoute: () => root,
    path: "/",
    component: () => <p>Another page</p>,
  });
  const reader = createRoute({
    getParentRoute: () => root,
    path: "/reader",
    component: Reader,
  });
  const router = createRouter({
    routeTree: root.addChildren([...forms, elsewhere, reader]),
    history: createMemoryHistory({ initialEntries: [path] }),
  });
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router as never} />
    </QueryClientProvider>,
  );
  const go = (to: string) => act(() => router.navigate({ href: to }));
  return {
    client,
    go,
    /** The address of the page that is open. */
    at: () => router.state.location.pathname,
    /** Leaving saves what was typed last. */
    leave: async () => {
      await go("/");
      await screen.findByText("Another page", {}, slow);
    },
    reopen: () => go(path),
  };
}
const signIn = (id: string) =>
  act(() => {
    signedIn.user = { ...signedIn.user, id };
    signedIn.screens.forEach((screen) => screen());
  });
let release = () => {};
/** Holds saves back until `release` is called. */
function holdSaves() {
  h.hold = new Promise((resolve) => (release = resolve));
}

beforeEach(() => {
  window.localStorage.clear();
  window.sessionStorage.clear();
  setFeedPrefsFor(null, DEFAULT_PREFS);
  signedIn.user.id = "u-1";
  Object.assign(h, {
    row: profile(),
    accountType: "player",
    hiddenPhoto: null,
    birthday: null,
    saves: [],
    birthdaysSent: [],
    hold: null,
    unreadable: null,
    holdReads: null,
    saving: "works",
  });
});
afterEach(async () => {
  cleanup();
  vi.useRealTimers();
  release();
  onlineManager.setOnline(true);
  // A form that is closed saves what it still holds. What that save says belongs to this test, not to the next one.
  await new Promise((resolve) => setTimeout(resolve));
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe.each([
  ["the profile editor", "/profile/edit"],
  ["the welcome setup", "/onboarding/welcome"],
])("%s", (_form, path) => {
  it("shows what was changed on another device since this browser last saved, and keeps it", async () => {
    window.localStorage.setItem(COPY, JSON.stringify(olderCopy));
    const page = open(path);
    const name = await showing("Samantha Rivera");
    expect(city().value).toBe("Atlanta, GA, USA");
    expect(screen.getByLabelText("avatar").textContent).toBe("https://img.test/me.png");

    type(name, "Samantha R.");
    await page.leave();
    await waitFor(() => expect(h.saves).toEqual([{ id: "u-1", display_name: "Samantha R." }]));
  });

  it("keeps what is changed on another device while it is open", async () => {
    const page = open(path);
    const name = await showing("Samantha Rivera");
    Object.assign(h.row!, { city: "Decatur, GA, USA", avatar_url: "https://img.test/phone.png" });

    type(name, "Samantha R.");
    await page.leave();
    await waitFor(() =>
      expect(header()).toBe("Samantha R. · Decatur, GA, USA · https://img.test/phone.png"),
    );
    expect(h.row).toMatchObject({
      display_name: "Samantha R.",
      city: "Decatur, GA, USA",
      avatar_url: "https://img.test/phone.png",
    });
  });

  it.each([
    ["the profile can't be read", { unreadable: /profiles/ }],
    ["the date of birth can't be read", { unreadable: /birthday/ }],
    ["a photo that not everyone may see can't be read", { unreadable: /avatars/ }],
    ["there is no answer", { holdReads: new Promise<void>(() => {}) }],
  ])("says when %s, stores nothing, and opens once it can", async (_case, trouble) => {
    window.localStorage.setItem(COPY, JSON.stringify(olderCopy));
    Object.assign(h.row!, { avatar_visibility: "members", avatar_url: null });
    Object.assign(h, trouble);
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const page = open(path);
    await act(() => vi.advanceTimersByTimeAsync(30_000));
    await screen.findByRole("button", { name: "Try again" }, slow);
    expect(screen.queryByLabelText("City")).toBeNull();
    vi.useRealTimers();

    Object.assign(h, { unreadable: null, holdReads: null });
    press("Try again");
    await showing("Samantha Rivera");
    await page.leave();
    expect(h.saves).toEqual([]);
  });

  it("says at once when there is no connection, and opens by itself when there is one", async () => {
    const page = open("/");
    await screen.findByText("Another page", {}, slow);
    onlineManager.setOnline(false);
    await page.go(path);
    expect(await screen.findByRole("button", { name: "Try again" })).toBeTruthy();
    act(() => onlineManager.setOnline(true));
    await showing("Samantha Rivera");
  });

  it("shows what was typed right before it was left, and keeps it", async () => {
    const page = open(path);
    const name = await showing("Samantha Rivera");
    holdSaves();
    type(name, "Samantha R.");
    await page.leave();
    await page.reopen();
    // The change is not stored yet.
    await pause(100);
    expect(screen.queryByLabelText("City")).toBeNull();
    release();

    await showing("Samantha R.");
    type(city(), "Decatur, GA, USA");
    await page.leave();
    await waitFor(() => expect(h.saves).toHaveLength(2));
    expect(h.row).toEqual(profile({ display_name: "Samantha R.", city: "Decatur, GA, USA" }));
  });

  it("opens again without waiting for what other screens load after a save", async () => {
    const page = open(path);
    const feed = { queryKey: ["feed"], queryFn: () => new Promise<string>(() => {}) };
    const leaveFeed = new QueryObserver(page.client, feed).subscribe(() => {});
    type(await showing("Samantha Rivera"), "Samantha R.");
    await page.leave();
    await page.reopen();
    await showing("Samantha R.");
    leaveFeed();
  });

  it("stores the earlier details again when the save in between lost its answer", async () => {
    const page = open(path);
    const name = await showing("Samantha Rivera");
    h.saving = "answer lost";
    type(name, "Samantha R.");
    await waitFor(() => expect(h.row!.display_name).toBe("Samantha R."), slow);

    h.saving = "works";
    type(name, "Samantha Rivera");
    await page.leave();
    await waitFor(() => expect(h.row).toEqual(profile()));
  });

  it("shows the saved details everywhere at once, and refused ones nowhere", async () => {
    const page = open(path);
    const name = await showing("Samantha Rivera");
    h.saving = "refused";
    type(name, "Samantha R.");
    await waitFor(() => expect(h.saves).toHaveLength(1), slow);
    await pause(50);
    expect(header()).toContain("Samantha Rivera");
    expect(copy()).toBeNull();

    h.saving = "works";
    type(name, "Sam Rivera");
    await page.leave();
    await waitFor(() => expect(header()).toContain("Sam Rivera"));
    expect(copy()).toMatchObject({ name: "Sam Rivera", bio: "Point guard." });
  });

  it("keeps a photo that not everyone may see, and can remove or replace it", async () => {
    Object.assign(h.row!, { avatar_visibility: "members", avatar_url: null });
    h.hiddenPhoto = "https://img.test/private.png";
    const page = open(path);
    type(await showing("Samantha Rivera"), "Samantha R.");
    expect(screen.getByLabelText("avatar").textContent).toBe("https://img.test/private.png");
    await page.leave();
    await waitFor(() => expect(h.row!.display_name).toBe("Samantha R."));
    expect(h.hiddenPhoto).toBe("https://img.test/private.png");
    expect(header()).toContain("https://img.test/private.png");

    await page.reopen();
    const name = await showing("Samantha R.");
    h.saving = "photo stays";
    press("Remove avatar");
    await waitFor(() => expect(h.saves).toHaveLength(2), slow);
    h.saving = "works";
    type(name, "Samantha");
    await page.leave();
    await waitFor(() => expect(h.hiddenPhoto).toBeNull());
    await waitFor(() => expect(header()).not.toContain("https://img.test"));

    await page.reopen();
    await showing("Samantha");
    press("New avatar");
    await page.leave();
    await waitFor(() => expect(h.hiddenPhoto).toBe("https://img.test/new.png"));
    await waitFor(() => expect(header()).toContain("https://img.test/new.png"));
  });

  it("removes a photo, also one that was hidden on another device since it was opened", async () => {
    const page = open(path);
    await showing("Samantha Rivera");
    press("Remove avatar");
    await page.leave();
    await waitFor(() => expect(header()).not.toContain("https://img.test"));
    expect(h.row).toEqual(profile({ avatar_url: null }));

    h.row = profile();
    await page.reopen();
    await showing("Samantha Rivera");
    Object.assign(h.row, { avatar_visibility: "members", avatar_url: null });
    h.hiddenPhoto = "https://img.test/me.png";
    press("Remove avatar");
    await page.leave();
    await waitFor(() => expect(h.hiddenPhoto).toBeNull());
  });

  it("keeps a hidden photo that another device added while this form shows none", async () => {
    h.row = profile({ avatar_url: null });
    const page = open(path);
    const name = await showing("Samantha Rivera");
    h.row!.avatar_visibility = "members";
    h.hiddenPhoto = "https://img.test/phone.png";
    type(name, "Samantha R.");
    await page.leave();
    await waitFor(() => expect(h.row!.display_name).toBe("Samantha R."));
    await pause(50);
    expect(h.hiddenPhoto).toBe("https://img.test/phone.png");
  });

  it("doesn't blame the username for a lost connection", async () => {
    open(path);
    const name = await showing("Samantha Rivera");
    h.saving = "never arrives";
    type(name, "Samantha R.");
    await waitFor(() => expect(h.saves).toHaveLength(1), slow);
    await pause(50);
    const said = vi.mocked(toast.error).mock.calls.join() + document.body.textContent;
    expect(said).not.toContain("That username is taken");
  });

  it("doesn't call a date of birth saved that got lost, and sends it again", async () => {
    const page = open(path);
    await showing("Samantha Rivera");
    h.saving = "birthday lost";
    type(screen.getByLabelText("Birthday"), "03/04/1992");
    await waitFor(() => expect(h.birthdaysSent).toHaveLength(1), slow);
    await pause(50);
    expect(screen.queryByText(/^Saved/)).toBeNull();
    h.saving = "works";
    type(city(), "Decatur, GA, USA");
    await page.leave();
    await waitFor(() => expect(h.birthday).toBe("1992-03-04"), slow);
  });

  it("leaves a removed username empty", async () => {
    const page = open(path);
    type(await showing("@samrivera"), "");
    await page.leave();
    await waitFor(() => expect(h.row!.username).toBeNull());

    await page.reopen();
    type(await showing("Samantha Rivera"), "Samantha R.");
    expect(screen.getByPlaceholderText<HTMLInputElement>("@you").value).toBe("");
    await page.leave();
    await waitFor(() => expect(h.saves).toHaveLength(2));
    expect(h.row).toEqual(profile({ display_name: "Samantha R.", username: null }));
  });

  it("says when a username is taken, and stores the rest with another one", async () => {
    const page = open(path);
    const username = await showing("@samrivera");
    h.saving = "username taken";
    type(city(), "Decatur, GA, USA");
    type(username, "@sam");
    const said = () => [document.body.textContent, ...vi.mocked(toast.error).mock.calls].join();
    await waitFor(() => expect(said()).toContain("That username is taken."), slow);

    h.saving = "works";
    type(username, "@samr");
    await page.leave();
    await waitFor(() =>
      expect(h.row).toEqual(profile({ username: "samr", city: "Decatur, GA, USA" })),
    );
  });

  it("sends a date of birth once, and shows a stored one as locked", async () => {
    const page = open(path);
    const name = await showing("Samantha Rivera");
    type(screen.getByLabelText("Birthday"), "03/04/1992");
    await waitFor(() => expect(h.birthday).toBe("1992-03-04"), slow);
    type(name, "Samantha R.");
    await page.leave();
    await waitFor(() => expect(header()).toContain("Samantha R."));
    expect(h.birthdaysSent).toEqual(["1992-03-04"]);
    expect(copy()).toMatchObject({ birthday: "1992-03-04" });

    await page.reopen();
    await showing("Samantha R.");
    expect(screen.queryByLabelText("Birthday")).toBeNull();
    expect(screen.getByText("03/04/1992")).toBeTruthy();
  });

  it("saves the rest when a date of birth is typed that is no longer accepted", async () => {
    const page = open(path);
    const name = await showing("Samantha Rivera");
    h.birthday = "1992-03-04";
    type(screen.getByLabelText("Birthday"), "03/04/1993");
    type(name, "Samantha R.");
    await page.leave();
    await waitFor(() => expect(header()).toContain("Samantha R."));
    expect(h.birthdaysSent).toEqual(["1993-03-04"]);
  });

  it("starts a new member off with what the sign-in says, and stores that with the first change", async () => {
    h.row = justSignedUp();
    const page = open(path);
    await showing("@sam");
    await pause(1000);
    expect(h.saves).toEqual([]);

    type(city(), "Atlanta, GA, USA");
    await page.leave();
    await waitFor(() => expect(h.saves).toHaveLength(1));
    expect(h.row).toMatchObject({ display_name: "Sam", username: "sam", city: "Atlanta, GA, USA" });
  });

  it("saves when the browser can't keep a copy", async () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("The quota has been exceeded.", "QuotaExceededError");
    });
    open(path);
    type(await showing("Samantha Rivera"), "Samantha R.");
    expect(await screen.findAllByText(/^Saved/, {}, slow)).toBeTruthy();
    expect(h.row!.display_name).toBe("Samantha R.");
  });

  it("keeps what is being typed when the app loads its data again without a signal", async () => {
    const page = open(path);
    type(await showing("Samantha Rivera"), "Samantha R.");
    h.unreadable = /./;
    void page.client.invalidateQueries();
    const read = ["my-profile-edit", path, "u-1"];
    await waitFor(() => expect(page.client.getQueryState(read)?.status).toBe("error"), slow);
    await pause(50);
    expect(screen.getByDisplayValue("Samantha R.")).toBeTruthy();
    await waitFor(() => expect(h.row!.display_name).toBe("Samantha R."), slow);
  });

  it("stays open, with what is being typed, when the record of who is signed in is replaced", async () => {
    open(path);
    type(await showing("Samantha Rivera"), "Samantha R.");
    signIn("u-1");
    expect(screen.getByDisplayValue("Samantha R.")).toBeTruthy();
    await waitFor(() => expect(h.row!.display_name).toBe("Samantha R."), slow);
  });

  it("shows another member who signs in only their own details", async () => {
    open(path);
    await showing("Samantha Rivera");
    h.row = profile({ id: "u-2", display_name: "Pat Jones" });
    signIn("u-2");
    expect(screen.queryByDisplayValue("Samantha Rivera")).toBeNull();
    await showing("Pat Jones");
  });

  it("stores a link as a complete address", async () => {
    const page = open(path);
    type(await showing("https://example.com"), "Example.org ");
    await page.leave();
    const links = [{ type: "website", url: "https://example.org" }];
    await waitFor(() => expect(h.saves).toEqual([{ id: "u-1", links }]));
  });
});

describe("the profile editor", () => {
  it("puts the stored details on the member's open posts, not older ones of its own", async () => {
    const page = open("/profile/edit");
    const bio = await showing("Point guard.");
    Object.assign(h.row!, {
      city: "Decatur, GA, USA",
      sport_levels: { Basketball: rec, Soccer: rec },
      search_radius_mi: 60,
    });
    type(bio, "Point guard, left-handed.");
    await page.leave();
    await waitFor(() =>
      expect(syncAvailabilitiesFromProfile).toHaveBeenCalledWith({
        sports: [
          { name: "Basketball", level: rec },
          { name: "Soccer", level: rec },
        ],
        city: "Decatur, GA, USA",
        searchRadiusMi: 60,
      }),
    );
  });

  it("keeps the positions in this browser, which are not stored", async () => {
    const page = open("/profile/edit");
    await showing("Point guard.");
    press("Center");
    await page.leave();
    await waitFor(() => expect(h.saves).toEqual([{ id: "u-1" }]));
    const sports = [{ name: "Basketball", level: rec, positions: ["Center"] }];
    await waitFor(() => expect(copy()).toMatchObject({ sports }));

    await page.reopen();
    type(await showing("Point guard."), "Center.");
    await page.leave();
    await waitFor(() => expect(h.row!.bio).toBe("Center."));
    await waitFor(() => expect(copy()).toMatchObject({ sports, bio: "Center." }));
  });

  it("stores a distance that was picked in kilometers", async () => {
    h.row = profile({ search_radius_mi: null });
    setFeedPrefsFor("u-1", { ...DEFAULT_PREFS, maxDistanceMi: 25 / 1.609344 });
    const page = open("/profile/edit");
    type(await showing("Point guard."), "Center.");
    await page.leave();
    await waitFor(() => expect(h.row).toEqual(profile({ bio: "Center.", search_radius_mi: 16 })));
    await waitFor(() => expect(getFeedPrefsSnapshot().maxDistanceMi).toBe(16));
  });

  it("says when the last change is still being saved, and opens once it is", async () => {
    const page = open("/profile/edit");
    const bio = await showing("Point guard.");
    holdSaves();
    type(bio, "Center.");
    await page.leave();
    vi.useFakeTimers({ shouldAdvanceTime: true });
    await page.reopen();
    await act(() => vi.advanceTimersByTimeAsync(30_000));
    expect(await screen.findByText(/^Your last change is still being saved/)).toBeTruthy();
    vi.useRealTimers();

    release();
    press("Try again");
    await showing("Center.");
  });
});

describe("the profile editor's Done", () => {
  it("stores what a new member is shown, and only looking stores nothing", async () => {
    h.row = justSignedUp();
    const page = open("/profile/edit");
    await showing("@sam");
    press("Back to profile");
    await waitFor(() => expect(page.at()).toBe("/profile"));
    await pause(50);
    expect(h.saves).toEqual([]);

    await page.reopen();
    await showing("@sam");
    pressDone();
    await waitFor(() => expect(page.at()).toBe("/profile"), slow);
    expect(h.saves).toEqual([{ id: "u-1", username: "sam", search_radius_mi: 25 }]);
  });

  it("sends nothing more once a new member's details are stored", async () => {
    h.row = justSignedUp();
    const page = open("/profile/edit");
    await showing("@sam");
    type(city(), "Atlanta, GA, USA");
    await screen.findAllByText(/^Saved/, {}, slow);
    h.saving = "never arrives";
    pressDone();
    await waitFor(() => expect(page.at()).toBe("/profile"), slow);
    expect(h.saves).toHaveLength(1);
    expect(h.row).toMatchObject({ username: "sam", search_radius_mi: 25 });
  });

  it("waits for a new member's first save, which takes what they are shown along", async () => {
    h.row = justSignedUp();
    const page = open("/profile/edit");
    await showing("@sam");
    holdSaves();
    type(city(), "Atlanta, GA, USA");
    // Sent by now, and not answered yet.
    await pause(1000);
    pressDone();
    await pause(50);
    expect(page.at()).toBe("/profile/edit");

    release();
    await waitFor(() => expect(page.at()).toBe("/profile"), slow);
    await pause(50);
    expect(h.saves).toEqual([
      { id: "u-1", username: "sam", city: "Atlanta, GA, USA", search_radius_mi: 25 },
    ]);
  });

  it("sends nothing for a member who changed nothing", async () => {
    const page = open("/profile/edit");
    await showing("Samantha Rivera");
    pressDone();
    await waitFor(() => expect(page.at()).toBe("/profile"), slow);
    await pause(50);
    expect(h.saves).toEqual([]);
  });

  it("says why a save failed, and keeps the editor open", async () => {
    const page = open("/profile/edit");
    const username = await showing("@samrivera");
    h.saving = "username taken";
    type(username, "@taken");
    pressDone();
    await waitFor(
      () => expect(vi.mocked(toast.error).mock.calls).toEqual([["That username is taken."]]),
      slow,
    );

    h.saving = "never arrives";
    pressDone();
    await waitFor(() => expect(toast.error).toHaveBeenLastCalledWith(NO_CONNECTION), slow);
    expect(page.at()).toBe("/profile/edit");
    expect(screen.getByDisplayValue("@taken")).toBeTruthy();
  });

  it("keeps a new member in the editor until what they are shown is stored", async () => {
    h.row = justSignedUp();
    const page = open("/profile/edit");
    await showing("@sam");
    h.saving = "never arrives";
    pressDone();
    await waitFor(() => expect(toast.error).toHaveBeenLastCalledWith(NO_CONNECTION), slow);
    expect(page.at()).toBe("/profile/edit");

    h.saving = "works";
    pressDone();
    await waitFor(() => expect(page.at()).toBe("/profile"), slow);
    expect(h.row).toMatchObject({ username: "sam", search_radius_mi: 25 });
  });

  it("says what the form lacks, and keeps the editor open", async () => {
    const page = open("/profile/edit");
    type(await showing("Samantha Rivera"), "");
    pressDone();
    await waitFor(
      () => expect(vi.mocked(toast.error).mock.calls).toEqual([["Not saved: name is required."]]),
      slow,
    );
    expect(page.at()).toBe("/profile/edit");
    expect(h.saves).toEqual([]);
  });

  it("says what the form lacks once the save before it is answered, also when that came after the press", async () => {
    const page = open("/profile/edit");
    const name = await showing("Samantha Rivera");
    holdSaves();
    type(city(), "Decatur, GA, USA");
    // Sent by now, and not answered yet.
    await pause(1000);
    pressDone();
    type(name, "");
    release();
    await waitFor(
      () => expect(vi.mocked(toast.error).mock.calls).toEqual([["Not saved: name is required."]]),
      slow,
    );
    expect(page.at()).toBe("/profile/edit");
  });

  it("doesn't blame a name that was typed back before the save failed", async () => {
    const page = open("/profile/edit");
    const name = await showing("Samantha Rivera");
    holdSaves();
    type(city(), "Decatur, GA, USA");
    // Sent by now, and not answered yet.
    await pause(1000);
    type(name, "");
    pressDone();
    type(name, "Samantha R.");
    h.saving = "never arrives";
    release();
    await waitFor(() => expect(vi.mocked(toast.error).mock.calls).toEqual([[NO_CONNECTION]]), slow);
    expect(page.at()).toBe("/profile/edit");
  });
});

describe("the welcome setup", () => {
  it("goes on to the feed without a connection once everything is saved", async () => {
    const page = open("/onboarding/welcome");
    await showing("Samantha Rivera");
    type(city(), "Decatur, GA, USA");
    await screen.findAllByText(/^Saved/, {}, slow);
    h.saving = "never arrives";
    press("Continue");
    press("Continue");
    press("Continue to feed");
    await waitFor(() => expect(page.at()).toBe("/feed"), slow);
    expect(h.saves).toHaveLength(1);
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("stores what a new member is shown when they go on without typing", async () => {
    h.row = justSignedUp();
    const page = open("/onboarding/welcome");
    await showing("@sam");
    press("Continue");
    press("Continue");
    press("Continue to feed");
    await waitFor(() => expect(page.at()).toBe("/feed"), slow);
    // The setup starts at 15 km.
    expect(h.saves).toEqual([{ id: "u-1", username: "sam", search_radius_mi: 9 }]);
  });

  it("stays on the step when the last details can't be stored", async () => {
    const page = open("/onboarding/welcome");
    await showing("Samantha Rivera");
    h.saving = "never arrives";
    type(city(), "Decatur, GA, USA");
    press("Continue");
    press("Continue");
    press("Continue to feed");
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(NO_CONNECTION), slow);
    expect(page.at()).toBe("/onboarding/welcome");

    // By now the save that starts by itself has failed as well.
    await screen.findByRole("button", { name: "Retry" }, slow);
    const sent = h.saves.length;
    press("Continue to feed");
    await waitFor(() => expect(h.saves.length).toBeGreaterThan(sent), slow);
    await pause(50);
    expect(page.at()).toBe("/onboarding/welcome");
  });

  it.each([
    ["player", "Continue to feed", "/feed"],
    ["team", "Continue", "/onboarding/welcome"],
  ])(
    "stores what a %s changes while the last details are on their way",
    async (accountType, onward, next) => {
      h.accountType = accountType;
      const page = open("/onboarding/welcome");
      await showing("Samantha Rivera");
      type(city(), "Decatur, GA, USA");
      press("Continue");
      press("Continue");
      holdSaves();
      press(onward);
      press("Up to 60 mi");
      // The save that starts by itself has come up by now, while the first one is still not answered.
      await pause(1000);
      release();
      await waitFor(() => expect(h.row).toMatchObject({ search_radius_mi: 60 }), slow);
      expect(h.saves).toEqual([
        { id: "u-1", city: "Decatur, GA, USA" },
        { id: "u-1", search_radius_mi: 60 },
      ]);
      expect(page.at()).toBe(next);
      expect(toast.error).not.toHaveBeenCalled();
    },
  );

  it("shows what is stored when it opens, also when the account couldn't be read before", async () => {
    h.accountType = null;
    open("/onboarding/welcome");
    await screen.findByRole("button", { name: "Try again" }, slow);
    h.row = profile({ display_name: "Samantha R." });
    h.accountType = "player";
    press("Try again");
    await showing("Samantha R.");
  });

  it("opens for the account type of the person who signs in next", async () => {
    h.accountType = "team";
    open("/onboarding/welcome");
    await showing("Samantha Rivera");
    expect(document.body.textContent).toMatch(/Step 1 of 4/);
    h.accountType = "player";
    h.row = profile({ id: "u-2", display_name: "Pat Jones" });
    signIn("u-2");
    await showing("Pat Jones");
    expect(document.body.textContent).toMatch(/Step 1 of 3/);
  });

  it("starts with the sport that brought a new member here", async () => {
    window.sessionStorage.setItem("openrun:sport-context", "Soccer");
    h.row = profile({ sport: null, sport_levels: {} });
    open("/onboarding/welcome");
    await showing("Samantha Rivera");
    expect(window.sessionStorage.getItem("openrun:sport-context")).toBeNull();
    press("Continue");
    expect(await screen.findByRole("checkbox", { name: "Soccer" })).toHaveProperty("checked", true);
    press("Continue");
    press("Continue to feed");
    await waitFor(() => expect(h.saves).toEqual([{ id: "u-1", sport: "Soccer" }]), slow);
  });

  it("keeps the sports of a member who comes back through another one", async () => {
    window.sessionStorage.setItem("openrun:sport-context", "Soccer");
    open("/onboarding/welcome");
    await showing("Samantha Rivera");
    press("Continue");
    const picked = async (name: string) =>
      (await screen.findByRole<HTMLInputElement>("checkbox", { name })).checked;
    expect([await picked("Basketball"), await picked("Soccer")]).toEqual([true, false]);
  });
});

describe("other screens", () => {
  it("show this browser's copy until the profile can be read, and bring it up to date", async () => {
    window.localStorage.setItem(COPY, JSON.stringify(olderCopy));
    h.unreadable = /./;
    let answer = () => {};
    h.holdReads = new Promise((resolve) => (answer = resolve));
    const page = open("/");
    await screen.findByText("Another page", {}, slow);
    const loading = () => screen.getByRole("banner").getAttribute("aria-busy");
    expect(loading()).toBe("true");
    answer();
    await waitFor(() => expect(loading()).toBe("false"));
    expect(header()).toBe("Sam R · Boston, MA, USA · https://img.test/old.png");

    h.unreadable = null;
    void page.client.invalidateQueries();
    await waitFor(() =>
      expect(header()).toBe("Samantha Rivera · Atlanta, GA, USA · https://img.test/me.png"),
    );
    expect(copy()).toMatchObject({ name: "Samantha Rivera", city: "Atlanta, GA, USA" });
  });

  it.each([
    ["date of birth", /birthday/, "https://img.test/hidden.png"],
    ["photo, which not everyone may see,", /avatars/, ""],
  ])("show the rest when the %s can't be read, and keep the copy", async (_part, name, photo) => {
    window.localStorage.setItem(COPY, JSON.stringify(olderCopy));
    Object.assign(h.row!, { avatar_visibility: "members", avatar_url: null });
    Object.assign(h, { hiddenPhoto: "https://img.test/hidden.png", unreadable: name });
    open("/");
    await waitFor(() => expect(header()).toBe(`Samantha Rivera · Atlanta, GA, USA · ${photo}`));
    expect(copy()).toEqual(olderCopy);
  });

  it("ask again after an answer that never came", async () => {
    h.holdReads = new Promise(() => {});
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const page = open("/");
    await screen.findByText("Another page", {}, slow);
    await act(() => vi.advanceTimersByTimeAsync(30_000));
    vi.useRealTimers();
    h.holdReads = null;
    await page.go("/reader");
    await screen.findByText("Read by Samantha Rivera", {}, slow);
  });

  it("show what was saved, not an answer to what they had asked before", async () => {
    const page = open("/profile/edit");
    const name = await showing("Samantha Rivera");
    let answer = () => {};
    h.holdReads = new Promise((resolve) => (answer = resolve));
    void page.client.invalidateQueries({ queryKey: ["my-profile"] });
    h.holdReads = null;
    type(name, "Samantha R.");
    await page.leave();
    await waitFor(() => expect(header()).toContain("Samantha R."));
    answer();
    await pause(50);
    expect(header()).toContain("Samantha R.");
  });

  it("show the stored profile when this browser's copy is broken", async () => {
    window.localStorage.setItem(COPY, "{");
    open("/");
    await waitFor(() => expect(header()).toContain("Samantha Rivera"));
  });

  it("leave no copy behind where nothing was saved", async () => {
    open("/");
    await screen.findByText(/^Samantha Rivera/, {}, slow);
    expect(copy()).toBeNull();
  });
});

describe("between the two forms", () => {
  it("the second shows what was typed in the first", async () => {
    const page = open("/profile/edit");
    const name = await showing("Samantha Rivera");
    holdSaves();
    type(name, "Samantha R.");
    await page.go("/onboarding/welcome");
    await pause(100);
    expect(screen.queryByLabelText("City")).toBeNull();
    release();
    await showing("Samantha R.");
  });
});
