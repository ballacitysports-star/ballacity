// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";

/**
 * The pay page stops waiting for the store's first full read at its deadline (ROSTER_COUNT_DEADLINE_MS) and its Retry
 * reads the store again (retryHostedGames), while the first read may still be out. So two reads can be out at once:
 * the first answer to come is used (a late answer still moves the page on), an older answer never replaces a newer
 * one, and a failure of the older read says nothing about the newer one.
 */

type Row = Record<string, unknown>;
type Answer = { data: unknown; error: unknown };
type Deferred = { resolve: (a: Answer) => void };

const h = vi.hoisted(() => ({ listReads: [] as Deferred[] }));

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

const ok = (rows: Row[]): Answer => ({ data: rows, error: null });
const failed: Answer = { data: null, error: { message: "offline" } };

/** The store with its first full read out, unanswered, and a Retry that sent a second one. */
async function retriedWhileOut() {
  vi.resetModules();
  const store = await import("./hosted-games-store");
  const hook = renderHook(() => ({
    games: store.useHostedGames(),
    status: store.useHostedGamesStatus(),
    g1: store.useHostedGameJoined("g1"),
  }));
  await waitFor(() => expect(h.listReads).toHaveLength(1));
  expect(hook.result.current).toMatchObject({ status: "loading", g1: undefined });
  act(() => store.retryHostedGames());
  await waitFor(() => expect(h.listReads).toHaveLength(2));
  expect(hook.result.current).toMatchObject({ status: "loading", g1: undefined });
  return { store, hook };
}

beforeEach(() => {
  h.listReads = [];
  localStorage.clear();
});

describe("hosted games store: Retry while the first read is still out", () => {
  it("sends another read, and uses the newer answer", async () => {
    const { hook } = await retriedWhileOut();
    await act(async () => h.listReads[1]!.resolve(ok([row("g1", 3)])));
    expect(hook.result.current).toMatchObject({ status: "ready", g1: 3 });
  });

  it("uses the first read's answer when it comes first (a late answer moves the page on)", async () => {
    const { hook } = await retriedWhileOut();
    await act(async () => h.listReads[0]!.resolve(ok([row("g1", 2)])));
    expect(hook.result.current).toMatchObject({ status: "ready", g1: 2 });
    // The newer read's answer, when it comes, replaces it.
    await act(async () => h.listReads[1]!.resolve(ok([row("g1", 3)])));
    expect(hook.result.current.g1).toBe(3);
  });

  it("never lets the older read's answer replace the newer one's", async () => {
    const { store, hook } = await retriedWhileOut();
    await act(async () => h.listReads[1]!.resolve(ok([row("g1", 3)])));
    await act(async () => h.listReads[0]!.resolve(ok([row("g1", 2), row("g9", 0)])));
    expect(hook.result.current.g1).toBe(3);
    expect(store.getHostedGame("g9")).toBeUndefined();
    expect(hook.result.current.games.map((g) => g.id)).toEqual(["g1"]);
  });

  it("does not report the older read's failure while the newer one is out", async () => {
    const { hook } = await retriedWhileOut();
    await act(async () => h.listReads[0]!.resolve(failed));
    expect(hook.result.current).toMatchObject({ status: "loading", g1: undefined });
    await act(async () => h.listReads[1]!.resolve(ok([row("g1", 3)])));
    expect(hook.result.current).toMatchObject({ status: "ready", g1: 3 });
  });

  it("does not report the newer read's failure once the older read loaded the store", async () => {
    const { hook } = await retriedWhileOut();
    await act(async () => h.listReads[0]!.resolve(ok([row("g1", 2)])));
    expect(hook.result.current).toMatchObject({ status: "ready", g1: 2 });
    await act(async () => h.listReads[1]!.resolve(failed));
    expect(hook.result.current).toMatchObject({ status: "ready", g1: 2 });
  });

  it("reports the newer read's failure, and still takes the older read's late answer", async () => {
    const { hook } = await retriedWhileOut();
    await act(async () => h.listReads[1]!.resolve(failed));
    expect(hook.result.current).toMatchObject({ status: "error", g1: undefined });
    await act(async () => h.listReads[0]!.resolve(ok([row("g1", 2)])));
    expect(hook.result.current).toMatchObject({ status: "ready", g1: 2 });
  });
});
