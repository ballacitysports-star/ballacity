import { describe, expect, it } from "vitest";
import { claimNewestRead, newReadOrder } from "./read-order";
import { actOnRow } from "./request-row-action";

type Row = { id: string; status: string };
const row = (id: string, status = "pending"): Row => ({ id, status });
const shown = (rows: Row[]) => rows.map((r) => `${r.id}:${r.status}`);

/**
 * A list held the way the page holds it: its rows change through a function of the rows as they are, reads are
 * numbered as they are sent, and an answer replaces the rows only if no newer one has (read-order.ts). `log`
 * keeps the order of what the action did.
 */
function list(start: Row[]) {
  const order = newReadOrder();
  let rows = start;
  const log: string[] = [];
  return {
    get rows() {
      return rows;
    },
    log,
    setRows: (update: (rows: Row[]) => Row[]) => {
      rows = update(rows);
      log.push("rows");
    },
    claim: () => {
      claimNewestRead(order, ++order.sent);
      log.push("claim");
    },
    reread: () => {
      log.push("reread");
    },
    sendRead: () => ++order.sent,
    /** A read's answer: the server's rows, as new objects. */
    answer(readNo: number, serverRows: Row[]) {
      if (claimNewestRead(order, readNo)) rows = serverRows;
    },
  };
}

/** An action that stays out until the test saves or refuses it. */
function action(log: string[]) {
  let save!: () => void;
  let refuse!: (e: Error) => void;
  const act = () => {
    log.push("act");
    return new Promise<void>((resolve, reject) => {
      save = resolve;
      refuse = reject;
    });
  };
  return { act, save: () => save(), refuse: (e: Error) => refuse(e) };
}

describe("actOnRow", () => {
  it("claims its place ahead of the reads that are out, shows the outcome at once, and reads again once saved", async () => {
    const held = list([row("a"), row("b")]);
    const { act, save } = action(held.log);
    const a = held.rows[0];
    const done = actOnRow({ ...held, row: a, to: { ...a, status: "approved" }, act });
    expect(shown(held.rows)).toEqual(["a:approved", "b:pending"]);
    // The claim first: a read sent before the tap must not land after it. And no read before the save: one
    // sent earlier could be answered from before the change.
    expect(held.log).toEqual(["claim", "rows", "act"]);
    save();
    await done;
    expect(held.log).toEqual(["claim", "rows", "act", "reread"]);
    expect(shown(held.rows)).toEqual(["a:approved", "b:pending"]);
  });

  it("is not put back by the answer of a read that was out at the tap", async () => {
    const held = list([row("a"), row("b")]);
    const { act, save } = action(held.log);
    const a = held.rows[0];
    const before = held.sendRead();
    const done = actOnRow({ ...held, row: a, to: { ...a, status: "approved" }, act });
    held.answer(before, [row("a"), row("b")]);
    expect(shown(held.rows)).toEqual(["a:approved", "b:pending"]);
    save();
    await done;
    // The read sent after it lands, with whatever the earlier one was dropped with.
    held.answer(held.sendRead(), [row("c"), row("a", "approved"), row("b")]);
    expect(shown(held.rows)).toEqual(["c:pending", "a:approved", "b:pending"]);
  });

  it("puts back only its own row when the action fails, and reads again", async () => {
    const held = list([row("a"), row("b")]);
    const { act, refuse } = action(held.log);
    const [a, b] = held.rows;
    const done = actOnRow({ ...held, row: a, to: { ...a, status: "approved" }, act });
    // Meanwhile the host declines the other player, and that one is saved.
    await actOnRow({ ...held, row: b, to: { ...b, status: "rejected" }, act: async () => {} });
    refuse(new Error("not allowed"));
    await expect(done).rejects.toThrow("not allowed");
    expect(shown(held.rows)).toEqual(["a:pending", "b:rejected"]);
    // Read again all the same: a read the tap dropped may have carried a new request.
    expect(held.log.filter((x) => x === "reread")).toHaveLength(2);
  });

  it("leaves the row to a read that has replaced it since the tap", async () => {
    const held = list([row("a"), row("b")]);
    const { act, refuse } = action(held.log);
    const a = held.rows[0];
    const done = actOnRow({ ...held, row: a, to: { ...a, status: "approved" }, act });
    // The approval was saved after all, though the call is about to throw (a dropped connection): a read sent
    // after the tap holds the server's row.
    held.answer(held.sendRead(), [row("a", "approved"), row("b")]);
    refuse(new Error("offline"));
    await expect(done).rejects.toThrow("offline");
    expect(shown(held.rows)).toEqual(["a:approved", "b:pending"]);
  });

  it("puts a row it took out back in its place when the action fails", async () => {
    const held = list([row("a"), row("b"), row("c")]);
    const { act, refuse } = action(held.log);
    const done = actOnRow({ ...held, row: held.rows[1], to: null, act });
    expect(shown(held.rows)).toEqual(["a:pending", "c:pending"]);
    refuse(new Error("offline"));
    await expect(done).rejects.toThrow("offline");
    expect(shown(held.rows)).toEqual(["a:pending", "b:pending", "c:pending"]);
    expect(held.log.at(-1)).toBe("reread");
  });

  it("does not add the row twice when a read brought it back before the action failed", async () => {
    const held = list([row("a"), row("b")]);
    const { act, refuse } = action(held.log);
    const done = actOnRow({ ...held, row: held.rows[0], to: null, act });
    held.answer(held.sendRead(), [row("a"), row("b")]);
    refuse(new Error("offline"));
    await expect(done).rejects.toThrow("offline");
    expect(shown(held.rows)).toEqual(["a:pending", "b:pending"]);
  });

  it("puts the row at the end when the list has grown shorter than its place", async () => {
    const held = list([row("a"), row("b"), row("c")]);
    const { act, refuse } = action(held.log);
    const done = actOnRow({ ...held, row: held.rows[2], to: null, act });
    // A read sent after the tap landed without the row. Had the removal been saved after all, the row would be
    // back until the read after the action answers: the undo cannot tell the two apart (optimistic-removal.ts).
    held.answer(held.sendRead(), [row("a")]);
    refuse(new Error("offline"));
    await expect(done).rejects.toThrow("offline");
    expect(shown(held.rows)).toEqual(["a:pending", "c:pending"]);
  });

  it("changes nothing for a row that was not in the list at the tap", async () => {
    const held = list([row("b")]);
    const gone = row("a");
    const fails = () => Promise.reject(new Error("offline"));
    await expect(actOnRow({ ...held, row: gone, to: null, act: fails })).rejects.toThrow("offline");
    await expect(
      actOnRow({ ...held, row: gone, to: { ...gone, status: "approved" }, act: fails }),
    ).rejects.toThrow("offline");
    expect(shown(held.rows)).toEqual(["b:pending"]);
  });
});
