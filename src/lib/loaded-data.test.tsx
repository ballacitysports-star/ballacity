// @vitest-environment jsdom
/**
 * What an open tab does with the data it has loaded when the signed-in person changes: the real query client, the real
 * auth store (use-auth.ts) and the root layout's own listener (followLoadedData), on a small page. The auth client is
 * faked: it tells its listeners in the order they subscribed, all in one go, as supabase-js does. Requests answer with
 * whose session they went out with, so a screen always says whose answer it shows.
 */
import { readFileSync } from "node:fs";
import { Profiler, Suspense, type ReactNode } from "react";
import type { AuthChangeEvent, Session } from "@supabase/supabase-js";
import {
  QueryClient,
  QueryClientProvider,
  onlineManager,
  useMutation,
  useQuery,
  useSuspenseQuery,
} from "@tanstack/react-query";
import {
  Outlet,
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  useLoaderData,
} from "@tanstack/react-router";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Listener = (event: AuthChangeEvent, session: Session | null) => void;
const auth = vi.hoisted(() => ({
  session: null as unknown,
  listeners: [] as unknown[],
}));

// The two server functions of the date-of-birth step.
vi.mock("@tanstack/react-start", () => ({ useServerFn: (fn: unknown) => fn }));
vi.mock("@/lib/age-verification.functions", () => ({
  getMyAgeStatus: () => ask("age"),
  submitMyBirthday: () => ask("birthday"),
}));
vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    // The profile switch: refused.
    from: () => ({
      update: () => ({ eq: () => ask("switch").then(() => ({ error: new Error("refused") })) }),
    }),
    auth: {
      onAuthStateChange: (listener: Listener) => {
        auth.listeners.push(listener);
        // Each new listener first hears who the browser's session names.
        queueMicrotask(() => listener("INITIAL_SESSION", auth.session as Session | null));
        return { data: { subscription: { unsubscribe: () => undefined } } };
      },
      getSession: async () => ({ data: { session: auth.session }, error: null }),
      getUser: async () => ({
        data: { user: (auth.session as Session | null)?.user ?? null },
        error: null,
      }),
    },
  },
}));

const sessionOf = (id: string) =>
  ({
    access_token: `token-${id}`,
    user: { id, app_metadata: {}, user_metadata: {} },
  }) as unknown as Session;

/** An auth event, with the session the client holds from then on. Not in act(): React renders when it would in a page. */
function emit(event: AuthChangeEvent, id: string | null) {
  auth.session = id ? sessionOf(id) : null;
  for (const listener of [...auth.listeners] as Listener[]) {
    listener(event, auth.session as Session | null);
  }
}

/** Every request sent, with whose session it went. */
let asked: string[] = [];
/** The answers the test gives itself, by what was asked. */
let held: Record<string, Array<() => void>> = {};

function ask(what: string): Promise<string> {
  const who = (auth.session as Session | null)?.user.id ?? "visitor";
  asked.push(`${what} as ${who}`);
  const answer = `${what} for ${who}`;
  return held[what]
    ? new Promise((resolve) => held[what].push(() => resolve(answer)))
    : Promise.resolve(answer);
}

/** Some turns of the event loop: whatever was going to happen has. */
const settle = async () => {
  for (let i = 0; i < 5; i += 1) await new Promise((r) => setTimeout(r, 0));
};

/** The page's text after each commit, to see also what was on screen for one frame. */
let commits: string[] = [];
/** The commits from here on. */
function watch() {
  const from = commits.length;
  return () => commits.slice(from);
}

let client: QueryClient;
const router = { clearCache: vi.fn(), invalidate: vi.fn() };

/** Mounts `page` for whoever the browser's session names, with the root layout's listener. */
async function open(
  Page: (props: { useAuth: () => { user: { id: string } | null } }) => ReactNode,
  signedIn: string | null,
  appRouter: { clearCache: () => void; invalidate: () => unknown } = router,
) {
  auth.session = signedIn ? sessionOf(signedIn) : null;
  // Fresh modules: the auth store keeps its state for the life of the page.
  const { useAuth } = await import("@/hooks/use-auth");
  const { followLoadedData } = await import("@/lib/loaded-data");
  const { supabase } = await import("@/integrations/supabase/client");
  client = new QueryClient();
  render(
    <QueryClientProvider client={client}>
      <Profiler id="page" onRender={() => commits.push(document.body.textContent ?? "")}>
        <Page useAuth={useAuth} />
      </Profiler>
    </QueryClientProvider>,
  );
  supabase.auth.onAuthStateChange(followLoadedData(client, appRouter));
  await settle();
}

const shows = (text: string) => waitFor(() => expect(document.body.textContent).toContain(text));

/** One list per person, one that is the same for everyone who may see it (its key names nobody). */
function Page({ useAuth }: { useAuth: () => { user: { id: string } | null } }) {
  const { user } = useAuth();
  const mine = useQuery({
    queryKey: ["mine", user?.id],
    queryFn: () => ask("mine"),
    enabled: !!user,
  });
  const feed = useQuery({ queryKey: ["feed"], queryFn: () => ask("feed") });
  return (
    <>
      <p>{user ? (mine.isLoading ? "mine loading" : mine.data) : "signed out"}</p>
      <p>{feed.isLoading ? "feed loading" : (feed.data ?? "no feed")}</p>
    </>
  );
}

beforeEach(() => {
  vi.resetModules();
  auth.listeners = [];
  asked = [];
  held = {};
  commits = [];
  router.clearCache.mockClear();
  router.invalidate.mockClear();
  window.localStorage.clear();
});
afterEach(() => {
  cleanup();
  onlineManager.setOnline(true);
});

describe("a sign-out", () => {
  it("drops what is on screen and what is not, and loads the open page again for the visitor", async () => {
    await open(Page, "a");
    await shows("feed for a");
    client.setQueryData(["left earlier"], "left for a");
    expect(asked).toEqual(["feed as a", "mine as a"]);

    const since = watch();
    emit("SIGNED_OUT", null);
    // At once, not only when the new answers are in.
    expect(client.getQueryCache().getAll()).toEqual([]);
    await shows("feed for visitor");

    expect(since().filter((text) => text.includes("for a"))).toEqual([]);
    expect(since()[0]).toContain("feed loading");
    expect(client.getQueryCache().find({ queryKey: ["left earlier"] })).toBeUndefined();
    expect(client.getQueryCache().find({ queryKey: ["mine", "a"] })).toBeUndefined();
    // Asked once, as the visitor: nothing goes out for the person who left.
    await settle();
    expect(asked.slice(2)).toEqual(["feed as visitor"]);
  });

  it("keeps out an answer that was still on its way, on screen or not", async () => {
    held = { feed: [], left: [] };
    await open(Page, "a");
    void client.prefetchQuery({ queryKey: ["left"], queryFn: () => ask("left") });
    expect(asked).toEqual(["feed as a", "mine as a", "left as a"]);

    emit("SIGNED_OUT", null);
    await settle();
    expect(asked.slice(3)).toEqual(["feed as visitor"]);
    held.feed[0]();
    held.left[0]();
    await settle();
    expect(document.body.textContent).toContain("feed loading");
    expect(client.getQueryData(["feed"])).toBeUndefined();
    expect(client.getQueryCache().find({ queryKey: ["left"] })).toBeUndefined();

    held.feed[1]();
    await shows("feed for visitor");
  });

  it("loads again a screen that had nothing to show yet, and so no reason to render again", async () => {
    held = { slow: [] };
    // Reads only the answer, and nothing about who is signed in.
    const Slow = () => {
      const { data } = useQuery({ queryKey: ["slow"], queryFn: () => ask("slow") });
      return <p>{data ?? "slow loading"}</p>;
    };
    await open(Slow, "a");
    expect(asked).toEqual(["slow as a"]);
    emit("SIGNED_OUT", null);
    await settle();
    expect(asked).toEqual(["slow as a", "slow as visitor"]);
    held.slow[0]();
    held.slow[1]();
    await shows("slow for visitor");
    expect(commits.filter((text) => text.includes("for a"))).toEqual([]);
  });

  it("leaves nothing for a list that keeps showing its last answer while the next one loads", async () => {
    const Keeps = ({ useAuth }: { useAuth: () => { user: { id: string } | null } }) => {
      const { user } = useAuth();
      const { data } = useQuery({
        queryKey: ["profiles", user?.id],
        queryFn: () => ask("profiles"),
        enabled: !!user,
        placeholderData: (previous?: string) => previous,
      });
      return <p>{data ?? "no profiles"}</p>;
    };
    await open(Keeps, "a");
    await shows("profiles for a");
    const since = watch();
    emit("SIGNED_OUT", null);
    await shows("no profiles");
    emit("SIGNED_IN", "b");
    await shows("profiles for b");
    expect(since().filter((text) => text.includes("for a"))).toEqual([]);
  });

  it("holds a page that waits for its answer, and shows the visitor's", async () => {
    const Waits = () => {
      const { data } = useSuspenseQuery({ queryKey: ["event"], queryFn: () => ask("event") });
      return <p>{data}</p>;
    };
    await open(
      () => (
        <Suspense fallback={<p>event loading</p>}>
          <Waits />
        </Suspense>
      ),
      "a",
    );
    await shows("event for a");
    emit("SIGNED_OUT", null);
    await waitFor(() => expect(screen.queryByText("event for visitor")).toBeTruthy());
    expect(asked).toEqual(["event as a", "event as visitor"]);
  });

  it("drops the changes too: one that waits for a connection is never sent, one on its way ends", async () => {
    held = { save: [] };
    let save!: (what: string) => void;
    let saveOther!: (what: string) => void;
    await open(() => {
      save = useMutation({ mutationFn: ask }).mutate;
      saveOther = useMutation({ mutationFn: ask }).mutate;
      return null;
    }, "a");
    save("done");
    await settle();
    save("save");
    await settle();
    onlineManager.setOnline(false);
    saveOther("waiting");
    await settle();
    expect(asked).toEqual(["done as a", "save as a"]);
    const changes = client.getMutationCache();
    expect(changes.getAll()).toHaveLength(3);

    emit("SIGNED_OUT", null);
    // Counted until it answers: a settings screen keeps its switches off for a save still out.
    expect(changes.getAll().map((c) => c.state.variables)).toEqual(["save"]);
    held.save[0]();
    await settle();
    expect(changes.getAll()).toEqual([]);

    emit("SIGNED_IN", "b");
    onlineManager.setOnline(true);
    await settle();
    expect(asked).toEqual(["done as a", "save as a"]);
  });

  it("has the stores forget, clears the last visited page and reloads the router, with the cache empty by then", async () => {
    await open(Page, "a");
    const { onPersonGone } = await import("@/lib/per-user-state");
    const { LAST_VISITED_KEY } = await import("@/lib/last-visited");
    const cached = () => client.getQueryCache().getAll().length;
    const order: string[] = [];
    onPersonGone(() => {
      throw new Error("one store failing");
    });
    onPersonGone(() => order.push(`stores forget with ${cached()} cached`));
    router.clearCache.mockImplementationOnce(() => order.push("pages left earlier go"));
    router.invalidate.mockImplementationOnce(() => order.push(`loaders with ${cached()} cached`));
    window.localStorage.setItem(LAST_VISITED_KEY, "/account");

    emit("SIGNED_OUT", null);
    expect(order).toEqual([
      "stores forget with 0 cached",
      "pages left earlier go",
      "loaders with 0 cached",
    ]);
    expect(window.localStorage.getItem(LAST_VISITED_KEY)).toBeNull();
  });

  it("a page still loading through the router loads for the visitor, never the error screen", async () => {
    held = { event: [] };
    const EventPage = () => <p>{useLoaderData({ from: "/" as never })}</p>;
    const rootRoute = createRootRoute({ component: Outlet });
    const eventRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/",
      loader: () => client.ensureQueryData({ queryKey: ["event"], queryFn: () => ask("event") }),
      pendingComponent: () => <p>event loading</p>,
      errorComponent: () => <p>event failed</p>,
      component: EventPage,
    });
    const appRouter = createRouter({
      routeTree: rootRoute.addChildren([eventRoute]),
      history: createMemoryHistory({ initialEntries: ["/"] }),
      defaultPendingMs: 0,
      defaultPendingMinMs: 0,
    });
    await open(() => <RouterProvider router={appRouter as never} />, "a", appRouter);
    await waitFor(() => expect(asked).toEqual(["event as a"]));

    emit("SIGNED_OUT", null);
    await waitFor(() => expect(asked).toEqual(["event as a", "event as visitor"]));
    held.event[0]();
    held.event[1]();
    await shows("event for visitor");
    expect(commits.filter((text) => /failed|for a/.test(text))).toEqual([]);
  });
});

describe("one account directly after another", () => {
  it("drops the first one's data, and loads the open page once for the second", async () => {
    await open(Page, "guardian");
    await shows("feed for guardian");
    client.setQueryData(["left earlier"], "left for guardian");
    const since = watch();
    emit("SIGNED_IN", "child");
    await shows("mine for child");
    await shows("feed for child");
    expect(since().filter((text) => text.includes("for guardian"))).toEqual([]);
    expect(client.getQueryCache().find({ queryKey: ["left earlier"] })).toBeUndefined();
    await settle();
    expect(asked.slice(2)).toEqual(["mine as child", "feed as child"]);
    // The same account's next events are no news.
    emit("SIGNED_IN", "child");
    emit("TOKEN_REFRESHED", "child");
    await settle();
    expect(asked).toHaveLength(4);
  });
});

describe("the same person", () => {
  it("a sign-in event that repeats who the page opened with, or a new token, does nothing", async () => {
    await open(Page, "a");
    await shows("feed for a");
    const since = watch();
    // supabase-js sends these after INITIAL_SESSION, when a tab opens or is looked at again, and about hourly.
    emit("SIGNED_IN", "a");
    emit("SIGNED_IN", "a");
    emit("TOKEN_REFRESHED", "a");
    await settle();
    expect(asked).toEqual(["feed as a", "mine as a"]);
    expect(since()).toEqual([]);
    expect(router.invalidate).not.toHaveBeenCalled();
    expect(client.getQueryData(["feed"])).toBe("feed for a");
  });

  it("a change to their record loads again behind what is shown", async () => {
    await open(Page, "a");
    await shows("feed for a");
    const left = client.setQueryData(["left earlier"], "left for a");
    const since = watch();
    emit("USER_UPDATED", "a");
    await settle();
    expect(asked.slice(2)).toEqual(["feed as a", "mine as a"]);
    expect(since().filter((text) => /loading|no feed/.test(text))).toEqual([]);
    expect(client.getQueryData(["left earlier"])).toBe(left);
    expect(router.invalidate).toHaveBeenCalledTimes(1);
    expect(router.clearCache).not.toHaveBeenCalled();
  });
});

describe("a sign-in after a signed-out visit", () => {
  it("loads again behind what the visitor saw", async () => {
    await open(Page, null);
    await shows("feed for visitor");
    const since = watch();
    emit("SIGNED_IN", "a");
    await shows("feed for a");
    await shows("mine for a");
    expect(since().filter((text) => text.includes("feed loading"))).toEqual([]);
  });

  it("leaves the answers the sign-up form saved for right after it, also after a sign-out", async () => {
    await open(Page, "a");
    const { stashPendingDob, readPendingDob } = await import("@/lib/age-verification");
    const forLater = {
      "openrun:pending-legal-consent": "consent",
      "ballacity.pending_guardian": "guardian",
      "openrun.pending_account_type": "player",
    };
    emit("SIGNED_OUT", null);
    await settle();
    stashPendingDob("2001-02-03");
    for (const [key, value] of Object.entries(forLater)) window.localStorage.setItem(key, value);
    window.sessionStorage.setItem("openrun:oauth-next", "/games/g1");

    emit("SIGNED_IN", "b");
    await shows("mine for b");
    expect(readPendingDob()).toBe("2001-02-03");
    for (const [key, value] of Object.entries(forLater)) {
      expect(window.localStorage.getItem(key)).toBe(value);
    }
    expect(window.sessionStorage.getItem("openrun:oauth-next")).toBe("/games/g1");
  });
});

describe("an answer that a screen writes into the cache itself", () => {
  it("a profile switch that fails once someone else is signed in does not put the list back", async () => {
    held = { switch: [] };
    const { myProfilesKey, useSwitchProfile } = await import("@/lib/account-profiles");
    let switchTo!: (profile: never) => void;
    await open(({ useAuth }) => {
      useAuth();
      switchTo = useSwitchProfile().mutate;
      return null;
    }, "a");
    const list = { profiles: [{ id: "p1" }, { id: "p2" }], activeId: "p1", active: { id: "p1" } };
    client.setQueryData(myProfilesKey("a"), list);
    switchTo({ id: "p2" } as never);
    await waitFor(() => expect(held.switch).toHaveLength(1));
    expect(client.getQueryData(myProfilesKey("a"))).toMatchObject({ activeId: "p2" });

    // Same person: a failed switch goes back to the profile it came from.
    held.switch[0]();
    await waitFor(() =>
      expect(client.getQueryData(myProfilesKey("a"))).toMatchObject({ activeId: "p1" }),
    );

    switchTo({ id: "p2" } as never);
    await waitFor(() => expect(held.switch).toHaveLength(2));
    emit("SIGNED_IN", "b");
    await settle();
    held.switch[1]();
    await settle();
    expect(client.getQueryCache().getAll()).toEqual([]);
  });

  it("a date of birth saved as someone else signs in does not become their answer", async () => {
    held = { birthday: [], age: [] };
    const { AGE_STATUS_KEY, useMyAgeStatus, useSubmitBirthday } =
      await import("@/lib/age-verification");
    let submit!: (iso: string) => Promise<unknown>;
    await open(({ useAuth }) => {
      const { user } = useAuth();
      const status = useMyAgeStatus(!!user);
      submit = useSubmitBirthday();
      return <p>{status.isLoading ? "age loading" : String(status.data ?? "no answer")}</p>;
    }, "a");
    held.age[0]();
    await shows("age for a");

    // Nobody else has come: the saved answer shows at once, before it is read again.
    const saved = submit("2001-02-03");
    held.birthday[0]();
    await shows("birthday for a");
    await waitFor(() => expect(held.age).toHaveLength(2));
    held.age[1]();
    await saved;

    const late = submit("2001-02-03");
    emit("SIGNED_IN", "b");
    await waitFor(() => expect(held.age).toHaveLength(3));
    const since = watch();
    held.birthday[1]();
    await settle();
    expect(client.getQueryData(AGE_STATUS_KEY)).toBeUndefined();
    held.age[2]();
    await shows("age for b");
    await late;
    expect(since().filter((text) => text.includes("for a"))).toEqual([]);
  });
});

describe("the root route", () => {
  it("hands every auth event to it, with the page's own query client and router", () => {
    const root = readFileSync("src/routes/__root.tsx", "utf8");
    const mounted = root.slice(root.indexOf("function RootComponent()"));
    expect(mounted).toMatch(
      /^ {4}const onIdentityEvent = followLoadedData\(queryClient, router\);$/m,
    );
    // First, and whatever the event: only the sign-in follow-up after it picks its events.
    expect(mounted).toMatch(
      /onAuthStateChange\(\(event, session\) => \{\n {6}onIdentityEvent\(event, session\);\n/,
    );
  });
});
