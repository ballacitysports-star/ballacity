// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, renderHook } from "@testing-library/react";

// A stand-in for the realtime client, as in game-flow-status-realtime.test.tsx: it keeps the status handler passed to
// subscribe, so a test can play SUBSCRIBED, and each postgres_changes listener with its filter, by table, so a test can
// play a row change.
const realtime = vi.hoisted(() => {
  type Listener = { filter: Record<string, unknown>; handler: (payload: unknown) => void };
  type Chan = {
    topic: string;
    on: unknown;
    subscribe: unknown;
    status?: (status: string, err?: Error) => void;
    changes: Map<string, Listener[]>;
  };
  const channels = new Map<string, Chan>();
  const channel = (topic: string): Chan => {
    const c: Chan = { topic, on: null, subscribe: null, changes: new Map() };
    c.on = (type: string, filter: Record<string, unknown>, handler: (payload: unknown) => void) => {
      if (type === "postgres_changes") {
        const table = String(filter.table);
        c.changes.set(table, [...(c.changes.get(table) ?? []), { filter, handler }]);
      }
      return c;
    };
    c.subscribe = (cb?: (status: string, err?: Error) => void) => {
      c.status = cb;
      return c;
    };
    channels.set(topic, c);
    return c;
  };
  return { channels, channel };
});

type Source = "settings" | "request" | "submissions" | "participants";
type Rows = Record<Source, unknown>;

// The four reads the hook sends for one status. Each source counts its reads from 1; with one hook mounted, read n of
// every source belongs to the hook's read n. `rows(n)` is what read n finds, `failing(source, n)` makes that part of
// read n fail, and `hold(source, n)` keeps it from answering until the promise it returns settles.
const reads = vi.hoisted(() => ({
  sent: { settings: 0, request: 0, submissions: 0, participants: 0 } as Record<string, number>,
  games: [] as string[],
  rows: (_n: number): Record<string, unknown> => ({}),
  failing: (_source: string, _n: number): boolean => false,
  // A failed participants read answers with `error` set, as supabase-js does; true makes it throw instead.
  participantsThrow: false,
  hold: (_source: string, _n: number): Promise<void> | null => null,
}));

// The stored session as supabase.auth.getSession answers it, and the auth listeners the hook registered, so a test can
// make the session unreadable and play auth events.
const auth = vi.hoisted(() => {
  const signedIn = (id = "user-1") => ({ data: { session: { user: { id } } }, error: null });
  type Listener = (event: string, session: unknown) => void;
  return {
    signedIn,
    // An expired access token whose refresh failed: auth-js answers no session and the error.
    unreadable: () => ({ data: { session: null }, error: new Error("refresh failed") }),
    session: (): unknown => signedIn(),
    // How many times the session has been read.
    reads: 0,
    listeners: new Set<Listener>(),
  };
});

async function answer(source: Source, n: number): Promise<unknown> {
  const held = reads.hold(source, n);
  if (held) await held;
  if (reads.failing(source, n)) {
    if (source === "participants" && !reads.participantsThrow) {
      return { data: null, error: { message: "canceling statement due to statement timeout" } };
    }
    throw new Error(`${source} read failed`);
  }
  return reads.rows(n)[source];
}

vi.mock("@/integrations/supabase/client", () => {
  const chain: Record<string, unknown> = {};
  for (const m of ["select", "eq", "in", "order", "limit"]) chain[m] = () => chain;
  chain.maybeSingle = () => answer("participants", ++reads.sent.participants);
  return {
    supabase: {
      auth: {
        getSession: async () => {
          auth.reads += 1;
          return auth.session();
        },
        onAuthStateChange: (cb: (event: string, session: unknown) => void) => {
          auth.listeners.add(cb);
          return { data: { subscription: { unsubscribe: () => auth.listeners.delete(cb) } } };
        },
      },
      from: () => chain,
      channel: realtime.channel,
      removeChannel: (c: { topic: string }) => {
        realtime.channels.delete(c.topic);
      },
    },
  };
});

vi.mock("@/lib/payments", () => ({
  getGamePaymentSettings: (gameId: string) => {
    reads.games.push(gameId);
    return answer("settings", ++reads.sent.settings);
  },
  getMyJoinRequest: () => answer("request", ++reads.sent.request),
  listMySubmissionsForGame: () => answer("submissions", ++reads.sent.submissions),
}));

import { FLOW_META, refreshMyFlowStatus, useMyFlowStatus } from "@/lib/game-flow-status";
import type { PlayerFlowStatus } from "@/lib/game-flow-status";

const GAME = "host-mvli8ois-0sa6";
const OTHER_GAME = "host-mvli8oit-1tb7";
// The retry delays the hook promises: 2 s, then 5 s, then 10 s, then none.
const RETRY_DELAYS = [2_000, 5_000, 10_000];
// The longest the hook waits before the read it sends after a failure when the tab is shown again, or when auth reports
// the session working.
const SESSION_READ_SPREAD = 500;

const paidQueue = { game_id: GAME, entry_fee: 10, requires_approval: true };
const paidOpen = { game_id: GAME, entry_fee: 10, requires_approval: false };
const freeOpen = { game_id: GAME, entry_fee: 0, requires_approval: false };
const approved = { id: "jr-1", game_id: GAME, status: "approved" };
const pending = { id: "jr-1", game_id: GAME, status: "pending" };
// A guarded minor's request to their parent on an open game, not yet answered.
const waitingOnParent = { ...pending, guardian_approved_at: null };
const verified = [{ id: "sub-1", game_id: GAME, status: "verified" }];
const onRoster = { data: { id: "part-1" }, error: null };
const offRoster = { data: null, error: null };

// One case per read: rows whose status that read decides, so taking its failure as "no row" shows a wrong status.
const cases: { source: Source; rows: Rows; status: PlayerFlowStatus }[] = [
  {
    // An approved player who has not paid yet. Read as "no settings", the game looks free: "You're In!".
    source: "settings",
    rows: { settings: paidQueue, request: approved, submissions: [], participants: offRoster },
    status: "payment_pending",
  },
  {
    // A player waiting on their parent on a paid open game. Read as "no request", the parent looks to have agreed:
    // "pay now".
    source: "request",
    rows: {
      settings: paidOpen,
      request: waitingOnParent,
      submissions: [],
      participants: offRoster,
    },
    status: "requested",
  },
  {
    // A player whose payment the host verified. Read as "no payment", it looks owed: the player may pay twice.
    source: "submissions",
    rows: { settings: paidQueue, request: approved, submissions: verified, participants: onRoster },
    status: "payment_verified",
  },
  {
    // A player on the roster of a free open game. Read as "not on the roster", they look out of it.
    source: "participants",
    rows: { settings: freeOpen, request: null, submissions: [], participants: onRoster },
    status: "confirmed",
  },
];

const noRows: Rows = { settings: null, request: null, submissions: [], participants: offRoster };

// The same rows with a fresh settings object, so `toBe` tells the settings shown before from equal ones read later.
const copied = (rows: Rows): Rows => ({
  ...rows,
  settings: rows.settings && { ...(rows.settings as object) },
});

// Let the hook's reads and React's updates run, moving the fake clock by `ms`.
async function wait(ms = 0) {
  for (let i = 0; i < 3; i++) {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(i === 0 ? ms : 0);
    });
  }
}

async function mount(gameId: string = GAME) {
  const hook = renderHook(({ id }: { id: string }) => useMyFlowStatus(id), {
    initialProps: { id: gameId },
  });
  await wait();
  return hook;
}

function onlyChannel() {
  expect(realtime.channels.size).toBe(1);
  return [...realtime.channels.values()][0]!;
}

async function subscribed() {
  act(() => onlyChannel().status!("SUBSCRIBED"));
  await wait();
}

async function refresh() {
  act(() => refreshMyFlowStatus(GAME));
  await wait();
}

// Plays a row change to the only channel's postgres_changes listeners for `table`, as realtime-js hands it over.
async function rowChange(
  table: string,
  eventType: "INSERT" | "UPDATE" | "DELETE",
  row: Record<string, unknown>,
) {
  const listeners = onlyChannel().changes.get(table) ?? [];
  const payload = {
    schema: "public",
    table,
    commit_timestamp: "2026-12-18T12:00:00Z",
    eventType,
    // supabase-js hands a DELETE an empty `new`, and an INSERT an empty `old`.
    new: eventType === "DELETE" ? {} : row,
    old: eventType === "DELETE" ? row : {},
    errors: null,
  };
  act(() => {
    for (const l of listeners) l.handler(payload);
  });
  await wait();
}

const sent = () => reads.sent.settings;

function emit(event: string, userId: string | null) {
  for (const cb of [...auth.listeners]) cb(event, userId ? { user: { id: userId } } : null);
}

// Plays an auth event, then waits as long as a read it sends can wait.
async function authEvent(event: string, userId: string | null) {
  act(() => emit(event, userId));
  await wait(SESSION_READ_SPREAD);
}

// The page's visibility as document.visibilityState reports it, and the event the browser fires when it changes.
let visibility: DocumentVisibilityState = "visible";
Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility });
function setShown(shown: boolean) {
  visibility = shown ? "visible" : "hidden";
  act(() => {
    document.dispatchEvent(new Event("visibilitychange"));
  });
}

function holdUntilReleased(): [Promise<void>, () => void] {
  let release: () => void = () => {};
  const held = new Promise<void>((r) => {
    release = r;
  });
  return [held, release];
}

// The hook spreads each retry delay at random; the midpoint is the delay as listed. The failure warning is checked
// where it matters and kept out of the output elsewhere.
let random: ReturnType<typeof vi.spyOn>;
let warn: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  vi.useFakeTimers();
  random = vi.spyOn(Math, "random").mockReturnValue(0.5);
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const k of Object.keys(reads.sent)) reads.sent[k] = 0;
  reads.games.length = 0;
  reads.rows = () => ({});
  reads.failing = () => false;
  reads.participantsThrow = false;
  reads.hold = () => null;
  realtime.channels.clear();
  auth.session = () => auth.signedIn();
  auth.reads = 0;
  auth.listeners.clear();
  visibility = "visible";
});

describe("useMyFlowStatus when a read fails before any answer", () => {
  it.each(cases)(
    "$source failing: shows nothing, keeps loading, flags it, and the retry shows $status",
    async ({ source, rows, status }) => {
      reads.rows = () => rows;
      reads.failing = (s, n) => s === source && n === 1;
      const { result } = await mount();

      expect(sent()).toBe(1);
      expect(result.current.status).toBe("none");
      expect(result.current.meta).toBe(FLOW_META.none);
      expect(result.current.settings).toBeNull();
      expect(result.current.loading).toBe(true);
      expect(result.current.readFailed).toBe(true);

      await wait(RETRY_DELAYS[0]);
      expect(sent()).toBe(2);
      expect(result.current.status).toBe(status);
      expect(result.current.settings).toStrictEqual(rows.settings);
      expect(result.current.loading).toBe(false);
      expect(result.current.readFailed).toBe(false);
    },
  );

  it("a participants read that throws is a failure too", async () => {
    const { rows } = cases[3]!;
    reads.rows = () => rows;
    reads.participantsThrow = true;
    reads.failing = (s, n) => s === "participants" && n === 1;
    const { result } = await mount();
    expect(result.current.status).toBe("none");
    expect(result.current.loading).toBe(true);
    expect(result.current.readFailed).toBe(true);
    await wait(RETRY_DELAYS[0]);
    expect(result.current.status).toBe("confirmed");
    expect(result.current.readFailed).toBe(false);
  });

  it("is loading, with nothing shown, while the first read is still out", async () => {
    let release: () => void = () => {};
    const held = new Promise<void>((r) => {
      release = r;
    });
    reads.rows = () => cases[2]!.rows;
    reads.hold = (s, n) => (s === "request" && n === 1 ? held : null);
    const { result } = renderHook(() => useMyFlowStatus(GAME));
    // Before the session has been read, too.
    expect(result.current.status).toBe("none");
    expect(result.current.loading).toBe(true);
    await wait();
    expect(sent()).toBe(1);
    expect(result.current.status).toBe("none");
    expect(result.current.loading).toBe(true);
    expect(result.current.readFailed).toBe(false);
    release();
    await wait();
    expect(result.current.status).toBe("payment_verified");
    expect(result.current.loading).toBe(false);
  });

  it("a new game shows nothing from the previous one while its first read fails", async () => {
    const { rows, status } = cases[2]!;
    reads.rows = () => rows;
    const { rerender, result } = await mount(GAME);
    expect(result.current.status).toBe(status);
    reads.failing = () => true;
    rerender({ id: OTHER_GAME });
    await wait();
    expect(reads.games).toStrictEqual([GAME, OTHER_GAME]);
    expect(result.current.status).toBe("none");
    expect(result.current.settings).toBeNull();
    expect(result.current.loading).toBe(true);
    expect(result.current.readFailed).toBe(true);
  });
});

describe("useMyFlowStatus when a read fails after an answer", () => {
  it.each(cases)(
    "$source failing: keeps $status and the settings",
    async ({ source, rows, status }) => {
      reads.rows = (n) => (n === 1 ? rows : copied(rows));
      const { result } = await mount();
      expect(result.current.status).toBe(status);
      const shownSettings = result.current.settings;
      expect(shownSettings).toStrictEqual(rows.settings);

      reads.failing = (s, n) => s === source && n >= 2;
      await refresh();
      expect(sent()).toBe(2);
      expect(result.current.status).toBe(status);
      expect(result.current.settings).toBe(shownSettings);
      expect(result.current.loading).toBe(false);
      expect(result.current.readFailed).toBe(true);

      // A catch-up read that fails as well changes nothing either.
      await subscribed();
      expect(sent()).toBe(3);
      expect(result.current.status).toBe(status);
      expect(result.current.settings).toBe(shownSettings);
      expect(result.current.readFailed).toBe(true);
    },
  );

  it("a participants read that throws keeps the status too", async () => {
    const { rows } = cases[3]!;
    reads.rows = (n) => (n === 1 ? rows : copied(rows));
    const { result } = await mount();
    expect(result.current.status).toBe("confirmed");
    expect(result.current.settings).toBe(freeOpen);
    reads.participantsThrow = true;
    reads.failing = (s, n) => s === "participants" && n >= 2;
    await refresh();
    expect(result.current.status).toBe("confirmed");
    expect(result.current.settings).toBe(freeOpen);
    expect(result.current.readFailed).toBe(true);
  });

  it("settings that answered in a read whose other parts failed are not shown", async () => {
    const changed = { ...paidQueue, entry_fee: 20 };
    reads.rows = (n) => ({
      settings: n === 1 ? paidQueue : changed,
      request: approved,
      submissions: verified,
      participants: onRoster,
    });
    const { result } = await mount();
    expect(result.current.status).toBe("payment_verified");
    const shown = result.current.settings;
    expect(shown).toBe(paidQueue);
    reads.failing = (s, n) => s === "submissions" && n >= 2;
    await refresh();
    expect(sent()).toBe(2);
    expect(result.current.readFailed).toBe(true);
    expect(result.current.settings).toBe(shown);
  });
});

describe("useMyFlowStatus retries a failed read", () => {
  it("after 2 s, 5 s and 10 s, then stops", async () => {
    reads.rows = () => noRows;
    reads.failing = () => true;
    const { result } = await mount();
    expect(sent()).toBe(1);

    let reads_ = 1;
    for (const delay of RETRY_DELAYS) {
      await wait(delay - 1);
      expect(sent()).toBe(reads_);
      await wait(1);
      reads_ += 1;
      expect(sent()).toBe(reads_);
    }
    expect(sent()).toBe(1 + RETRY_DELAYS.length);
    await wait(10 * 60_000);
    expect(sent()).toBe(1 + RETRY_DELAYS.length);
    expect(result.current.status).toBe("none");
    expect(result.current.loading).toBe(true);
    expect(result.current.readFailed).toBe(true);
  });

  it("after the last retry, SUBSCRIBED and refreshMyFlowStatus still read; an answer starts the count again", async () => {
    const { rows, status } = cases[2]!;
    reads.rows = () => rows;
    let failing = true;
    reads.failing = () => failing;
    const { result } = await mount();
    await wait(RETRY_DELAYS.reduce((a, b) => a + b, 0) + 60_000);
    expect(sent()).toBe(4);

    // A refresh that fails is not retried: the retries for this run of failures are spent.
    await refresh();
    expect(sent()).toBe(5);
    await wait(10 * 60_000);
    expect(sent()).toBe(5);

    failing = false;
    await subscribed();
    expect(sent()).toBe(6);
    expect(result.current.status).toBe(status);
    expect(result.current.readFailed).toBe(false);

    failing = true;
    await refresh();
    expect(sent()).toBe(7);
    expect(result.current.status).toBe(status);
    expect(result.current.readFailed).toBe(true);
    await wait(RETRY_DELAYS[0]);
    expect(sent()).toBe(8);
  });

  it.each([
    { random: 0, notAt: 1_599, by: 1_600 },
    { random: 1 - 1e-9, notAt: 2_398, by: 2_400 },
  ])(
    "spreads the delay by up to a fifth: with Math.random() at $random, the first retry is after $notAt ms, by $by ms",
    async (c) => {
      random.mockReturnValue(c.random);
      reads.rows = () => noRows;
      reads.failing = () => true;
      await mount();
      await wait(c.notAt);
      expect(sent()).toBe(1);
      await wait(c.by - c.notAt);
      expect(sent()).toBe(2);
    },
  );

  it("warns once per run of failures, with the error", async () => {
    const { rows } = cases[2]!;
    reads.rows = () => rows;
    let failing = true;
    reads.failing = () => failing;
    await mount();
    await wait(10 * 60_000);
    await refresh();
    expect(sent()).toBe(5);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]![0]).toContain(GAME);
    expect(warn.mock.calls[0]![1]).toBeInstanceOf(Error);

    failing = false;
    await refresh();
    failing = true;
    await refresh();
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it("keeps at most one retry waiting", async () => {
    reads.rows = () => noRows;
    reads.failing = () => true;
    await mount();
    expect(sent()).toBe(1);
    // A second failure while the first retry waits adds no retry of its own.
    await wait(500);
    await refresh();
    expect(sent()).toBe(2);
    await wait(RETRY_DELAYS[0] - 500 - 1);
    expect(sent()).toBe(2);
    await wait(1);
    expect(sent()).toBe(3);
    // The next retries follow that one's failure, 5 s and then 10 s later; nothing comes in between.
    await wait(RETRY_DELAYS[1] - 1);
    expect(sent()).toBe(3);
    await wait(1);
    expect(sent()).toBe(4);
    await wait(RETRY_DELAYS[2] - 1);
    expect(sent()).toBe(4);
    await wait(1);
    expect(sent()).toBe(5);
    await wait(10 * 60_000);
    expect(sent()).toBe(5);
  });

  it("stops on unmount", async () => {
    reads.rows = () => noRows;
    reads.failing = () => true;
    const { unmount } = await mount();
    expect(sent()).toBe(1);
    unmount();
    await wait(10 * 60_000);
    expect(sent()).toBe(1);
  });

  it("stops for a game the hook no longer shows", async () => {
    reads.rows = () => noRows;
    reads.failing = () => true;
    const { rerender, result } = await mount(GAME);
    expect(reads.games).toStrictEqual([GAME]);
    reads.failing = () => false;
    rerender({ id: OTHER_GAME });
    await wait(10 * 60_000);
    expect(reads.games).toStrictEqual([GAME, OTHER_GAME]);
    expect(result.current.loading).toBe(false);
    expect(result.current.readFailed).toBe(false);
  });

  it("an answer clears readFailed and the waiting retry", async () => {
    const { rows, status } = cases[0]!;
    reads.rows = () => rows;
    reads.failing = (_s, n) => n === 1;
    const { result } = await mount();
    expect(result.current.readFailed).toBe(true);
    await wait(500);
    await refresh();
    expect(sent()).toBe(2);
    expect(result.current.status).toBe(status);
    expect(result.current.readFailed).toBe(false);
    await wait(10 * 60_000);
    expect(sent()).toBe(2);
  });
});

describe("useMyFlowStatus orders answers by when their reads were sent", () => {
  // Read 1 (on mount) is held; later reads come from SUBSCRIBED and refreshMyFlowStatus.
  let release: () => void;
  beforeEach(() => {
    const held = new Promise<void>((r) => {
      release = r;
    });
    reads.hold = (s, n) => (s === "request" && n === 1 ? held : null);
  });

  const asRequested: Rows = {
    settings: paidQueue,
    request: pending,
    submissions: [],
    participants: offRoster,
  };
  const asApproved: Rows = { ...asRequested, request: approved };

  it("an earlier read answering after a later read's answer is not shown", async () => {
    reads.rows = (n) => (n === 1 ? asRequested : asApproved);
    const { result } = await mount();
    await subscribed();
    expect(result.current.status).toBe("payment_pending");
    release();
    await wait();
    expect(sent()).toBe(2);
    expect(result.current.status).toBe("payment_pending");
    expect(result.current.readFailed).toBe(false);
  });

  it("a later read that failed does not stop an earlier read's answer when nothing later was shown", async () => {
    reads.rows = (n) => (n === 1 ? asRequested : asApproved);
    reads.failing = (_s, n) => n === 2;
    const { result } = await mount();
    await subscribed();
    expect(result.current.status).toBe("none");
    expect(result.current.loading).toBe(true);
    expect(result.current.readFailed).toBe(true);

    release();
    await wait();
    expect(result.current.status).toBe("requested");
    expect(result.current.loading).toBe(false);
    // The answer shown was read before the failed read, so it may miss what that read was sent for: the failure
    // stands, and so does its retry, until a read sent after it answers.
    expect(result.current.readFailed).toBe(true);
    await wait(RETRY_DELAYS[0]);
    expect(sent()).toBe(3);
    expect(result.current.status).toBe("payment_pending");
    expect(result.current.readFailed).toBe(false);
  });

  it("once a later answer is shown, an earlier read is not shown even after a still later read fails", async () => {
    reads.rows = (n) => (n === 1 ? asRequested : asApproved);
    reads.failing = (_s, n) => n === 3;
    const { result } = await mount();
    await subscribed();
    expect(result.current.status).toBe("payment_pending");
    await refresh();
    expect(sent()).toBe(3);
    expect(result.current.readFailed).toBe(true);

    release();
    await wait();
    expect(result.current.status).toBe("payment_pending");
    expect(result.current.readFailed).toBe(true);
  });

  it("an earlier read failing after a later read's answer changes nothing and is not retried", async () => {
    reads.rows = () => asApproved;
    // Only the held part fails, so read 1 fails once released, after read 2 has answered.
    reads.failing = (s, n) => s === "request" && n === 1;
    const { result } = await mount();
    await subscribed();
    expect(result.current.status).toBe("payment_pending");
    expect(result.current.readFailed).toBe(false);

    release();
    await wait();
    expect(result.current.status).toBe("payment_pending");
    expect(result.current.readFailed).toBe(false);
    await wait(10 * 60_000);
    expect(sent()).toBe(2);
  });
});

describe("useMyFlowStatus when the session cannot be read", () => {
  // As the real reads answer then: the two in payments.ts find no viewer and answer "no request" and "no payments",
  // and supabase-js sends the other two with the anonymous key, which row-level security answers with no rows.
  const asAnon: Rows = noRows;

  it("a read during which the session could not be read keeps the last status, and is retried", async () => {
    const { rows, status } = cases[2]!;
    reads.rows = (n) => (n === 1 ? rows : asAnon);
    const { result } = await mount();
    expect(result.current.status).toBe(status);
    const shownSettings = result.current.settings;

    auth.session = auth.unreadable;
    await refresh();
    expect(result.current.status).toBe(status);
    expect(result.current.settings).toBe(shownSettings);
    expect(result.current.loading).toBe(false);
    expect(result.current.readFailed).toBe(true);
    // The session check fails first, so the retry shows as a session read.
    const sessionReads = auth.reads;
    await wait(RETRY_DELAYS[0] - 1);
    expect(auth.reads).toBe(sessionReads);
    await wait(1);
    expect(auth.reads).toBe(sessionReads + 1);
    expect(result.current.status).toBe(status);
    expect(result.current.readFailed).toBe(true);
  });

  it("a session that stops being readable while the reads are out fails the read", async () => {
    const { rows, status } = cases[2]!;
    const [held, release] = holdUntilReleased();
    reads.rows = (n) => (n === 2 ? asAnon : rows);
    reads.hold = (s, n) => (s === "request" && n === 2 ? held : null);
    const { result } = await mount();
    expect(result.current.status).toBe(status);

    act(() => refreshMyFlowStatus(GAME));
    await wait();
    expect(sent()).toBe(2);
    auth.session = auth.unreadable;
    release();
    await wait();
    expect(result.current.status).toBe(status);
    expect(result.current.readFailed).toBe(true);

    // That was the session check's failure, so a refreshed token reads again, before the retry is due.
    auth.session = () => auth.signedIn();
    await authEvent("TOKEN_REFRESHED", "user-1");
    expect(sent()).toBe(3);
    expect(result.current.status).toBe(status);
    expect(result.current.readFailed).toBe(false);
  });

  it("a session read that throws fails the read, as the session check's failure", async () => {
    const { rows, status } = cases[2]!;
    reads.rows = () => rows;
    const { result } = await mount();
    expect(result.current.status).toBe(status);

    // auth-js's getSession() rejects when a refresh fails other than with an auth error (storage, say).
    auth.session = () => {
      throw new Error("storage");
    };
    await refresh();
    expect(sent()).toBe(1);
    expect(result.current.status).toBe(status);
    expect(result.current.readFailed).toBe(true);
    await wait(10 * 60_000);
    expect(sent()).toBe(1);

    auth.session = () => auth.signedIn();
    await authEvent("TOKEN_REFRESHED", "user-1");
    expect(sent()).toBe(2);
    expect(result.current.readFailed).toBe(false);
  });

  it("a session that belongs to someone else fails the read", async () => {
    const { rows, status } = cases[2]!;
    reads.rows = (n) => (n === 1 ? rows : asAnon);
    const { result } = await mount();
    auth.session = () => auth.signedIn("user-2");
    await refresh();
    expect(result.current.status).toBe(status);
    expect(result.current.readFailed).toBe(true);

    // That was the session check's failure, so the viewer's refreshed token reads again, before the retry is due.
    reads.rows = () => rows;
    auth.session = () => auth.signedIn();
    await authEvent("TOKEN_REFRESHED", "user-1");
    expect(sent()).toBe(2);
    expect(result.current.readFailed).toBe(false);
  });

  it("reads again as soon as auth reports the session working, while a read has failed", async () => {
    const { rows, status } = cases[2]!;
    let anon = false;
    reads.rows = () => (anon ? asAnon : rows);
    const { result } = await mount();
    expect(sent()).toBe(1);
    // With no failure outstanding, a refreshed token sends no read.
    await authEvent("TOKEN_REFRESHED", "user-1");
    expect(sent()).toBe(1);

    auth.session = auth.unreadable;
    anon = true;
    await refresh();
    // Spend the retries: the failure is cached by auth-js for longer than they last.
    await wait(10 * 60_000);
    const before = sent();
    expect(result.current.readFailed).toBe(true);

    auth.session = () => auth.signedIn();
    anon = false;
    await authEvent("TOKEN_REFRESHED", "user-1");
    expect(sent()).toBe(before + 1);
    expect(result.current.status).toBe(status);
    expect(result.current.readFailed).toBe(false);
  });

  it("a read sent because the session works again replaces the retry that was waiting", async () => {
    reads.rows = () => cases[2]!.rows;
    const { result } = await mount();
    expect(sent()).toBe(1);
    auth.session = auth.unreadable;
    await refresh();
    expect(sent()).toBe(1);
    expect(result.current.readFailed).toBe(true);
    // The first retry is waiting (2 s). Auth reports the session working before it fires.
    await wait(500);
    auth.session = () => auth.signedIn();
    await authEvent("TOKEN_REFRESHED", "user-1");
    expect(sent()).toBe(2);
    expect(result.current.readFailed).toBe(false);
    await wait(10 * 60_000);
    expect(sent()).toBe(2);
  });

  it("of the auth events, only TOKEN_REFRESHED and SIGNED_IN send a read after a failure", async () => {
    reads.rows = () => cases[2]!.rows;
    const { result } = await mount();
    auth.session = auth.unreadable;
    await refresh();
    // The session check failed, so the four reads were not sent.
    expect(sent()).toBe(1);
    expect(result.current.readFailed).toBe(true);
    auth.session = () => auth.signedIn();
    await authEvent("USER_UPDATED", "user-1");
    expect(sent()).toBe(1);
    await authEvent("SIGNED_IN", "user-1");
    expect(sent()).toBe(2);
    expect(result.current.readFailed).toBe(false);
  });

  it("a failed session read on mount leaves the hook loading and flagged, not signed out", async () => {
    auth.session = auth.unreadable;
    const { result } = await mount();
    expect(sent()).toBe(0);
    expect(result.current.status).toBe("none");
    expect(result.current.loading).toBe(true);
    expect(result.current.readFailed).toBe(true);

    // auth-js reports a session it failed to load as an INITIAL_SESSION with none.
    await authEvent("INITIAL_SESSION", null);
    expect(result.current.loading).toBe(true);
    expect(result.current.readFailed).toBe(true);

    const { rows, status } = cases[2]!;
    reads.rows = () => rows;
    auth.session = () => auth.signedIn();
    await authEvent("TOKEN_REFRESHED", "user-1");
    expect(sent()).toBe(1);
    expect(result.current.status).toBe(status);
    expect(result.current.loading).toBe(false);
    expect(result.current.readFailed).toBe(false);
  });

  it("a session read on mount that throws leaves the hook loading and flagged, not signed out", async () => {
    auth.session = () => {
      throw new Error("storage");
    };
    const { result } = await mount();
    expect(sent()).toBe(0);
    expect(result.current.status).toBe("none");
    expect(result.current.loading).toBe(true);
    expect(result.current.readFailed).toBe(true);

    const { rows, status } = cases[2]!;
    reads.rows = () => rows;
    auth.session = () => auth.signedIn();
    await authEvent("TOKEN_REFRESHED", "user-1");
    expect(sent()).toBe(1);
    expect(result.current.status).toBe(status);
    expect(result.current.loading).toBe(false);
    expect(result.current.readFailed).toBe(false);
  });

  it("nobody signed in is an answer: nothing is read and nothing is loading", async () => {
    auth.session = () => ({ data: { session: null }, error: null });
    const { result } = await mount();
    expect(sent()).toBe(0);
    expect(result.current.status).toBe("none");
    expect(result.current.loading).toBe(false);
    expect(result.current.readFailed).toBe(false);
  });

  it("an auth event heard before the session read answers wins over it", async () => {
    const [held, release] = holdUntilReleased();
    auth.session = () => held.then(() => auth.signedIn());
    const { result } = await mount();
    await authEvent("SIGNED_OUT", null);
    expect(result.current.loading).toBe(false);
    release();
    await wait();
    expect(sent()).toBe(0);
    expect(result.current.loading).toBe(false);
  });
});

describe("useMyFlowStatus when auth reports the session working after a failure", () => {
  it("does not read again on a TOKEN_REFRESHED that its own session checks set off", async () => {
    // As auth-js does when it refreshes inside getSession() (every time, when this device's clock is far enough ahead
    // that the new token already looks close to expiry): it reports TOKEN_REFRESHED, then answers.
    auth.session = async () => {
      await new Promise((r) => setTimeout(r, 50));
      emit("TOKEN_REFRESHED", "user-1");
      return auth.signedIn();
    };
    reads.rows = () => cases[2]!.rows;
    reads.failing = (s) => s === "settings";
    const { result } = await mount();
    // The hook's own session read takes 50 ms too.
    await wait(100);
    expect(sent()).toBe(0);
    await wait(60_000);
    expect(sent()).toBe(1 + RETRY_DELAYS.length);
    expect(result.current.loading).toBe(true);
    expect(result.current.readFailed).toBe(true);
  });

  it("after another part failed, auth events send no read and the tab being shown again sends one", async () => {
    reads.rows = () => cases[2]!.rows;
    let failing = false;
    reads.failing = (s) => failing && s === "submissions";
    const { result } = await mount();
    failing = true;
    await refresh();
    // Spend the retries.
    await wait(60_000);
    expect(sent()).toBe(5);
    expect(result.current.readFailed).toBe(true);

    // auth-js reports these when the token is refreshed, and when this tab or another one is shown again (it passes
    // them on to the other tabs): they say nothing about this failure.
    setShown(false);
    await authEvent("TOKEN_REFRESHED", "user-1");
    await authEvent("SIGNED_IN", "user-1");
    expect(sent()).toBe(5);

    // Shown again twice in quick succession, while the part still fails: one read.
    setShown(true);
    setShown(false);
    setShown(true);
    await wait(SESSION_READ_SPREAD);
    expect(sent()).toBe(6);
    expect(result.current.readFailed).toBe(true);

    // Hidden for two hours, while the host removed the player, and shown again with the backend back. auth-js reports
    // TOKEN_REFRESHED then, not SIGNED_IN, as the token needs refreshing. One more read, which answers.
    setShown(false);
    await wait(2 * 60 * 60_000);
    failing = false;
    reads.rows = () => noRows;
    setShown(true);
    await authEvent("TOKEN_REFRESHED", "user-1");
    expect(sent()).toBe(7);
    expect(result.current.status).toBe("none");
    expect(result.current.loading).toBe(false);
    expect(result.current.readFailed).toBe(false);

    // With nothing failed, being shown again sends nothing.
    setShown(false);
    setShown(true);
    await wait(10 * 60_000);
    expect(sent()).toBe(7);
  });

  it("the tab being shown again while a retry waits does not use that retry up", async () => {
    const { rows, status } = cases[2]!;
    reads.rows = () => rows;
    let down = true;
    reads.failing = () => down;
    const { result } = await mount();
    // The first read failed (t = 0) and so did the retries at 2 s and 7 s; the last one is due at 17 s.
    await wait(9_000);
    expect(sent()).toBe(3);
    // Shown again at 9 s, while the backend is still down: one read, which fails.
    setShown(false);
    setShown(true);
    await wait(SESSION_READ_SPREAD);
    expect(sent()).toBe(4);
    expect(result.current.readFailed).toBe(true);
    // The backend is back at 12 s. The retry the show replaced still comes, and answers.
    await wait(2_500);
    down = false;
    await wait(10 * 60_000);
    expect(sent()).toBe(5);
    expect(result.current.status).toBe(status);
    expect(result.current.readFailed).toBe(false);
  });

  it("an earlier session-check failure, since answered, does not make TOKEN_REFRESHED read after another part fails", async () => {
    reads.rows = () => cases[2]!.rows;
    let failing = false;
    reads.failing = (s) => failing && s === "settings";
    const { result } = await mount();
    auth.session = auth.unreadable;
    await refresh();
    auth.session = () => auth.signedIn();
    await authEvent("TOKEN_REFRESHED", "user-1");
    expect(sent()).toBe(2);
    expect(result.current.readFailed).toBe(false);

    failing = true;
    await refresh();
    expect(sent()).toBe(3);
    expect(result.current.readFailed).toBe(true);
    await authEvent("TOKEN_REFRESHED", "user-1");
    expect(sent()).toBe(3);
  });

  it("sends one read per run of failures whose session check failed, and one again after an answer", async () => {
    reads.rows = () => cases[2]!.rows;
    const { result } = await mount();
    auth.session = auth.unreadable;
    await refresh();
    const lookups = auth.reads;
    // The session still cannot be read, so the read sent for the report fails its session check too.
    await authEvent("TOKEN_REFRESHED", "user-1");
    expect(auth.reads).toBe(lookups + 1);
    // Further reports in the same run of failures send nothing.
    await authEvent("TOKEN_REFRESHED", "user-1");
    await authEvent("SIGNED_IN", "user-1");
    expect(auth.reads).toBe(lookups + 1);

    // An answer ends the run; a new session-check failure is read again on the next report.
    auth.session = () => auth.signedIn();
    await subscribed();
    expect(result.current.readFailed).toBe(false);
    auth.session = auth.unreadable;
    await refresh();
    auth.session = () => auth.signedIn();
    const before = sent();
    await authEvent("TOKEN_REFRESHED", "user-1");
    expect(sent()).toBe(before + 1);
    expect(result.current.readFailed).toBe(false);
  });

  it("a session lookup that reports TOKEN_REFRESHED and then fails leaves the reads bounded, with two hooks", async () => {
    // As auth-js does when a listener elsewhere throws on the TOKEN_REFRESHED that the lookup's refresh reports: the
    // lookup rejects after the event, which every hook hears. Each failed read reports it for the reads before it.
    reads.rows = () => cases[2]!.rows;
    const hooks = [await mount(GAME), await mount(OTHER_GAME)];
    auth.session = () => {
      emit("TOKEN_REFRESHED", "user-1");
      throw new Error("a listener failed");
    };
    const before = auth.reads;
    act(() => {
      refreshMyFlowStatus(GAME);
      refreshMyFlowStatus(OTHER_GAME);
    });
    // Per hook at most: the failed read, its retries and one read for the reported session.
    await wait(60_000);
    expect(auth.reads - before).toBeLessThanOrEqual(2 * (1 + RETRY_DELAYS.length + 1));
    const settled = auth.reads;
    await wait(10 * 60_000);
    expect(auth.reads).toBe(settled);
    for (const h of hooks) expect(h.result.current.readFailed).toBe(true);
  });

  it("while the read sent for a session-check failure is out, further reports send nothing", async () => {
    reads.rows = () => cases[2]!.rows;
    const [held, release] = holdUntilReleased();
    const { result } = await mount();
    auth.session = auth.unreadable;
    await refresh();
    expect(sent()).toBe(1);
    auth.session = () => auth.signedIn();
    reads.hold = (_s, n) => (n === 2 ? held : null);
    await authEvent("TOKEN_REFRESHED", "user-1");
    expect(sent()).toBe(2);
    // Read 2 is still out: further reports for the same failure send nothing.
    await authEvent("TOKEN_REFRESHED", "user-1");
    await authEvent("SIGNED_IN", "user-1");
    expect(sent()).toBe(2);
    release();
    await wait();
    expect(result.current.readFailed).toBe(false);
  });

  it("goes by the newest failed read, not an older one that fails after it", async () => {
    const { rows, status } = cases[2]!;
    const [held, release] = holdUntilReleased();
    reads.rows = () => rows;
    reads.hold = (s, n) => (s === "request" && n === 2 ? held : null);
    reads.failing = (s, n) => s === "request" && n === 2;
    const { result } = await mount();
    // Read 2 is out; read 3 fails its session check; then read 2 fails, on one of its parts.
    await refresh();
    expect(sent()).toBe(2);
    auth.session = auth.unreadable;
    await refresh();
    expect(sent()).toBe(2);
    release();
    await wait();
    expect(result.current.readFailed).toBe(true);

    auth.session = () => auth.signedIn();
    await authEvent("TOKEN_REFRESHED", "user-1");
    expect(sent()).toBe(3);
    expect(result.current.status).toBe(status);
    expect(result.current.readFailed).toBe(false);
  });

  it.each([
    { random: 0, notAt: 0, by: 1 },
    { random: 1 - 1e-9, notAt: SESSION_READ_SPREAD - 2, by: SESSION_READ_SPREAD },
  ])(
    "waits a random time up to half a second before that read: with Math.random() at $random, by $by ms",
    async (c) => {
      reads.rows = () => cases[2]!.rows;
      const { result } = await mount();
      auth.session = auth.unreadable;
      await refresh();
      auth.session = () => auth.signedIn();
      random.mockReturnValue(c.random);
      act(() => emit("TOKEN_REFRESHED", "user-1"));
      await wait(c.notAt);
      if (c.notAt > 0) expect(sent()).toBe(1);
      await wait(c.by - c.notAt);
      expect(sent()).toBe(2);
      expect(result.current.readFailed).toBe(false);
    },
  );
});

describe("useMyFlowStatus when the game or viewer changes", () => {
  function mountRecording() {
    const seen: { id: string; status: PlayerFlowStatus; loading: boolean }[] = [];
    const hook = renderHook(
      ({ id }: { id: string }) => {
        const r = useMyFlowStatus(id);
        seen.push({ id, status: r.status, loading: r.loading });
        return r;
      },
      { initialProps: { id: GAME } },
    );
    return { ...hook, seen };
  }

  it("no render for the new game shows the previous game's status", async () => {
    const { rows, status } = cases[2]!;
    reads.rows = () => rows;
    const { result, rerender, seen } = mountRecording();
    await wait();
    expect(result.current.status).toBe(status);
    reads.hold = () => new Promise<void>(() => {});
    rerender({ id: OTHER_GAME });
    await wait();
    const forOther = seen.filter((r) => r.id === OTHER_GAME);
    expect(forOther.length).toBeGreaterThan(0);
    expect(forOther).toStrictEqual(
      forOther.map(() => ({ id: OTHER_GAME, status: "none", loading: true })),
    );
  });

  it("no render for a newly signed-in viewer shows the previous viewer's status", async () => {
    const { rows, status } = cases[2]!;
    reads.rows = () => rows;
    const { result, seen } = mountRecording();
    await wait();
    expect(result.current.status).toBe(status);
    reads.hold = () => new Promise<void>(() => {});
    auth.session = () => auth.signedIn("user-2");
    const from = seen.length;
    await authEvent("SIGNED_IN", "user-2");
    const after = seen.slice(from);
    expect(after.length).toBeGreaterThan(0);
    expect(after.every((r) => r.status === "none" && r.loading)).toBe(true);
  });

  it("no render after the same member signs out and back in shows the status read before", async () => {
    const { rows, status } = cases[2]!;
    reads.rows = () => rows;
    const { result, seen } = mountRecording();
    await wait();
    expect(result.current.status).toBe(status);
    await authEvent("SIGNED_OUT", null);
    expect(result.current.status).toBe("none");
    expect(result.current.loading).toBe(false);

    // Every read after signing back in fails, retries included.
    reads.failing = () => true;
    const from = seen.length;
    await authEvent("SIGNED_IN", "user-1");
    await wait(10 * 60_000);
    expect(sent()).toBe(2 + RETRY_DELAYS.length);
    const after = seen.slice(from);
    expect(after.length).toBeGreaterThan(0);
    expect(after.every((r) => r.status === "none" && r.loading)).toBe(true);
    expect(result.current.readFailed).toBe(true);
  });

  it("signing out and back in within one update still reads again", async () => {
    reads.rows = (n) => (n === 1 ? cases[2]!.rows : cases[0]!.rows);
    const { result, seen } = mountRecording();
    await wait();
    expect(result.current.status).toBe(cases[2]!.status);
    const from = seen.length;
    act(() => {
      emit("SIGNED_OUT", null);
      emit("SIGNED_IN", "user-1");
    });
    await wait();
    expect(sent()).toBe(2);
    expect(result.current.status).toBe(cases[0]!.status);
    expect(seen.slice(from).some((r) => r.status === cases[2]!.status)).toBe(false);
  });
});

describe("useMyFlowStatus does not retry for a hook that has moved on", () => {
  it("a read still out at unmount that fails afterwards schedules nothing", async () => {
    const [held, release] = holdUntilReleased();
    reads.rows = () => noRows;
    reads.failing = () => true;
    reads.hold = (_s, n) => (n === 1 ? held : null);
    const { unmount } = await mount();
    expect(sent()).toBe(1);
    unmount();
    release();
    await wait(10 * 60_000);
    expect(sent()).toBe(1);
  });

  it("the tab being shown again after unmount sends nothing", async () => {
    reads.rows = () => noRows;
    reads.failing = () => true;
    const { unmount } = await mount();
    expect(sent()).toBe(1);
    unmount();
    setShown(false);
    setShown(true);
    await wait(10 * 60_000);
    expect(sent()).toBe(1);
  });

  it("a read for the previous game that fails after the change schedules nothing", async () => {
    const [held, release] = holdUntilReleased();
    reads.rows = () => noRows;
    reads.failing = (_s, n) => n === 1;
    reads.hold = (_s, n) => (n === 1 ? held : null);
    const { rerender, result } = await mount(GAME);
    rerender({ id: OTHER_GAME });
    await wait();
    release();
    await wait(10 * 60_000);
    expect(reads.games).toStrictEqual([GAME, OTHER_GAME]);
    expect(result.current.readFailed).toBe(false);
  });

  it("an earlier failure does not hide a later one from an answer read between them", async () => {
    const [held2, release2] = holdUntilReleased();
    const [held3, release3] = holdUntilReleased();
    reads.rows = () => cases[2]!.rows;
    reads.hold = (s, n) =>
      s === "request" && n === 2 ? held2 : s === "request" && n === 3 ? held3 : null;
    // Read 4 fails as it is sent; read 2 fails once released, after it.
    reads.failing = (s, n) => (n === 2 && s === "request") || n === 4;
    const { result } = await mount();
    expect(result.current.readFailed).toBe(false);
    act(() => refreshMyFlowStatus(GAME));
    act(() => refreshMyFlowStatus(GAME));
    act(() => refreshMyFlowStatus(GAME));
    await wait();
    expect(sent()).toBe(4);
    expect(result.current.readFailed).toBe(true);
    release2();
    await wait();
    release3();
    await wait();
    // Read 3's answer is shown, but read 4, sent after it, failed: the failure and its retry stand.
    expect(result.current.status).toBe("payment_verified");
    expect(result.current.readFailed).toBe(true);
    await wait(RETRY_DELAYS[0]);
    expect(sent()).toBe(5);
    expect(result.current.readFailed).toBe(false);
  });
});

// The roster place (`onRoster`) comes from the same answer as the status: a verified payment says "You're In!" only
// when that answer found the player on the roster, a failed read never turns the place into "not on the roster", and a
// failed read after an answer keeps the place with the status.
describe("useMyFlowStatus's roster place", () => {
  const paidVerified = (participants: unknown): Rows => ({
    settings: paidQueue,
    request: approved,
    submissions: verified,
    participants,
  });

  it("a verified payer on the roster: payment_verified, onRoster true, You're In!", async () => {
    reads.rows = () => paidVerified(onRoster);
    const { result } = await mount();
    expect(result.current.status).toBe("payment_verified");
    expect(result.current.onRoster).toBe(true);
    expect(result.current.meta).toBe(FLOW_META.payment_verified);
    expect(result.current.meta.label).toBe("You're In!");
  });

  it("a verified payer not on the roster: still payment_verified, onRoster false, never You're In", async () => {
    reads.rows = () => paidVerified(offRoster);
    const { result } = await mount();
    expect(result.current.status).toBe("payment_verified");
    expect(result.current.onRoster).toBe(false);
    expect(result.current.meta.label).toBe("Paid · Not on the roster");
    expect(`${result.current.meta.label} ${result.current.meta.description}`).not.toMatch(
      /you're in|spot is confirmed/i,
    );
    expect(result.current.meta.short).toBe("Paid");
  });

  it("is null while the first read is out, and follows the answer once it lands", async () => {
    const [held, release] = holdUntilReleased();
    reads.rows = () => paidVerified(onRoster);
    reads.hold = (s, n) => (s === "participants" && n === 1 ? held : null);
    const { result } = renderHook(() => useMyFlowStatus(GAME));
    expect(result.current.onRoster).toBeNull();
    await wait();
    expect(result.current.status).toBe("none");
    expect(result.current.onRoster).toBeNull();
    release();
    await wait();
    expect(result.current.status).toBe("payment_verified");
    expect(result.current.onRoster).toBe(true);
  });

  it("a participants read failing before any answer leaves it null, not false", async () => {
    reads.rows = () => paidVerified(offRoster);
    reads.failing = (s, n) => s === "participants" && n === 1;
    const { result } = await mount();
    expect(result.current.status).toBe("none");
    expect(result.current.onRoster).toBeNull();
    expect(result.current.readFailed).toBe(true);
  });

  it.each([true, false])(
    "after an answer (on the roster: %s), a failed participants read keeps the place with the status",
    async (placed) => {
      reads.rows = () => paidVerified(placed ? onRoster : offRoster);
      const { result } = await mount();
      expect(result.current.onRoster).toBe(placed);
      // Every roster read from now on fails (an error answer, then a throw): none of them is "not on the roster".
      reads.failing = (s, n) => s === "participants" && n >= 2;
      await refresh();
      expect(result.current.readFailed).toBe(true);
      expect(result.current.status).toBe("payment_verified");
      expect(result.current.onRoster).toBe(placed);
      reads.participantsThrow = true;
      await subscribed();
      expect(result.current.readFailed).toBe(true);
      expect(result.current.onRoster).toBe(placed);
    },
  );

  it("a later answer that finds the player placed moves it to true (the place lands after the verify)", async () => {
    reads.rows = (n) => paidVerified(n === 1 ? offRoster : onRoster);
    const { result } = await mount();
    expect(result.current.onRoster).toBe(false);
    await refresh();
    expect(result.current.status).toBe("payment_verified");
    expect(result.current.onRoster).toBe(true);
    expect(result.current.meta).toBe(FLOW_META.payment_verified);
  });

  it("comes with whether the request is approved: null before an answer, kept through a failed read", async () => {
    reads.rows = () => paidVerified(offRoster);
    const { result } = renderHook(() => useMyFlowStatus(GAME));
    expect(result.current.approved).toBeNull();
    await wait();
    expect(result.current.approved).toBe(true);
    reads.failing = () => true;
    await refresh();
    expect(result.current).toMatchObject({ readFailed: true, approved: true });
    reads.failing = () => false;
    // Paid on an open game: a request to the parent is not the host's approval.
    reads.rows = () => ({
      ...paidVerified(offRoster),
      settings: paidOpen,
      request: waitingOnParent,
    });
    await refresh();
    expect(result.current).toMatchObject({ status: "payment_verified", approved: false });
  });

  // The place can land after the verify (the server places the player once the payment is in), and a host can remove a
  // paid player: only the game_participants change tells the hook to read again. These play that change and nothing
  // else (no refreshMyFlowStatus, no SUBSCRIBED), so they fail if the listener is gone or the change is ignored.
  it("listens for the viewer's own game_participants rows, every event", async () => {
    reads.rows = () => paidVerified(offRoster);
    await mount();
    const listeners = onlyChannel().changes.get("game_participants") ?? [];
    expect(listeners.map((l) => l.filter)).toStrictEqual([
      { event: "*", schema: "public", table: "game_participants", filter: "user_id=eq.user-1" },
    ]);
  });

  it("the roster's INSERT after a verified-not-placed answer reads again: You're In!", async () => {
    reads.rows = (n) => paidVerified(n === 1 ? offRoster : onRoster);
    const { result } = await mount();
    expect(result.current.status).toBe("payment_verified");
    expect(result.current.onRoster).toBe(false);
    expect(result.current.meta.label).toBe("Paid · Not on the roster");
    await rowChange("game_participants", "INSERT", {
      id: "part-1",
      game_id: GAME,
      user_id: "user-1",
    });
    expect(sent()).toBe(2);
    expect(result.current.status).toBe("payment_verified");
    expect(result.current.onRoster).toBe(true);
    expect(result.current.meta).toBe(FLOW_META.payment_verified);
    expect(result.current.meta.label).toBe("You're In!");
  });

  it("the roster's DELETE (a host removed a placed verified payer) reads again: not on the roster", async () => {
    reads.rows = (n) => paidVerified(n === 1 ? onRoster : offRoster);
    const { result } = await mount();
    expect(result.current.onRoster).toBe(true);
    expect(result.current.meta.label).toBe("You're In!");
    // A DELETE carries only the row's id; the hook knows it from the answer that found the player placed.
    await rowChange("game_participants", "DELETE", { id: "part-1" });
    expect(sent()).toBe(2);
    expect(result.current.status).toBe("payment_verified");
    expect(result.current.onRoster).toBe(false);
    expect(result.current.meta.label).toBe("Paid · Not on the roster");
  });

  it("a roster change for another game reads nothing", async () => {
    reads.rows = (n) => paidVerified(n === 1 ? offRoster : onRoster);
    const { result } = await mount();
    await rowChange("game_participants", "INSERT", {
      id: "part-9",
      game_id: OTHER_GAME,
      user_id: "user-1",
    });
    expect(sent()).toBe(1);
    expect(result.current.onRoster).toBe(false);
  });

  it("a new game shows no place from the previous one while its first read is out", async () => {
    reads.rows = () => paidVerified(onRoster);
    const { result, rerender } = await mount();
    expect(result.current.onRoster).toBe(true);
    reads.hold = () => new Promise<void>(() => {});
    rerender({ id: OTHER_GAME });
    expect(result.current.status).toBe("none");
    expect(result.current.onRoster).toBeNull();
    await wait();
    expect(result.current.onRoster).toBeNull();
  });

  it("a free open game on the roster stays confirmed, with its FLOW_META entry", async () => {
    reads.rows = () => ({
      settings: freeOpen,
      request: null,
      submissions: [],
      participants: onRoster,
    });
    const { result } = await mount();
    expect(result.current.status).toBe("confirmed");
    expect(result.current.onRoster).toBe(true);
    expect(result.current.meta).toBe(FLOW_META.confirmed);
  });
});
