// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";

/**
 * readHostedGame: the pay page's roster count reads one game's row by id (usePayRosterCount) rather than wait on the
 * store's full read of every game, which a returning player's saved copy otherwise leaves it resting on (fetchHostedGame
 * answers from that copy without a read). Its count is then the database's for useHostedGameJoined, also while the full
 * read is out and after a full read that left the game out (a game its host hid, which its players may still read).
 */

type Row = Record<string, unknown>;
type Answer = { data: unknown; error: unknown };
type Deferred = { resolve: (a: Answer) => void };

const h = vi.hoisted(() => ({
  listReads: [] as Deferred[],
  byIdReads: [] as (Deferred & { id: string })[],
}));

vi.mock("@/integrations/supabase/client", () => {
  const query = {
    select: () => query,
    is: () => query,
    order: () => query,
    limit: () =>
      new Promise<Answer>((resolve) => {
        h.listReads.push({ resolve });
      }),
    eq: (_column: string, id: string) => ({
      maybeSingle: () =>
        new Promise<Answer>((resolve) => {
          h.byIdReads.push({ id, resolve });
        }),
    }),
  };
  const channel = { on: () => channel, subscribe: () => channel };
  return {
    supabase: {
      from: () => query,
      channel: () => channel,
      removeChannel: () => undefined,
      auth: { onAuthStateChange: () => ({ data: { subscription: { unsubscribe() {} } } }) },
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

/** This browser's saved copy of g1, from an earlier visit: its count may be stale, so it is not the database's. */
function savedCopy(joined: number) {
  localStorage.setItem(
    "openrun.hostedGames.v1",
    JSON.stringify([{ id: "g1", hostUserId: "host-1", title: "Game g1", joined, maxPlayers: 10 }]),
  );
}

async function storeWithFullReadOut() {
  vi.resetModules();
  const store = await import("./hosted-games-store");
  const hook = renderHook(() => ({
    games: store.useHostedGames(),
    status: store.useHostedGamesStatus(),
    g1: store.useHostedGameJoined("g1"),
  }));
  await waitFor(() => expect(h.listReads).toHaveLength(1));
  return { store, hook };
}

beforeEach(() => {
  h.listReads = [];
  h.byIdReads = [];
  localStorage.clear();
});

describe("hosted games store: readHostedGame", () => {
  it("reads the row past this browser's saved copy, and its count answers while the full read is out", async () => {
    savedCopy(9);
    const { store, hook } = await storeWithFullReadOut();
    expect(hook.result.current).toMatchObject({ status: "loading", g1: undefined });
    // fetchHostedGame answers from the saved copy: no read, and still no count.
    await expect(store.fetchHostedGame("g1")).resolves.toMatchObject({ id: "g1", joined: 9 });
    expect(h.byIdReads).toHaveLength(0);
    expect(hook.result.current.g1).toBeUndefined();

    let read!: Promise<unknown>;
    act(() => {
      read = store.readHostedGame("g1");
    });
    expect(h.byIdReads.map((r) => r.id)).toEqual(["g1"]);
    await act(async () => {
      h.byIdReads[0]!.resolve({ data: row("g1", 4), error: null });
      await read;
    });
    expect(hook.result.current).toMatchObject({ status: "loading", g1: 4 });
    // One row was read; the full read is still the only one out, not sent again.
    expect(h.listReads).toHaveLength(1);
  });

  it("brings back the count of a game the full read left out", async () => {
    const { store, hook } = await storeWithFullReadOut();
    await act(async () => h.listReads[0]!.resolve({ data: [row("g2", 1)], error: null }));
    expect(hook.result.current).toMatchObject({ status: "ready", g1: undefined });
    let read!: Promise<unknown>;
    act(() => {
      read = store.readHostedGame("g1");
    });
    await act(async () => {
      h.byIdReads[0]!.resolve({
        data: { ...row("g1", 6), hidden_at: "2030-01-01T00:00:00.000Z" },
        error: null,
      });
      await read;
    });
    expect(hook.result.current.g1).toBe(6);
  });

  it("keeps the row it read over the answer of a full read sent before it", async () => {
    // A cold pay page: the store's full read goes out first, the roster count's read by id after it, and the read by id
    // answers first. The full read may have been answered from before the row was read: its count must not replace it
    // (10 of 10 must not go back to 9 of 10, which would show the handles for a full game).
    savedCopy(9);
    const { store, hook } = await storeWithFullReadOut();
    let read!: Promise<unknown>;
    act(() => {
      read = store.readHostedGame("g1");
    });
    await act(async () => {
      h.byIdReads[0]!.resolve({ data: row("g1", 10), error: null });
      await read;
    });
    expect(hook.result.current.g1).toBe(10);
    await act(async () =>
      h.listReads[0]!.resolve({ data: [row("g1", 9), row("g2", 1)], error: null }),
    );
    expect(hook.result.current).toMatchObject({ status: "ready", g1: 10 });
    expect(store.getHostedGame("g1")?.joined).toBe(10);
    const saved = JSON.parse(localStorage.getItem("openrun.hostedGames.v1") ?? "[]") as {
      id: string;
      joined: number;
    }[];
    expect(saved.find((g) => g.id === "g1")?.joined).toBe(10);
    // Every game it did not read by id is as the full read answered it.
    expect(store.getHostedGame("g2")?.joined).toBe(1);
  });

  it("keeps a row it read that a full read sent before it left out", async () => {
    const { store, hook } = await storeWithFullReadOut();
    let read!: Promise<unknown>;
    act(() => {
      read = store.readHostedGame("g1");
    });
    await act(async () => {
      h.byIdReads[0]!.resolve({
        data: { ...row("g1", 6), hidden_at: "2030-01-01T00:00:00.000Z" },
        error: null,
      });
      await read;
    });
    await act(async () => h.listReads[0]!.resolve({ data: [row("g2", 1)], error: null }));
    expect(hook.result.current).toMatchObject({ status: "ready", g1: 6 });
    expect(store.getHostedGame("g1")?.joined).toBe(6);
  });

  it("gives way to a full read sent after the row was read", async () => {
    const { store, hook } = await storeWithFullReadOut();
    let read!: Promise<unknown>;
    act(() => {
      read = store.readHostedGame("g1");
    });
    await act(async () => {
      h.byIdReads[0]!.resolve({ data: row("g1", 10), error: null });
      await read;
    });
    // A second full read (a Retry), sent after the row was read: its answer is newer, and it replaces the row.
    act(() => store.retryHostedGames());
    await waitFor(() => expect(h.listReads).toHaveLength(2));
    await act(async () =>
      h.listReads[1]!.resolve({ data: [row("g1", 8), row("g2", 1)], error: null }),
    );
    expect(hook.result.current).toMatchObject({ status: "ready", g1: 8 });
    // The first full read, sent before the row was read, still answers older than the second: dropped.
    await act(async () => h.listReads[0]!.resolve({ data: [row("g1", 9)], error: null }));
    expect(hook.result.current.g1).toBe(8);
    expect(store.getHostedGame("g2")?.joined).toBe(1);
  });

  it("lets a full read sent after the row was read leave the game out", async () => {
    const { store, hook } = await storeWithFullReadOut();
    let read!: Promise<unknown>;
    act(() => {
      read = store.readHostedGame("g1");
    });
    await act(async () => {
      h.byIdReads[0]!.resolve({ data: row("g1", 10), error: null });
      await read;
    });
    act(() => store.retryHostedGames());
    await waitFor(() => expect(h.listReads).toHaveLength(2));
    await act(async () => h.listReads[1]!.resolve({ data: [row("g2", 1)], error: null }));
    expect(hook.result.current).toMatchObject({ status: "ready", g1: undefined });
    expect(store.getHostedGame("g1")).toBeUndefined();
  });

  it("answers null and leaves the count unknown when the database shows no such game", async () => {
    savedCopy(9);
    const { store, hook } = await storeWithFullReadOut();
    let read!: Promise<unknown>;
    act(() => {
      read = store.readHostedGame("g1");
    });
    await act(async () => {
      h.byIdReads[0]!.resolve({ data: null, error: null });
      await expect(read).resolves.toBeNull();
    });
    expect(hook.result.current.g1).toBeUndefined();
  });

  it("fails on a failed read, and leaves the count unknown", async () => {
    savedCopy(9);
    const { store, hook } = await storeWithFullReadOut();
    let read!: Promise<unknown>;
    act(() => {
      read = store.readHostedGame("g1");
    });
    await act(async () => {
      h.byIdReads[0]!.resolve({ data: null, error: { message: "offline" } });
      await expect(read).rejects.toMatchObject({ message: "offline" });
    });
    expect(hook.result.current.g1).toBeUndefined();
  });

  it("gives a host without a username none, never a made-up one", async () => {
    const { store } = await storeWithFullReadOut();
    let read!: Promise<unknown>;
    act(() => {
      read = store.readHostedGame("g1");
    });
    await act(async () => {
      h.byIdReads[0]!.resolve({
        data: { ...row("g1", 4), host_snapshot: { name: "Sam Host" } },
        error: null,
      });
      await read;
    });
    expect(store.getHostedGame("g1")?.host).toMatchObject({ name: "Sam Host", username: "" });
  });
});
