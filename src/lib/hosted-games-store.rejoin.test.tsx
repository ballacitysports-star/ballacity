// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";

/**
 * The hosted_games realtime channel follows the store's identity (owner decision 2026-11-29, PR #494). On every change
 * of identity the store sees (a sign-out, a switch of account, resetPerUserClientState) it drops the channel joined as
 * the previous identity and joins a fresh one once the realtime client carries the new session's token, and it ignores
 * whatever still arrives on the dropped channel: the server sent that under the previous identity's token, so a change
 * to the previous person's private game never reaches the cache, the feed or this browser's saved copy.
 *
 * The realtime client here does what @supabase/realtime-js 2.116 does with tokens (RealtimeClient.setAuth and
 * _performAuth, RealtimeChannel.subscribe): a channel joins with the token the client holds when it subscribes;
 * setAuth(token) applies that token at once; setAuth() reads the token callback and applies the answer only if no
 * setAuth started after it. supabase-js 2.116 hands it the session's token on its own auth listener, which runs before
 * the store's (SupabaseClient._handleTokenChanged): at once on a sign-in, through a read after a sign-out. Its token
 * callback (SupabaseClient._getAccessToken) answers the session's access token, or the publishable key when signed out.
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
    onAuth: null as null | ((event: string, session: unknown) => void),
    realtime: null as unknown as {
      accessToken: () => Promise<string | null>;
      setAuth: (token?: string | null) => Promise<void>;
    },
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
  state.realtime = { accessToken, setAuth };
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
    order: () => pending(h.listReads),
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
      },
    },
  };
});

const KEY = "openrun.hostedGames.v1";

/**
 * An auth event for `userId` (null: signed out). The session changes first; supabase-js's own listener hands the
 * realtime client the new token (at once on a sign-in, through a read on a sign-out), then the store's listener runs.
 */
function authEvent(event: string, userId: string | null) {
  h.session = userId ? `token-${userId}` : null;
  const session = userId ? { user: { id: userId }, access_token: `token-${userId}` } : null;
  if (event === "SIGNED_OUT") void h.realtime.setAuth();
  else if (session && h.realtimeToken !== session.access_token)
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
  h.onAuth = null;
  localStorage.clear();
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
    // The store's reads: the sign-out's (the publishable key) and the sign-in's (user-b's). The newer one answers first.
    const [, signOutRead, signInRead] = h.heldTokenReads;
    await act(async () => signInRead!.resolve());
    const last = h.channels[2]!;
    expect(last).toMatchObject({ subscribed: 1, joinedWith: "token-user-b" });
    await act(async () => signOutRead!.resolve());
    expect(h.channels[1]!.subscribed).toBe(0);
    expect(h.realtimeToken).toBe("token-user-b");
    expect(h.setAuthArgs).not.toContainEqual([KEY_ANON]);
  });

  it("still joins the fresh channel when reading the token fails", async () => {
    await signedInAsA();
    h.holdTokenReads = true;
    act(() => authEvent("SIGNED_OUT", null));
    await act(async () => {
      h.heldTokenReads[0]!.resolve();
      h.heldTokenReads[1]!.reject(new Error("offline"));
    });
    // It joins with what the client holds: supabase-js's own read has put the publishable key there.
    expect(h.channels[1]).toMatchObject({ subscribed: 1, joinedWith: KEY_ANON });
  });

  it("leaks no channel across repeated switches, also while a join waits for the token", async () => {
    const { ids } = await signedInAsA();
    h.holdTokenReads = true;
    // Three changes in a row before any token read answers: only the last channel may join.
    act(() => authEvent("SIGNED_OUT", null));
    act(() => authEvent("SIGNED_IN", "user-b"));
    act(() => authEvent("SIGNED_IN", "user-a"));
    expect(h.channels).toHaveLength(4);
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
    // The first event, a SIGNED_IN re-emitted for the same user, a token refresh and a USER_UPDATED are no change.
    act(() => authEvent("SIGNED_IN", "user-a"));
    act(() => authEvent("SIGNED_IN", "user-a"));
    act(() => authEvent("TOKEN_REFRESHED", "user-a"));
    act(() => authEvent("USER_UPDATED", "user-a"));
    await act(async () => undefined);
    expect(h.channels).toHaveLength(1);
    expect(h.channels[0]).toMatchObject({ subscribed: 1, removed: 0 });
    expect(h.setAuthArgs).toEqual([["token-user-a"]]);
    expect(h.log).toEqual(["subscribe hosted_games:all"]);
  });
});
