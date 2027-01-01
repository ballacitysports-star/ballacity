// @vitest-environment jsdom
/**
 * useMyJoinRequests: the join requests Me shows. Its Upcoming list rests on the member's own requests, and must
 * neither wait for the requests to their games, nor say "couldn't load" once the rows of a read sent after the
 * failed one are in. Its Requests tab shows both lists, and must not say there are none before each has been
 * answered for: by the read that was asked for, or by rows from a read sent after it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, renderHook } from "@testing-library/react";
import type { JoinRequest } from "@/lib/payments";

type Deferred<T> = { resolve: (v: T) => void; reject: (e: unknown) => void };

const reads = vi.hoisted(() => ({
  mine: [] as Array<{ resolve: (v: unknown) => void; reject: (e: unknown) => void }>,
  hosted: [] as Array<{ resolve: (v: unknown) => void; reject: (e: unknown) => void }>,
}));

vi.mock("@/lib/payments", () => {
  const out = (list: Array<Deferred<unknown>>) => () =>
    new Promise((resolve, reject) => {
      list.push({ resolve, reject });
    });
  return { listMyJoinRequests: out(reads.mine), listHostJoinRequests: out(reads.hosted) };
});

import { actOnRow } from "@/lib/request-row-action";
import { useMyJoinRequests } from "./use-my-join-requests";

const row = (id: string, game = "g1"): JoinRequest => ({
  id,
  game_id: game,
  player_id: "u1",
  host_id: "h1",
  status: "pending",
  message: null,
  reviewer_notes: null,
  created_at: "2026-01-01T00:00:00Z",
  reviewed_at: null,
});

/** Lets the hook's awaits run after a read was answered. */
const settle = () => act(async () => {});
const mine = (n: number) => reads.mine[n - 1] as Deferred<JoinRequest[]>;
const hosted = (n: number) => reads.hosted[n - 1] as Deferred<JoinRequest[]>;
const ids = (rows: JoinRequest[]) => rows.map((r) => r.id);

beforeEach(() => {
  reads.mine.length = 0;
  reads.hosted.length = 0;
});
afterEach(cleanup);

describe("useMyJoinRequests", () => {
  it("reads the member's own requests and the requests to their games on mount", async () => {
    const { result } = renderHook(() => useMyJoinRequests("u1"));
    expect(reads.mine).toHaveLength(1);
    expect(reads.hosted).toHaveLength(1);
    expect(result.current.requestsLoading).toBe(true);
    expect(result.current.myRequestsLoading).toBe(true);

    mine(1).resolve([row("m1")]);
    hosted(1).resolve([row("h1")]);
    await settle();
    expect(ids(result.current.myRequests)).toEqual(["m1"]);
    expect(ids(result.current.hostRequests)).toEqual(["h1"]);
    expect(result.current.requestsLoading).toBe(false);
    expect(result.current.myRequestsLoading).toBe(false);
    expect(result.current.myRequestsFailed).toBe(false);
  });

  it("sends nothing while nobody is signed in", async () => {
    renderHook(() => useMyJoinRequests(undefined));
    await settle();
    expect(reads.mine).toHaveLength(0);
    expect(reads.hosted).toHaveLength(0);
  });

  describe("the member's own requests, which the Upcoming list rests on", () => {
    it("are in as soon as their read answers, while the requests to their games are still out", async () => {
      const { result } = renderHook(() => useMyJoinRequests("u1"));
      mine(1).resolve([row("m1")]);
      await settle();
      expect(ids(result.current.myRequests)).toEqual(["m1"]);
      expect(result.current.myRequestsLoading).toBe(false);
      // The Requests tab shows both lists, and still waits for the other one.
      expect(result.current.requestsLoading).toBe(true);

      hosted(1).resolve([]);
      await settle();
      expect(result.current.requestsLoading).toBe(false);
    });

    it("are in once a read sent behind the scenes answers, though the first read never does", async () => {
      const { result } = renderHook(() => useMyJoinRequests("u1"));
      // The live channel joins and reads again; the read sent on mount has stalled.
      act(() => void result.current.refresh({ silent: true }));
      expect(reads.mine).toHaveLength(2);
      mine(2).resolve([row("m2")]);
      hosted(2).resolve([]);
      await settle();
      expect(ids(result.current.myRequests)).toEqual(["m2"]);
      expect(result.current.myRequestsLoading).toBe(false);
      expect(result.current.myRequestsFailed).toBe(false);
    });

    it("say so when their read failed, and stop waiting", async () => {
      const { result } = renderHook(() => useMyJoinRequests("u1"));
      mine(1).reject(new Error("offline"));
      hosted(1).resolve([row("h1")]);
      await settle();
      expect(result.current.myRequestsFailed).toBe(true);
      expect(result.current.myRequestsLoading).toBe(false);
      // The other list is not thrown away with it.
      expect(ids(result.current.hostRequests)).toEqual(["h1"]);
      expect(result.current.requestsLoading).toBe(false);
    });

    it("are not touched by a failed read of the requests to their games", async () => {
      const { result } = renderHook(() => useMyJoinRequests("u1"));
      mine(1).resolve([row("m1")]);
      hosted(1).reject(new Error("offline"));
      await settle();
      expect(ids(result.current.myRequests)).toEqual(["m1"]);
      expect(result.current.myRequestsFailed).toBe(false);
      expect(result.current.hostRequests).toEqual([]);
      expect(result.current.requestsLoading).toBe(false);
    });

    it("count as out again while Try again reads them, without the line about the read that failed", async () => {
      const { result } = renderHook(() => useMyJoinRequests("u1"));
      mine(1).reject(new Error("offline"));
      hosted(1).resolve([]);
      await settle();
      expect(result.current.myRequestsFailed).toBe(true);

      act(() => void result.current.refresh());
      expect(result.current.myRequestsLoading).toBe(true);
      expect(result.current.myRequestsFailed).toBe(false);
      expect(result.current.requestsLoading).toBe(true);

      mine(2).resolve([row("m1")]);
      hosted(2).resolve([]);
      await settle();
      expect(ids(result.current.myRequests)).toEqual(["m1"]);
      expect(result.current.myRequestsLoading).toBe(false);
      expect(result.current.myRequestsFailed).toBe(false);
    });

    it("keep waiting for Try again's read when an older read answers late", async () => {
      const { result } = renderHook(() => useMyJoinRequests("u1"));
      // The first read is still out when the member taps Try again.
      act(() => void result.current.refresh());
      expect(reads.mine).toHaveLength(2);
      mine(1).reject(new Error("timed out"));
      await settle();
      // What the older read was sent for is not what the wait is for, and its failure is not this try's.
      expect(result.current.myRequestsLoading).toBe(true);
      expect(result.current.myRequestsFailed).toBe(false);

      mine(2).resolve([row("m1")]);
      await settle();
      expect(result.current.myRequestsLoading).toBe(false);
      expect(result.current.myRequestsFailed).toBe(false);
      expect(ids(result.current.myRequests)).toEqual(["m1"]);
    });

    it("do not bring an earlier failure back when an older read brings its rows during Try again", async () => {
      const { result } = renderHook(() => useMyJoinRequests("u1"));
      // The first read is still out; one sent behind the scenes fails, and the list says so.
      act(() => void result.current.refresh({ silent: true }));
      mine(2).reject(new Error("offline"));
      await settle();
      expect(result.current.myRequestsFailed).toBe(true);

      act(() => void result.current.refresh());
      expect(result.current.myRequestsFailed).toBe(false);
      // The first read answers at last: its rows are older than the read that failed.
      mine(1).resolve([row("old")]);
      await settle();
      expect(ids(result.current.myRequests)).toEqual(["old"]);
      expect(result.current.myRequestsFailed).toBe(false);
      expect(result.current.myRequestsLoading).toBe(true);

      mine(3).resolve([row("m1")]);
      await settle();
      expect(ids(result.current.myRequests)).toEqual(["m1"]);
      expect(result.current.myRequestsLoading).toBe(false);
    });
  });

  describe("the Requests tab, which shows both lists", () => {
    it("keeps waiting for Try again's reads when the first reads fail late", async () => {
      const { result } = renderHook(() => useMyJoinRequests("u1"));
      act(() => void result.current.refresh());
      mine(1).reject(new Error("timed out"));
      hosted(1).reject(new Error("timed out"));
      await settle();
      // Nothing has been read yet: "no requests" would be a guess.
      expect(result.current.requestsLoading).toBe(true);

      mine(2).resolve([row("m1")]);
      hosted(2).resolve([row("h1")]);
      await settle();
      expect(result.current.requestsLoading).toBe(false);
      expect(ids(result.current.hostRequests)).toEqual(["h1"]);
    });

    it("has its lists once a read sent behind the scenes brings them, though the read asked for never answers", async () => {
      const { result } = renderHook(() => useMyJoinRequests("u1"));
      mine(1).resolve([]);
      hosted(1).resolve([]);
      await settle();
      // Try again: the member's own requests answer, the requests to their games stall.
      act(() => void result.current.refresh());
      mine(2).resolve([row("m1")]);
      await settle();
      expect(result.current.requestsLoading).toBe(true);

      // A live change reads both again, and both answer.
      act(() => void result.current.refresh({ silent: true }));
      mine(3).resolve([row("m1")]);
      hosted(3).resolve([row("h1")]);
      await settle();
      expect(ids(result.current.hostRequests)).toEqual(["h1"]);
      expect(result.current.requestsLoading).toBe(false);
    });

    it("goes on waiting for the read asked for when one sent behind the scenes fails", async () => {
      const { result } = renderHook(() => useMyJoinRequests("u1"));
      // The live channel joins and reads again. That read fails while the one sent on mount is still out.
      act(() => void result.current.refresh({ silent: true }));
      mine(2).reject(new Error("offline"));
      hosted(2).reject(new Error("offline"));
      await settle();
      // Nothing has been read: with both lists empty the tab would say there are no requests.
      expect(result.current.requestsLoading).toBe(true);
      // The Upcoming list has its answer: the newest read of the member's own requests failed, and it says so.
      expect(result.current.myRequestsLoading).toBe(false);
      expect(result.current.myRequestsFailed).toBe(true);

      mine(1).resolve([row("m1")]);
      hosted(1).resolve([row("h1")]);
      await settle();
      expect(result.current.requestsLoading).toBe(false);
    });

    it("takes an older read's rows while it waits for Try again's", async () => {
      const { result } = renderHook(() => useMyJoinRequests("u1"));
      act(() => void result.current.refresh());
      mine(1).resolve([row("m1")]);
      hosted(1).resolve([row("h1")]);
      await settle();
      // The page shows the rows it has. The wait is for the read that was asked for.
      expect(ids(result.current.myRequests)).toEqual(["m1"]);
      expect(ids(result.current.hostRequests)).toEqual(["h1"]);
      expect(result.current.requestsLoading).toBe(true);

      // Each list counts from the read that was asked for: the older read's answer stands for neither.
      mine(2).resolve([row("m2")]);
      await settle();
      expect(result.current.requestsLoading).toBe(true);
      hosted(2).resolve([row("h2")]);
      await settle();
      expect(ids(result.current.hostRequests)).toEqual(["h2"]);
      expect(result.current.requestsLoading).toBe(false);
    });
  });

  describe("the requests to their games, which the Requests tab speaks of by themselves", () => {
    it("are in, or failed, whatever became of the member's own", async () => {
      const { result } = renderHook(() => useMyJoinRequests("u1"));
      expect(result.current.hostRequestsLoading).toBe(true);
      hosted(1).reject(new Error("offline"));
      await settle();
      expect(result.current.hostRequestsLoading).toBe(false);
      expect(result.current.hostRequestsFailed).toBe(true);
      // The member's own requests are still to come, and did not fail.
      expect(result.current.myRequestsLoading).toBe(true);
      expect(result.current.myRequestsFailed).toBe(false);

      // Try again: to come once more, not failed, and then in.
      act(() => void result.current.refresh());
      expect(result.current.hostRequestsLoading).toBe(true);
      expect(result.current.hostRequestsFailed).toBe(false);
      hosted(2).resolve([row("h1")]);
      mine(2).reject(new Error("offline"));
      await settle();
      expect(ids(result.current.hostRequests)).toEqual(["h1"]);
      expect(result.current.hostRequestsLoading).toBe(false);
      expect(result.current.hostRequestsFailed).toBe(false);
      expect(result.current.myRequestsFailed).toBe(true);
    });

    it("keep their rows when a later read fails, and an older failure changes nothing", async () => {
      const { result } = renderHook(() => useMyJoinRequests("u1"));
      hosted(1).resolve([row("h1")]);
      await settle();
      act(() => void result.current.refresh({ silent: true }));
      act(() => void result.current.refresh({ silent: true }));
      hosted(3).resolve([row("h2")]);
      await settle();
      hosted(2).reject(new Error("offline"));
      await settle();
      expect(result.current.hostRequestsFailed).toBe(false);

      act(() => void result.current.refresh({ silent: true }));
      hosted(4).reject(new Error("offline"));
      await settle();
      expect(ids(result.current.hostRequests)).toEqual(["h2"]);
      expect(result.current.hostRequestsFailed).toBe(true);
      expect(result.current.hostRequestsLoading).toBe(false);
    });

    it("keep waiting for Try again's read when an older read fails late", async () => {
      const { result } = renderHook(() => useMyJoinRequests("u1"));
      act(() => void result.current.refresh());
      hosted(1).reject(new Error("timed out"));
      await settle();
      expect(result.current.hostRequestsLoading).toBe(true);
      expect(result.current.hostRequestsFailed).toBe(false);
    });

    it("carry no failure over to the next member, whose own are still to come", async () => {
      const { result, rerender } = renderHook(({ id }) => useMyJoinRequests(id), {
        initialProps: { id: "u1" as string | undefined },
      });
      hosted(1).reject(new Error("offline"));
      await settle();
      expect(result.current.hostRequestsFailed).toBe(true);

      rerender({ id: "u2" });
      await settle();
      expect(result.current.hostRequestsFailed).toBe(false);
      expect(result.current.hostRequestsLoading).toBe(true);
    });
  });

  describe("a row's action on the Requests tab, made while a read is out", () => {
    const approved = (r: JoinRequest): JoinRequest => ({ ...r, status: "approved" });
    type Hook = { current: ReturnType<typeof useMyJoinRequests> };
    /** The row's action as the Requests tab makes it (actOnRow): the tap's claim, the change, then a read. */
    const tap = (
      hook: Hook,
      list: "mine" | "hosted",
      r: JoinRequest,
      to: JoinRequest | null,
      act: () => Promise<unknown> = async () => {},
    ) =>
      actOnRow({
        row: r,
        to,
        setRows: list === "mine" ? hook.current.setMyRequests : hook.current.setHostRequests,
        claim: () => hook.current.claimWrite(list),
        act,
        reread: () => void hook.current.refresh({ silent: true }),
      });
    const statuses = (rows: JoinRequest[]) => rows.map((r) => `${r.id}:${r.status}`);

    it("is not put back by that read's older answer, which still ends the tab's wait", async () => {
      const { result } = renderHook(() => useMyJoinRequests("u1"));
      const h1 = row("h1");
      mine(1).resolve([]);
      hosted(1).resolve([h1]);
      await settle();
      // "Try again" is out, on a slow connection, when the host approves the player.
      act(() => void result.current.refresh());
      expect(result.current.requestsLoading).toBe(true);
      await act(() => tap(result, "hosted", h1, approved(h1)));
      expect(statuses(result.current.hostRequests)).toEqual(["h1:approved"]);
      // The read after the action was sent.
      expect(reads.hosted).toHaveLength(3);

      // The read that was out answers with the row as it was before the approval.
      hosted(2).resolve([h1]);
      mine(2).resolve([]);
      await settle();
      expect(statuses(result.current.hostRequests)).toEqual(["h1:approved"]);
      // It was the read asked for: answered, so the tab waits no longer.
      expect(result.current.requestsLoading).toBe(false);

      // The read sent after the approval lands, with what the dropped one carried too.
      hosted(3).resolve([row("h2"), approved(h1)]);
      mine(3).resolve([]);
      await settle();
      expect(statuses(result.current.hostRequests)).toEqual(["h2:pending", "h1:approved"]);
    });

    it("keeps a cancelled request out of the member's own list, and ends the Upcoming list's wait", async () => {
      const { result } = renderHook(() => useMyJoinRequests("u1"));
      const [m1, m2] = [row("m1"), row("m2")];
      mine(1).resolve([m1, m2]);
      hosted(1).resolve([]);
      await settle();
      act(() => void result.current.refresh());
      await act(() => tap(result, "mine", m1, null));
      expect(ids(result.current.myRequests)).toEqual(["m2"]);

      mine(2).resolve([m1, m2]);
      hosted(2).resolve([]);
      await settle();
      expect(ids(result.current.myRequests)).toEqual(["m2"]);
      expect(result.current.myRequestsLoading).toBe(false);
      expect(result.current.myRequestsFailed).toBe(false);
      expect(result.current.requestsLoading).toBe(false);
    });

    it("drops only its own list's older answer: the other list's still lands", async () => {
      const { result } = renderHook(() => useMyJoinRequests("u1"));
      const h1 = row("h1");
      mine(1).resolve([row("m1")]);
      hosted(1).resolve([h1]);
      await settle();
      act(() => void result.current.refresh());
      await act(() => tap(result, "hosted", h1, approved(h1)));

      mine(2).resolve([row("m1"), row("m2")]);
      hosted(2).resolve([h1]);
      await settle();
      expect(ids(result.current.myRequests)).toEqual(["m1", "m2"]);
      expect(statuses(result.current.hostRequests)).toEqual(["h1:approved"]);
    });

    it("puts the row back when the action fails, and takes the read sent after it", async () => {
      const { result } = renderHook(() => useMyJoinRequests("u1"));
      const h1 = row("h1");
      mine(1).resolve([]);
      hosted(1).resolve([h1]);
      await settle();
      act(() => void result.current.refresh());
      const refused = () => Promise.reject(new Error("not allowed"));
      await act(async () => {
        await tap(result, "hosted", h1, approved(h1), refused).catch(() => {});
      });
      expect(statuses(result.current.hostRequests)).toEqual(["h1:pending"]);
      expect(reads.hosted).toHaveLength(3);

      // The read that was out is dropped all the same; the one sent after the failure brings what it carried.
      hosted(2).resolve([row("h2"), h1]);
      mine(2).resolve([]);
      await settle();
      expect(statuses(result.current.hostRequests)).toEqual(["h1:pending"]);
      hosted(3).resolve([row("h2"), h1]);
      mine(3).resolve([]);
      await settle();
      expect(statuses(result.current.hostRequests)).toEqual(["h2:pending", "h1:pending"]);
    });

    it("goes on saying the requests could not be read: the member's change brought no rows", async () => {
      const { result } = renderHook(() => useMyJoinRequests("u1"));
      const m1 = row("m1");
      mine(1).resolve([m1]);
      hosted(1).resolve([]);
      await settle();
      // A read behind the scenes fails: the member asked to join another game elsewhere, and it is not in yet.
      act(() => void result.current.refresh({ silent: true }));
      mine(2).reject(new Error("offline"));
      hosted(2).resolve([]);
      await settle();
      expect(result.current.myRequestsFailed).toBe(true);

      // "Try again" is out when the member cancels the one request the list holds; the cancel is still out too.
      act(() => void result.current.refresh());
      let save!: () => void;
      let cancelled!: Promise<void>;
      act(() => {
        cancelled = tap(result, "mine", m1, null, () => new Promise<void>((done) => (save = done)));
      });
      expect(ids(result.current.myRequests)).toEqual([]);

      // "Try again" fails as well. The list is empty by the member's own doing, not by a read: it must not go
      // on to say that nothing is coming up.
      mine(3).reject(new Error("offline"));
      hosted(3).resolve([]);
      await settle();
      expect(result.current.myRequestsLoading).toBe(false);
      expect(result.current.myRequestsFailed).toBe(true);

      // The cancel is saved, and the read sent after it brings the rows: said no longer.
      await act(async () => {
        save();
        await cancelled;
      });
      expect(reads.mine).toHaveLength(4);
      mine(4).resolve([row("m2")]);
      hosted(4).resolve([]);
      await settle();
      expect(ids(result.current.myRequests)).toEqual(["m2"]);
      expect(result.current.myRequestsFailed).toBe(false);
    });

    it("keeps that line when the read that was out brings rows it cannot take", async () => {
      const { result } = renderHook(() => useMyJoinRequests("u1"));
      const m1 = row("m1");
      mine(1).resolve([m1]);
      hosted(1).resolve([]);
      await settle();
      act(() => void result.current.refresh({ silent: true }));
      mine(2).reject(new Error("offline"));
      hosted(2).resolve([]);
      await settle();
      act(() => void result.current.refresh());
      await act(() => tap(result, "mine", m1, null));

      // "Try again" answers with the list as it was before the cancel: not taken, so the rows shown are still
      // those from before the read that failed.
      mine(3).resolve([m1, row("m2")]);
      hosted(3).resolve([]);
      await settle();
      expect(ids(result.current.myRequests)).toEqual([]);
      expect(result.current.myRequestsFailed).toBe(true);

      mine(4).resolve([row("m2")]);
      hosted(4).resolve([]);
      await settle();
      expect(ids(result.current.myRequests)).toEqual(["m2"]);
      expect(result.current.myRequestsFailed).toBe(false);
    });

    it("says so when the read sent after the action fails", async () => {
      const { result } = renderHook(() => useMyJoinRequests("u1"));
      const m1 = row("m1");
      mine(1).resolve([m1]);
      hosted(1).resolve([]);
      await settle();
      await act(() => tap(result, "mine", m1, null));
      expect(reads.mine).toHaveLength(2);
      mine(2).reject(new Error("offline"));
      hosted(2).resolve([]);
      await settle();
      // The rows on screen may be out of date: the Upcoming list says it could not read them.
      expect(ids(result.current.myRequests)).toEqual([]);
      expect(result.current.myRequestsFailed).toBe(true);
    });
  });

  describe("a read sent behind the scenes", () => {
    it("shows nothing of itself: the lists stay, and neither wait starts again", async () => {
      const { result } = renderHook(() => useMyJoinRequests("u1"));
      mine(1).resolve([row("m1")]);
      hosted(1).resolve([row("h1")]);
      await settle();

      act(() => void result.current.refresh({ silent: true }));
      expect(reads.mine).toHaveLength(2);
      expect(result.current.requestsLoading).toBe(false);
      expect(result.current.myRequestsLoading).toBe(false);
      expect(ids(result.current.myRequests)).toEqual(["m1"]);
      expect(ids(result.current.hostRequests)).toEqual(["h1"]);

      mine(2).resolve([row("m2")]);
      hosted(2).resolve([row("h2")]);
      await settle();
      expect(ids(result.current.myRequests)).toEqual(["m2"]);
      expect(ids(result.current.hostRequests)).toEqual(["h2"]);
      expect(result.current.requestsLoading).toBe(false);
      expect(result.current.myRequestsLoading).toBe(false);
    });

    it("leaves the line about a failed read up until it has answered", async () => {
      const { result } = renderHook(() => useMyJoinRequests("u1"));
      mine(1).reject(new Error("offline"));
      hosted(1).resolve([]);
      await settle();
      expect(result.current.myRequestsFailed).toBe(true);

      act(() => void result.current.refresh({ silent: true }));
      expect(result.current.myRequestsFailed).toBe(true);
      expect(result.current.myRequestsLoading).toBe(false);

      mine(2).resolve([row("m1")]);
      await settle();
      expect(result.current.myRequestsFailed).toBe(false);
      expect(ids(result.current.myRequests)).toEqual(["m1"]);
    });
  });

  describe("reads that answer out of order", () => {
    it("never let an older answer replace a newer one", async () => {
      const { result } = renderHook(() => useMyJoinRequests("u1"));
      act(() => void result.current.refresh({ silent: true }));
      mine(2).resolve([row("new")]);
      hosted(2).resolve([row("new-h")]);
      await settle();
      mine(1).resolve([row("old")]);
      hosted(1).resolve([row("old-h")]);
      await settle();
      expect(ids(result.current.myRequests)).toEqual(["new"]);
      expect(ids(result.current.hostRequests)).toEqual(["new-h"]);
      expect(result.current.requestsLoading).toBe(false);
    });

    it("keep saying a newer read failed when an older one brings its rows", async () => {
      const { result } = renderHook(() => useMyJoinRequests("u1"));
      act(() => void result.current.refresh({ silent: true }));
      // The newer read failed: whatever prompted it is not in the rows.
      mine(2).reject(new Error("offline"));
      await settle();
      expect(result.current.myRequestsFailed).toBe(true);
      // The older one still brings what it read, and the list still says it may be missing something.
      mine(1).resolve([row("old")]);
      await settle();
      expect(ids(result.current.myRequests)).toEqual(["old"]);
      expect(result.current.myRequestsFailed).toBe(true);

      // A read sent after the failed one clears it.
      act(() => void result.current.refresh({ silent: true }));
      mine(3).resolve([row("newest")]);
      await settle();
      expect(ids(result.current.myRequests)).toEqual(["newest"]);
      expect(result.current.myRequestsFailed).toBe(false);
    });
  });

  describe("another member signing in on the same page", () => {
    it("empties the lists, reads for the new member and drops the answers still out for the old one", async () => {
      const { result, rerender } = renderHook(({ id }) => useMyJoinRequests(id), {
        initialProps: { id: "u1" as string | undefined },
      });
      mine(1).resolve([row("a1")]);
      hosted(1).resolve([row("a-h")]);
      await settle();
      act(() => void result.current.refresh({ silent: true }));
      expect(reads.mine).toHaveLength(2);

      rerender({ id: "u2" });
      await settle();
      expect(result.current.myRequests).toEqual([]);
      expect(result.current.hostRequests).toEqual([]);
      expect(reads.mine).toHaveLength(3);
      expect(result.current.myRequestsLoading).toBe(true);

      // The old member's read answers now: none of it is shown, and it does not end the new member's wait.
      mine(2).resolve([row("a2")]);
      hosted(2).resolve([row("a-h2")]);
      await settle();
      expect(result.current.myRequests).toEqual([]);
      expect(result.current.hostRequests).toEqual([]);
      expect(result.current.myRequestsLoading).toBe(true);
      expect(result.current.requestsLoading).toBe(true);

      mine(3).resolve([row("b1")]);
      hosted(3).resolve([]);
      await settle();
      expect(ids(result.current.myRequests)).toEqual(["b1"]);
      expect(result.current.myRequestsLoading).toBe(false);
      expect(result.current.requestsLoading).toBe(false);
    });

    it("keeps the new member's lists waiting when the old member's first read answers late", async () => {
      const { result, rerender } = renderHook(({ id }) => useMyJoinRequests(id), {
        initialProps: { id: "u1" as string | undefined },
      });
      // The read sent on mount is still out when the other member signs in.
      rerender({ id: "u2" });
      await settle();
      expect(reads.mine).toHaveLength(2);
      mine(1).resolve([row("a1")]);
      hosted(1).resolve([row("a-h")]);
      await settle();
      // Neither list has anything of the new member's yet: both still wait.
      expect(result.current.myRequests).toEqual([]);
      expect(result.current.requestsLoading).toBe(true);
      expect(result.current.myRequestsLoading).toBe(true);

      mine(2).resolve([]);
      hosted(2).resolve([]);
      await settle();
      expect(result.current.requestsLoading).toBe(false);
      expect(result.current.myRequestsLoading).toBe(false);
    });

    it("does not carry a failed read over to the next member", async () => {
      const { result, rerender } = renderHook(({ id }) => useMyJoinRequests(id), {
        initialProps: { id: "u1" as string | undefined },
      });
      mine(1).reject(new Error("offline"));
      hosted(1).resolve([]);
      await settle();
      expect(result.current.myRequestsFailed).toBe(true);

      rerender({ id: "u2" });
      await settle();
      expect(result.current.myRequestsFailed).toBe(false);
    });

    it("empties the lists on sign-out and sends nothing", async () => {
      const { result, rerender } = renderHook(({ id }) => useMyJoinRequests(id), {
        initialProps: { id: "u1" as string | undefined },
      });
      mine(1).resolve([row("a1")]);
      hosted(1).resolve([row("a-h")]);
      await settle();

      rerender({ id: undefined });
      await settle();
      expect(result.current.myRequests).toEqual([]);
      expect(result.current.hostRequests).toEqual([]);
      expect(reads.mine).toHaveLength(1);
    });

    it("shows nothing of a read that answers after sign-out, and ends no wait with it", async () => {
      const { result, rerender } = renderHook(({ id }) => useMyJoinRequests(id), {
        initialProps: { id: "u1" as string | undefined },
      });
      // The read sent on mount is still out at sign-out.
      rerender({ id: undefined });
      await settle();
      mine(1).resolve([row("a1")]);
      hosted(1).resolve([row("a-h")]);
      await settle();
      expect(result.current.myRequests).toEqual([]);
      expect(result.current.hostRequests).toEqual([]);
      // Nothing was read for whoever signs in next: their lists are still to come, not empty.
      expect(result.current.requestsLoading).toBe(true);
      expect(result.current.myRequestsLoading).toBe(true);
    });

    it("drops the line about a failed read on sign-out", async () => {
      const { result, rerender } = renderHook(({ id }) => useMyJoinRequests(id), {
        initialProps: { id: "u1" as string | undefined },
      });
      mine(1).reject(new Error("offline"));
      hosted(1).resolve([]);
      await settle();
      expect(result.current.myRequestsFailed).toBe(true);

      rerender({ id: undefined });
      await settle();
      expect(result.current.myRequestsFailed).toBe(false);
    });
  });

  it("lets the page patch the lists itself (a live change, an optimistic update)", async () => {
    const { result } = renderHook(() => useMyJoinRequests("u1"));
    mine(1).resolve([row("m1"), row("m2")]);
    hosted(1).resolve([]);
    await settle();
    act(() => result.current.setMyRequests((rows) => rows.filter((r) => r.id !== "m1")));
    expect(ids(result.current.myRequests)).toEqual(["m2"]);
  });
});
