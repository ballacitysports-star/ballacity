import { describe, expect, it } from "vitest";
import type { JoinRequest } from "./payments";
import { markReviewed } from "./optimistic-review";
import { removePlayerRows, undoRemoval } from "./optimistic-removal";
import { claimLocalWrite, claimNewestRead, newReadOrder } from "./read-order";

const AT = "2026-11-28T12:00:00.000Z";

function req(id: string, playerId = `p-${id}`): JoinRequest {
  return {
    id,
    game_id: "g1",
    player_id: playerId,
    host_id: "h1",
    status: "pending",
    message: null,
    reviewer_notes: null,
    created_at: "2026-11-28T10:00:00.000Z",
    reviewed_at: null,
  };
}

const ids = (rows: JoinRequest[]) => rows.map((r) => r.id);

/**
 * The page's host request state with the same steps the game page takes: a removal claims a write
 * number and takes the player's rows out, its undo puts back what it took out, a tap claims a
 * write number and marks one row, and a read lands only if it is the newest.
 */
function hostList(initial: JoinRequest[]) {
  const order = newReadOrder();
  let rows = initial;
  return {
    get rows() {
      return rows;
    },
    sendRead: () => ++order.sent,
    answer(readNo: number, serverRows: JoinRequest[]) {
      if (claimNewestRead(order, readNo)) rows = serverRows;
    },
    remove(playerId: string) {
      claimLocalWrite(order);
      const cut = removePlayerRows(rows, playerId);
      rows = cut.rows;
      const removed = cut.removed;
      return () => {
        rows = undoRemoval(rows, removed);
      };
    },
    tap(reqId: string, status: "approved" | "rejected") {
      claimLocalWrite(order);
      rows = markReviewed(rows, reqId, status, AT).rows;
    },
  };
}

describe("removePlayerRows and undoRemoval", () => {
  it("takes out every row of the player and keeps where each stood", () => {
    const { rows, removed } = removePlayerRows(
      [req("a"), req("b", "p-x"), req("c"), req("d", "p-x")],
      "p-x",
    );
    expect(ids(rows)).toEqual(["a", "c"]);
    expect(removed).toEqual([
      { row: req("b", "p-x"), index: 1 },
      { row: req("d", "p-x"), index: 3 },
    ]);
  });

  it("puts the rows back where they stood", () => {
    const start = [req("a"), req("b", "p-x"), req("c"), req("d", "p-x")];
    const { rows, removed } = removePlayerRows(start, "p-x");
    expect(undoRemoval(rows, removed)).toEqual(start);
  });

  it("puts a row whose place is past the end at the end", () => {
    expect(ids(undoRemoval([req("a")], [{ row: req("z"), index: 5 }]))).toEqual(["a", "z"]);
  });

  it("does not put back a row whose id is in the list again", () => {
    const rows = [req("b"), req("a")];
    expect(undoRemoval(rows, [{ row: req("a"), index: 0 }])).toBe(rows);
  });

  it("changes nothing when the removal took nothing out", () => {
    const start = [req("a"), req("b")];
    const { rows, removed } = removePlayerRows(start, "p-none");
    expect(removed).toEqual([]);
    expect(undoRemoval(rows, removed)).toBe(rows);
  });
});

describe("optimistic removal against reads and taps", () => {
  it("drops a read sent before the removal, so it cannot show the player again", () => {
    const list = hostList([req("a"), req("b")]);
    const early = list.sendRead();
    list.remove("p-a");
    list.answer(early, [req("a"), req("b")]);
    expect(ids(list.rows)).toEqual(["b"]);
  });

  it("puts back the removed rows when nothing else changed", () => {
    const list = hostList([req("a"), req("b"), req("c")]);
    const undo = list.remove("p-b");
    undo();
    expect(list.rows).toEqual([req("a"), req("b"), req("c")]);
  });

  it("keeps a read that landed after the removal, with no duplicate of the removed row", () => {
    const list = hostList([req("a"), req("b")]);
    const undo = list.remove("p-a");
    const late = list.sendRead();
    // The removal failed, so the server still has row a, and a new request c has arrived.
    list.answer(late, [req("c"), req("a"), req("b")]);
    undo();
    expect(ids(list.rows)).toEqual(["c", "a", "b"]);
  });

  it("keeps a tap on another row made between the removal and the undo", () => {
    const list = hostList([req("a"), req("b")]);
    const undo = list.remove("p-a");
    list.tap("b", "approved");
    undo();
    expect(ids(list.rows)).toEqual(["a", "b"]);
    expect(list.rows[1]).toMatchObject({ status: "approved", reviewed_at: AT });
  });

  it("keeps a read sent before the removal dropped after the undo, while a later read lands", () => {
    const list = hostList([req("a"), req("b")]);
    const early = list.sendRead();
    const undo = list.remove("p-a");
    undo();
    list.answer(early, [req("b")]);
    expect(ids(list.rows)).toEqual(["a", "b"]);
    // The page's re-read after the removal takes a fresh number, so its answer lands.
    const reread = list.sendRead();
    list.answer(reread, [req("a"), req("b"), req("c")]);
    expect(ids(list.rows)).toEqual(["a", "b", "c"]);
  });
});
