// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * addHostedGame when the insert's answer is lost, or says the id is already in the table (an earlier try landed): the
 * row is read back by its id before anything is called a success or a failure, and the list holds one card when the
 * game is there and none when it isn't known to be.
 */

type Row = Record<string, unknown>;
type Answer = { data?: unknown; error: unknown; status?: number };

const h = vi.hoisted(() => ({
  inserts: [] as Record<string, unknown>[],
  reads: [] as string[],
  onInsert: (async () => ({ error: null, status: 201 })) as (row: Row) => Promise<Answer>,
  onRead: (async () => ({ data: null, error: null })) as (id: string) => Promise<Answer>,
  onChange: null as null | ((payload: unknown) => void),
}));

vi.mock("@/integrations/supabase/client", () => {
  const channel = {
    on: (_type: string, _filter: unknown, cb: (payload: unknown) => void) => {
      h.onChange = cb;
      return channel;
    },
    subscribe: () => channel,
  };
  let readId = "";
  const query = {
    select: () => query,
    is: () => query,
    eq: (_column: string, id: string) => {
      readId = id;
      return query;
    },
    order: () => new Promise(() => {}),
    maybeSingle: () => {
      h.reads.push(readId);
      return h.onRead(readId);
    },
    insert: (row: Row) => {
      h.inserts.push(row);
      return h.onInsert(row);
    },
  };
  return {
    supabase: {
      from: () => query,
      channel: () => channel,
      removeChannel: () => undefined,
      auth: {
        onAuthStateChange: () => ({ data: { subscription: { unsubscribe() {} } } }),
        getSession: async () => ({ data: { session: null }, error: null }),
      },
    },
  };
});

const LOST = { error: { message: "TypeError: Failed to fetch", code: "" }, status: 0 };
const TAKEN = {
  error: {
    code: "23505",
    message: 'duplicate key value violates unique constraint "hosted_games_pkey"',
  },
  status: 409,
};
const GAME = {
  id: "host-abc-1234",
  sport: "Basketball" as const,
  title: "Pickup",
  date: "2030-01-02T18:00:00.000Z",
  location: "Court",
  skill: "All Levels" as const,
  maxPlayers: 10,
  price: 5,
  indoor: false,
  isPrivate: false,
  description: "",
  hostUserId: "host-1",
};
/** The row as an insert left it. */
const stored = (over: Row = {}): Row => ({ hidden_at: null, ...h.inserts[0]!, ...over });

let store: typeof import("./hosted-games-store");
const cards = () =>
  (JSON.parse(localStorage.getItem("openrun.hostedGames.v1") ?? "[]") as { id: string }[]).map(
    (g) => g.id,
  );

beforeEach(async () => {
  localStorage.clear();
  h.inserts.length = 0;
  h.reads.length = 0;
  h.onChange = null;
  h.onInsert = async () => ({ error: null, status: 201 });
  h.onRead = async () => ({ data: null, error: null });
  vi.resetModules();
  store = await import("./hosted-games-store");
});
afterEach(() => {
  vi.useRealTimers();
});

describe("addHostedGame: one game per id", () => {
  it("sends the id it is given, or a new one, and reads nothing back after an answer", async () => {
    const game = await store.addHostedGame(GAME);
    expect(game.id).toBe(GAME.id);
    expect(game.alreadyPublished).toBeUndefined();
    const other = await store.addHostedGame({ ...GAME, id: undefined });
    expect(other.id).toMatch(/^host-[a-z0-9]+-[a-z0-9]+$/);
    expect(other.id).not.toBe(GAME.id);
    expect(h.reads).toEqual([]);
    expect(cards()).toEqual([other.id, GAME.id]);
  });

  it("a lost answer with the row there is a success, with one card", async () => {
    h.onInsert = async () => LOST;
    h.onRead = async () => ({ data: stored(), error: null });
    await expect(store.addHostedGame(GAME)).resolves.toMatchObject({
      id: GAME.id,
      alreadyPublished: true,
    });
    expect(h.inserts).toHaveLength(1);
    expect(h.reads).toEqual([GAME.id]);
    expect(cards()).toEqual([GAME.id]);
  });

  it.each([
    ["the read fails", async () => ({ data: null, error: { message: "Failed to fetch" } })],
    // The insert may still be on its way in, so this isn't "not published" either.
    ["the row isn't there yet", async () => ({ data: null, error: null })],
  ])("a lost answer and %s: the outcome is unknown, and no card stays", async (_, onRead) => {
    h.onInsert = async () => LOST;
    h.onRead = onRead;
    await expect(store.addHostedGame(GAME)).rejects.toMatchObject({ name: "GameUnconfirmedError" });
    expect(cards()).toEqual([]);
  });

  it("a gateway's error page is a lost answer too", async () => {
    h.onInsert = async () => ({ error: { message: "<html>504</html>" }, status: 504 });
    h.onRead = async () => ({ data: stored(), error: null });
    await expect(store.addHostedGame(GAME)).resolves.toMatchObject({ id: GAME.id });
  });

  it("a read-back that doesn't answer is given up in time; its late answer still brings the card", async () => {
    vi.useFakeTimers();
    let answer: (a: Answer) => void = () => {};
    h.onInsert = async () => LOST;
    h.onRead = () => new Promise<Answer>((resolve) => (answer = resolve));
    const sent = expect(store.addHostedGame(GAME)).rejects.toMatchObject({
      name: "GameUnconfirmedError",
    });
    await vi.advanceTimersByTimeAsync(store.NEW_GAME_LOOKUP_DEADLINE_MS);
    await sent;
    expect(cards()).toEqual([]);
    answer({ data: stored(), error: null });
    await vi.advanceTimersByTimeAsync(0);
    expect(cards()).toEqual([GAME.id]);
  });

  it("the id is taken by this host's own row: a success with the stored details, and one card", async () => {
    h.onInsert = async () => TAKEN;
    h.onRead = async () => ({ data: stored({ title: "First try" }), error: null });
    await expect(store.addHostedGame(GAME)).resolves.toMatchObject({
      title: "First try",
      alreadyPublished: true,
    });
    expect(cards()).toEqual([GAME.id]);
  });

  it("the id is taken and the row can't be read: unknown, never a plain failure", async () => {
    h.onInsert = async () => TAKEN;
    h.onRead = async () => ({ data: null, error: { message: "Failed to fetch" } });
    await expect(store.addHostedGame(GAME)).rejects.toMatchObject({ name: "GameUnconfirmedError" });
    expect(cards()).toEqual([]);
  });

  it.each([
    ["shows someone else's game", { host_id: "host-2" }],
    ["shows nothing (a private game)", null],
  ])("the id is taken and the read %s: throws the refusal", async (_, over) => {
    h.onInsert = async () => TAKEN;
    h.onRead = async () => ({ data: over && stored(over), error: null });
    await expect(store.addHostedGame(GAME)).rejects.toBe(TAKEN.error);
  });

  it("a refusal throws as before, reads nothing back and leaves no card", async () => {
    const refusal = { code: "22023", hint: "HOST_GAME_LIMIT", message: "Too many" };
    h.onInsert = async () => ({ error: refusal, status: 400 });
    await expect(store.addHostedGame(GAME)).rejects.toBe(refusal);
    expect(h.reads).toEqual([]);
    expect(cards()).toEqual([]);
  });

  it("the row that realtime brought meanwhile stays, and proves the game is published", async () => {
    const { renderHook, act } = await import("@testing-library/react");
    const list = renderHook(() => store.useHostedGames());
    h.onInsert = async (row) => {
      h.onChange!({ eventType: "INSERT", new: { hidden_at: null, ...row }, old: null });
      return LOST;
    };
    h.onRead = async () => ({ data: null, error: { message: "Failed to fetch" } });
    await act(async () => {
      await expect(store.addHostedGame(GAME)).resolves.toMatchObject({ id: GAME.id });
    });
    expect(list.result.current.map((g) => g.id)).toEqual([GAME.id]);

    // Another try, refused: the card is the database's row, not that try's own copy.
    h.onInsert = async () => ({ error: { code: "42501", message: "refused" }, status: 403 });
    await act(async () => {
      await expect(store.addHostedGame(GAME)).rejects.toMatchObject({ code: "42501" });
    });
    expect(list.result.current.map((g) => g.id)).toEqual([GAME.id]);
    list.unmount();
  });
});
