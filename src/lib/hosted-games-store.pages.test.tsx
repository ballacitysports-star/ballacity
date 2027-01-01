// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";

/**
 * The server answers at most 1,000 rows per request and does not say that there are more, so the store reads every game
 * page by page in id order. It is still one read: applied once, when complete, in the order the list always had (date,
 * then id), under the identity it was sent as, with the realtime changes that arrived meanwhile kept. Each page has the
 * read's whole deadline to itself.
 */

type Row = Record<string, unknown> & { id: string; date: string; hidden_at: string | null };
type Answer = { data: Row[] | null; error: unknown };

const h = vi.hoisted(() => ({
  /** The table. A request is answered from it as it stands when the test releases the request (or at once). */
  table: [] as Row[],
  hold: false,
  held: [] as Array<(failure?: string) => void>,
  requests: [] as { after: string | null; limit: number | null }[],
  onChange: null as null | ((payload: unknown) => void),
  onAuth: null as null | ((event: string, session: unknown) => void),
  session: null as unknown,
}));

vi.mock("@/hooks/use-media-url", () => ({ clearMediaUrlCache: () => undefined }));

vi.mock("@/integrations/supabase/client", () => {
  const SERVER_ROW_LIMIT = 1000;
  /** One request, answered as PostgREST would: its filters, its order, and never more than its own row limit. */
  const request = () => {
    const asked = { after: null as string | null, limit: null as number | null };
    let orderedBy = "";
    let visibleOnly = false;
    const rows = () =>
      h.table
        .filter(
          (r) => (!visibleOnly || r.hidden_at === null) && (!asked.after || r.id > asked.after),
        )
        .sort((a, b) => (String(a[orderedBy]) < String(b[orderedBy]) ? -1 : 1))
        .slice(0, Math.min(asked.limit ?? SERVER_ROW_LIMIT, SERVER_ROW_LIMIT));
    const q = {
      select: () => q,
      is: (column: string, value: unknown) => {
        if (column === "hidden_at" && value === null) visibleOnly = true;
        return q;
      },
      gt: (_column: string, value: string) => {
        asked.after = value;
        return q;
      },
      order: (column: string) => {
        orderedBy = column;
        return q;
      },
      limit: (n: number) => {
        asked.limit = n;
        return q;
      },
      then: (answered: (a: Answer) => unknown, failed: (e: unknown) => unknown) => {
        h.requests.push({ ...asked });
        const answer = new Promise<Answer>((resolve) => {
          const send = (failure?: string) =>
            resolve(
              failure ? { data: null, error: { message: failure } } : { data: rows(), error: null },
            );
          if (h.hold) h.held.push(send);
          else send();
        });
        return answer.then(answered, failed);
      },
    };
    return q;
  };
  const channel = {
    on: (_type: string, _filter: unknown, cb: (payload: unknown) => void) => {
      h.onChange = cb;
      return channel;
    },
    subscribe: () => channel,
  };
  return {
    supabase: {
      from: request,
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
        getSession: async () => ({ data: { session: h.session }, error: null }),
      },
    },
  };
});

const gameId = (n: number) => `game-${String(n).padStart(5, "0")}`;

function row(id: string, date: string, over: Partial<Row> = {}): Row {
  return {
    id,
    date,
    host_id: "host-1",
    sport: "Basketball",
    title: `Game ${id}`,
    duration: "90 min",
    location: "Court",
    neighborhood: "Here",
    distance_mi: null,
    lat: null,
    lng: null,
    max_players: 10,
    joined: 1,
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

/** `count` games whose ids do not follow their dates, several at each time. */
function games(count: number): Row[] {
  return Array.from({ length: count }, (_, n) => {
    const day = ((n * 7919) % 28) + 1;
    return row(gameId(n), `2030-01-${String(day).padStart(2, "0")}T18:00:00+00:00`);
  });
}

const inListOrder = (rows: Row[]) =>
  [...rows]
    .sort((a, b) => (a.date !== b.date ? (a.date < b.date ? -1 : 1) : a.id < b.id ? -1 : 1))
    .map((r) => r.id);

const settle = () => act(async () => vi.advanceTimersByTimeAsync(0));
const advance = (ms: number) => act(async () => vi.advanceTimersByTimeAsync(ms));

/** Answers the oldest request still out. */
async function answerNext(failure?: string) {
  await act(async () => {
    h.held.shift()!(failure);
    await vi.advanceTimersByTimeAsync(0);
  });
}

async function open() {
  vi.resetModules();
  const store = await import("./hosted-games-store");
  const hook = renderHook(() => ({
    games: store.useHostedGames(),
    status: store.useHostedGamesStatus(),
    pagesSent: store.useHostedGamesPagesSent(),
  }));
  await settle();
  return { store, hook, ids: () => hook.result.current.games.map((g) => g.id) };
}

beforeEach(() => {
  vi.useFakeTimers();
  Object.assign(h, { table: [], hold: false, held: [], requests: [], session: null });
  localStorage.clear();
});
afterEach(() => {
  window.dispatchEvent(new Event("pagehide"));
  vi.useRealTimers();
});

describe("hosted games store: every game, however many there are", () => {
  it.each([
    [0, 1],
    [1, 1],
    [999, 1],
    [1000, 2],
    [1001, 2],
    [2500, 3],
  ])("reads %i games complete and in order, in %i request(s)", async (count, requests) => {
    h.table = games(count);
    const { hook, ids } = await open();
    expect(hook.result.current.status).toBe("ready");
    expect(ids()).toEqual(inListOrder(h.table));
    expect(h.requests).toHaveLength(requests);
  });

  it("leaves hidden games out of every page", async () => {
    h.table = games(1500).map((r, n) => (n % 3 ? r : { ...r, hidden_at: "2029-01-01" }));
    const { ids } = await open();
    expect(ids()).toEqual(inListOrder(h.table.filter((r) => r.hidden_at === null)));
  });

  it("shows nothing of the read before its last page is in", async () => {
    h.table = games(1500);
    h.hold = true;
    const { hook, ids } = await open();
    await answerNext();
    expect(h.requests).toEqual([
      { after: null, limit: 1000 },
      { after: gameId(999), limit: 1000 },
    ]);
    expect(hook.result.current.status).toBe("loading");
    expect(ids()).toEqual([]);
    await answerNext();
    expect(hook.result.current.status).toBe("ready");
    expect(ids()).toHaveLength(1500);
  });
});

describe("hosted games store: what happens between two pages", () => {
  const at = "2030-01-15T18:00:00+00:00";
  const without = (id: string) => h.table.filter((r) => r.id !== id);

  it("keeps a game added, changed, hidden or deleted after the page that holds it was read", async () => {
    h.table = games(1500);
    h.hold = true;
    const { hook, ids } = await open();
    await answerNext();
    // All four are on the first page, or belong there: the rest of the read says nothing about them.
    const added = row("game-00000-new", at);
    const changed = { ...h.table[1]!, title: "Moved inside" };
    const hidden = { ...h.table[2]!, hidden_at: "2029-12-31T00:00:00+00:00" };
    const deleted = h.table[3]!;
    act(() => {
      h.onChange!({ eventType: "INSERT", new: added, old: null });
      h.onChange!({ eventType: "UPDATE", new: changed, old: { id: changed.id } });
      h.onChange!({ eventType: "UPDATE", new: hidden, old: { id: hidden.id } });
      h.onChange!({ eventType: "DELETE", new: null, old: { id: deleted.id } });
    });
    await answerNext();
    expect(hook.result.current.status).toBe("ready");
    expect(ids()).toHaveLength(1500 + 1 - 2);
    expect(ids().filter((id) => id === added.id)).toEqual([added.id]);
    expect(hook.result.current.games.find((g) => g.id === changed.id)?.title).toBe("Moved inside");
    expect(ids()).not.toContain(hidden.id);
    expect(ids()).not.toContain(deleted.id);
  });

  it("keeps the same four right on the page still to be read", async () => {
    h.table = games(1500);
    h.hold = true;
    const { hook, ids } = await open();
    await answerNext();
    const added = row("game-01200-new", at);
    const changed = { ...h.table[1201]!, title: "Moved inside" };
    const hidden = { ...h.table[1202]!, hidden_at: "2029-12-31T00:00:00+00:00" };
    const deleted = h.table[1203]!;
    // The second page is answered from after the changes, and their events arrive before it.
    h.table = [...without(deleted.id), added].map((r) =>
      r.id === changed.id ? changed : r.id === hidden.id ? hidden : r,
    );
    act(() => {
      h.onChange!({ eventType: "INSERT", new: added, old: null });
      h.onChange!({ eventType: "UPDATE", new: changed, old: { id: changed.id } });
      h.onChange!({ eventType: "UPDATE", new: hidden, old: { id: hidden.id } });
      h.onChange!({ eventType: "DELETE", new: null, old: { id: deleted.id } });
    });
    await answerNext();
    expect(ids()).toEqual(inListOrder(h.table.filter((r) => r.hidden_at === null)));
    expect(hook.result.current.games.find((g) => g.id === changed.id)?.title).toBe("Moved inside");
  });

  it("skips and repeats no game when the last one of a page is deleted", async () => {
    h.table = games(1500);
    h.hold = true;
    const { ids } = await open();
    await answerNext();
    const deleted = h.table[999]!;
    h.table = without(deleted.id);
    act(() => h.onChange!({ eventType: "DELETE", new: null, old: { id: deleted.id } }));
    await answerNext();
    expect(ids()).toEqual(inListOrder(h.table));
  });

  it("applies nothing, and asks for nothing more, once someone else has signed in", async () => {
    h.table = games(2500);
    h.hold = true;
    const { hook, ids } = await open();
    act(() => h.onAuth!("INITIAL_SESSION", null));
    await answerNext();
    expect(h.requests).toHaveLength(2);
    act(() => h.onAuth!("SIGNED_IN", { user: { id: "user-b" } }));
    await settle();
    // The second page of the read sent before the sign-in: neither page applies, and its third is never asked for.
    await answerNext();
    expect(ids()).toEqual([]);
    expect(h.requests.filter((r) => r.after === gameId(1999))).toEqual([]);
    h.table = [row("only-theirs", at)];
    while (h.held.length) await answerNext();
    expect(hook.result.current.status).toBe("ready");
    expect(ids()).toEqual(["only-theirs"]);
  });

  it("stops an older read once a newer one has been applied", async () => {
    h.table = games(1500);
    h.hold = true;
    const { store, hook, ids } = await open();
    act(() => store.retryHostedGames());
    await settle();
    const [older, newer] = h.held.splice(0);
    h.table = [row("g-now", at)];
    await act(async () => newer!());
    await settle();
    expect(ids()).toEqual(["g-now"]);
    h.table = games(1500);
    await act(async () => older!());
    await settle();
    expect(h.requests).toHaveLength(2);
    expect(ids()).toEqual(["g-now"]);
    expect(hook.result.current.status).toBe("ready");
  });

  it("applies nothing when a later page fails, and the retry reads everything", async () => {
    h.table = games(1500);
    h.hold = true;
    const { store, hook, ids } = await open();
    await answerNext();
    await answerNext("timeout");
    expect(hook.result.current.status).toBe("error");
    expect(ids()).toEqual([]);
    h.hold = false;
    await advance(store.HOSTED_GAMES_RETRY_FIRST_MS);
    expect(hook.result.current.status).toBe("ready");
    expect(ids()).toEqual(inListOrder(h.table));
    // Two for the read that failed, two for the retry: it starts from the first page again.
    expect(h.requests.map((r) => r.after)).toEqual([null, gameId(999), null, gameId(999)]);
  });
});

describe("hosted games store: the deadline is each page's own", () => {
  it("does not count the time the first page took against the second", async () => {
    h.table = games(1500);
    h.hold = true;
    const { store, hook } = await open();
    await advance(store.HOSTED_GAMES_READ_DEADLINE_MS - 1);
    await answerNext();
    await advance(store.HOSTED_GAMES_READ_DEADLINE_MS - 1);
    expect(hook.result.current.status).toBe("loading");
    await answerNext();
    expect(hook.result.current.status).toBe("ready");
  });

  it("reports a second page that does not answer in time, and still uses it when it comes", async () => {
    h.table = games(1500);
    h.hold = true;
    const { store, hook, ids } = await open();
    await answerNext();
    await advance(store.HOSTED_GAMES_READ_DEADLINE_MS);
    expect(hook.result.current.status).toBe("error");
    await answerNext();
    expect(hook.result.current.status).toBe("ready");
    expect(ids()).toHaveLength(1500);
  });

  it("leaves the newer read's deadline alone when an older read goes on to its next page", async () => {
    h.table = games(1500);
    h.hold = true;
    const { store, hook } = await open();
    act(() => store.retryHostedGames());
    await advance(store.HOSTED_GAMES_READ_DEADLINE_MS - 1);
    // The older read's first page: its second goes out, and the newer read is still unanswered.
    await answerNext();
    expect(hook.result.current.status).toBe("loading");
    // Nor is that page counted for a screen with a wait of its own: the wait is the newer read's.
    expect(hook.result.current.pagesSent).toBe(0);
    await advance(1);
    expect(hook.result.current.status).toBe("error");
  });

  it("tells a screen with a wait of its own as each further page is sent, so that wait can start over too", async () => {
    h.table = games(2500);
    h.hold = true;
    const { hook } = await open();
    // The first page is where the wait begins: nothing to start over.
    expect(hook.result.current.pagesSent).toBe(0);
    await answerNext();
    expect(hook.result.current.pagesSent).toBe(1);
    await answerNext();
    expect(hook.result.current.pagesSent).toBe(2);
    // The last page ends the read. Nothing more is sent.
    await answerNext();
    expect(hook.result.current.status).toBe("ready");
    expect(hook.result.current.pagesSent).toBe(2);
  });
});
