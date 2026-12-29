// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";

/**
 * Every read of hosted_games the store sends, a full read or a read by id, takes its number from one counter when it
 * is sent. Whichever answers first, the read sent later wins for a game: a full read sent after a read by id replaces
 * or removes that row, and a read by id sent before a full read already applied keeps nothing, unless it read a hidden
 * game, which no full read lists, so that full read says nothing about it. A read sent as one identity (a user id, or
 * signed out) never applies after the identity changed (the auth handler, or resetPerUserClientState), and the previous
 * signed-in identity's games leave the cache, the feed and the saved copy.
 */

type Row = Record<string, unknown>;
type Answer = { data: unknown; error: unknown };
type Deferred = { resolve: (a: Answer) => void };

const h = vi.hoisted(() => ({
  listReads: [] as Deferred[],
  byIdReads: [] as Deferred[],
  deletes: [] as Deferred[],
  onChange: null as null | ((payload: unknown) => void),
  onStatus: null as null | ((status: string) => void),
  onAuth: null as null | ((event: string, session: unknown) => void),
  /** How many auth listeners the store has registered. */
  authListeners: 0,
  /** The session in storage, which auth-js's getSession answers: each event here is this tab's, stored before it. */
  session: null as unknown,
}));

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
    delete: () => ({ eq: () => pending(h.deletes) }),
  };
  const channel = {
    on: (_type: string, _filter: unknown, cb: (payload: unknown) => void) => {
      h.onChange = cb;
      return channel;
    },
    subscribe: (cb: (status: string) => void) => {
      h.onStatus = cb;
      return channel;
    },
  };
  return {
    supabase: {
      from: () => query,
      channel: () => channel,
      removeChannel: () => undefined,
      auth: {
        onAuthStateChange: (cb: (event: string, session: unknown) => void) => {
          h.authListeners += 1;
          h.onAuth = (event, session) => {
            h.session = event === "SIGNED_OUT" ? null : session;
            cb(event, session);
          };
          return { data: { subscription: { unsubscribe() {} } } };
        },
        getSession: async () => ({ data: { session: h.session }, error: null }),
      },
    },
  };
});

const KEY = "openrun.hostedGames.v1";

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
const privateGame = (id: string, joined: number) => row(id, joined, { is_private: true });
// A game its host or a moderator hid: the database still shows it by id to its host (and to its players when only the
// host hid it), but a full read (`.is("hidden_at", null)`) never lists it.
const hiddenGame = (id: string, joined: number) =>
  row(id, joined, { hidden_at: "2030-01-01T00:00:00.000Z" });

function saved(): { id: string; joined?: number }[] {
  return JSON.parse(localStorage.getItem(KEY) ?? "[]") as { id: string; joined?: number }[];
}
const savedIds = () => saved().map((g) => g.id);

async function mount() {
  vi.resetModules();
  const store = await import("./hosted-games-store");
  const perUser = await import("./per-user-state");
  const hook = renderHook(() => ({
    games: store.useHostedGames(),
    status: store.useHostedGamesStatus(),
    g1: store.useHostedGameJoined("g1"),
  }));
  await waitFor(() => expect(h.listReads).toHaveLength(1));
  const ids = () => hook.result.current.games.map((g) => g.id);
  return { store, perUser, hook, ids };
}

const answerList = (i: number, rows: Row[]) =>
  act(async () => h.listReads[i]!.resolve({ data: rows, error: null }));
const failList = (i: number) =>
  act(async () => h.listReads[i]!.resolve({ data: null, error: { message: "offline" } }));

/**
 * Sends a read of g1 by id (readHostedGame, or `send`: the game page's lookup, fetchHostedGame); the function it
 * returns answers that read and gives what the read resolved to.
 */
function readG1(
  store: Awaited<ReturnType<typeof mount>>["store"],
  send: (id: string) => Promise<unknown> = store.readHostedGame,
) {
  let read!: Promise<unknown>;
  const index = h.byIdReads.length;
  act(() => {
    read = send("g1");
  });
  expect(h.byIdReads).toHaveLength(index + 1);
  return async (answer: Row | null) => {
    let out: unknown;
    await act(async () => {
      h.byIdReads[index]!.resolve({ data: answer, error: null });
      out = await read;
    });
    return out as { joined: number } | null;
  };
}

/** Joins the realtime channel: the store sends its catch-up full read. */
async function channelJoins() {
  const sent = h.listReads.length;
  act(() => h.onStatus!("SUBSCRIBED"));
  await waitFor(() => expect(h.listReads).toHaveLength(sent + 1));
  return sent;
}

afterEach(() => {
  // No retry or deadline set up by a store loaded here outlives its test: the store's teardown as the page goes away.
  window.dispatchEvent(new Event("pagehide"));
});

beforeEach(() => {
  h.listReads = [];
  h.byIdReads = [];
  h.deletes = [];
  h.onChange = null;
  h.onStatus = null;
  h.onAuth = null;
  h.session = null;
  localStorage.clear();
});

describe("hosted games store: a full read sent after a read by id", () => {
  it("replaces that row when the read by id answers first (the channel's catch-up after it)", async () => {
    const { store, hook } = await mount();
    await answerList(0, [row("g2", 1)]);
    const answerG1 = readG1(store);
    const catchUp = await channelJoins();
    await expect(answerG1(row("g1", 9))).resolves.toMatchObject({ joined: 9 });
    expect(hook.result.current.g1).toBe(9);
    // The catch-up went out after the read by id: its answer is the newer one, 10 of 10.
    await answerList(catchUp, [row("g1", 10), row("g2", 1)]);
    expect(hook.result.current.g1).toBe(10);
    expect(store.getHostedGame("g1")?.joined).toBe(10);
    expect(saved().find((g) => g.id === "g1")?.joined).toBe(10);
  });

  it("removes that row when it left the game out", async () => {
    const { store, hook, ids } = await mount();
    await answerList(0, [row("g2", 1)]);
    const answerG1 = readG1(store);
    const catchUp = await channelJoins();
    await answerG1(row("g1", 9));
    await answerList(catchUp, [row("g2", 1)]);
    expect(ids()).toEqual(["g2"]);
    expect(hook.result.current.g1).toBeUndefined();
    expect(savedIds()).toEqual(["g2"]);
  });

  it("replaces that row also when it is an auth event's reload (the same user, updated)", async () => {
    const { store, hook } = await mount();
    act(() => h.onAuth!("INITIAL_SESSION", { user: { id: "user-a" } }));
    await answerList(0, [row("g2", 1)]);
    const answerG1 = readG1(store);
    act(() => h.onAuth!("USER_UPDATED", { user: { id: "user-a" } }));
    await waitFor(() => expect(h.listReads).toHaveLength(2));
    // The same identity: the read by id still applies.
    await expect(answerG1(row("g1", 9))).resolves.toMatchObject({ joined: 9 });
    await answerList(1, [row("g1", 10), row("g2", 1)]);
    expect(hook.result.current.g1).toBe(10);
  });

  it("replaces that row also when it is a Retry", async () => {
    const { store, hook } = await mount();
    const answerG1 = readG1(store);
    act(() => store.retryHostedGames());
    await waitFor(() => expect(h.listReads).toHaveLength(2));
    await answerG1(row("g1", 9));
    await answerList(1, [row("g1", 10)]);
    expect(hook.result.current.g1).toBe(10);
    // The first full read went out before the read by id, and answers last: older than both.
    await answerList(0, [row("g1", 8)]);
    expect(hook.result.current.g1).toBe(10);
  });
});

describe("hosted games store: a read by id sent before a full read already applied", () => {
  it("keeps nothing and answers the newer row", async () => {
    const { store, hook } = await mount();
    await answerList(0, [row("g2", 1)]);
    const answerG1 = readG1(store);
    const catchUp = await channelJoins();
    await answerList(catchUp, [row("g1", 10), row("g2", 1)]);
    expect(hook.result.current.g1).toBe(10);
    await expect(answerG1(row("g1", 9))).resolves.toMatchObject({ joined: 10 });
    expect(hook.result.current.g1).toBe(10);
    expect(store.getHostedGame("g1")?.joined).toBe(10);
    expect(saved().find((g) => g.id === "g1")?.joined).toBe(10);
  });

  it("does not bring back a game that full read left out", async () => {
    const { store, hook, ids } = await mount();
    await answerList(0, [row("g1", 5), row("g2", 1)]);
    const answerG1 = readG1(store);
    const catchUp = await channelJoins();
    await answerList(catchUp, [row("g2", 1)]);
    expect(ids()).toEqual(["g2"]);
    await expect(answerG1(row("g1", 9))).resolves.toBeNull();
    expect(ids()).toEqual(["g2"]);
    expect(store.getHostedGame("g1")).toBeUndefined();
    expect(hook.result.current.g1).toBeUndefined();
    expect(savedIds()).toEqual(["g2"]);
  });
});

describe("hosted games store: a read by id sent after a full read still wins over it", () => {
  it("when that full read was applied before the read by id was sent", async () => {
    const { store, hook } = await mount();
    await answerList(0, [row("g1", 5)]);
    const answerG1 = readG1(store);
    await expect(answerG1(row("g1", 9))).resolves.toMatchObject({ joined: 9 });
    expect(hook.result.current.g1).toBe(9);
    expect(saved().find((g) => g.id === "g1")?.joined).toBe(9);
  });

  it("when that full read answers first, after the read by id was sent", async () => {
    const { store, hook } = await mount();
    await answerList(0, [row("g2", 1)]);
    const catchUp = await channelJoins();
    const answerG1 = readG1(store);
    await answerList(catchUp, [row("g1", 8), row("g2", 1)]);
    expect(hook.result.current.g1).toBe(8);
    await expect(answerG1(row("g1", 9))).resolves.toMatchObject({ joined: 9 });
    expect(hook.result.current.g1).toBe(9);
  });

  it("when the read by id answers first, also if that full read left the game out", async () => {
    const { store, hook } = await mount();
    await answerList(0, [row("g2", 1)]);
    const catchUp = await channelJoins();
    const answerG1 = readG1(store);
    await answerG1(row("g1", 9));
    await answerList(catchUp, [row("g2", 1)]);
    expect(hook.result.current.g1).toBe(9);
    expect(store.getHostedGame("g1")?.joined).toBe(9);
  });
});

describe("hosted games store: two reads by id out at once", () => {
  it("the older one answering last keeps nothing and answers the newer row", async () => {
    const { store, hook } = await mount();
    const answerOld = readG1(store);
    const answerNew = readG1(store);
    await answerNew(row("g1", 10));
    await expect(answerOld(row("g1", 9))).resolves.toMatchObject({ joined: 10 });
    expect(hook.result.current.g1).toBe(10);
    expect(store.getHostedGame("g1")?.joined).toBe(10);
  });

  it("the newer one answering last replaces the older one's row", async () => {
    const { store, hook } = await mount();
    const answerOld = readG1(store);
    const answerNew = readG1(store);
    await answerOld(row("g1", 9));
    await expect(answerNew(row("g1", 10))).resolves.toMatchObject({ joined: 10 });
    expect(hook.result.current.g1).toBe(10);
  });
});

describe("hosted games store: a hidden game read by id, which no full read lists", () => {
  it("the game page's lookup answers it when a full read sent after the lookup answers first", async () => {
    const { store, hook, ids } = await mount();
    await answerList(0, [row("g2", 1)]);
    const answerLookup = readG1(store, store.fetchHostedGame);
    const catchUp = await channelJoins();
    // The catch-up leaves g1 out, as it leaves out every hidden game: that says nothing about g1.
    await answerList(catchUp, [row("g2", 1)]);
    await expect(answerLookup(hiddenGame("g1", 4))).resolves.toMatchObject({
      id: "g1",
      hidden: true,
      joined: 4,
    });
    // Kept like any row read by id.
    expect(store.getHostedGame("g1")).toMatchObject({ id: "g1", hidden: true, joined: 4 });
    expect(hook.result.current.g1).toBe(4);
    expect(ids()).toEqual(["g1", "g2"]);
  });

  it("a game a full read can list, left out by a full read sent after the lookup, is still no game", async () => {
    const { store, hook, ids } = await mount();
    await answerList(0, [row("g2", 1)]);
    const answerLookup = readG1(store, store.fetchHostedGame);
    const catchUp = await channelJoins();
    await answerList(catchUp, [row("g2", 1)]);
    await expect(answerLookup(row("g1", 4))).resolves.toBeNull();
    expect(store.getHostedGame("g1")).toBeUndefined();
    expect(hook.result.current.g1).toBeUndefined();
    expect(ids()).toEqual(["g2"]);
    expect(savedIds()).toEqual(["g2"]);
  });

  it("two reads by id: the older one answers it after a full read sent after both removed the newer one's row", async () => {
    const { store, hook } = await mount();
    await answerList(0, [row("g2", 1)]);
    // The page's lookup (fetchHostedGame), then a read by id sent after it (the roster count's, or its Retry).
    const answerLookup = readG1(store, store.fetchHostedGame);
    const answerCount = readG1(store);
    const catchUp = await channelJoins();
    await expect(answerCount(hiddenGame("g1", 5))).resolves.toMatchObject({ joined: 5 });
    // The catch-up went out after the count's read: it replaces its row, and leaves the hidden game out.
    await answerList(catchUp, [row("g2", 1)]);
    expect(store.getHostedGame("g1")).toBeUndefined();
    await expect(answerLookup(hiddenGame("g1", 4))).resolves.toMatchObject({
      id: "g1",
      hidden: true,
      joined: 4,
    });
    // The newer read brought 5: the older 4 is not put back. The count waits for a read sent after the catch-up.
    expect(store.getHostedGame("g1")).toBeUndefined();
    expect(hook.result.current.g1).toBeUndefined();
    expect(savedIds()).toEqual(["g2"]);
    await readG1(store)(hiddenGame("g1", 5));
    expect(hook.result.current.g1).toBe(5);
  });

  it("counts as read by id like any row: its count answers while the first full read is out", async () => {
    // The pay page's roster count for a hidden game its host opens on a cold page.
    const { store, hook } = await mount();
    await readG1(store)(hiddenGame("g1", 6));
    expect(hook.result.current).toMatchObject({ status: "loading", g1: 6 });
  });

  it("an older read answers the newer copy the cache holds, and keeps nothing", async () => {
    const { store, hook } = await mount();
    await answerList(0, [row("g2", 1)]);
    const answerOld = readG1(store);
    const answerNew = readG1(store);
    await answerNew(hiddenGame("g1", 5));
    await expect(answerOld(hiddenGame("g1", 4))).resolves.toMatchObject({ joined: 5 });
    expect(store.getHostedGame("g1")?.joined).toBe(5);
    expect(hook.result.current.g1).toBe(5);
  });

  it("a newer read replaces the copy an older read kept after a full read sent after both", async () => {
    const { store, hook } = await mount();
    await answerList(0, [row("g2", 1)]);
    const answerLookup = readG1(store, store.fetchHostedGame);
    const answerCount = readG1(store);
    const catchUp = await channelJoins();
    await answerList(catchUp, [row("g2", 1)]);
    await expect(answerLookup(hiddenGame("g1", 4))).resolves.toMatchObject({ joined: 4 });
    // The hidden copy the lookup kept is older than the count's read: that full read says nothing about either.
    await expect(answerCount(hiddenGame("g1", 5))).resolves.toMatchObject({ joined: 5 });
    expect(store.getHostedGame("g1")?.joined).toBe(5);
    expect(hook.result.current.g1).toBe(5);
    expect(saved().find((g) => g.id === "g1")?.joined).toBe(5);
  });

  it("answers the copy a full read sent after it listed (the game shown again), and keeps nothing", async () => {
    const { store, hook } = await mount();
    await answerList(0, [row("g2", 1)]);
    const answerLookup = readG1(store, store.fetchHostedGame);
    const catchUp = await channelJoins();
    // The host showed the game again before the catch-up was answered: it lists the game, at a newer count.
    await answerList(catchUp, [row("g1", 5), row("g2", 1)]);
    await expect(answerLookup(hiddenGame("g1", 4))).resolves.toMatchObject({
      id: "g1",
      hidden: false,
      joined: 5,
    });
    expect(store.getHostedGame("g1")).toMatchObject({ hidden: false, joined: 5 });
    expect(hook.result.current.g1).toBe(5);
    expect(saved().find((g) => g.id === "g1")).toMatchObject({ hidden: false, joined: 5 });
  });

  it.each([
    ["hid", { eventType: "UPDATE", new: hiddenGame("g1", 5), old: { id: "g1" } }],
    ["deleted", { eventType: "DELETE", new: null, old: { id: "g1" } }],
  ])(
    "is still no game when a realtime change %s it while the read was out",
    async (_kind, change: unknown) => {
      const { store, hook, ids } = await mount();
      await answerList(0, [row("g1", 4), row("g2", 1)]);
      const answerG1 = readG1(store);
      act(() => h.onChange!(change));
      expect(ids()).toEqual(["g2"]);
      // The read was answered from before the change, when the game was already hidden by its host.
      await expect(answerG1(hiddenGame("g1", 4))).resolves.toBeNull();
      expect(store.getHostedGame("g1")).toBeUndefined();
      expect(hook.result.current.g1).toBeUndefined();
      expect(ids()).toEqual(["g2"]);
      expect(savedIds()).toEqual(["g2"]);
    },
  );

  it("is still no game when a realtime change removed it and a full read sent after the read answered first", async () => {
    const { store, ids } = await mount();
    await answerList(0, [row("g1", 4), row("g2", 1)]);
    const answerG1 = readG1(store);
    const catchUp = await channelJoins();
    act(() => h.onChange!({ eventType: "DELETE", new: null, old: { id: "g1" } }));
    await answerList(catchUp, [row("g2", 1)]);
    await expect(answerG1(hiddenGame("g1", 4))).resolves.toBeNull();
    expect(store.getHostedGame("g1")).toBeUndefined();
    expect(ids()).toEqual(["g2"]);
    expect(savedIds()).toEqual(["g2"]);
  });

  it.each([
    ["after", true],
    ["before", false],
  ])(
    "a read sent as one user is no game for the next one, answering %s the next one's full read",
    async (_when, nextAnswersFirst: boolean) => {
      const { store, hook, ids } = await mount();
      act(() => h.onAuth!("INITIAL_SESSION", { user: { id: "user-a" } }));
      await answerList(0, [row("g2", 1)]);
      const answerG1 = readG1(store, store.fetchHostedGame);
      act(() => h.onAuth!("SIGNED_IN", { user: { id: "user-b" } }));
      await waitFor(() => expect(h.listReads).toHaveLength(2));
      if (nextAnswersFirst) await answerList(1, [row("g2", 1)]);
      // user-a hosts g1 and hid it: the database showed it to user-a.
      await expect(answerG1(hiddenGame("g1", 4))).resolves.toBeNull();
      expect(store.getHostedGame("g1")).toBeUndefined();
      expect(hook.result.current.g1).toBeUndefined();
      expect(savedIds()).not.toContain("g1");
      if (!nextAnswersFirst) await answerList(1, [row("g2", 1)]);
      expect(ids()).toEqual(["g2"]);
      expect(savedIds()).toEqual(["g2"]);
    },
  );
});

describe("hosted games store: a change of identity", () => {
  it("a read by id sent as a user who then signs out answers no game and keeps nothing", async () => {
    const { store, hook, ids } = await mount();
    act(() => h.onAuth!("INITIAL_SESSION", { user: { id: "user-a" } }));
    await answerList(0, [privateGame("g1", 2), row("g2", 1)]);
    expect(hook.result.current.status).toBe("ready");
    const answerG1 = readG1(store);
    act(() => h.onAuth!("SIGNED_OUT", null));
    await waitFor(() => expect(h.listReads).toHaveLength(2));
    await expect(answerG1(privateGame("g1", 2))).resolves.toBeNull();
    expect(ids()).not.toContain("g1");
    // The signed-out full read cannot see the private game.
    await answerList(1, [row("g2", 1)]);
    expect(ids()).toEqual(["g2"]);
    expect(store.getHostedGame("g1")).toBeUndefined();
    expect(hook.result.current.g1).toBeUndefined();
    expect(savedIds()).toEqual(["g2"]);
  });

  it("a read by id sent as one user answers no game for the next one, also after the next one's full read", async () => {
    const { store, hook, ids } = await mount();
    act(() => h.onAuth!("INITIAL_SESSION", { user: { id: "user-a" } }));
    await answerList(0, [privateGame("g1", 2), row("g2", 1)]);
    const answerG1 = readG1(store);
    act(() => h.onAuth!("SIGNED_IN", { user: { id: "user-b" } }));
    await waitFor(() => expect(h.listReads).toHaveLength(2));
    await answerList(1, [row("g2", 1)]);
    await expect(answerG1(privateGame("g1", 2))).resolves.toBeNull();
    expect(ids()).toEqual(["g2"]);
    expect(hook.result.current.g1).toBeUndefined();
    expect(savedIds()).toEqual(["g2"]);
  });

  it("signing out drops the user's games from the feed and the saved copy at once, and reports loading", async () => {
    const { hook, ids } = await mount();
    act(() => h.onAuth!("INITIAL_SESSION", { user: { id: "user-a" } }));
    await answerList(0, [privateGame("g1", 2), row("g2", 1)]);
    expect(savedIds()).toEqual(["g1", "g2"]);
    act(() => h.onAuth!("SIGNED_OUT", null));
    expect(ids()).toEqual([]);
    expect(savedIds()).toEqual([]);
    expect(hook.result.current.status).toBe("loading");
    await waitFor(() => expect(h.listReads).toHaveLength(2));
    await answerList(1, [row("g2", 1)]);
    expect(ids()).toEqual(["g2"]);
    expect(hook.result.current.status).toBe("ready");
  });

  it("keeps the games only this device holds, which no account does", async () => {
    localStorage.setItem(KEY, JSON.stringify([{ id: "local-1", title: "Mine", joined: 0 }]));
    const { ids } = await mount();
    act(() => h.onAuth!("INITIAL_SESSION", { user: { id: "user-a" } }));
    await answerList(0, [privateGame("g1", 2)]);
    expect(ids()).toEqual(["g1", "local-1"]);
    act(() => h.onAuth!("SIGNED_OUT", null));
    expect(ids()).toEqual(["local-1"]);
  });

  it("after another tab's reset, this tab's next write does not put the user's games back", async () => {
    const { ids } = await mount();
    act(() => h.onAuth!("INITIAL_SESSION", { user: { id: "user-a" } }));
    await answerList(0, [privateGame("g1", 2), row("g2", 1)]);
    // The other tab signs out: its reset clears the saved copy, and supabase-js tells this tab SIGNED_OUT.
    localStorage.removeItem(KEY);
    act(() => h.onAuth!("SIGNED_OUT", null));
    // A change to a public game arrives before this tab's signed-out read answers.
    act(() => h.onChange!({ eventType: "UPDATE", new: row("g2", 2), old: { id: "g2" } }));
    expect(ids()).toEqual(["g2"]);
    expect(savedIds()).toEqual(["g2"]);
  });

  it("a sign-out before anything read the store still clears the user's games from the saved copy", async () => {
    // A page that never showed a list: the store holds the saved copy only on disk. This device's own games stay.
    localStorage.setItem(
      KEY,
      JSON.stringify([
        { id: "g1", hostUserId: "host-1", title: "Game g1", joined: 2 },
        { id: "local-1", title: "Mine", joined: 0 },
      ]),
    );
    vi.resetModules();
    await import("./hosted-games-store");
    act(() => h.onAuth!("INITIAL_SESSION", { user: { id: "user-a" } }));
    act(() => h.onAuth!("SIGNED_OUT", null));
    expect(savedIds()).toEqual(["local-1"]);
  });

  it("the root route loads the store on every page, so a sign-out reaches it on any of them", () => {
    // By name, and called: a bare import could be left out of the build (package.json's sideEffects is false).
    const root = readFileSync("src/routes/__root.tsx", "utf8");
    expect(root).toMatch(/^import \{ followSignedInUser \} from "@\/lib\/hosted-games-store";$/m);
    const mounted = root.slice(root.indexOf("function RootComponent()"));
    expect(mounted.slice(0, mounted.indexOf("onAuthStateChange"))).toMatch(
      /^ {4}followSignedInUser\(\);$/m,
    );
  });

  it("follows the signed-in user once, however often it is asked to", async () => {
    vi.resetModules();
    h.authListeners = 0;
    const store = await import("./hosted-games-store");
    store.followSignedInUser();
    store.followSignedInUser();
    expect(h.authListeners).toBe(1);
  });

  it("loads for the new identity at once, also within the pause after a failed load", async () => {
    const { hook } = await mount();
    act(() => h.onAuth!("INITIAL_SESSION", { user: { id: "user-a" } }));
    await failList(0);
    expect(hook.result.current.status).toBe("error");
    act(() => h.onAuth!("SIGNED_OUT", null));
    expect(h.listReads).toHaveLength(2);
    await answerList(1, [row("g2", 1)]);
    expect(hook.result.current.status).toBe("ready");
  });

  it("a game read by id as the previous identity no longer counts as read by id", async () => {
    // The first load is still out. A game held only from a change waits for a read before its count is used.
    const { store, hook, ids } = await mount();
    act(() => h.onAuth!("INITIAL_SESSION", { user: { id: "user-a" } }));
    await readG1(store)(row("g1", 4));
    expect(hook.result.current.g1).toBe(4);
    act(() => h.onAuth!("SIGNED_OUT", null));
    expect(hook.result.current.g1).toBeUndefined();
    act(() => h.onChange!({ eventType: "UPDATE", new: row("g1", 5), old: { id: "g1" } }));
    expect(ids()).toEqual(["g1"]);
    expect(hook.result.current.g1).toBeUndefined();
  });

  it("leaves nothing of the user's games when the signed-out read fails", async () => {
    const { hook, ids } = await mount();
    act(() => h.onAuth!("INITIAL_SESSION", { user: { id: "user-a" } }));
    await answerList(0, [privateGame("g1", 2)]);
    act(() => h.onAuth!("SIGNED_OUT", null));
    await waitFor(() => expect(h.listReads).toHaveLength(2));
    await failList(1);
    expect(ids()).toEqual([]);
    expect(savedIds()).toEqual([]);
    expect(hook.result.current.status).toBe("error");
  });

  it("drops a full read sent as the previous identity, whichever answers first", async () => {
    const { hook, ids } = await mount();
    act(() => h.onAuth!("INITIAL_SESSION", { user: { id: "user-a" } }));
    act(() => h.onAuth!("SIGNED_OUT", null));
    await waitFor(() => expect(h.listReads).toHaveLength(2));
    // The first load, sent while signed in, answers first: nothing of it is used, and the store is still loading.
    await answerList(0, [privateGame("g1", 2), row("g2", 1)]);
    expect(ids()).toEqual([]);
    expect(savedIds()).toEqual([]);
    expect(hook.result.current.status).toBe("loading");
    await answerList(1, [row("g2", 1)]);
    expect(ids()).toEqual(["g2"]);
    expect(hook.result.current.status).toBe("ready");
  });

  it("does not report the previous identity's failed load as this one's", async () => {
    const { hook } = await mount();
    act(() => h.onAuth!("INITIAL_SESSION", { user: { id: "user-a" } }));
    act(() => h.onAuth!("SIGNED_OUT", null));
    await waitFor(() => expect(h.listReads).toHaveLength(2));
    await failList(0);
    expect(hook.result.current.status).toBe("loading");
    await answerList(1, [row("g2", 1)]);
    expect(hook.result.current.status).toBe("ready");
  });

  it("signing in from signed out keeps the listed games until the new read answers, and drops reads sent before", async () => {
    const { store, hook, ids } = await mount();
    act(() => h.onAuth!("INITIAL_SESSION", null));
    await answerList(0, [row("g2", 1)]);
    const answerG1 = readG1(store);
    act(() => h.onAuth!("SIGNED_IN", { user: { id: "user-a" } }));
    expect(ids()).toEqual(["g2"]);
    expect(hook.result.current.status).toBe("ready");
    await waitFor(() => expect(h.listReads).toHaveLength(2));
    await expect(answerG1(row("g1", 3))).resolves.toBeNull();
    expect(ids()).toEqual(["g2"]);
    await answerList(1, [privateGame("g1", 2), row("g2", 1)]);
    expect(ids()).toEqual(["g1", "g2"]);
  });

  it("the first auth event is not a change of identity: a read by id already out still applies", async () => {
    const { store, hook } = await mount();
    const answerG1 = readG1(store);
    act(() => h.onAuth!("SIGNED_IN", { user: { id: "user-a" } }));
    await waitFor(() => expect(h.listReads).toHaveLength(2));
    await expect(answerG1(row("g1", 7))).resolves.toMatchObject({ joined: 7 });
    expect(hook.result.current.g1).toBe(7);
  });

  it("resetPerUserClientState is a change of identity too", async () => {
    const { store, perUser, hook, ids } = await mount();
    act(() => h.onAuth!("INITIAL_SESSION", { user: { id: "user-a" } }));
    await answerList(0, [privateGame("g1", 2), row("g2", 1)]);
    const answerG1 = readG1(store);
    const catchUp = await channelJoins();
    await act(async () => {
      await perUser.resetPerUserClientState();
    });
    expect(ids()).toEqual([]);
    expect(savedIds()).toEqual([]);
    expect(hook.result.current.status).toBe("loading");
    const reload = h.listReads.length - 1;
    expect(reload).toBe(catchUp + 1);
    // A read by id and a full read sent before the reset keep nothing.
    await expect(answerG1(privateGame("g1", 2))).resolves.toBeNull();
    await answerList(catchUp, [privateGame("g1", 2), row("g2", 1)]);
    expect(ids()).toEqual([]);
    expect(savedIds()).toEqual([]);
    await answerList(reload, [row("g2", 1)]);
    expect(ids()).toEqual(["g2"]);
    expect(hook.result.current.status).toBe("ready");
  });

  it("a delete that fails after a change of identity puts nothing back", async () => {
    const { store, ids } = await mount();
    act(() => h.onAuth!("INITIAL_SESSION", { user: { id: "user-a" } }));
    await answerList(0, [privateGame("g1", 2), row("g2", 1)]);
    let removal!: Promise<void>;
    act(() => {
      removal = store.deleteHostedGame("g2");
    });
    expect(ids()).toEqual(["g1"]);
    await waitFor(() => expect(h.deletes).toHaveLength(1));
    act(() => h.onAuth!("SIGNED_OUT", null));
    await act(async () => {
      h.deletes[0]!.resolve({ data: null, error: { message: "offline" } });
      await expect(removal).rejects.toMatchObject({ message: "offline" });
    });
    expect(ids()).toEqual([]);
    expect(savedIds()).toEqual([]);
  });

  it("a delete that fails as the same identity puts the game back", async () => {
    const { store, ids } = await mount();
    await answerList(0, [row("g1", 2), row("g2", 1)]);
    let removal!: Promise<void>;
    act(() => {
      removal = store.deleteHostedGame("g2");
    });
    expect(ids()).toEqual(["g1"]);
    await waitFor(() => expect(h.deletes).toHaveLength(1));
    await act(async () => {
      h.deletes[0]!.resolve({ data: null, error: { message: "offline" } });
      await expect(removal).rejects.toMatchObject({ message: "offline" });
    });
    expect(ids()).toEqual(["g1", "g2"]);
  });
});
