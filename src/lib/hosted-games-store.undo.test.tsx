// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";

/**
 * updateHostedGame shows a patch at once and writes it after. With `undoOnError` (the game page's quick host settings:
 * Close joins, Start game, the cutoffs) a failed write puts the patched fields back, so the page does not keep showing
 * "Reopen" or a started game the database never got. Only what still holds the patch goes back: a realtime change, a
 * read answered since or a later patch of the same field is newer and stays, and nothing goes back after a change of
 * identity. The page sends one quick setting at a time (useHostSettingSave), so a later patch's "before" is never an
 * earlier one's unsaved value. Without the option a failed write keeps the patch, as before, for the callers that write
 * after a server call already settled the game (End game, Cancel) and for the edit and payment forms.
 */

type Row = Record<string, unknown>;
type Answer = { data: unknown; error: unknown };
type Deferred = { resolve: (a: Answer) => void };
/** One update: its patch, the columns it asked back (null when it asked none) and its answer. */
type Write = {
  patch: Row;
  columns: string | null;
  resolve: (a: { data?: unknown; error: unknown }) => void;
};

const h = vi.hoisted(() => ({
  listReads: [] as Deferred[],
  byIdReads: [] as Deferred[],
  writes: [] as Write[],
  onChange: null as null | ((payload: unknown) => void),
  onStatus: null as null | ((status: string) => void),
  onAuth: null as null | ((event: string, session: unknown) => void),
  /** The session in storage, which auth-js's getSession answers. */
  session: null as unknown,
  toast: { success: vi.fn(), error: vi.fn() },
}));

vi.mock("sonner", () => ({ toast: h.toast }));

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
    update: (patch: Row) => ({
      eq: () => {
        const write: Write = { patch, columns: null, resolve: () => undefined };
        const answer = new Promise<{ data?: unknown; error: unknown }>((resolve) => {
          write.resolve = resolve;
        });
        h.writes.push(write);
        return Object.assign(answer, {
          select: (columns: string) => {
            write.columns = columns;
            return answer;
          },
        });
      },
    }),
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

function row(over: Row = {}): Row {
  return {
    id: "g1",
    host_id: "host-1",
    sport: "Basketball",
    title: "Game g1",
    date: "2030-01-01T18:00:00.000Z",
    duration: "90 min",
    location: "Court",
    neighborhood: "Here",
    distance_mi: null,
    lat: null,
    lng: null,
    max_players: 10,
    joined: 3,
    skill: "All Levels",
    price: 0,
    indoor: false,
    is_private: false,
    urgent: null,
    trending: null,
    image: "",
    description: "",
    equipment: null,
    status: "scheduled",
    joins_closed: false,
    cancel_cutoff_min: 0,
    host_snapshot: null,
    hidden_at: null,
    ...over,
  };
}

const REFUSED = { message: "new row violates row-level security policy", code: "42501" };

async function started() {
  vi.resetModules();
  const store = await import("./hosted-games-store");
  const hook = renderHook(() => store.useHostedGames().find((g) => g.id === "g1"));
  await waitFor(() => expect(h.listReads).toHaveLength(1));
  await act(async () => h.listReads[0]!.resolve({ data: [row()], error: null }));
  await waitFor(() => expect(hook.result.current).toBeDefined());
  return { store, game: () => hook.result.current! };
}

/** Sends a patch and returns its outcome, settled or not, without an unhandled rejection. */
function patch(
  store: Awaited<ReturnType<typeof started>>["store"],
  p: Record<string, unknown>,
  opts?: { undoOnError?: boolean; requireRow?: boolean },
) {
  let outcome: "pending" | "saved" | "failed" = "pending";
  const done = store.updateHostedGame("g1", p as never, opts).then(
    () => (outcome = "saved"),
    () => (outcome = "failed"),
  );
  return { done, outcome: () => outcome };
}

async function answerWrite(i: number, error: unknown, data?: unknown) {
  await act(async () => {
    h.writes[i]!.resolve({ data, error });
    await Promise.resolve();
  });
}

beforeEach(() => {
  h.listReads = [];
  h.byIdReads = [];
  h.writes = [];
  h.onChange = null;
  h.onStatus = null;
  h.onAuth = null;
  h.session = null;
  h.toast.success.mockReset();
  h.toast.error.mockReset();
  localStorage.clear();
});

describe("updateHostedGame with undoOnError", () => {
  it("shows the patch at once and puts it back when the write fails", async () => {
    const { store, game } = await started();
    const close = patch(store, { joinsClosed: true }, { undoOnError: true });
    await waitFor(() => expect(game().joinsClosed).toBe(true));
    expect(h.writes[0]!.patch).toEqual({ joins_closed: true });
    await answerWrite(0, REFUSED);
    await close.done;
    expect(close.outcome()).toBe("failed");
    expect(game().joinsClosed).toBe(false);
    // The saved copy follows: a reload does not bring "closed" back either.
    expect(localStorage.getItem("openrun.hostedGames.v1")).toContain('"joinsClosed":false');
  });

  it("puts back a started game's status and joins as they were", async () => {
    const { store, game } = await started();
    const start = patch(store, { status: "in_progress", joinsClosed: true }, { undoOnError: true });
    await waitFor(() => expect(game().status).toBe("in_progress"));
    await answerWrite(0, REFUSED);
    await start.done;
    expect(game()).toMatchObject({ status: "scheduled", joinsClosed: false });
  });

  it("keeps the patch when the write succeeds", async () => {
    const { store, game } = await started();
    const cutoff = patch(store, { cancelCutoffMin: 120 }, { undoOnError: true });
    await answerWrite(0, null);
    await cutoff.done;
    expect(cutoff.outcome()).toBe("saved");
    expect(game().cancelCutoffMin).toBe(120);
  });

  it("puts back a write that threw (the request never answered)", async () => {
    const { store, game } = await started();
    const close = patch(store, { joinsClosed: true }, { undoOnError: true });
    await act(async () => {
      // A rejected request: the mock's promise is replaced by a thrown error.
      h.writes[0]!.resolve(Promise.reject(new TypeError("Failed to fetch")) as never);
      await Promise.resolve();
    });
    await close.done;
    expect(close.outcome()).toBe("failed");
    expect(game().joinsClosed).toBe(false);
  });

  it("leaves a realtime change that arrived while the write was out", async () => {
    const { store, game } = await started();
    const close = patch(store, { joinsClosed: true }, { undoOnError: true });
    // Another tab closed joins and the database says so.
    act(() =>
      h.onChange!({ eventType: "UPDATE", new: row({ joins_closed: true }), old: { id: "g1" } }),
    );
    await answerWrite(0, REFUSED);
    await close.done;
    expect(game().joinsClosed).toBe(true);
  });

  it("leaves a row read by id after the patch was sent", async () => {
    const { store, game } = await started();
    const close = patch(store, { joinsClosed: true }, { undoOnError: true });
    const read = store.readHostedGame("g1");
    await waitFor(() => expect(h.byIdReads).toHaveLength(1));
    await act(async () =>
      h.byIdReads[0]!.resolve({ data: row({ joins_closed: true }), error: null }),
    );
    await read;
    await answerWrite(0, REFUSED);
    await close.done;
    expect(game().joinsClosed).toBe(true);
  });

  it("leaves the row of a full read that answered after the patch, even one sent before it", async () => {
    const { store, game } = await started();
    // Joining the channel sends a catch-up read, still out when the host taps.
    act(() => h.onStatus!("SUBSCRIBED"));
    await waitFor(() => expect(h.listReads).toHaveLength(2));
    const close = patch(store, { joinsClosed: true }, { undoOnError: true });
    // The database has joins closed (another device), and the read says so.
    await act(async () =>
      h.listReads[1]!.resolve({ data: [row({ joins_closed: true })], error: null }),
    );
    await answerWrite(0, REFUSED);
    await close.done;
    expect(game().joinsClosed).toBe(true);
  });

  it("leaves a later patch of the same field, and puts back only its own field", async () => {
    const { store, game } = await started();
    const close = patch(store, { joinsClosed: true }, { undoOnError: true });
    const hour = patch(store, { cancelCutoffMin: 60 }, { undoOnError: true });
    const twoHours = patch(store, { cancelCutoffMin: 120 }, { undoOnError: true });
    // The later cutoff saves, then the earlier one fails: the field holds the later value, which stays.
    await answerWrite(2, null);
    await twoHours.done;
    await answerWrite(1, REFUSED);
    await hour.done;
    expect(hour.outcome()).toBe("failed");
    expect(game()).toMatchObject({ joinsClosed: true, cancelCutoffMin: 120 });
    // The close fails: it goes back, the cutoff saved after it stays.
    await answerWrite(0, REFUSED);
    await close.done;
    expect(game()).toMatchObject({ joinsClosed: false, cancelCutoffMin: 120 });
  });

  it("leaves the game to the new identity's read after a change of identity while the write was out", async () => {
    const { store, game } = await started();
    act(() => h.onAuth!("INITIAL_SESSION", null));
    const close = patch(store, { joinsClosed: true }, { undoOnError: true });
    // Someone signs in on this tab while the write is out: the store reads as them from now on.
    act(() => h.onAuth!("SIGNED_IN", { user: { id: "user-b" } }));
    await waitFor(() => expect(h.listReads).toHaveLength(2));
    await answerWrite(0, REFUSED);
    await close.done;
    expect(close.outcome()).toBe("failed");
    // Nothing goes back into the new identity's cache: its own read says what the game has.
    expect(game().joinsClosed).toBe(true);
    await act(async () => h.listReads[1]!.resolve({ data: [row()], error: null }));
    await waitFor(() => expect(game().joinsClosed).toBe(false));
  });
});

describe("updateHostedGame without undoOnError", () => {
  it("keeps the patch when the write fails, as before", async () => {
    const { store, game } = await started();
    const ended = patch(store, { status: "completed", joinsClosed: true });
    await answerWrite(0, REFUSED);
    await ended.done;
    expect(ended.outcome()).toBe("failed");
    expect(game()).toMatchObject({ status: "completed", joinsClosed: true });
  });
});

// RLS leaves a row the caller may not change out of an update with no error: the write answers, but changed nothing.
describe("updateHostedGame with requireRow", () => {
  const ROW = { undoOnError: true, requireRow: true };

  it("counts a write that changed no row as failed, and puts the patch back", async () => {
    const { store, game } = await started();
    const close = patch(store, { joinsClosed: true }, ROW);
    await waitFor(() => expect(game().joinsClosed).toBe(true));
    expect(h.writes[0]!.columns).toBe("id");
    await answerWrite(0, null, []);
    await close.done;
    expect(close.outcome()).toBe("failed");
    expect(game().joinsClosed).toBe(false);
    expect(localStorage.getItem("openrun.hostedGames.v1")).toContain('"joinsClosed":false');
  });

  it("keeps the patch when the write changed the row", async () => {
    const { store, game } = await started();
    const close = patch(store, { joinsClosed: true }, ROW);
    await answerWrite(0, null, [{ id: "g1" }]);
    await close.done;
    expect(close.outcome()).toBe("saved");
    expect(game().joinsClosed).toBe(true);
  });

  it("still fails on a refused write", async () => {
    const { store, game } = await started();
    const close = patch(store, { joinsClosed: true }, ROW);
    await answerWrite(0, REFUSED, null);
    await close.done;
    expect(close.outcome()).toBe("failed");
    expect(game().joinsClosed).toBe(false);
  });

  it("leaves other callers' writes as they were: no row asked back, and the answer saves", async () => {
    const { store, game } = await started();
    const edit = patch(store, { title: "Run" });
    await answerWrite(0, null);
    await edit.done;
    expect(h.writes[0]!.columns).toBeNull();
    expect(edit.outcome()).toBe("saved");
    expect(game().title).toBe("Run");
  });
});

describe("the game page's quick settings (useHostSettingSave)", () => {
  const FAILED = "Couldn't save that change. Try again.";

  it("does not send Reopen while Close joins is out, so a refused close leaves joins open, as the database has them", async () => {
    const { game } = await started();
    const { useHostSettingSave } = await import("./host-game-controls");
    const { result } = renderHook(() => useHostSettingSave());
    act(() =>
      result.current.save(
        "g1",
        { joinsClosed: true },
        { saved: "Joining closed.", failed: FAILED },
      ),
    );
    await waitFor(() => expect(game().joinsClosed).toBe(true));
    // The page shows Reopen (disabled while the close is out); a tap that gets through sends nothing.
    act(() =>
      result.current.save(
        "g1",
        { joinsClosed: false },
        { saved: "Joining reopened.", failed: FAILED },
      ),
    );
    expect(h.writes).toHaveLength(1);
    await answerWrite(0, REFUSED);
    await waitFor(() => expect(result.current.saving).toBe(false));
    expect(game().joinsClosed).toBe(false);
    expect(h.toast.error).toHaveBeenCalledTimes(1);
    expect(h.toast.error).toHaveBeenCalledWith(FAILED);
    expect(h.toast.success).not.toHaveBeenCalled();
  });

  it("says the failure words and puts joins back when Close joins changed no row", async () => {
    const { game } = await started();
    const { saveHostSetting } = await import("./host-game-controls");
    const saving = saveHostSetting(
      "g1",
      { joinsClosed: true },
      { saved: "Joining closed.", failed: FAILED },
    );
    await waitFor(() => expect(game().joinsClosed).toBe(true));
    expect(h.writes[0]!.columns).toBe("id");
    await answerWrite(0, null, []);
    await expect(saving).resolves.toBe(false);
    expect(game().joinsClosed).toBe(false);
    expect(h.toast.error).toHaveBeenCalledWith(FAILED);
    expect(h.toast.success).not.toHaveBeenCalled();
  });

  it("says the success words once Close joins changed the row", async () => {
    const { game } = await started();
    const { saveHostSetting } = await import("./host-game-controls");
    const saving = saveHostSetting(
      "g1",
      { joinsClosed: true },
      { saved: "Joining closed.", failed: FAILED },
    );
    await answerWrite(0, null, [{ id: "g1" }]);
    await expect(saving).resolves.toBe(true);
    expect(game().joinsClosed).toBe(true);
    expect(h.toast.success).toHaveBeenCalledWith("Joining closed.");
    expect(h.toast.error).not.toHaveBeenCalled();
  });
});
