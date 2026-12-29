// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { act, renderHook } from "@testing-library/react";

/**
 * The identity's full read of every game (ensureDbHydrated) has a deadline: unanswered at HOSTED_GAMES_READ_DEADLINE_MS
 * the store reports it failed (the feed's Try again), without cancelling it, and a late answer is used under the
 * newest-read order. After a failure the store sets up a retry, one read at a time. A failure while online always arms
 * its timer, also with no screen showing the list (useHostedGames; a page that only reads live counts or the status
 * does not count), and a screen that opens before the timer's time sends nothing. The timer's pause is
 * HOSTED_GAMES_RETRY_FIRST_MS, then twice as long each time it is armed again, up to HOSTED_GAMES_RETRY_MAX_MS. A
 * failure, or the timer's time, while offline makes the retry wait for the browser's `online` event, whatever screens
 * there are; that event sends it if a screen shows the list (it does not start the pauses over). The timer's time while
 * online, or the `online` event, with no screen showing the list leaves nothing set up: the next screen to show it
 * sends at once, also offline (unless Try again, a change of identity or a reload comes first). Success (each one, not
 * only the first load), Try again, a change of identity and the page going away (pagehide, unless the browser keeps the
 * page in its back/forward cache) start the pauses over and drop the retry, a wait for `online` included; Try again and
 * a change of identity start them over also while the store's own retry is out, with nothing set up. The auth
 * handler's same-user reload (USER_UPDATED) is none of these: while a retry is set up it sends nothing. A read sent
 * before Try again, a change of identity or a same-user reload that fails later, or one sent before a change of
 * identity that answers later, cancels neither the newer read's deadline nor its retry (a wait for `online` included),
 * and does not start the pauses over, also while the newer read is out. One sent before Try again that answers later
 * loads the store (the newest-read order decides what it applies), so it drops both, as any success does. The wait for
 * the read of the session this tab holds (startNewIdentity's `heldSession`) has no deadline of its own.
 */

type Row = Record<string, unknown>;
type Answer = { data: unknown; error: unknown };
type Deferred = { resolve: (a: Answer) => void };

const h = vi.hoisted(() => ({
  listReads: [] as Deferred[],
  onAuth: null as null | ((event: string, session: unknown) => void),
  session: null as unknown,
  // While set, a read of the session this tab holds (getSession) answers only once the test releases it.
  holdSession: false,
  heldSessions: [] as Array<() => void>,
}));

vi.mock("@/hooks/use-media-url", () => ({ clearMediaUrlCache: () => undefined }));

vi.mock("@/integrations/supabase/client", () => {
  const query = {
    select: () => query,
    is: () => query,
    order: () => query,
    limit: () =>
      new Promise<Answer>((resolve) => {
        h.listReads.push({ resolve });
      }),
  };
  const channel = { on: () => channel, subscribe: () => channel };
  const sessionNow = () => ({ data: { session: h.session }, error: null });
  return {
    supabase: {
      from: () => query,
      channel: () => channel,
      removeChannel: () => undefined,
      auth: {
        onAuthStateChange: (cb: (event: string, session: unknown) => void) => {
          h.onAuth = (event, session) => {
            h.session = event === "SIGNED_OUT" ? null : session;
            cb(event, session);
          };
          return { data: { subscription: { unsubscribe() {} } } };
        },
        getSession: () =>
          h.holdSession
            ? new Promise((resolve) => {
                h.heldSessions.push(() => resolve(sessionNow()));
              })
            : Promise.resolve(sessionNow()),
      },
    },
  };
});

function row(id: string, joined: number): Row {
  return {
    id,
    host_id: "host-1",
    sport: "Basketball",
    title: `Game ${id}`,
    date: "2030-01-01T18:00:00.000Z",
    duration: "90 min",
    location: "Court",
    neighborhood: "Here",
    distance_mi: null,
    lat: null,
    lng: null,
    max_players: 10,
    joined,
    skill: "All Levels",
    price: 0,
    indoor: false,
    is_private: false,
    urgent: null,
    trending: null,
    image: "",
    description: "",
    equipment: null,
    status: null,
    joins_closed: false,
    host_snapshot: null,
    hidden_at: null,
  };
}

const advance = (ms: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
/** The store's full read number `i` (from 0), which must have been sent. */
function sentRead(i: number): Deferred {
  expect(h.listReads.length, `full read ${i} was sent`).toBeGreaterThan(i);
  return h.listReads[i]!;
}
const answer = (i: number, rows: Row[]) =>
  act(async () => {
    sentRead(i).resolve({ data: rows, error: null });
    await vi.advanceTimersByTimeAsync(0);
  });
const fail = (i: number) =>
  act(async () => {
    sentRead(i).resolve({ data: null, error: { message: "Failed to fetch" } });
    await vi.advanceTimersByTimeAsync(0);
  });

// What navigator.onLine says: stubbed for every test (beforeEach) and restored after it (afterEach).
let online = true;
let onLineStub: MockInstance<() => boolean> | undefined;
/** The browser is back online: navigator.onLine says so, and its `online` event fires. */
const goOnline = () =>
  act(() => {
    online = true;
    window.dispatchEvent(new Event("online"));
  });
const beforeUnload = () =>
  act(() => {
    window.dispatchEvent(new Event("beforeunload"));
  });
/** The page is hidden: kept in the browser's back/forward cache when `persisted`; a plain Event when undefined. */
const pageHide = (persisted: boolean | undefined) =>
  act(() => {
    window.dispatchEvent(
      persisted === undefined
        ? new Event("pagehide")
        : new PageTransitionEvent("pagehide", { persisted }),
    );
  });

/** A screen that uses the store: its games (which reads the store), its load status and g1's count. */
function renderScreen(store: typeof import("./hosted-games-store")) {
  return renderHook(() => ({
    games: store.useHostedGames(),
    status: store.useHostedGamesStatus(),
    g1: store.useHostedGameJoined("g1"),
  }));
}
/** A screen that shows only the list: useHostedGames is its one subscriber. */
function renderListOnly(store: typeof import("./hosted-games-store")) {
  return renderHook(() => store.useHostedGames());
}
/** A page that only reads g1's live count and the load status, and shows no list. */
function renderCountsOnly(store: typeof import("./hosted-games-store")) {
  return renderHook(() => ({
    status: store.useHostedGamesStatus(),
    g1: store.useHostedGameJoined("g1"),
  }));
}

async function mount() {
  vi.resetModules();
  const store = await import("./hosted-games-store");
  const perUser = await import("./per-user-state");
  const hook = renderScreen(store);
  await advance(0);
  expect(h.listReads).toHaveLength(1);
  return { store, perUser, hook };
}

beforeEach(() => {
  h.listReads = [];
  h.onAuth = null;
  h.session = null;
  h.holdSession = false;
  h.heldSessions = [];
  online = true;
  onLineStub = vi.spyOn(navigator, "onLine", "get").mockImplementation(() => online);
  localStorage.clear();
  vi.useFakeTimers();
});
afterEach(() => {
  // Every store loaded in this file tears down as on the page going away: no retry or deadline outlives its test.
  window.dispatchEvent(new Event("pagehide"));
  vi.useRealTimers();
  onLineStub?.mockRestore();
  onLineStub = undefined;
  vi.restoreAllMocks();
});

describe("hosted games store: the first full read's deadline", () => {
  it("reports a read unanswered at its deadline (10 s) as failed, and sends nothing beside it", async () => {
    const { hook } = await mount();
    // Literals, not the store's constant: they pin the deadline's value, which the other tests read from the store.
    await advance(9_999);
    expect(hook.result.current.status).toBe("loading");
    await advance(1);
    expect(hook.result.current.status).toBe("error");
    // Re-reading the store (reporting the failure did) and a long wait send nothing while the read is out.
    hook.rerender();
    await advance(10 * 60_000);
    expect(h.listReads).toHaveLength(1);
    expect(hook.result.current.status).toBe("error");
  });

  it("uses a late answer: the games show and the store is ready", async () => {
    const { store, hook } = await mount();
    await advance(store.HOSTED_GAMES_READ_DEADLINE_MS + 5_000);
    expect(hook.result.current.status).toBe("error");
    await answer(0, [row("g1", 4)]);
    expect(hook.result.current).toMatchObject({ status: "ready", g1: 4 });
    expect(hook.result.current.games.map((g) => g.id)).toEqual(["g1"]);
    await advance(10 * 60_000);
    expect(h.listReads).toHaveLength(1);
  });

  it("a late answer from before Try again never replaces the newer read's answer", async () => {
    const { store, hook } = await mount();
    // Past its deadline the screens offer Try again, and it is pressed while the first read is still out.
    await advance(store.HOSTED_GAMES_READ_DEADLINE_MS);
    expect(hook.result.current.status).toBe("error");
    act(() => store.retryHostedGames());
    expect(hook.result.current.status).toBe("loading");
    expect(h.listReads).toHaveLength(2);
    await answer(1, [row("g1", 3)]);
    expect(hook.result.current).toMatchObject({ status: "ready", g1: 3 });
    await answer(0, [row("g1", 2), row("g9", 0)]);
    expect(hook.result.current.g1).toBe(3);
    expect(store.getHostedGame("g9")).toBeUndefined();
  });

  it("gives Try again's read its own deadline; the read it replaced no longer reports", async () => {
    const { store, hook } = await mount();
    await advance(store.HOSTED_GAMES_READ_DEADLINE_MS - 2_000);
    act(() => store.retryHostedGames());
    // The first read's deadline passes: Try again's read is the one the screens wait for.
    await advance(2_000);
    expect(hook.result.current.status).toBe("loading");
    await advance(store.HOSTED_GAMES_READ_DEADLINE_MS - 2_001);
    expect(hook.result.current.status).toBe("loading");
    await advance(1);
    expect(hook.result.current.status).toBe("error");
  });

  it.each<[string, "tryAgain" | "identity", "fails" | "answers"]>([
    ["the read Try again replaced fails", "tryAgain", "fails"],
    ["the previous identity's read fails after a change of identity", "identity", "fails"],
    ["the previous identity's read answers after a change of identity", "identity", "answers"],
  ])("%s: the newer read's deadline still reports", async (_what, newer, older) => {
    const { store, perUser, hook } = await mount();
    await advance(1_000);
    if (newer === "tryAgain") act(() => store.retryHostedGames());
    else
      await act(async () => {
        await perUser.resetPerUserClientState();
      });
    expect(h.listReads).toHaveLength(2);
    // The older read settles while the newer one is out: it applies nothing, and says nothing about the newer one.
    if (older === "fails") await fail(0);
    else await answer(0, [row("g1", 9)]);
    expect(hook.result.current).toMatchObject({ status: "loading", g1: undefined });
    await advance(store.HOSTED_GAMES_READ_DEADLINE_MS - 1);
    expect(hook.result.current.status).toBe("loading");
    await advance(1);
    expect(hook.result.current.status).toBe("error");
    expect(h.listReads).toHaveLength(2);
  });

  it("a late answer clears a retry already set up after Try again's read failed", async () => {
    const { store, hook } = await mount();
    act(() => h.onAuth!("INITIAL_SESSION", { user: { id: "user-a" } }));
    await advance(store.HOSTED_GAMES_READ_DEADLINE_MS);
    act(() => store.retryHostedGames());
    await fail(1);
    expect(hook.result.current.status).toBe("error");
    await answer(0, [row("g1", 2)]);
    expect(hook.result.current).toMatchObject({ status: "ready", g1: 2 });
    // Nothing set up for the failed read is left to hold a later reload back: the auth handler's (the same user,
    // updated) goes at once.
    act(() => h.onAuth!("USER_UPDATED", { user: { id: "user-a" } }));
    expect(h.listReads).toHaveLength(3);
    await answer(2, [row("g1", 3)]);
    expect(hook.result.current).toMatchObject({ status: "ready", g1: 3 });
    await advance(10 * 60_000);
    expect(h.listReads).toHaveLength(3);
  });

  it("gives a reload after the store has loaded a deadline too: the games stay listed, and a late answer is used", async () => {
    const { store, hook } = await mount();
    act(() => h.onAuth!("INITIAL_SESSION", { user: { id: "user-a" } }));
    await answer(0, [row("g1", 2)]);
    expect(hook.result.current).toMatchObject({ status: "ready", g1: 2 });
    // The same user, updated: the auth handler reloads, and that read hangs.
    act(() => h.onAuth!("USER_UPDATED", { user: { id: "user-a" } }));
    expect(h.listReads).toHaveLength(2);
    await advance(store.HOSTED_GAMES_READ_DEADLINE_MS - 1);
    expect(hook.result.current.status).toBe("ready");
    // At its deadline the store reports it failed (the feed's "Couldn't refresh games" banner with Try again), and
    // the games it holds stay listed.
    await advance(1);
    expect(hook.result.current).toMatchObject({ status: "error", g1: 2 });
    expect(hook.result.current.games.map((g) => g.id)).toEqual(["g1"]);
    await answer(1, [row("g1", 5)]);
    expect(hook.result.current).toMatchObject({ status: "ready", g1: 5 });
  });
});

describe("hosted games store: retries after a failed first read", () => {
  it("tries again by itself after 2 s, doubling to 60 s, and stays on 'error' meanwhile", async () => {
    const { store, hook } = await mount();
    const pauses = [2_000, 4_000, 8_000, 16_000, 32_000, 60_000, 60_000];
    expect(pauses[0]).toBe(store.HOSTED_GAMES_RETRY_FIRST_MS);
    expect(pauses.at(-1)).toBe(store.HOSTED_GAMES_RETRY_MAX_MS);
    for (const pause of pauses) {
      const sent = h.listReads.length;
      await fail(sent - 1);
      expect(hook.result.current.status).toBe("error");
      await advance(pause - 1);
      expect(h.listReads).toHaveLength(sent);
      await advance(1);
      expect(h.listReads).toHaveLength(sent + 1);
      // A retry does not take the screens back to loading (no flicker): Try again stays.
      expect(hook.result.current.status).toBe("error");
    }
    await answer(h.listReads.length - 1, [row("g1", 1)]);
    expect(hook.result.current).toMatchObject({ status: "ready", g1: 1 });
    await advance(10 * 60_000);
    expect(h.listReads).toHaveLength(pauses.length + 1);
  });

  it("a screen that only shows the list (one subscriber) gets the retry at its time, and offline the online event sends with it", async () => {
    vi.resetModules();
    const store = await import("./hosted-games-store");
    renderListOnly(store);
    await advance(0);
    expect(h.listReads).toHaveLength(1);
    await fail(0);
    await advance(store.HOSTED_GAMES_RETRY_FIRST_MS - 1);
    expect(h.listReads).toHaveLength(1);
    await advance(1);
    expect(h.listReads).toHaveLength(2);
    online = false;
    await fail(1);
    await advance(store.HOSTED_GAMES_RETRY_MAX_MS * 10);
    expect(h.listReads).toHaveLength(2);
    await goOnline();
    expect(h.listReads).toHaveLength(3);
  });

  it("never sends a retry while one is out, also past that one's deadline", async () => {
    const { store } = await mount();
    await fail(0);
    await advance(store.HOSTED_GAMES_RETRY_FIRST_MS);
    expect(h.listReads).toHaveLength(2);
    await advance(10 * 60_000);
    expect(h.listReads).toHaveLength(2);
    // Its failure sets up the next, after the next pause.
    await fail(1);
    await advance(4_000 - 1);
    expect(h.listReads).toHaveLength(2);
    await advance(1);
    expect(h.listReads).toHaveLength(3);
  });

  it("does not send on every re-read of the store while a retry waits; the retry goes at its time", async () => {
    const { store, hook } = await mount();
    await fail(0);
    for (let i = 0; i < 5; i++) hook.rerender();
    await advance(store.HOSTED_GAMES_RETRY_FIRST_MS - 1);
    for (let i = 0; i < 5; i++) hook.rerender();
    expect(h.listReads).toHaveLength(1);
    await advance(1);
    expect(h.listReads).toHaveLength(2);
  });

  it("Try again sends at once, drops the retry set up, and starts the pauses over", async () => {
    const { store, hook } = await mount();
    await fail(0);
    expect(hook.result.current.status).toBe("error");
    await advance(1_000);
    act(() => store.retryHostedGames());
    expect(hook.result.current.status).toBe("loading");
    expect(h.listReads).toHaveLength(2);
    // The retry set up for the first failure (due at 2 s) does not go beside Try again's read.
    await advance(1_000);
    expect(h.listReads).toHaveLength(2);
    await fail(1);
    expect(hook.result.current.status).toBe("error");
    await advance(store.HOSTED_GAMES_RETRY_FIRST_MS - 1);
    expect(h.listReads).toHaveLength(2);
    await advance(1);
    expect(h.listReads).toHaveLength(3);
  });

  // Nothing reads the store after Try again returns: a page that only reads the status and counts never sends, and a
  // screen that only shows the list reads the store only while Try again tells it of the change to loading (React
  // checks its snapshot then, and under the store that read sends), and it gets the same games, so it does not render
  // again. So Try again's read must go inside retryHostedGames, with the retry set up already gone. The two counts-only
  // cases guard retryHostedGames's own send; in the list-only case the screen's snapshot check sends the read, so that
  // case guards only that the retry is gone before Try again tells the screens of the change.
  it.each<[string, "countsOnly" | "listOnly", boolean]>([
    ["a page that only reads the status and counts, the retry on its pause", "countsOnly", false],
    [
      "a page that only reads the status and counts, the retry waiting for online",
      "countsOnly",
      true,
    ],
    ["a screen that only shows the list, the retry on its pause", "listOnly", false],
  ])("Try again while a retry is set up sends at once (%s)", async (_what, page, offline) => {
    const { store, hook } = await mount();
    hook.unmount();
    const shown = page === "countsOnly" ? renderCountsOnly(store) : renderListOnly(store);
    online = !offline;
    await fail(0);
    expect(h.listReads).toHaveLength(1);
    act(() => store.retryHostedGames());
    expect(h.listReads).toHaveLength(2);
    await answer(1, [row("g1", 6)]);
    expect(shown.result.current).toEqual(
      page === "countsOnly"
        ? { status: "ready", g1: 6 }
        : [expect.objectContaining({ id: "g1", joined: 6 })],
    );
    await advance(10 * 60_000);
    expect(h.listReads).toHaveLength(2);
  });

  // While the store's own retry is out nothing is set up, but the pause has grown (the next is 4 s): Try again and a
  // change of identity, a sign-in from signed out included, start the pauses over then too.
  it.each<[string, "tryAgain" | "reset" | "signIn"]>([
    ["Try again", "tryAgain"],
    ["a change of identity", "reset"],
    ["a sign-in from signed out", "signIn"],
  ])(
    "%s while the store's own retry is out starts the pauses over: its read's failure retries after 2 s",
    async (_what, how) => {
      const { store, perUser } = await mount();
      if (how === "signIn") act(() => h.onAuth!("INITIAL_SESSION", null));
      await fail(0);
      await advance(store.HOSTED_GAMES_RETRY_FIRST_MS);
      expect(h.listReads).toHaveLength(2);
      if (how === "tryAgain") act(() => store.retryHostedGames());
      else if (how === "reset")
        await act(async () => {
          await perUser.resetPerUserClientState();
        });
      else {
        act(() => h.onAuth!("SIGNED_IN", { user: { id: "user-a" } }));
        await advance(0);
      }
      expect(h.listReads).toHaveLength(3);
      await fail(2);
      await advance(store.HOSTED_GAMES_RETRY_FIRST_MS - 1);
      expect(h.listReads).toHaveLength(3);
      await advance(1);
      expect(h.listReads).toHaveLength(4);
    },
  );

  it("starts the pauses over after each load, not only the first: a later failed reload retries after 2 s again", async () => {
    const { store, hook } = await mount();
    act(() => h.onAuth!("INITIAL_SESSION", { user: { id: "user-a" } }));
    await fail(0);
    await advance(2_000);
    await fail(1);
    await advance(4_000);
    expect(h.listReads).toHaveLength(3);
    await answer(2, [row("g1", 1)]);
    expect(hook.result.current.status).toBe("ready");
    // The same user, updated: the store reloads (the auth handler), and that reload fails.
    act(() => h.onAuth!("USER_UPDATED", { user: { id: "user-a" } }));
    expect(h.listReads).toHaveLength(4);
    await fail(3);
    expect(hook.result.current.status).toBe("error");
    await advance(store.HOSTED_GAMES_RETRY_FIRST_MS - 1);
    expect(h.listReads).toHaveLength(4);
    await advance(1);
    expect(h.listReads).toHaveLength(5);
    // That retry answers (had it failed, the next would wait 4 s): a later load starts the pauses over too, so the next
    // failed reload retries after 2 s again.
    await answer(4, [row("g1", 2)]);
    expect(hook.result.current).toMatchObject({ status: "ready", g1: 2 });
    act(() => h.onAuth!("USER_UPDATED", { user: { id: "user-a" } }));
    expect(h.listReads).toHaveLength(6);
    await fail(5);
    await advance(store.HOSTED_GAMES_RETRY_FIRST_MS - 1);
    expect(h.listReads).toHaveLength(6);
    await advance(1);
    expect(h.listReads).toHaveLength(7);
  });

  // The auth handler's same-user reload (USER_UPDATED) is not a change of identity, nor one of the four that drop a
  // retry set up (the store's doc on HOSTED_GAMES_RETRY_FIRST_MS: "only success, Try again (retryHostedGames), a change
  // of identity (startNewIdentity) and the page going away ... start them over. Those four also drop a retry set up.").
  // So its read of the store sends nothing while a retry is set up (the same doc: "while one is set up a read of the
  // store sends nothing"), as on base, where its 15 s pause held the reload back too.
  it.each<[string, boolean, number]>([
    ["on its pause", false, 4_000],
    ["waiting for the browser to be online", true, 2_000],
  ])(
    "the same-user reload while a retry waits (%s) sends nothing: the retry goes as it would have, and the pauses go on",
    async (_what, offline, next) => {
      const { store, hook } = await mount();
      act(() => h.onAuth!("INITIAL_SESSION", { user: { id: "user-a" } }));
      online = !offline;
      await fail(0);
      await advance(1_000);
      act(() => h.onAuth!("USER_UPDATED", { user: { id: "user-a" } }));
      expect(h.listReads).toHaveLength(1);
      expect(hook.result.current.status).toBe("error");
      if (offline) {
        await advance(store.HOSTED_GAMES_RETRY_MAX_MS * 10);
        expect(h.listReads).toHaveLength(1);
        await goOnline();
      } else {
        await advance(store.HOSTED_GAMES_RETRY_FIRST_MS - 1_000 - 1);
        expect(h.listReads).toHaveLength(1);
        await advance(1);
      }
      expect(h.listReads).toHaveLength(2);
      // 4 s once the timer has used up the first pause; 2 s when the retry went on the online event (offline, the
      // failure armed no timer).
      await fail(1);
      await advance(next - 1);
      expect(h.listReads).toHaveLength(2);
      await advance(1);
      expect(h.listReads).toHaveLength(3);
    },
  );

  // A read sent before Try again that fails, or one sent before a change of identity that fails or answers, after the
  // newer read failed, says nothing about the store's load: the pause the newer read's failure grew (the next is 4 s)
  // stays. (One sent before Try again that answers loads the store, which does start the pauses over.)
  it.each<[string, "tryAgain" | "identity", "fails" | "answers"]>([
    ["the read Try again replaced fails", "tryAgain", "fails"],
    ["the previous identity's read fails after a change of identity", "identity", "fails"],
    ["the previous identity's read answers after a change of identity", "identity", "answers"],
  ])(
    "%s after the newer read failed: the pauses do not start over",
    async (_what, newer, older) => {
      const { store, perUser } = await mount();
      if (newer === "tryAgain") act(() => store.retryHostedGames());
      else
        await act(async () => {
          await perUser.resetPerUserClientState();
        });
      expect(h.listReads).toHaveLength(2);
      await fail(1);
      if (older === "fails") await fail(0);
      else await answer(0, [row("g1", 9)]);
      await advance(store.HOSTED_GAMES_RETRY_FIRST_MS);
      expect(h.listReads).toHaveLength(3);
      await fail(2);
      await advance(4_000 - 1);
      expect(h.listReads).toHaveLength(3);
      await advance(1);
      expect(h.listReads).toHaveLength(4);
    },
  );

  // When the newer read failed offline, its retry waits for the online event: an older read settling then (a failure,
  // or the previous identity's answer) leaves that wait as it was.
  it.each<[string, "tryAgain" | "identity", "fails" | "answers"]>([
    ["the read Try again replaced fails", "tryAgain", "fails"],
    ["the previous identity's read fails after a change of identity", "identity", "fails"],
    ["the previous identity's read answers after a change of identity", "identity", "answers"],
  ])(
    "%s after the newer read failed offline: the online event still sends the retry",
    async (_what, newer, older) => {
      const { store, perUser } = await mount();
      if (newer === "tryAgain") act(() => store.retryHostedGames());
      else
        await act(async () => {
          await perUser.resetPerUserClientState();
        });
      expect(h.listReads).toHaveLength(2);
      online = false;
      await fail(1);
      if (older === "fails") await fail(0);
      else await answer(0, [row("g1", 9)]);
      await advance(store.HOSTED_GAMES_RETRY_MAX_MS * 10);
      expect(h.listReads).toHaveLength(2);
      await goOnline();
      expect(h.listReads).toHaveLength(3);
    },
  );

  // An older read settling while the newer read is still out (the store's own retry, sent after the newer read failed)
  // leaves the pause too: nothing is set up then, and the pause that failure grew (the next is 4 s) stays. A read the
  // auth handler's same-user reload (USER_UPDATED) sends beside the store's own retry makes that retry's read the older
  // one.
  it.each<[string, "tryAgain" | "identity" | "reload", "fails" | "answers"]>([
    ["the read Try again replaced fails", "tryAgain", "fails"],
    ["the previous identity's read fails after a change of identity", "identity", "fails"],
    ["the previous identity's read answers after a change of identity", "identity", "answers"],
    ["the store's own retry read fails after a same-user reload", "reload", "fails"],
  ])(
    "%s while the newer read is still out: the pauses do not start over",
    async (_what, newer, older) => {
      const { store, perUser } = await mount();
      if (newer === "reload") {
        act(() => h.onAuth!("INITIAL_SESSION", { user: { id: "user-a" } }));
        await fail(0);
        // The store's own retry (read 1) goes; the same user, updated, then sends read 2 beside it.
        await advance(store.HOSTED_GAMES_RETRY_FIRST_MS);
        act(() => h.onAuth!("USER_UPDATED", { user: { id: "user-a" } }));
      } else {
        if (newer === "tryAgain") act(() => store.retryHostedGames());
        else
          await act(async () => {
            await perUser.resetPerUserClientState();
          });
        await fail(1);
        // The store's own retry (read 2) goes, and is out while read 0 settles.
        await advance(store.HOSTED_GAMES_RETRY_FIRST_MS);
      }
      expect(h.listReads).toHaveLength(3);
      const olderRead = newer === "reload" ? 1 : 0;
      if (older === "fails") await fail(olderRead);
      else await answer(olderRead, [row("g1", 9)]);
      await fail(2);
      await advance(4_000 - 1);
      expect(h.listReads).toHaveLength(3);
      await advance(1);
      expect(h.listReads).toHaveLength(4);
    },
  );
});

describe("hosted games store: no screen shows the list", () => {
  it("sends no retry once the last screen has gone; the next screen to read the store sends at once", async () => {
    const { store, hook } = await mount();
    await fail(0);
    hook.unmount();
    await advance(store.HOSTED_GAMES_RETRY_FIRST_MS);
    expect(h.listReads).toHaveLength(1);
    await advance(10 * 60_000);
    expect(h.listReads).toHaveLength(1);
    const next = renderScreen(store);
    expect(h.listReads).toHaveLength(2);
    expect(next.result.current.status).toBe("error");
    // Its failure waits the pause the retries had reached (4 s), not the first one again.
    await fail(1);
    await advance(4_000 - 1);
    expect(h.listReads).toHaveLength(2);
    await advance(1);
    expect(h.listReads).toHaveLength(3);
  });

  it("back online with no screen using the store, it only stops waiting: the next screen to read the store sends", async () => {
    const { store, hook } = await mount();
    online = false;
    await fail(0);
    hook.unmount();
    await goOnline();
    expect(h.listReads).toHaveLength(1);
    await advance(10 * 60_000);
    expect(h.listReads).toHaveLength(1);
    renderScreen(store);
    expect(h.listReads).toHaveLength(2);
  });

  it("back online with no screen showing the list: the pauses go on from where they were (4 s, not 2 s)", async () => {
    const { store, hook } = await mount();
    await fail(0);
    await advance(store.HOSTED_GAMES_RETRY_FIRST_MS);
    expect(h.listReads).toHaveLength(2);
    online = false;
    await fail(1);
    hook.unmount();
    await goOnline();
    expect(h.listReads).toHaveLength(2);
    renderScreen(store);
    expect(h.listReads).toHaveLength(3);
    await fail(2);
    await advance(4_000 - 1);
    expect(h.listReads).toHaveLength(3);
    await advance(1);
    expect(h.listReads).toHaveLength(4);
  });

  // Each case: how the retry comes to wait for the browser to be online, whether its timer went, and the next pause.
  it.each<[string, "timer" | "failThenGo" | "goThenFail", number]>([
    ["the retry's time comes while offline with no screen showing the list", "timer", 4_000],
    ["the load fails while offline, and then the screen goes", "failThenGo", 2_000],
    ["the load fails while offline with no screen showing the list", "goThenFail", 2_000],
  ])(
    "%s: a screen that opens while still offline sends nothing, and the online event sends with it",
    async (_how, setup, next) => {
      const { store, hook } = await mount();
      if (setup === "timer") {
        await fail(0);
        hook.unmount();
        online = false;
        await advance(store.HOSTED_GAMES_RETRY_FIRST_MS);
      } else if (setup === "failThenGo") {
        online = false;
        await fail(0);
        hook.unmount();
      } else {
        // The screen goes while the read is out; the read then fails while the browser is offline.
        hook.unmount();
        online = false;
        await fail(0);
      }
      expect(h.listReads).toHaveLength(1);
      const screen = renderScreen(store);
      await advance(store.HOSTED_GAMES_RETRY_MAX_MS * 10);
      expect(h.listReads).toHaveLength(1);
      expect(screen.result.current.status).toBe("error");
      await goOnline();
      expect(h.listReads).toHaveLength(2);
      expect(screen.result.current.status).toBe("error");
      // The pauses go on from where they were: 4 s once the timer has used up the first one, 2 s when it has not.
      await fail(1);
      await advance(next - 1);
      expect(h.listReads).toHaveLength(2);
      await advance(1);
      expect(h.listReads).toHaveLength(3);
    },
  );

  it("the load fails while online with no screen showing the list: the timer is armed all the same, so a screen that opens during the pause waits for its end", async () => {
    const { store, hook } = await mount();
    // The screen goes while the read is out; the read then fails while the browser is online.
    hook.unmount();
    await fail(0);
    await advance(1_000);
    const screen = renderScreen(store);
    await advance(0);
    expect(h.listReads).toHaveLength(1);
    expect(screen.result.current.status).toBe("error");
    await advance(store.HOSTED_GAMES_RETRY_FIRST_MS - 1_000 - 1);
    expect(h.listReads).toHaveLength(1);
    await advance(1);
    expect(h.listReads).toHaveLength(2);
    expect(screen.result.current.status).toBe("error");
    // The timer used up the first pause: the next failure waits 4 s.
    await fail(1);
    await advance(4_000 - 1);
    expect(h.listReads).toHaveLength(2);
    await advance(1);
    expect(h.listReads).toHaveLength(3);
  });

  it("the load fails while online with no screen showing the list, and still none at the pause's end: nothing is set up, and the next screen sends at once, also offline", async () => {
    const { store, hook } = await mount();
    hook.unmount();
    await fail(0);
    await advance(store.HOSTED_GAMES_RETRY_MAX_MS * 10);
    expect(h.listReads).toHaveLength(1);
    // The browser has gone offline since: nothing holds the next load back all the same.
    online = false;
    const screen = renderScreen(store);
    expect(h.listReads).toHaveLength(2);
    expect(screen.result.current.status).toBe("error");
    // That read fails offline, so the retry waits for the online event; the pause the timer grew stays (4 s).
    await fail(1);
    await advance(store.HOSTED_GAMES_RETRY_MAX_MS * 10);
    expect(h.listReads).toHaveLength(2);
    await goOnline();
    expect(h.listReads).toHaveLength(3);
    await fail(2);
    await advance(4_000 - 1);
    expect(h.listReads).toHaveLength(3);
    await advance(1);
    expect(h.listReads).toHaveLength(4);
  });

  it.each<[string, boolean]>([
    ["online, the retry's time comes", false],
    ["offline, the browser comes back online", true],
  ])(
    "a page that only reads live counts and the status keeps no full reads going (%s); a screen that shows the list sends at once",
    async (_when, offline) => {
      const { store, hook } = await mount();
      online = !offline;
      await fail(0);
      hook.unmount();
      const counts = renderCountsOnly(store);
      await advance(0);
      // Its mount sends nothing: reading live counts or the status never starts a load.
      expect(h.listReads).toHaveLength(1);
      if (offline) await goOnline();
      await advance(store.HOSTED_GAMES_RETRY_MAX_MS * 8);
      expect(h.listReads).toHaveLength(1);
      expect(counts.result.current.status).toBe("error");
      renderListOnly(store);
      expect(h.listReads).toHaveLength(2);
    },
  );

  it("a screen that showed the list leaves no subscriber behind: a later change to the games sends no full read", async () => {
    const { store, hook } = await mount();
    await fail(0);
    hook.unmount();
    const counts = renderCountsOnly(store);
    await advance(store.HOSTED_GAMES_RETRY_FIRST_MS);
    expect(h.listReads).toHaveLength(1);
    // A game hosted on this device that no account holds yet: added here only, and every subscriber is told.
    await act(async () => {
      await store.addHostedGame({
        sport: "Basketball",
        title: "Pickup",
        date: "2030-01-02T18:00:00.000Z",
        location: "Court",
        skill: "All Levels",
        maxPlayers: 10,
        price: 0,
        indoor: false,
        isPrivate: false,
        description: "",
      });
    });
    expect(h.listReads).toHaveLength(1);
    expect(counts.result.current.status).toBe("error");
  });
});

describe("hosted games store: several screens at once", () => {
  it("two screens show the list and one goes: the other still counts, so the retry goes at its time, and offline the online event sends with it", async () => {
    vi.resetModules();
    const store = await import("./hosted-games-store");
    const first = renderListOnly(store);
    renderListOnly(store);
    await advance(0);
    expect(h.listReads).toHaveLength(1);
    await fail(0);
    first.unmount();
    await advance(store.HOSTED_GAMES_RETRY_FIRST_MS - 1);
    expect(h.listReads).toHaveLength(1);
    await advance(1);
    expect(h.listReads).toHaveLength(2);
    online = false;
    await fail(1);
    await advance(store.HOSTED_GAMES_RETRY_MAX_MS * 10);
    expect(h.listReads).toHaveLength(2);
    await goOnline();
    expect(h.listReads).toHaveLength(3);
  });

  it("a page that reads the status and a count beside a screen that shows the list: once that screen goes, the page is still told of every change, and sends no full read", async () => {
    vi.resetModules();
    const store = await import("./hosted-games-store");
    const list = renderListOnly(store);
    const counts = renderCountsOnly(store);
    await advance(0);
    expect(h.listReads).toHaveLength(1);
    expect(counts.result.current).toEqual({ status: "loading", g1: undefined });
    list.unmount();
    await fail(0);
    expect(counts.result.current.status).toBe("error");
    // Its re-reads of the store send nothing: the retry's time passes with no screen showing the list.
    await advance(store.HOSTED_GAMES_RETRY_MAX_MS * 10);
    expect(h.listReads).toHaveLength(1);
    // A later read (the pay page's Retry: retryHostedGames) answers, and the page shows its answer.
    act(() => store.retryHostedGames());
    expect(h.listReads).toHaveLength(2);
    expect(counts.result.current.status).toBe("loading");
    await answer(1, [row("g1", 6)]);
    expect(counts.result.current).toEqual({ status: "ready", g1: 6 });
    expect(h.listReads).toHaveLength(2);
  });

  it("two screens show the list (the feed and its map) and both go: neither is left subscribed, so a later change to the games sends no full read", async () => {
    vi.resetModules();
    const store = await import("./hosted-games-store");
    const feed = renderListOnly(store);
    const map = renderListOnly(store);
    const counts = renderCountsOnly(store);
    await advance(0);
    expect(h.listReads).toHaveLength(1);
    await fail(0);
    feed.unmount();
    map.unmount();
    // The retry's time passes with no screen showing the list: nothing is set up.
    await advance(store.HOSTED_GAMES_RETRY_MAX_MS * 10);
    expect(h.listReads).toHaveLength(1);
    // A game hosted on this device that no account holds yet: every subscriber is told. A callback of either screen
    // left behind would read the store and send a full read.
    await act(async () => {
      await store.addHostedGame({
        sport: "Basketball",
        title: "Pickup",
        date: "2030-01-02T18:00:00.000Z",
        location: "Court",
        skill: "All Levels",
        maxPlayers: 10,
        price: 0,
        indoor: false,
        isPrivate: false,
        description: "",
      });
    });
    expect(h.listReads).toHaveLength(1);
    expect(counts.result.current.status).toBe("error");
  });
});

describe("hosted games store: the page going away", () => {
  it("beforeunload while a read is out, and the page stays: the read's deadline still reports", async () => {
    const { store, hook } = await mount();
    await advance(1_000);
    // Fired also for a link the page stays on (mailto:), or before a navigation that is then cancelled.
    await beforeUnload();
    await advance(store.HOSTED_GAMES_READ_DEADLINE_MS - 1_001);
    expect(hook.result.current.status).toBe("loading");
    await advance(1);
    expect(hook.result.current.status).toBe("error");
    expect(h.listReads).toHaveLength(1);
  });

  it("beforeunload after a failure, and the page stays: the retry goes at its time, and offline the online event sends", async () => {
    const { store } = await mount();
    await fail(0);
    await beforeUnload();
    await advance(store.HOSTED_GAMES_RETRY_FIRST_MS - 1);
    expect(h.listReads).toHaveLength(1);
    await advance(1);
    expect(h.listReads).toHaveLength(2);
    online = false;
    await fail(1);
    await beforeUnload();
    await advance(store.HOSTED_GAMES_RETRY_MAX_MS * 10);
    expect(h.listReads).toHaveLength(2);
    await goOnline();
    expect(h.listReads).toHaveLength(3);
  });

  it("pagehide for a page the browser keeps in its back/forward cache (persisted) keeps the deadline and the retry", async () => {
    const { store, hook } = await mount();
    await advance(1_000);
    await pageHide(true);
    await advance(store.HOSTED_GAMES_READ_DEADLINE_MS - 1_001);
    expect(hook.result.current.status).toBe("loading");
    await advance(1);
    expect(hook.result.current.status).toBe("error");
    await fail(0);
    await pageHide(true);
    await advance(store.HOSTED_GAMES_RETRY_FIRST_MS - 1);
    expect(h.listReads).toHaveLength(1);
    await advance(1);
    expect(h.listReads).toHaveLength(2);
    online = false;
    await fail(1);
    await pageHide(true);
    await goOnline();
    expect(h.listReads).toHaveLength(3);
  });

  it.each([{ persisted: false }, { persisted: undefined }])(
    "pagehide with persisted $persisted drops the read's deadline",
    async ({ persisted }) => {
      const { store, hook } = await mount();
      // Try again while the first read is out; the first read's deadline time passes before the page goes.
      await advance(5_000);
      act(() => store.retryHostedGames());
      expect(h.listReads).toHaveLength(2);
      await advance(5_000);
      await pageHide(persisted);
      await advance(store.HOSTED_GAMES_READ_DEADLINE_MS * 10);
      expect(hook.result.current.status).toBe("loading");
      expect(h.listReads).toHaveLength(2);
    },
  );

  it.each([{ persisted: false }, { persisted: undefined }])(
    "pagehide with persisted $persisted drops the retry, also one waiting for the browser to be online",
    async ({ persisted }) => {
      const { store } = await mount();
      await fail(0);
      await advance(store.HOSTED_GAMES_RETRY_FIRST_MS);
      expect(h.listReads).toHaveLength(2);
      // That retry fails too, so the next is set up; the page goes before it does.
      await fail(1);
      await pageHide(persisted);
      await advance(store.HOSTED_GAMES_RETRY_MAX_MS * 10);
      expect(h.listReads).toHaveLength(2);
      act(() => store.retryHostedGames());
      expect(h.listReads).toHaveLength(3);
      online = false;
      await fail(2);
      await pageHide(persisted);
      await goOnline();
      await advance(store.HOSTED_GAMES_RETRY_MAX_MS * 10);
      expect(h.listReads).toHaveLength(3);
    },
  );
});

describe("hosted games store: offline", () => {
  it("sends no retry while the browser is offline, one when it is back online, and keeps the pause reached", async () => {
    const { store, hook } = await mount();
    // Two failures first, so the next pause has grown to 8 s.
    await fail(0);
    await advance(2_000);
    await fail(1);
    await advance(4_000);
    expect(h.listReads).toHaveLength(3);
    online = false;
    await fail(2);
    await advance(store.HOSTED_GAMES_RETRY_MAX_MS * 10);
    expect(h.listReads).toHaveLength(3);
    expect(hook.result.current.status).toBe("error");
    await goOnline();
    expect(h.listReads).toHaveLength(4);
    // Once: another online event sends nothing beside it.
    await goOnline();
    expect(h.listReads).toHaveLength(4);
    // Back online the pauses go on from where they were: the next waits 8 s, not 2 s.
    await fail(3);
    await advance(8_000 - 1);
    expect(h.listReads).toHaveLength(4);
    await advance(1);
    expect(h.listReads).toHaveLength(5);
  });

  it("a retry whose pause ends while offline waits for the browser to be back online", async () => {
    const { store } = await mount();
    await fail(0);
    online = false;
    await advance(store.HOSTED_GAMES_RETRY_FIRST_MS * 10);
    expect(h.listReads).toHaveLength(1);
    await goOnline();
    expect(h.listReads).toHaveLength(2);
  });

  it("a retry whose time comes while offline goes on the online event, and its failure waits the grown pause (4 s)", async () => {
    const { store } = await mount();
    await fail(0);
    online = false;
    await advance(store.HOSTED_GAMES_RETRY_FIRST_MS);
    expect(h.listReads).toHaveLength(1);
    await goOnline();
    expect(h.listReads).toHaveLength(2);
    await fail(1);
    await advance(4_000 - 1);
    expect(h.listReads).toHaveLength(2);
    await advance(1);
    expect(h.listReads).toHaveLength(3);
  });

  it("the retry the online event sends keeps the screens on 'error' (no flicker to loading)", async () => {
    const { hook } = await mount();
    online = false;
    await fail(0);
    expect(hook.result.current.status).toBe("error");
    await goOnline();
    expect(h.listReads).toHaveLength(2);
    expect(hook.result.current.status).toBe("error");
  });

  it.each<[string, "tryAgain" | "identity"]>([
    ["Try again", "tryAgain"],
    ["a change of identity", "identity"],
  ])(
    "%s while the retry waits for the browser to be online drops that wait, and the read goes at once",
    async (_what, how) => {
      const { store, perUser, hook } = await mount();
      online = false;
      await fail(0);
      expect(hook.result.current.status).toBe("error");
      if (how === "tryAgain") act(() => store.retryHostedGames());
      else
        await act(async () => {
          await perUser.resetPerUserClientState();
        });
      // Still offline by navigator.onLine, which can be wrong: the read goes all the same, and the screens show loading.
      expect(h.listReads).toHaveLength(2);
      expect(hook.result.current.status).toBe("loading");
      // Its read fails offline too: the retry waits for the online event again, and that event sends it.
      await fail(1);
      await advance(store.HOSTED_GAMES_RETRY_MAX_MS * 10);
      expect(h.listReads).toHaveLength(2);
      await goOnline();
      expect(h.listReads).toHaveLength(3);
    },
  );

  it("an online event sends nothing while a read is out or once the store has loaded", async () => {
    const { store, hook } = await mount();
    await goOnline();
    // Past its deadline the store says the read failed, but it is still out: nothing goes beside it.
    await advance(store.HOSTED_GAMES_READ_DEADLINE_MS);
    expect(hook.result.current.status).toBe("error");
    await goOnline();
    expect(h.listReads).toHaveLength(1);
    await answer(0, [row("g1", 1)]);
    await goOnline();
    expect(h.listReads).toHaveLength(1);
  });

  it("an online event while a retry's read is out sends nothing and does not start the pauses over", async () => {
    const { store } = await mount();
    await fail(0);
    await advance(store.HOSTED_GAMES_RETRY_FIRST_MS);
    expect(h.listReads).toHaveLength(2);
    await goOnline();
    expect(h.listReads).toHaveLength(2);
    await fail(1);
    await advance(4_000 - 1);
    expect(h.listReads).toHaveLength(2);
    await advance(1);
    expect(h.listReads).toHaveLength(3);
  });

  it("a flapping connection: online events while a retry waits on its pause send nothing, and the pauses keep growing", async () => {
    await mount();
    for (const pause of [2_000, 4_000, 8_000]) {
      const sent = h.listReads.length;
      await fail(sent - 1);
      // The connection drops and comes back while the retry waits on its pause.
      online = false;
      await advance(pause / 2);
      await goOnline();
      expect(h.listReads).toHaveLength(sent);
      await advance(pause / 2 - 1);
      expect(h.listReads).toHaveLength(sent);
      await advance(1);
      expect(h.listReads).toHaveLength(sent + 1);
    }
  });
});

describe("hosted games store: a change of identity", () => {
  it("drops the previous identity's retry: nothing it set up goes out as the new identity", async () => {
    const { store, perUser } = await mount();
    await fail(0);
    await advance(store.HOSTED_GAMES_RETRY_FIRST_MS);
    expect(h.listReads).toHaveLength(2);
    // That retry fails too, so the next is set up (after 4 s); the identity changes before it goes.
    await fail(1);
    await act(async () => {
      await perUser.resetPerUserClientState();
    });
    // The new identity's read goes at once (startNewIdentity), and the old retry never sends another.
    expect(h.listReads).toHaveLength(3);
    await advance(60_000);
    expect(h.listReads).toHaveLength(3);
    // The new identity's own failure retries after the first pause again.
    await fail(2);
    await advance(store.HOSTED_GAMES_RETRY_FIRST_MS - 1);
    expect(h.listReads).toHaveLength(3);
    await advance(1);
    expect(h.listReads).toHaveLength(4);
  });

  // In the next two, nothing reads the store after the change returns: a page that only reads the status and counts
  // never sends, and a screen that only shows the list reads the store only while the change tells it the games were
  // dropped (React checks its snapshot then, and under the store that read sends), and it gets the same games (none),
  // so it does not render again. So the new identity's read must go inside startNewIdentity, with the previous
  // identity's retry already gone. The first (a page that reads counts) guards startNewIdentity's own send; in the
  // second the screen's snapshot check sends the read, so it guards only that the retry is gone before the change
  // tells the screens.
  it("a change of identity while a retry waits, with only a page that reads counts left once the list screen went, sends the new identity's read at once", async () => {
    const { store, perUser, hook } = await mount();
    await fail(0);
    hook.unmount();
    const counts = renderCountsOnly(store);
    await advance(500);
    await act(async () => {
      await perUser.resetPerUserClientState();
    });
    expect(h.listReads).toHaveLength(2);
    expect(counts.result.current.status).toBe("loading");
    // That read has its deadline: the page does not stay on loading with no Try again.
    await advance(store.HOSTED_GAMES_READ_DEADLINE_MS);
    expect(counts.result.current.status).toBe("error");
  });

  it("a change of identity while a retry waits on its pause sends the new identity's read at once, also with only a screen that shows the list", async () => {
    const { store, perUser, hook } = await mount();
    hook.unmount();
    renderListOnly(store);
    await fail(0);
    await act(async () => {
      await perUser.resetPerUserClientState();
    });
    expect(h.listReads).toHaveLength(2);
    await advance(10 * 60_000);
    expect(h.listReads).toHaveLength(2);
  });

  it("the previous identity's read answering after the new identity's read failed does not drop the new identity's retry", async () => {
    const { store, perUser, hook } = await mount();
    await act(async () => {
      await perUser.resetPerUserClientState();
    });
    await fail(1);
    expect(hook.result.current.status).toBe("error");
    await advance(1_000);
    // The read sent as the previous identity answers: it applies nothing, and the retry still goes at its time.
    await answer(0, [row("g1", 9)]);
    expect(hook.result.current).toMatchObject({ status: "error", g1: undefined });
    await advance(store.HOSTED_GAMES_RETRY_FIRST_MS - 1_000 - 1);
    expect(h.listReads).toHaveLength(2);
    await advance(1);
    expect(h.listReads).toHaveLength(3);
  });

  it("drops the previous identity's deadline: the new identity's read gets its own", async () => {
    const { store, perUser, hook } = await mount();
    await advance(store.HOSTED_GAMES_READ_DEADLINE_MS - 2_000);
    await act(async () => {
      await perUser.resetPerUserClientState();
    });
    expect(h.listReads).toHaveLength(2);
    await advance(2_000);
    expect(hook.result.current.status).toBe("loading");
    await advance(store.HOSTED_GAMES_READ_DEADLINE_MS - 2_000);
    expect(hook.result.current.status).toBe("error");
    // The previous identity's read answering late applies nothing.
    await answer(0, [row("g1", 9)]);
    expect(hook.result.current).toMatchObject({ status: "error", g1: undefined });
  });

  it("gives the new identity's read a deadline also after the store has loaded", async () => {
    const { store, perUser, hook } = await mount();
    await answer(0, [row("g1", 2)]);
    expect(hook.result.current.status).toBe("ready");
    await act(async () => {
      await perUser.resetPerUserClientState();
    });
    expect(h.listReads).toHaveLength(2);
    expect(hook.result.current.status).toBe("loading");
    await advance(store.HOSTED_GAMES_READ_DEADLINE_MS - 1);
    expect(hook.result.current.status).toBe("loading");
    await advance(1);
    expect(hook.result.current.status).toBe("error");
  });

  it.each(["TOKEN_REFRESHED", "SIGNED_IN"])(
    "the previous identity's deadline does not report while the store reads the session this tab holds (%s)",
    async (event) => {
      const { store, hook } = await mount();
      act(() => h.onAuth!("INITIAL_SESSION", { user: { id: "user-a" } }));
      await advance(5_000);
      // An event naming another user: the new identity's read waits for a read of the session this tab holds, which
      // is slow.
      h.holdSession = true;
      act(() => h.onAuth!(event, { user: { id: "user-b" } }));
      await advance(0);
      expect(h.heldSessions).toHaveLength(1);
      expect(hook.result.current.status).toBe("loading");
      // The 10 s mark: the first read's deadline (that read went as the previous identity) reports nothing.
      await advance(store.HOSTED_GAMES_READ_DEADLINE_MS - 5_000);
      expect(hook.result.current.status).toBe("loading");
      expect(h.listReads).toHaveLength(1);
      // The held read answers: the new identity's read goes, with its own deadline.
      await act(async () => {
        h.heldSessions.forEach((release) => release());
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(h.listReads).toHaveLength(2);
      await advance(store.HOSTED_GAMES_READ_DEADLINE_MS - 1);
      expect(hook.result.current.status).toBe("loading");
      await advance(1);
      expect(hook.result.current.status).toBe("error");
    },
  );

  // Deliberate, and the owner's call (startNewIdentity's doc: "the wait for that held read has no deadline of its
  // own"). Until the read of the session this tab holds answers, the store does not know which session to read as, so
  // it sends nothing, and Try again (retryHostedGames) sends nothing either: an 'error' then would offer a Try again
  // that sends nothing. The deadline starts when the full read goes. Here the change is from signed in (forgetGames), so
  // the status is 'loading' through the wait. From signed out the status is left as it was, so an earlier 'error' (the
  // signed-out load failed) stays through the held wait, and its Try again sends nothing until the held read answers.
  // Should the owner give that wait a deadline, this test and that doc change together.
  it("the wait for the read of the session this tab holds has no deadline of its own: still loading past 10 s", async () => {
    const { store, hook } = await mount();
    act(() => h.onAuth!("INITIAL_SESSION", { user: { id: "user-a" } }));
    h.holdSession = true;
    act(() => h.onAuth!("SIGNED_IN", { user: { id: "user-b" } }));
    await advance(0);
    expect(h.heldSessions).toHaveLength(1);
    await advance(store.HOSTED_GAMES_READ_DEADLINE_MS * 6);
    expect(hook.result.current.status).toBe("loading");
    expect(h.listReads).toHaveLength(1);
    act(() => store.retryHostedGames());
    expect(h.listReads).toHaveLength(1);
    // The held read answers: the new identity's read goes, with its own deadline.
    await act(async () => {
      h.heldSessions.forEach((release) => release());
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(h.listReads).toHaveLength(2);
    await advance(store.HOSTED_GAMES_READ_DEADLINE_MS - 1);
    expect(hook.result.current.status).toBe("loading");
    await advance(1);
    expect(hook.result.current.status).toBe("error");
  });

  it("a sign-out after a failed load sends the signed-out read at once, and no retry of the signed-in one", async () => {
    const { store, hook } = await mount();
    act(() => h.onAuth!("INITIAL_SESSION", { user: { id: "user-a" } }));
    await fail(0);
    await advance(store.HOSTED_GAMES_RETRY_FIRST_MS);
    expect(h.listReads).toHaveLength(2);
    // That retry fails too, so the next is set up (after 4 s); the user signs out before it goes.
    await fail(1);
    expect(hook.result.current.status).toBe("error");
    act(() => h.onAuth!("SIGNED_OUT", null));
    expect(h.listReads).toHaveLength(3);
    await advance(60_000);
    expect(h.listReads).toHaveLength(3);
    await answer(2, [row("g2", 1)]);
    expect(hook.result.current.status).toBe("ready");
  });

  // From signed out a sign-in is a change of identity too (startNewIdentity, without forgetting games): it drops the
  // signed-out load's retry, so the signed-in read goes once the store has read the session this tab holds.
  it.each<[string, boolean]>([
    ["on its pause", false],
    ["waiting for the browser to be online", true],
  ])(
    "a sign-in after the signed-out load failed drops that load's retry (%s), and the signed-in read goes",
    async (_what, offline) => {
      const { store, hook } = await mount();
      act(() => h.onAuth!("INITIAL_SESSION", null));
      online = !offline;
      await fail(0);
      expect(hook.result.current.status).toBe("error");
      act(() => h.onAuth!("SIGNED_IN", { user: { id: "user-a" } }));
      await advance(0);
      expect(h.listReads).toHaveLength(2);
      await answer(1, [row("g1", 3)]);
      expect(hook.result.current).toMatchObject({ status: "ready", g1: 3 });
      if (offline) await goOnline();
      await advance(10 * 60_000);
      expect(h.listReads).toHaveLength(2);
      expect(store.getHostedGame("g1")?.joined).toBe(3);
    },
  );
});
