import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { gamePaymentChannelName, subscribeGamePaymentChanges } from "./game-payment-channel";

type Handler = (payload: { new?: unknown; old?: unknown }) => void;
type StatusHandler = (status: string, err?: Error) => void;

/**
 * A stand-in for the Supabase client that records channels and lets a test fire changes and channel statuses. Like
 * realtime-js 2.116, removeChannel takes the channel off the client's list at once, so a later channel() for the
 * same topic gets a new channel.
 */
function fakeClient() {
  const open = new Map<
    string,
    { handler: Handler; filter: string; options: unknown; onStatus?: StatusHandler }
  >();
  const created: string[] = [];
  const removed: string[] = [];
  const client = {
    channel(name: string, options?: unknown) {
      created.push(name);
      const ch = {
        name,
        on(_type: string, opts: { filter: string }, handler: Handler) {
          open.set(name, { handler, filter: opts.filter, options });
          return ch;
        },
        subscribe(onStatus?: StatusHandler) {
          const entry = open.get(name);
          if (entry) entry.onStatus = onStatus;
          return ch;
        },
      };
      return ch as never;
    },
    removeChannel(ch: unknown) {
      const { name } = ch as { name: string };
      removed.push(name);
      open.delete(name);
    },
  };
  const fire = (gameId: string, row: unknown, kind: "new" | "old" = "new") =>
    open.get(gamePaymentChannelName(gameId))?.handler({ [kind]: row });
  /** The server's answer to the join, or a drop: what realtime-js passes to subscribe's callback. */
  const status = (gameId: string, s: string) =>
    open.get(gamePaymentChannelName(gameId))?.onStatus?.(s);
  return { client, created, removed, open, fire, status };
}

describe("one payment channel per game (P2-6)", () => {
  it("roster rows on the same game share one channel, filtered by game", () => {
    const f = fakeClient();
    const offs = ["p1", "p2", "p3"].map((p) =>
      subscribeGamePaymentChanges("g1", p, () => {}, f.client),
    );
    expect(f.created).toEqual(["payment_submissions:roster:g1"]);
    expect(f.open.get("payment_submissions:roster:g1")?.filter).toBe("game_id=eq.g1");
    offs.forEach((off) => off());
  });

  it("tells only the row whose player changed", () => {
    const f = fakeClient();
    const a = vi.fn();
    const b = vi.fn();
    const offA = subscribeGamePaymentChanges("g1", "p1", a, f.client);
    const offB = subscribeGamePaymentChanges("g1", "p2", b, f.client);
    f.fire("g1", { game_id: "g1", player_id: "p2" });
    expect(a).not.toHaveBeenCalled();
    expect(b).toHaveBeenCalledTimes(1);
    f.fire("g1", { game_id: "other", player_id: "p1" });
    expect(a).not.toHaveBeenCalled();
    offA();
    offB();
  });

  it("a change it cannot route (no player id) makes every row re-check", () => {
    const f = fakeClient();
    const a = vi.fn();
    const b = vi.fn();
    const offA = subscribeGamePaymentChanges("g1", "p1", a, f.client);
    const offB = subscribeGamePaymentChanges("g1", "p2", b, f.client);
    f.fire("g1", { id: "x" }, "old");
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenCalledTimes(1);
    offA();
    offB();
  });

  it("closes the channel with its last row, and only then", () => {
    const f = fakeClient();
    const off1 = subscribeGamePaymentChanges("g1", "p1", () => {}, f.client);
    const off2 = subscribeGamePaymentChanges("g1", "p2", () => {}, f.client);
    off1();
    off1(); // calling twice is harmless
    expect(f.removed).toEqual([]);
    off2();
    expect(f.removed).toEqual(["payment_submissions:roster:g1"]);
    // A later row opens a fresh channel.
    const off3 = subscribeGamePaymentChanges("g1", "p1", () => {}, f.client);
    expect(f.created).toEqual(["payment_submissions:roster:g1", "payment_submissions:roster:g1"]);
    off3();
  });

  it("different games get different channels", () => {
    const f = fakeClient();
    const a = vi.fn();
    const offA = subscribeGamePaymentChanges("g1", "p1", a, f.client);
    const offB = subscribeGamePaymentChanges("g2", "p1", () => {}, f.client);
    expect(f.created).toEqual(["payment_submissions:roster:g1", "payment_submissions:roster:g2"]);
    f.fire("g2", { game_id: "g2", player_id: "p1" });
    expect(a).not.toHaveBeenCalled();
    offA();
    offB();
  });

  it("a channel opened again right after the game's last row left is a new one, and catches up too", () => {
    // A fee game's only row moves between "Awaiting payment" and the roster once its payment is verified: the old
    // row's cleanup removes the channel and the new row opens the game's channel again in the same commit.
    const f = fakeClient();
    const offOld = subscribeGamePaymentChanges("g1", "p1", () => {}, f.client);
    offOld();
    const heard = vi.fn();
    const offNew = subscribeGamePaymentChanges("g1", "p1", heard, f.client);
    expect(f.created).toEqual(["payment_submissions:roster:g1", "payment_submissions:roster:g1"]);
    f.status("g1", "SUBSCRIBED");
    expect(heard).toHaveBeenCalledTimes(1);
    f.fire("g1", { game_id: "g1", player_id: "p1" });
    expect(heard).toHaveBeenCalledTimes(2);
    offNew();
  });
});

describe("the roster payment channel catches up (open items: payment channel catch-up)", () => {
  it("waits for the changes to be live before it reports SUBSCRIBED", () => {
    const f = fakeClient();
    const off = subscribeGamePaymentChanges("g1", "p1", () => {}, f.client);
    expect(f.open.get("payment_submissions:roster:g1")?.options).toStrictEqual({
      config: { postgres_changes_options: { wait: true } },
    });
    off();
  });

  it("every row on the game reads again on every SUBSCRIBED, the first included, and on nothing else", () => {
    const f = fakeClient();
    const a = vi.fn();
    const b = vi.fn();
    const other = vi.fn();
    const offA = subscribeGamePaymentChanges("g1", "p1", a, f.client);
    const offB = subscribeGamePaymentChanges("g1", "p2", b, f.client);
    const offOther = subscribeGamePaymentChanges("g2", "p1", other, f.client);
    f.status("g1", "SUBSCRIBED");
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenCalledTimes(1);
    // A drop and its errors are no news; the rejoin after it is, since changes made meanwhile are not replayed.
    f.status("g1", "CHANNEL_ERROR");
    f.status("g1", "TIMED_OUT");
    f.status("g1", "CLOSED");
    expect(a).toHaveBeenCalledTimes(1);
    f.status("g1", "SUBSCRIBED");
    expect(a).toHaveBeenCalledTimes(2);
    expect(b).toHaveBeenCalledTimes(2);
    expect(other).not.toHaveBeenCalled();
    offA();
    offB();
    offOther();
  });

  it("two rows for the same player both read again, and a row that left does not", () => {
    const f = fakeClient();
    const first = vi.fn();
    const second = vi.fn();
    const gone = vi.fn();
    const off1 = subscribeGamePaymentChanges("g1", "p1", first, f.client);
    const off2 = subscribeGamePaymentChanges("g1", "p1", second, f.client);
    const offGone = subscribeGamePaymentChanges("g1", "p2", gone, f.client);
    offGone();
    f.status("g1", "SUBSCRIBED");
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);
    expect(gone).not.toHaveBeenCalled();
    off1();
    off2();
  });
});

describe("one payment channel per game (P2-6), the page", () => {
  it("the game page no longer opens a channel per roster row", () => {
    // The roster row moved out of the route into its own component (P2-6 slice 2).
    const route = readFileSync("src/routes/games.$gameId.index.tsx", "utf8");
    const src = readFileSync("src/components/game-detail/RosterPlayerRow.tsx", "utf8");
    expect(route).not.toContain("payment_submissions:${req.game_id}:${req.player_id}");
    expect(src).not.toContain("payment_submissions:${req.game_id}:${req.player_id}");
    expect(src).toContain("subscribeGamePaymentChanges(req.game_id, req.player_id");
  });
});
