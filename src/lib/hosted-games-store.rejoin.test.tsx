// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";

/**
 * The hosted_games realtime channel follows the store's identity (owner decision 2026-11-29, PR #494). On every change
 * of identity the store sees (a sign-out, a switch of account, resetPerUserClientState) it drops the channel joined as
 * the previous identity and joins a fresh one once the realtime client carries the new session's token, and it ignores
 * whatever still arrives on the dropped channel: the server sent that under the previous identity's token, so a change
 * to the previous person's private game never reaches the cache, the feed or this browser's saved copy.
 *
 * The realtime client here follows what @supabase/realtime-js 2.116 does with tokens (RealtimeClient.setAuth and
 * _performAuth): setAuth(token) applies that token at once; setAuth() reads the token callback and applies the answer
 * only if no setAuth started after it, and keeps the token it holds when the read fails. A channel here records the
 * token the client holds when it subscribes. realtime-js builds the join when it is sent and rewrites an unsent join
 * with each later token, so a join there can carry a newer token than the one recorded here, never an older one.
 * removeChannel here takes a channel out of the client's list a microtask later; realtime-js takes an unjoined one out
 * at once, and a joined one once the server acknowledges its leave (or that times out). The store relies on neither.
 * supabase-js 2.116 hands the client the session's token on its own auth listener, which runs before the store's
 * (SupabaseClient._handleTokenChanged): at once on SIGNED_IN, TOKEN_REFRESHED and INITIAL_SESSION, through a read after
 * SIGNED_OUT, and not on any other event. Its token callback (SupabaseClient._getAccessToken) answers the access token
 * of the session in storage, or the publishable key when there is none. auth-js's getSession answers the session in
 * storage too (it reads storage on every call): here, as it stood when the read was made, whenever it lands.
 */

type Row = Record<string, unknown>;
type Answer = { data: unknown; error: unknown };
type Deferred = { resolve: (a: Answer) => void };
type Channel = {
  topic: string;
  options: unknown;
  filter: unknown;
  onChange: ((payload: unknown) => void) | null;
  onStatus: ((status: string) => void) | null;
  subscribed: number;
  removed: number;
  /** The token the client held when the channel subscribed: what its join sent the server. */
  joinedWith: string | null | undefined;
  /** Out of the client's list: realtime-js takes a channel out once the server acknowledges its leave. */
  gone: boolean;
};
type Held = { resolve: () => void; reject: (e: unknown) => void };
/** A held getSession: `answerError` answers as auth-js does when refreshing the stored session failed. */
type HeldSession = Held & { answerError: () => void };

const KEY_ANON = "publishable-key";

const h = vi.hoisted(() => {
  const state = {
    listReads: [] as Deferred[],
    byIdReads: [] as Deferred[],
    channels: [] as Channel[],
    log: [] as string[],
    /** The access token of the session supabase-js holds now; null when signed out. */
    session: null as string | null,
    /** RealtimeClient.accessTokenValue. */
    realtimeToken: null as string | null,
    authGeneration: 0,
    /** Every setAuth call, with its token when one was handed in. */
    setAuthArgs: [] as unknown[][],
    holdTokenReads: false,
    heldTokenReads: [] as Held[],
    /** The next setAuth handed a token throws before taking it. */
    refuseNextToken: false,
    holdSessionReads: false,
    heldSessionReads: [] as HeldSession[],
    onAuth: null as null | ((event: string, session: unknown) => void),
    realtime: null as unknown as {
      accessToken: (() => Promise<string | null>) | undefined;
      setAuth: (token?: string | null) => Promise<void>;
    },
    tokenCallback: null as unknown as () => Promise<string | null>,
  };
  // The token callback answers with the session as it stood when the read was made (getSession), whenever it lands.
  const accessToken = () => {
    const value = state.session ?? "publishable-key";
    state.log.push("read token");
    return new Promise<string | null>((resolve, reject) => {
      if (state.holdTokenReads)
        state.heldTokenReads.push({ resolve: () => resolve(value), reject });
      else resolve(value);
    });
  };
  const setAuth = async (token: string | null = null) => {
    state.setAuthArgs.push(token === null ? [] : [token]);
    const generation = ++state.authGeneration;
    let next: string | null;
    if (token) next = token;
    else {
      try {
        next = await accessToken();
      } catch {
        next = state.realtimeToken;
      }
    }
    if (generation !== state.authGeneration) return;
    state.realtimeToken = next;
  };
  const realtimeSetAuth = (token: string | null = null) => {
    if (token && state.refuseNextToken) {
      state.refuseNextToken = false;
      state.setAuthArgs.push([`refused ${token}`]);
      throw new Error("setAuth refused the token");
    }
    return setAuth(token);
  };
  state.realtime = { accessToken, setAuth: realtimeSetAuth };
  state.tokenCallback = accessToken;
  return state;
});

vi.mock("@/hooks/use-media-url", () => ({ clearMediaUrlCache: () => undefined }));

vi.mock("@/integrations/supabase/client", () => {
  const pending = (into: Deferred[]) =>
    new Promise<Answer>((resolve) => {
      into.push({ resolve });
    });
  const query = {
    select: () => query,
    is: () => query,
    eq: () => query,
    order: () => query,
    limit: () => pending(h.listReads),
    maybeSingle: () => pending(h.byIdReads),
  };
  // As realtime-js: the channel already in the list for a topic comes back, and a joined one takes no more bindings.
  const channel = (topic: string, options?: unknown) => {
    const listed = h.channels.find((c) => c.topic === topic && !c.gone);
    const ch: Channel = listed ?? {
      topic,
      options,
      filter: null,
      onChange: null,
      onStatus: null,
      subscribed: 0,
      removed: 0,
      joinedWith: undefined,
      gone: false,
    };
    const api = {
      ch,
      on: (_type: string, filter: unknown, cb: (payload: unknown) => void) => {
        if (ch.subscribed > 0)
          throw new Error(`cannot add postgres_changes callbacks for ${topic} after subscribe()`);
        ch.filter = filter;
        ch.onChange = cb;
        return api;
      },
      subscribe: (cb: (status: string) => void) => {
        ch.subscribed += 1;
        ch.onStatus = cb;
        ch.joinedWith = h.realtimeToken;
        h.log.push(`subscribe ${topic}`);
        return api;
      },
    };
    if (!listed) h.channels.push(ch);
    return api;
  };
  return {
    supabase: {
      from: () => query,
      channel,
      removeChannel: async (api: { ch: Channel }) => {
        api.ch.removed += 1;
        h.log.push(`remove ${api.ch.topic}`);
        await Promise.resolve();
        api.ch.gone = true;
        return "ok";
      },
      realtime: h.realtime,
      auth: {
        onAuthStateChange: (cb: (event: string, session: unknown) => void) => {
          h.onAuth = cb;
          return { data: { subscription: { unsubscribe() {} } } };
        },
        getSession: () => {
          const token = h.session;
          h.log.push("read session");
          const held = token
            ? { user: { id: token.slice("token-".length) }, access_token: token }
            : null;
          const answer = { data: { session: held }, error: null };
          const failed = { data: { session: null }, error: { message: "refresh failed" } };
          return new Promise((resolve, reject) => {
            if (h.holdSessionReads)
              h.heldSessionReads.push({
                resolve: () => resolve(answer),
                reject,
                answerError: () => resolve(failed),
              });
            else resolve(answer);
          });
        },
      },
    },
  };
});

const KEY = "openrun.hostedGames.v1";

/**
 * An auth event for `userId` (null: signed out). The session in storage changes first, unless `stored` is false
 * (another tab's event, which auth-js's BroadcastChannel handler passes on without storing it); supabase-js's own
 * listener hands the realtime client the event's token (at once on SIGNED_IN, TOKEN_REFRESHED and INITIAL_SESSION,
 * through a read on SIGNED_OUT), then the store's listener runs.
 */
function authEvent(event: string, userId: string | null, stored = true) {
  if (stored) h.session = userId ? `token-${userId}` : null;
  const session = userId ? { user: { id: userId }, access_token: `token-${userId}` } : null;
  if (event === "SIGNED_OUT") void h.realtime.setAuth();
  else if (
    ["SIGNED_IN", "TOKEN_REFRESHED", "INITIAL_SESSION"].includes(event) &&
    session &&
    h.realtimeToken !== session.access_token
  )
    void h.realtime.setAuth(session.access_token);
  h.onAuth!(event, session);
}

function row(id: string, joined: number, over: Row = {}): Row {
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
    ...over,
  };
}
// user-a hosts it: only user-a's token can read it, and only that token gets its changes.
const privateGame = (id: string, joined: number) =>
  row(id, joined, { is_private: true, host_id: "user-a" });
const update = (r: Row) => ({ eventType: "UPDATE", new: r, old: { id: r.id } });
const insert = (r: Row) => ({ eventType: "INSERT", new: r, old: null });

const savedIds = () =>
  (JSON.parse(localStorage.getItem(KEY) ?? "[]") as { id: string }[]).map((g) => g.id);

async function mount() {
  vi.resetModules();
  const store = await import("./hosted-games-store");
  const perUser = await import("./per-user-state");
  const hook = renderHook(() => ({
    games: store.useHostedGames(),
    g1: store.useHostedGameJoined("g1"),
  }));
  await waitFor(() => expect(h.listReads).toHaveLength(1));
  const ids = () => hook.result.current.games.map((g) => g.id);
  return { store, perUser, hook, ids };
}

const answerList = (i: number, rows: Row[]) =>
  act(async () => h.listReads[i]!.resolve({ data: rows, error: null }));

/** user-a signed in, the first load answered with user-a's private game and a public one, the channel joined. */
async function signedInAsA() {
  const mounted = await mount();
  act(() => authEvent("INITIAL_SESSION", "user-a"));
  await answerList(0, [privateGame("g1", 2), row("g2", 1)]);
  expect(h.channels).toHaveLength(1);
  const first = h.channels[0]!;
  act(() => first.onStatus!("SUBSCRIBED"));
  await waitFor(() => expect(h.listReads).toHaveLength(2));
  await answerList(1, [privateGame("g1", 2), row("g2", 1)]);
  expect(mounted.ids()).toEqual(["g1", "g2"]);
  expect(savedIds()).toEqual(["g1", "g2"]);
  expect(h.realtimeToken).toBe("token-user-a");
  return { ...mounted, first };
}

const resetPerUser = (m: Awaited<ReturnType<typeof mount>>) =>
  act(async () => {
    await m.perUser.resetPerUserClientState();
  });

// Each change, and the token the fresh channel is to join with: resetPerUserClientState runs before the sign-out (or
// after the switch), so the session is still user-a's then; the sign-out that follows is a change of its own.
const changes: [string, (m: Awaited<ReturnType<typeof mount>>) => Promise<void>, string][] = [
  ["a sign-out", async () => act(() => authEvent("SIGNED_OUT", null)), KEY_ANON],
  ["a switch of account", async () => act(() => authEvent("SIGNED_IN", "user-b")), "token-user-b"],
  ["resetPerUserClientState", resetPerUser, "token-user-a"],
];

/** The channel the store opened `count`-th, once it has subscribed it. */
async function joinedChannel(count: number) {
  await waitFor(() => expect(h.channels).toHaveLength(count));
  const ch = h.channels[count - 1]!;
  await waitFor(() => expect(ch.subscribed).toBe(1));
  return ch;
}

beforeEach(() => {
  h.listReads = [];
  h.byIdReads = [];
  h.channels = [];
  h.log = [];
  h.session = null;
  h.realtimeToken = null;
  h.authGeneration = 0;
  h.setAuthArgs = [];
  h.holdTokenReads = false;
  h.heldTokenReads = [];
  h.refuseNextToken = false;
  h.holdSessionReads = false;
  h.heldSessionReads = [];
  h.onAuth = null;
  h.realtime.accessToken = h.tokenCallback;
  localStorage.clear();
});

afterEach(() => {
  // No retry or deadline set up by a store loaded here outlives its test: the store's teardown as the page goes away.
  window.dispatchEvent(new Event("pagehide"));
  vi.useRealTimers();
});

describe("hosted games store: a change of identity drops the realtime channel", () => {
  it.each(changes)(
    "after %s, a change to user-a's private game arriving on the old channel never lands",
    async (_kind, change) => {
      const mounted = await signedInAsA();
      const { store, hook, ids, first } = mounted;
      await change(mounted);
      // The server sent these under user-a's token, before or after the change: none of them is the new identity's.
      act(() => first.onChange!(update(privateGame("g1", 3))));
      act(() => first.onChange!(insert(privateGame("g3", 0))));
      expect(ids()).toEqual([]);
      expect(store.getHostedGame("g1")).toBeUndefined();
      expect(store.getHostedGame("g3")).toBeUndefined();
      expect(hook.result.current.g1).toBeUndefined();
      expect(savedIds()).toEqual([]);
      expect(localStorage.getItem(KEY) ?? "").not.toContain("g1");
      expect(first.removed).toBe(1);
      // The new identity's read answers, and one more change for user-a's game still arrives late on the old channel.
      await answerList(h.listReads.length - 1, [row("g2", 1)]);
      expect(ids()).toEqual(["g2"]);
      act(() => first.onChange!(update(privateGame("g1", 4))));
      act(() => first.onChange!({ eventType: "DELETE", new: null, old: { id: "g2" } }));
      expect(ids()).toEqual(["g2"]);
      expect(hook.result.current.g1).toBeUndefined();
      expect(savedIds()).toEqual(["g2"]);
    },
  );

  it.each(changes)(
    "after %s, a fresh channel works for the new identity",
    async (_kind, change, token) => {
      const mounted = await signedInAsA();
      const { store, hook, ids, first } = mounted;
      await change(mounted);
      const next = await joinedChannel(2);
      expect(next.topic).toBe("hosted_games:all:2");
      expect(next.joinedWith).toBe(token);
      expect(next.options).toEqual(first.options);
      expect(next.options).toEqual({ config: { postgres_changes_options: { wait: true } } });
      expect(next.filter).toEqual({ event: "*", schema: "public", table: "hosted_games" });
      expect(next.removed).toBe(0);
      // Its join catches up with a full read as the new identity, beside the one the change sent.
      const sent = h.listReads.length;
      act(() => next.onStatus!("SUBSCRIBED"));
      expect(h.listReads).toHaveLength(sent + 1);
      await answerList(sent - 1, [row("g2", 1)]);
      await answerList(sent, [row("g1", 5), row("g2", 1)]);
      expect(ids()).toEqual(["g1", "g2"]);
      // Its changes apply as they arrive: an update, a game created, a game hidden (dropped at once) and a delete.
      act(() => next.onChange!(update(row("g1", 6))));
      expect(hook.result.current.g1).toBe(6);
      act(() => next.onChange!(insert(row("g4", 0))));
      expect(ids()).toEqual(["g4", "g1", "g2"]);
      expect(savedIds()).toEqual(["g4", "g1", "g2"]);
      act(() => next.onChange!(update(row("g1", 6, { hidden_at: "2030-01-01T00:00:00.000Z" }))));
      expect(store.getHostedGame("g1")).toBeUndefined();
      act(() => next.onChange!({ eventType: "DELETE", new: null, old: { id: "g4" } }));
      expect(ids()).toEqual(["g2"]);
      expect(savedIds()).toEqual(["g2"]);
    },
  );

  it("signing out (the reset, then the sign-out) leaves one channel, joined with the publishable key", async () => {
    const mounted = await signedInAsA();
    const { ids, first } = mounted;
    // use-auth's signOut: resetPerUserClientState while user-a is still signed in, then supabase-js signs out.
    await resetPerUser(mounted);
    const atReset = await joinedChannel(2);
    expect(atReset.joinedWith).toBe("token-user-a");
    act(() => authEvent("SIGNED_OUT", null));
    const last = await joinedChannel(3);
    expect(atReset.removed).toBe(1);
    expect(last).toMatchObject({ joinedWith: KEY_ANON, removed: 0, topic: "hosted_games:all:3" });
    expect(h.realtimeToken).toBe(KEY_ANON);
    // Neither channel joined as user-a applies anything now, a join included.
    const sent = h.listReads.length;
    for (const c of [first, atReset]) {
      act(() => c.onChange!(update(privateGame("g1", 7))));
      act(() => c.onStatus!("SUBSCRIBED"));
    }
    expect(h.listReads).toHaveLength(sent);
    expect(ids()).toEqual([]);
    expect(savedIds()).toEqual([]);
  });

  it("joins the fresh channel only once the client carries the new session's token", async () => {
    const { first } = await signedInAsA();
    h.holdTokenReads = true;
    act(() => authEvent("SIGNED_OUT", null));
    expect(h.channels).toHaveLength(2);
    const next = h.channels[1]!;
    // The old channel leaves at once; the new one waits for the token (supabase-js's read, then the store's).
    expect(first.removed).toBe(1);
    expect(h.heldTokenReads).toHaveLength(2);
    await act(async () => undefined);
    expect(next.subscribed).toBe(0);
    await act(async () => h.heldTokenReads[1]!.resolve());
    expect(next.subscribed).toBe(1);
    expect(next.joinedWith).toBe(KEY_ANON);
    expect(h.setAuthArgs).toEqual([["token-user-a"], [], [KEY_ANON]]);
    expect(h.log).toEqual([
      "subscribe hosted_games:all",
      "read token",
      "remove hosted_games:all",
      "read token",
      "subscribe hosted_games:all:2",
    ]);
    // supabase-js's own read answers last: it started before the store's handed-in token, so it changes nothing.
    await act(async () => h.heldTokenReads[0]!.resolve());
    expect(h.realtimeToken).toBe(KEY_ANON);
  });

  it("a token read the client starts meanwhile does not leave user-a's token on the join", async () => {
    await signedInAsA();
    h.holdTokenReads = true;
    act(() => authEvent("SIGNED_OUT", null));
    // realtime-js's heartbeat reads the token again (setAuth with none) while the store's read is out.
    void h.realtime.setAuth();
    expect(h.heldTokenReads).toHaveLength(3);
    await act(async () => {
      h.heldTokenReads[0]!.resolve();
      h.heldTokenReads[1]!.resolve();
    });
    const next = h.channels[1]!;
    expect(next.subscribed).toBe(1);
    expect(next.joinedWith).toBe(KEY_ANON);
    await act(async () => h.heldTokenReads[2]!.resolve());
    expect(h.realtimeToken).toBe(KEY_ANON);
  });

  it("a token read that answers after a later change of identity hands the client nothing", async () => {
    await signedInAsA();
    h.holdTokenReads = true;
    act(() => authEvent("SIGNED_OUT", null));
    act(() => authEvent("SIGNED_IN", "user-b"));
    expect(h.realtimeToken).toBe("token-user-b");
    // The store's reads: the sign-out's (the publishable key) and the sign-in's (user-b's), which goes out once the
    // read of the session this tab holds has answered. The newer one answers first.
    await waitFor(() => expect(h.heldTokenReads).toHaveLength(3));
    const [, signOutRead, signInRead] = h.heldTokenReads;
    await act(async () => signInRead!.resolve());
    const last = h.channels[2]!;
    expect(last).toMatchObject({ subscribed: 1, joinedWith: "token-user-b" });
    await act(async () => signOutRead!.resolve());
    expect(h.channels[1]!.subscribed).toBe(0);
    expect(h.realtimeToken).toBe("token-user-b");
    expect(h.setAuthArgs).not.toContainEqual([KEY_ANON]);
  });

  it("does not join while reading the token fails, also when the client still holds user-a's token", async () => {
    await signedInAsA();
    h.holdTokenReads = true;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    act(() => authEvent("SIGNED_OUT", null));
    const next = h.channels[1]!;
    // Both reads fail: supabase-js's own (realtime-js keeps user-a's token) and the store's.
    await act(async () => {
      h.heldTokenReads[0]!.reject(new Error("storage"));
      h.heldTokenReads[1]!.reject(new Error("storage"));
    });
    expect(h.realtimeToken).toBe("token-user-a");
    expect(next.subscribed).toBe(0);
    // It reads again after a second, then after two more, and joins once a read answers: with the publishable key.
    await act(async () => vi.advanceTimersByTimeAsync(999));
    expect(h.heldTokenReads).toHaveLength(2);
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(h.heldTokenReads).toHaveLength(3);
    await act(async () => h.heldTokenReads[2]!.reject(new Error("storage")));
    await act(async () => vi.advanceTimersByTimeAsync(1_999));
    expect(h.heldTokenReads).toHaveLength(3);
    expect(next.subscribed).toBe(0);
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(h.heldTokenReads).toHaveLength(4);
    await act(async () => h.heldTokenReads[3]!.resolve());
    expect(next).toMatchObject({ subscribed: 1, joinedWith: KEY_ANON, removed: 0 });
    // supabase-js's sign-out read, then the one the store handed over; the store hands nothing over on a failed read.
    expect(h.setAuthArgs).toEqual([["token-user-a"], [], [KEY_ANON]]);
    expect(h.log.filter((l) => l.startsWith("subscribe"))).toEqual([
      "subscribe hosted_games:all",
      "subscribe hosted_games:all:2",
    ]);
  });

  it("does not join when handing the token to the client throws; it reads again and joins", async () => {
    await signedInAsA();
    h.holdTokenReads = true;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    act(() => authEvent("SIGNED_OUT", null));
    await act(async () => h.heldTokenReads[0]!.resolve());
    h.refuseNextToken = true;
    await act(async () => h.heldTokenReads[1]!.resolve());
    const next = h.channels[1]!;
    expect(next.subscribed).toBe(0);
    await act(async () => vi.advanceTimersByTimeAsync(1_000));
    expect(h.heldTokenReads).toHaveLength(3);
    await act(async () => h.heldTokenReads[2]!.resolve());
    expect(next).toMatchObject({ subscribed: 1, joinedWith: KEY_ANON });
    expect(h.setAuthArgs).toEqual([["token-user-a"], [], [`refused ${KEY_ANON}`], [KEY_ANON]]);
  });

  it("waits at most 30 seconds between reads of the token", async () => {
    await signedInAsA();
    h.holdTokenReads = true;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    act(() => authEvent("SIGNED_OUT", null));
    await act(async () => h.heldTokenReads[0]!.resolve());
    // Reads at 1, 2, 4, 8 and 16 seconds after each failure, then every 30.
    for (const wait of [1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000]) {
      const reads = h.heldTokenReads.length;
      await act(async () => h.heldTokenReads.at(-1)!.reject(new Error("storage")));
      await act(async () => vi.advanceTimersByTimeAsync(wait - 1));
      expect(h.heldTokenReads).toHaveLength(reads);
      await act(async () => vi.advanceTimersByTimeAsync(1));
      expect(h.heldTokenReads).toHaveLength(reads + 1);
    }
    expect(h.channels[1]!.subscribed).toBe(0);
  });

  it.each([
    ["the page unloads", () => window.dispatchEvent(new Event("beforeunload")), 2],
    // user-b's sign-in: the client takes user-b's token at once, and the store's read for the fresh channel answers.
    ["a later change of identity drops the channel", () => authEvent("SIGNED_IN", "user-b"), 3],
  ])("stops reading the token for a channel once %s", async (_kind, drop, reads) => {
    await signedInAsA();
    h.holdTokenReads = true;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    act(() => authEvent("SIGNED_OUT", null));
    await act(async () => {
      h.heldTokenReads[0]!.resolve();
      h.heldTokenReads[1]!.reject(new Error("storage"));
    });
    act(() => {
      drop();
    });
    await act(async () => h.heldTokenReads.slice(2).forEach((held) => held.resolve()));
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(h.heldTokenReads).toHaveLength(reads);
    expect(h.channels[1]).toMatchObject({ subscribed: 0, removed: 1 });
    expect(h.setAuthArgs.filter((args) => args[0] === KEY_ANON)).toEqual([]);
  });

  it("a client with no token callback joins with the token it holds, and the store hands it none", async () => {
    await signedInAsA();
    h.realtime.accessToken = undefined;
    act(() => authEvent("SIGNED_IN", "user-b"));
    const next = await joinedChannel(2);
    expect(next.joinedWith).toBe("token-user-b");
    expect(h.setAuthArgs).toEqual([["token-user-a"], ["token-user-b"]]);
  });

  it("leaks no channel across repeated switches, also while a join waits for the token", async () => {
    const { ids } = await signedInAsA();
    h.holdTokenReads = true;
    // Three changes in a row before any token read answers: only the last channel may join.
    act(() => authEvent("SIGNED_OUT", null));
    act(() => authEvent("SIGNED_IN", "user-b"));
    act(() => authEvent("SIGNED_IN", "user-a"));
    expect(h.channels).toHaveLength(4);
    // The last channel's token read is out (a sign-in's goes out once the read of the session this tab holds answers).
    await waitFor(() => expect(h.log.at(-1)).toBe("read token"));
    await act(async () => h.heldTokenReads.forEach((held) => held.resolve()));
    h.holdTokenReads = false;
    expect(h.channels[3]).toMatchObject({ subscribed: 1, joinedWith: "token-user-a" });
    // Two more, each joined before the next.
    act(() => authEvent("SIGNED_OUT", null));
    await joinedChannel(5);
    act(() => authEvent("SIGNED_IN", "user-b"));
    await joinedChannel(6);
    const last = h.channels[5]!;
    const old = h.channels.slice(0, 5);
    expect(new Set(h.channels.map((c) => c.topic)).size).toBe(6);
    expect(old.map((c) => c.removed)).toEqual([1, 1, 1, 1, 1]);
    expect(old.map((c) => c.gone)).toEqual([true, true, true, true, true]);
    expect(old.map((c) => c.subscribed)).toEqual([1, 0, 0, 1, 1]);
    expect(old.map((c) => c.joinedWith)).toEqual([
      null,
      undefined,
      undefined,
      "token-user-a",
      KEY_ANON,
    ]);
    expect(last).toMatchObject({ subscribed: 1, removed: 0, joinedWith: "token-user-b" });
    // Nothing on an old channel applies or sends a read: neither a change nor a join.
    const sent = h.listReads.length;
    for (const c of old) {
      act(() => c.onChange!(update(privateGame("g1", 9))));
      if (c.onStatus) act(() => c.onStatus!("SUBSCRIBED"));
    }
    expect(h.listReads).toHaveLength(sent);
    expect(ids()).not.toContain("g1");
    expect(savedIds()).not.toContain("g1");
    // Leaving the page removes the one channel still joined.
    act(() => {
      window.dispatchEvent(new Event("beforeunload"));
    });
    expect(h.channels.map((c) => c.removed)).toEqual([1, 1, 1, 1, 1, 1]);
  });

  it("the page unloading while the fresh channel waits for the token leaves it unjoined", async () => {
    await signedInAsA();
    h.holdTokenReads = true;
    act(() => authEvent("SIGNED_OUT", null));
    act(() => {
      window.dispatchEvent(new Event("beforeunload"));
    });
    expect(h.channels[1]!.removed).toBe(1);
    await act(async () => h.heldTokenReads.forEach((held) => held.resolve()));
    expect(h.channels[1]!.subscribed).toBe(0);
    // Only supabase-js's own calls: the store hands the client no token for a channel it dropped.
    expect(h.setAuthArgs).toEqual([["token-user-a"], []]);
  });

  it("the fresh channel's catch-up goes out at once though the old channel's is still out", async () => {
    const { ids, first } = await signedInAsA();
    act(() => first.onStatus!("SUBSCRIBED"));
    await waitFor(() => expect(h.listReads).toHaveLength(3));
    const oldCatchUp = 2;
    // One more join on the old channel while its catch-up is out: it would send one more once that one answers.
    act(() => first.onStatus!("SUBSCRIBED"));
    expect(h.listReads).toHaveLength(3);
    act(() => authEvent("SIGNED_OUT", null));
    const reload = h.listReads.length - 1;
    const next = await joinedChannel(2);
    act(() => next.onStatus!("SUBSCRIBED"));
    expect(h.listReads).toHaveLength(reload + 2);
    const catchUp = reload + 1;
    // The old catch-up answers as user-a: it is dropped, and does not let a second catch-up out beside the new one.
    await answerList(oldCatchUp, [privateGame("g1", 2), row("g2", 1)]);
    expect(ids()).toEqual([]);
    expect(h.listReads).toHaveLength(catchUp + 1);
    // Nor does the old channel's pending one carry over: the new catch-up answering sends nothing more.
    await answerList(catchUp, [row("g2", 1)]);
    await act(async () => undefined);
    expect(h.listReads).toHaveLength(catchUp + 1);
    expect(ids()).toEqual(["g2"]);
    // One at a time: a join that comes while the new channel's catch-up is out sends one more once it answers.
    act(() => next.onStatus!("SUBSCRIBED"));
    expect(h.listReads).toHaveLength(catchUp + 2);
    act(() => next.onStatus!("SUBSCRIBED"));
    expect(h.listReads).toHaveLength(catchUp + 2);
    await answerList(catchUp + 1, [row("g2", 1)]);
    await waitFor(() => expect(h.listReads).toHaveLength(catchUp + 3));
  });

  it("the old channel's catch-up answering late leaves the new one's catch-ups one at a time", async () => {
    const { ids, first } = await signedInAsA();
    act(() => first.onStatus!("SUBSCRIBED"));
    await waitFor(() => expect(h.listReads).toHaveLength(3));
    const oldCatchUp = 2;
    act(() => authEvent("SIGNED_OUT", null));
    const reload = h.listReads.length - 1;
    const next = await joinedChannel(2);
    act(() => next.onStatus!("SUBSCRIBED"));
    expect(h.listReads).toHaveLength(reload + 2);
    const catchUp = reload + 1;
    // The old catch-up answers while the new one is out: it is dropped, and it does not mark the new one as answered.
    await answerList(oldCatchUp, [privateGame("g1", 2), row("g2", 1)]);
    expect(ids()).toEqual([]);
    // So a join that comes now still waits for the new catch-up, instead of sending a second read beside it.
    act(() => next.onStatus!("SUBSCRIBED"));
    await act(async () => undefined);
    expect(h.listReads).toHaveLength(catchUp + 1);
    await answerList(catchUp, [row("g2", 1)]);
    await waitFor(() => expect(h.listReads).toHaveLength(catchUp + 2));
    expect(ids()).toEqual(["g2"]);
  });

  it("opens no channel on a change of identity before anything read the store", async () => {
    vi.resetModules();
    const store = await import("./hosted-games-store");
    act(() => authEvent("INITIAL_SESSION", "user-a"));
    act(() => authEvent("SIGNED_OUT", null));
    await act(async () => undefined);
    expect(h.channels).toEqual([]);
    // Only supabase-js's own calls: the store reads no token and hands none over.
    expect(h.setAuthArgs).toEqual([["token-user-a"], []]);
    expect(h.log).toEqual(["read token"]);
    // The first read of the store opens the first channel, joined as whoever is signed in then.
    renderHook(() => store.useHostedGames());
    await joinedChannel(1);
    expect(h.channels.map((c) => [c.topic, c.subscribed, c.joinedWith])).toEqual([
      ["hosted_games:all", 1, KEY_ANON],
    ]);
  });

  it("a first channel opened after a sign-out waits for the new session's token too", async () => {
    vi.resetModules();
    const store = await import("./hosted-games-store");
    act(() => authEvent("INITIAL_SESSION", "user-a"));
    h.holdTokenReads = true;
    act(() => authEvent("SIGNED_OUT", null));
    // supabase-js's own read of the session is still out, so the client still carries user-a's token.
    expect(h.realtimeToken).toBe("token-user-a");
    const hook = renderHook(() => store.useHostedGames());
    expect(h.channels).toHaveLength(1);
    const ch = h.channels[0]!;
    await act(async () => undefined);
    expect(ch.subscribed).toBe(0);
    // The store's own read answers first: it joins with the publishable key, never user-a's token.
    await act(async () => h.heldTokenReads[1]!.resolve());
    expect(ch).toMatchObject({ topic: "hosted_games:all", subscribed: 1, joinedWith: KEY_ANON });
    await act(async () => h.heldTokenReads[0]!.resolve());
    expect(h.realtimeToken).toBe(KEY_ANON);
    // It is the store's channel: its join catches up, and its changes apply.
    await answerList(0, [row("g2", 1)]);
    act(() => ch.onStatus!("SUBSCRIBED"));
    await waitFor(() => expect(h.listReads).toHaveLength(2));
    act(() => ch.onChange!(insert(row("g4", 0))));
    expect(hook.result.current.map((g) => g.id)).toEqual(["g4", "g2"]);
  });

  it("keeps the channel when the identity did not change", async () => {
    await mount();
    // The first events (nothing seen yet), a SIGNED_IN re-emitted for the same user, a token refresh, a password
    // recovery and a USER_UPDATED for the same user are no change.
    act(() => authEvent("TOKEN_REFRESHED", "user-a"));
    act(() => authEvent("SIGNED_IN", "user-a"));
    act(() => authEvent("SIGNED_IN", "user-a"));
    act(() => authEvent("TOKEN_REFRESHED", "user-a"));
    act(() => authEvent("PASSWORD_RECOVERY", "user-a"));
    act(() => authEvent("USER_UPDATED", "user-a"));
    await act(async () => undefined);
    expect(h.channels).toHaveLength(1);
    expect(h.channels[0]).toMatchObject({ subscribed: 1, removed: 0 });
    expect(h.setAuthArgs).toEqual([["token-user-a"]]);
    expect(h.log).toEqual(["subscribe hosted_games:all"]);
    // The first load, the reload on the first SIGNED_IN (nothing seen before it) and the one on USER_UPDATED.
    expect(h.listReads).toHaveLength(3);
  });
});

/** Signed out, the first load answered with a public game, the channel joined with the publishable key. */
async function signedOut() {
  const mounted = await mount();
  act(() => authEvent("INITIAL_SESSION", null));
  // realtime-js reads the token when its socket opens: the publishable key.
  await act(async () => h.realtime.setAuth());
  await answerList(0, [row("g2", 1)]);
  const first = h.channels[0]!;
  act(() => first.onStatus!("SUBSCRIBED"));
  await waitFor(() => expect(h.listReads).toHaveLength(2));
  await answerList(1, [row("g2", 1)]);
  expect(mounted.ids()).toEqual(["g2"]);
  expect(h.realtimeToken).toBe(KEY_ANON);
  return { ...mounted, first };
}

// The guardian hosts it: only the guardian's token can read it, and only that token gets its changes.
const guardianGame = (id: string, joined: number) =>
  row(id, joined, { is_private: true, host_id: "guardian-g" });

describe("hosted games store: an event naming another user is a change of identity, whatever the event", () => {
  it("from signed out, a TOKEN_REFRESHED for a guardian (setSession with an expired token) never lands their games after the sign-out", async () => {
    // use-auth's signOut revokes a parked guardian session: setSession with it, then signOut. An expired access token
    // is refreshed first, so supabase-js emits TOKEN_REFRESHED and no SIGNED_IN, and moves the channel to that token.
    const { ids, first } = await signedOut();
    act(() => authEvent("TOKEN_REFRESHED", "guardian-g"));
    // The server sends the old channel the guardian's change under the token supabase-js moved it to: dropped.
    act(() => first.onChange!(update(guardianGame("gG", 2))));
    expect(ids()).toEqual(["g2"]);
    expect(savedIds()).toEqual(["g2"]);
    expect(first.removed).toBe(1);
    const next = await joinedChannel(2);
    expect(next).toMatchObject({ topic: "hosted_games:all:2", joinedWith: "token-guardian-g" });
    // While the guardian's session is the one this tab holds, the store reads as the guardian.
    await answerList(h.listReads.length - 1, [guardianGame("gG", 2), row("g2", 1)]);
    expect(ids()).toEqual(["gG", "g2"]);
    // The sign-out forgets the guardian's games at once, a change still sent under the guardian's token lands
    // nowhere, and a failed signed-out read leaves none of them.
    act(() => authEvent("SIGNED_OUT", null));
    expect(ids()).toEqual([]);
    expect(savedIds()).toEqual([]);
    act(() => next.onChange!(update(guardianGame("gG", 3))));
    await act(async () =>
      h.listReads.at(-1)!.resolve({ data: null, error: { message: "offline" } }),
    );
    expect(ids()).toEqual([]);
    expect(savedIds()).toEqual([]);
    expect(localStorage.getItem(KEY) ?? "").not.toContain("gG");
    expect(await joinedChannel(3)).toMatchObject({ joinedWith: KEY_ANON, removed: 0 });
  });

  it.each(["TOKEN_REFRESHED", "PASSWORD_RECOVERY", "MFA_CHALLENGE_VERIFIED"])(
    "a %s for another user forgets user-a's games and joins a fresh channel as that user",
    async (event) => {
      const { ids, hook, first } = await signedInAsA();
      act(() => authEvent(event, "user-b"));
      expect(ids()).toEqual([]);
      expect(savedIds()).toEqual([]);
      expect(hook.result.current.g1).toBeUndefined();
      expect(first.removed).toBe(1);
      // Nothing on the old channel applies, sent under user-a's token or under user-b's.
      act(() => first.onChange!(update(privateGame("g1", 3))));
      act(() => first.onChange!(insert(row("gB", 0, { is_private: true, host_id: "user-b" }))));
      expect(ids()).toEqual([]);
      expect(savedIds()).toEqual([]);
      // The store hands the client user-b's session token, also where supabase-js did not move it.
      const next = await joinedChannel(2);
      expect(next.joinedWith).toBe("token-user-b");
      expect(h.realtimeToken).toBe("token-user-b");
      await answerList(h.listReads.length - 1, [row("g2", 1)]);
      expect(ids()).toEqual(["g2"]);
    },
  );

  it("another tab's TOKEN_REFRESHED for user-a arriving after this tab signed out never lands user-a's games", async () => {
    const { ids } = await signedInAsA();
    act(() => authEvent("SIGNED_OUT", null));
    const signedOutChannel = await joinedChannel(2);
    expect(signedOutChannel.joinedWith).toBe(KEY_ANON);
    await answerList(h.listReads.length - 1, [row("g2", 1)]);
    expect(ids()).toEqual(["g2"]);
    // auth-js passes another tab's event on unchanged and without storing it; supabase-js moves the channel to its token.
    act(() => authEvent("TOKEN_REFRESHED", "user-a", false));
    act(() => signedOutChannel.onChange!(update(privateGame("g1", 9))));
    expect(ids()).toEqual(["g2"]);
    expect(savedIds()).toEqual(["g2"]);
    expect(signedOutChannel.removed).toBe(1);
    // The fresh channel joins as the session this tab holds, signed out: the store puts the publishable key back at
    // once instead of leaving user-a's token on the client until realtime-js's heartbeat reads the session again.
    const next = await joinedChannel(3);
    expect(next.joinedWith).toBe(KEY_ANON);
    expect(h.realtimeToken).toBe(KEY_ANON);
    await answerList(h.listReads.length - 1, [row("g2", 1)]);
    expect(ids()).toEqual(["g2"]);
    expect(savedIds()).toEqual(["g2"]);
  });
});

// user-b hosts it: only user-b's token can read it, and only that token gets its changes.
const userBGame = (id: string, joined: number) =>
  row(id, joined, { is_private: true, host_id: "user-b" });

/** user-a, then user-b signed in, user-b's load answered with user-b's private game and a public one. */
async function switchedToB() {
  const mounted = await signedInAsA();
  act(() => authEvent("SIGNED_IN", "user-b"));
  const channel = await joinedChannel(2);
  await answerList(h.listReads.length - 1, [userBGame("gB", 1), row("g2", 1)]);
  expect(mounted.ids()).toEqual(["gB", "g2"]);
  return { ...mounted, channel };
}

/**
 * user-b signed in, then another tab's TOKEN_REFRESHED for user-a that this tab does not hold (auth-js passes it on
 * without storing it): the store rejoins and reloads as user-b, the session this tab holds.
 */
async function staleEventWhileHoldingB() {
  const mounted = await switchedToB();
  act(() => authEvent("TOKEN_REFRESHED", "user-a", false));
  const channel = await joinedChannel(3);
  expect(channel.joinedWith).toBe("token-user-b");
  expect(h.realtimeToken).toBe("token-user-b");
  await answerList(h.listReads.length - 1, [userBGame("gB", 1), row("g2", 1)]);
  expect(mounted.ids()).toEqual(["gB", "g2"]);
  return { ...mounted, channel };
}

describe("hosted games store: it reads as the session this tab holds, not as the user an event names", () => {
  it("after a sign-out, a late TOKEN_REFRESHED for user-a this tab does not hold leaves a sign-in as user-a reloading and rejoining", async () => {
    const { ids } = await signedInAsA();
    act(() => authEvent("SIGNED_OUT", null));
    await joinedChannel(2);
    await answerList(h.listReads.length - 1, [row("g2", 1)]);
    act(() => authEvent("TOKEN_REFRESHED", "user-a", false));
    const signedOut = await joinedChannel(3);
    expect(signedOut.joinedWith).toBe(KEY_ANON);
    await answerList(h.listReads.length - 1, [row("g2", 1)]);
    expect(ids()).toEqual(["g2"]);
    // user-a signs in (in this tab, or in another one: both store the session this tab reads): a change of identity.
    // The full read goes out once the read of the session this tab holds has answered.
    const sent = h.listReads.length;
    act(() => authEvent("SIGNED_IN", "user-a"));
    await waitFor(() => expect(h.listReads).toHaveLength(sent + 1));
    expect(signedOut.removed).toBe(1);
    expect(await joinedChannel(4)).toMatchObject({ joinedWith: "token-user-a", removed: 0 });
    await answerList(sent, [privateGame("g1", 2), row("g2", 1)]);
    expect(ids()).toEqual(["g1", "g2"]);
  });

  it("holding user-b, a TOKEN_REFRESHED for user-a this tab does not hold rejoins as user-b, and user-b's own next refresh changes nothing", async () => {
    const { ids, channel } = await staleEventWhileHoldingB();
    const sent = h.listReads.length;
    act(() => authEvent("TOKEN_REFRESHED", "user-b"));
    await act(async () => undefined);
    expect(ids()).toEqual(["gB", "g2"]);
    expect(h.listReads).toHaveLength(sent);
    expect(h.channels).toHaveLength(3);
    expect(channel.removed).toBe(0);
  });

  it("holding user-b, a TOKEN_REFRESHED for user-a this tab does not hold, then a sign-in as user-a: none of user-b's games stays", async () => {
    const { ids, channel } = await staleEventWhileHoldingB();
    act(() => authEvent("SIGNED_IN", "user-a"));
    expect(ids()).toEqual([]);
    expect(savedIds()).toEqual([]);
    expect(channel.removed).toBe(1);
    // user-b's change still arriving on the channel joined as user-b lands nowhere.
    act(() => channel.onChange!(update(userBGame("gB", 2))));
    expect(ids()).toEqual([]);
    expect(await joinedChannel(4)).toMatchObject({ joinedWith: "token-user-a" });
    await answerList(h.listReads.length - 1, [privateGame("g1", 2), row("g2", 1)]);
    expect(ids()).toEqual(["g1", "g2"]);
    expect(savedIds()).toEqual(["g1", "g2"]);
    expect(localStorage.getItem(KEY) ?? "").not.toContain("gB");
  });

  it("the new identity's full read and the fresh channel's join wait for the read of the session this tab holds", async () => {
    const { store, ids, first } = await signedInAsA();
    h.holdSessionReads = true;
    const sent = h.listReads.length;
    act(() => authEvent("TOKEN_REFRESHED", "user-b"));
    // user-a's games and channel go at once; nothing goes out as anyone until the store knows whose session it holds.
    expect(ids()).toEqual([]);
    expect(first.removed).toBe(1);
    expect(h.heldSessionReads).toHaveLength(1);
    act(() => store.retryHostedGames());
    await act(async () => undefined);
    expect(h.listReads).toHaveLength(sent);
    expect(h.channels).toHaveLength(2);
    expect(h.channels[1]!.subscribed).toBe(0);
    // The read of the session goes out first, before the old channel leaves.
    expect(h.log).toEqual([
      "subscribe hosted_games:all",
      "read session",
      "remove hosted_games:all",
    ]);
    await act(async () => h.heldSessionReads[0]!.resolve());
    expect(h.listReads).toHaveLength(sent + 1);
    expect(await joinedChannel(2)).toMatchObject({ joinedWith: "token-user-b", removed: 0 });
    expect(h.log.slice(3)).toEqual(["read token", "subscribe hosted_games:all:2"]);
    await answerList(sent, [userBGame("gB", 1), row("g2", 1)]);
    expect(ids()).toEqual(["gB", "g2"]);
  });

  it("the page unloading while the read of the session is out leaves the fresh channel unjoined, and reads no token", async () => {
    await signedInAsA();
    h.holdSessionReads = true;
    act(() => authEvent("TOKEN_REFRESHED", "user-b"));
    act(() => {
      window.dispatchEvent(new Event("beforeunload"));
    });
    expect(h.channels[1]!.removed).toBe(1);
    await act(async () => h.heldSessionReads[0]!.resolve());
    await act(async () => undefined);
    expect(h.channels[1]!.subscribed).toBe(0);
    expect(h.log).not.toContain("read token");
    expect(h.setAuthArgs).toEqual([["token-user-a"], ["token-user-b"]]);
  });

  it("a second event naming a user while the first read of the session is out waits for its own read", async () => {
    const { ids } = await signedInAsA();
    h.holdSessionReads = true;
    const sent = h.listReads.length;
    act(() => authEvent("TOKEN_REFRESHED", "user-b"));
    act(() => authEvent("TOKEN_REFRESHED", "user-c"));
    expect(h.heldSessionReads).toHaveLength(2);
    expect(h.channels[1]!.removed).toBe(1);
    // The first read answers for an identity the store has left: nothing goes out yet.
    await act(async () => h.heldSessionReads[0]!.resolve());
    await act(async () => undefined);
    expect(h.listReads).toHaveLength(sent);
    expect(h.channels[2]!.subscribed).toBe(0);
    await act(async () => h.heldSessionReads[1]!.resolve());
    expect(h.listReads).toHaveLength(sent + 1);
    expect(await joinedChannel(3)).toMatchObject({ joinedWith: "token-user-c" });
    await answerList(sent, [row("g2", 1)]);
    // The second read answered user-c, so user-c's next refresh is no change.
    act(() => authEvent("TOKEN_REFRESHED", "user-c"));
    await act(async () => undefined);
    expect(h.channels).toHaveLength(3);
    expect(ids()).toEqual(["g2"]);
  });

  it("a first channel opened while the read of the session is out waits for it too", async () => {
    vi.resetModules();
    const store = await import("./hosted-games-store");
    act(() => authEvent("INITIAL_SESSION", "user-a"));
    h.holdSessionReads = true;
    act(() => authEvent("TOKEN_REFRESHED", "user-b"));
    renderHook(() => store.useHostedGames());
    await act(async () => undefined);
    expect(h.channels.map((c) => [c.topic, c.subscribed])).toEqual([["hosted_games:all", 0]]);
    expect(h.listReads).toHaveLength(0);
    await act(async () => h.heldSessionReads[0]!.resolve());
    await joinedChannel(1);
    expect(h.channels.map((c) => [c.topic, c.subscribed, c.joinedWith])).toEqual([
      ["hosted_games:all", 1, "token-user-b"],
    ]);
    expect(h.listReads).toHaveLength(1);
  });

  const failures: [string, (held: HeldSession) => void][] = [
    ["fails", (held) => held.reject(new Error("storage"))],
    ["answers an error", (held) => held.answerError()],
  ];

  it.each(failures)(
    "when the read of the session %s, it still reads and joins, and a sign-in, also back as user-a, forgets what it read",
    async (_kind, fail) => {
      const { ids } = await signedInAsA();
      h.holdSessionReads = true;
      act(() => authEvent("TOKEN_REFRESHED", "user-b"));
      await act(async () => fail(h.heldSessionReads[0]!));
      expect(await joinedChannel(2)).toMatchObject({ joinedWith: "token-user-b" });
      await answerList(h.listReads.length - 1, [userBGame("gB", 1), row("g2", 1)]);
      expect(ids()).toEqual(["gB", "g2"]);
      // It does not know whose games those are: it takes itself neither to be signed out nor to be user-a still, so
      // user-a signing in again forgets them at once. (From here a read of the session answers at once.)
      h.holdSessionReads = false;
      act(() => authEvent("SIGNED_IN", "user-a"));
      expect(ids()).toEqual([]);
      expect(savedIds()).toEqual([]);
      expect(await joinedChannel(3)).toMatchObject({ joinedWith: "token-user-a" });
    },
  );

  it.each(failures)(
    "when the read of the session %s, the next event naming the held user is a change too",
    async (_kind, fail) => {
      const { ids } = await signedInAsA();
      h.holdSessionReads = true;
      act(() => authEvent("TOKEN_REFRESHED", "user-b"));
      await act(async () => fail(h.heldSessionReads[0]!));
      const next = await joinedChannel(2);
      await answerList(h.listReads.length - 1, [userBGame("gB", 1), row("g2", 1)]);
      act(() => authEvent("TOKEN_REFRESHED", "user-b"));
      expect(ids()).toEqual([]);
      expect(next.removed).toBe(1);
      // This time the read answers: user-b, and user-b's next refresh is no change.
      await act(async () => h.heldSessionReads[1]!.resolve());
      expect(await joinedChannel(3)).toMatchObject({ joinedWith: "token-user-b" });
      await answerList(h.listReads.length - 1, [userBGame("gB", 1), row("g2", 1)]);
      act(() => authEvent("TOKEN_REFRESHED", "user-b"));
      expect(ids()).toEqual(["gB", "g2"]);
      expect(h.channels).toHaveLength(3);
    },
  );

  it("a read of the session that answers after a later change of identity sets nothing and joins nothing", async () => {
    await signedInAsA();
    h.holdSessionReads = true;
    act(() => authEvent("TOKEN_REFRESHED", "user-b"));
    act(() => authEvent("SIGNED_OUT", null));
    const signedOut = await joinedChannel(3);
    expect(signedOut.joinedWith).toBe(KEY_ANON);
    expect(h.channels[1]).toMatchObject({ subscribed: 0, removed: 1 });
    const sent = h.listReads.length;
    // It answers user-b, the session as it stood when the read was made.
    await act(async () => h.heldSessionReads[0]!.resolve());
    await act(async () => undefined);
    expect(h.channels).toHaveLength(3);
    expect(h.channels[1]!.subscribed).toBe(0);
    expect(h.listReads).toHaveLength(sent);
    expect(signedOut.removed).toBe(0);
    // The store did not take user-b as the one it reads as: user-b signing in is a change.
    h.holdSessionReads = false;
    act(() => authEvent("SIGNED_IN", "user-b"));
    expect(await joinedChannel(4)).toMatchObject({ joinedWith: "token-user-b" });
    expect(h.listReads).toHaveLength(sent + 1);
  });

  it("a reset while the read of the session is out leaves the store not knowing whose session it holds", async () => {
    const mounted = await signedInAsA();
    h.holdSessionReads = true;
    act(() => authEvent("TOKEN_REFRESHED", "user-b"));
    await resetPerUser(mounted);
    const afterReset = await joinedChannel(3);
    expect(afterReset.joinedWith).toBe("token-user-b");
    await act(async () => h.heldSessionReads[0]!.resolve());
    await act(async () => undefined);
    expect(h.channels).toHaveLength(3);
    await answerList(h.listReads.length - 1, [userBGame("gB", 1), row("g2", 1)]);
    // The read answered for an identity the store has left, so user-b's next refresh still counts as a change.
    act(() => authEvent("TOKEN_REFRESHED", "user-b"));
    expect(mounted.ids()).toEqual([]);
    expect(afterReset.removed).toBe(1);
  });
});

// trackIdentity counts these two as a change when they name another user. Another tab's (its SIGNED_IN on every page
// load and every time it becomes visible again) reaches this one without being stored, as a TOKEN_REFRESHED does.
const counted = ["SIGNED_IN", "USER_UPDATED"];

describe("hosted games store: a SIGNED_IN or USER_UPDATED naming another user does not say whose session this tab holds", () => {
  it.each(counted)(
    "holding user-b, a %s for user-a this tab does not hold, then a sign-in as user-a: none of user-b's games stays, and it rejoins as user-a",
    async (event) => {
      const { ids } = await switchedToB();
      // The store forgets user-b's games, then rejoins and reloads as the session this tab holds: user-b's.
      act(() => authEvent(event, "user-a", false));
      expect(ids()).toEqual([]);
      const stale = await joinedChannel(3);
      expect(stale.joinedWith).toBe("token-user-b");
      expect(h.realtimeToken).toBe("token-user-b");
      await answerList(h.listReads.length - 1, [userBGame("gB", 1), row("g2", 1)]);
      expect(ids()).toEqual(["gB", "g2"]);
      // user-a signs in: a change of identity.
      const sent = h.listReads.length;
      act(() => authEvent("SIGNED_IN", "user-a"));
      expect(ids()).toEqual([]);
      expect(savedIds()).toEqual([]);
      expect(stale.removed).toBe(1);
      // user-b's change still arriving on the channel joined as user-b lands nowhere.
      act(() => stale.onChange!(update(userBGame("gB", 2))));
      expect(ids()).toEqual([]);
      expect(await joinedChannel(4)).toMatchObject({ joinedWith: "token-user-a", removed: 0 });
      expect(h.realtimeToken).toBe("token-user-a");
      await waitFor(() => expect(h.listReads).toHaveLength(sent + 1));
      await answerList(sent, [privateGame("g1", 2), row("g2", 1)]);
      expect(ids()).toEqual(["g1", "g2"]);
      expect(savedIds()).toEqual(["g1", "g2"]);
      expect(localStorage.getItem(KEY) ?? "").not.toContain("gB");
    },
  );

  it.each(counted)(
    "after a sign-out, a %s for user-a this tab does not hold leaves a sign-in as user-a reloading and rejoining",
    async (event) => {
      const { ids } = await signedInAsA();
      act(() => authEvent("SIGNED_OUT", null));
      await joinedChannel(2);
      await answerList(h.listReads.length - 1, [row("g2", 1)]);
      act(() => authEvent(event, "user-a", false));
      const signedOut = await joinedChannel(3);
      expect(signedOut.joinedWith).toBe(KEY_ANON);
      expect(h.realtimeToken).toBe(KEY_ANON);
      await answerList(h.listReads.length - 1, [row("g2", 1)]);
      expect(ids()).toEqual(["g2"]);
      const sent = h.listReads.length;
      act(() => authEvent("SIGNED_IN", "user-a"));
      await waitFor(() => expect(h.listReads).toHaveLength(sent + 1));
      expect(signedOut.removed).toBe(1);
      expect(await joinedChannel(4)).toMatchObject({ joinedWith: "token-user-a", removed: 0 });
      await answerList(sent, [privateGame("g1", 2), row("g2", 1)]);
      expect(ids()).toEqual(["g1", "g2"]);
      expect(savedIds()).toEqual(["g1", "g2"]);
    },
  );

  it.each(counted)(
    "holding user-b, a %s for user-a this tab does not hold leaves user-b's own next SIGNED_IN no change",
    async (event) => {
      const { ids } = await switchedToB();
      act(() => authEvent(event, "user-a", false));
      const channel = await joinedChannel(3);
      await answerList(h.listReads.length - 1, [userBGame("gB", 1), row("g2", 1)]);
      // auth-js emits SIGNED_IN for the session it holds each time the tab becomes visible again.
      const sent = h.listReads.length;
      act(() => authEvent("SIGNED_IN", "user-b"));
      await act(async () => undefined);
      expect(ids()).toEqual(["gB", "g2"]);
      expect(h.listReads).toHaveLength(sent);
      expect(h.channels).toHaveLength(3);
      expect(channel.removed).toBe(0);
    },
  );

  it("while the store does not know whose session it holds, a SIGNED_IN for user-a this tab does not hold is read as the session too", async () => {
    const { ids } = await switchedToB();
    // A read of the session fails: the store has seen no one.
    h.holdSessionReads = true;
    act(() => authEvent("TOKEN_REFRESHED", "user-c", false));
    await act(async () => h.heldSessionReads[0]!.reject(new Error("storage")));
    await joinedChannel(3);
    await answerList(h.listReads.length - 1, [userBGame("gB", 1), row("g2", 1)]);
    h.holdSessionReads = false;
    // Another tab's SIGNED_IN for user-a: the store reads the session this tab holds, user-b's, and remembers it.
    act(() => authEvent("SIGNED_IN", "user-a", false));
    const stale = await joinedChannel(4);
    expect(stale.joinedWith).toBe("token-user-b");
    await answerList(h.listReads.length - 1, [userBGame("gB", 1), row("g2", 1)]);
    expect(ids()).toEqual(["gB", "g2"]);
    // So user-a signing in is a change: none of user-b's games stays, and it rejoins as user-a.
    act(() => authEvent("SIGNED_IN", "user-a"));
    expect(ids()).toEqual([]);
    expect(savedIds()).toEqual([]);
    expect(stale.removed).toBe(1);
    expect(await joinedChannel(5)).toMatchObject({ joinedWith: "token-user-a", removed: 0 });
  });

  it("a sign-in as the user such an event named, while that event's read of the session is out, is a change of its own", async () => {
    const { ids } = await switchedToB();
    h.holdSessionReads = true;
    act(() => authEvent("SIGNED_IN", "user-a", false));
    expect(h.heldSessionReads).toHaveLength(1);
    // user-a signs in before that read answers: the store has seen no one yet, so it is a change, with its own read.
    act(() => authEvent("SIGNED_IN", "user-a"));
    expect(h.heldSessionReads).toHaveLength(2);
    expect(h.channels).toHaveLength(4);
    expect(h.channels[2]!.removed).toBe(1);
    // The first read answers user-b, the session as it stood when it was made: it sets nothing and lets nothing go.
    const sent = h.listReads.length;
    await act(async () => h.heldSessionReads[0]!.resolve());
    await act(async () => undefined);
    expect(h.listReads).toHaveLength(sent);
    expect(h.channels[3]!.subscribed).toBe(0);
    await act(async () => h.heldSessionReads[1]!.resolve());
    expect(h.listReads).toHaveLength(sent + 1);
    expect(await joinedChannel(4)).toMatchObject({ joinedWith: "token-user-a", removed: 0 });
    await answerList(sent, [privateGame("g1", 2), row("g2", 1)]);
    expect(ids()).toEqual(["g1", "g2"]);
    expect(savedIds()).toEqual(["g1", "g2"]);
    // It remembers user-a: the SIGNED_IN auth-js emits for it again later is no change.
    act(() => authEvent("SIGNED_IN", "user-a"));
    await act(async () => undefined);
    expect(h.heldSessionReads).toHaveLength(2);
    expect(h.channels).toHaveLength(4);
    expect(ids()).toEqual(["g1", "g2"]);
  });

  it("another tab's SIGNED_IN for user-a seen first, before this tab's INITIAL_SESSION for user-b, is corrected by it", async () => {
    h.session = "token-user-b";
    const { ids } = await mount();
    // The first event the store sees: nothing seen yet, so it is taken as it names, and only reloads.
    act(() => authEvent("SIGNED_IN", "user-a", false));
    expect(h.log).not.toContain("read session");
    // This tab's own INITIAL_SESSION, which auth-js reads from storage, names another user: read as the held session.
    act(() => authEvent("INITIAL_SESSION", "user-b"));
    expect(await joinedChannel(2)).toMatchObject({ joinedWith: "token-user-b", removed: 0 });
    await answerList(h.listReads.length - 1, [userBGame("gB", 1), row("g2", 1)]);
    expect(ids()).toEqual(["gB", "g2"]);
    // So user-a signing in is a change: none of user-b's games stays, and it rejoins as user-a.
    act(() => authEvent("SIGNED_IN", "user-a"));
    expect(ids()).toEqual([]);
    expect(savedIds()).toEqual([]);
    expect(await joinedChannel(3)).toMatchObject({ joinedWith: "token-user-a", removed: 0 });
  });

  it("a sign-in's full read and the fresh channel's join wait for the read of the session this tab holds", async () => {
    const { ids, first } = await signedInAsA();
    h.holdSessionReads = true;
    const sent = h.listReads.length;
    act(() => authEvent("SIGNED_IN", "user-b"));
    // user-a's games and channel go at once; nothing goes out as anyone until the store knows whose session it holds.
    expect(ids()).toEqual([]);
    expect(savedIds()).toEqual([]);
    expect(first.removed).toBe(1);
    expect(h.heldSessionReads).toHaveLength(1);
    await act(async () => undefined);
    expect(h.listReads).toHaveLength(sent);
    expect(h.channels).toHaveLength(2);
    expect(h.channels[1]!.subscribed).toBe(0);
    expect(h.log).toEqual([
      "subscribe hosted_games:all",
      "read session",
      "remove hosted_games:all",
    ]);
    await act(async () => h.heldSessionReads[0]!.resolve());
    expect(h.listReads).toHaveLength(sent + 1);
    expect(await joinedChannel(2)).toMatchObject({ joinedWith: "token-user-b", removed: 0 });
    await answerList(sent, [userBGame("gB", 1), row("g2", 1)]);
    expect(ids()).toEqual(["gB", "g2"]);
    // The read answered user-b: the SIGNED_IN auth-js emits for it again later is no change.
    act(() => authEvent("SIGNED_IN", "user-b"));
    await act(async () => undefined);
    expect(h.heldSessionReads).toHaveLength(1);
    expect(h.channels).toHaveLength(2);
    expect(h.listReads).toHaveLength(sent + 1);
    expect(ids()).toEqual(["gB", "g2"]);
  });
});
