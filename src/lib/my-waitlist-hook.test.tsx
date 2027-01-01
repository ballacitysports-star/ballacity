// @vitest-environment jsdom
/**
 * useMyWaitlist, the member's own waitlist rows across every game. Me's Upcoming list is built on it, so a read that
 * failed must never look like "not waiting anywhere": the hook says it failed and can read again.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";

const db = vi.hoisted(() => ({
  uid: "u1" as string | null,
  /**
   * What reading the stored session does. "refresh-failed" is what auth-js answers when the access token has
   * expired and its refresh did not go through: no session, and the error. "throws" is storage that cannot be read.
   */
  session: "ok" as "ok" | "refresh-failed" | "throws",
  /** What each read answers, in order; the last one repeats. */
  answers: [] as Array<{ data: unknown[] | null; error: { message: string } | null }>,
  reads: 0,
  filters: [] as [string, unknown][],
}));

// The real session helper (src/lib/current-user-id.ts) runs here, over the stored session below: the hook must tell
// a session it could not read from a visitor who is signed out, and a stand-in for the helper would not prove it.
vi.mock("@/lib/realtime-channel", () => ({ liveChannel: vi.fn(), onLive: vi.fn() }));
vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    auth: {
      getSession: async () => {
        if (db.session === "throws") throw new Error("storage unavailable");
        if (db.session === "refresh-failed") {
          return {
            data: { session: null },
            error: { name: "AuthRetryableFetchError", message: "Failed to fetch" },
          };
        }
        return { data: { session: db.uid ? { user: { id: db.uid } } : null }, error: null };
      },
    },
    from: () => {
      const q: Record<string, unknown> = {};
      q.select = () => q;
      q.order = () => q;
      q.eq = (k: string, v: unknown) => (db.filters.push([k, v]), q);
      q.then = (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) => {
        const answer = db.answers[Math.min(db.reads, db.answers.length - 1)];
        db.reads += 1;
        return Promise.resolve(answer).then(resolve, reject);
      };
      return q;
    },
  },
}));

import { useMyWaitlist } from "./waitlist-store";

const row = (id: string, game_id: string, status = "waiting") => ({
  id,
  game_id,
  position: "Guard",
  user_id: "u1",
  created_at: "2026-12-01T10:00:00Z",
  status,
  reviewed_at: null,
});

beforeEach(() => {
  Object.assign(db, { uid: "u1", session: "ok", answers: [], reads: 0, filters: [] });
});
afterEach(() => cleanup());

describe("useMyWaitlist", () => {
  it("reads the signed-in member's own rows", async () => {
    db.answers = [{ data: [row("w1", "g1"), row("w2", "g2", "approved")], error: null }];
    const { result } = renderHook(() => useMyWaitlist());
    expect(result.current.loading).toBe(true);
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.failed).toBe(false);
    expect(result.current.entries.map((e) => [e.id, e.gameId, e.status])).toEqual([
      ["w1", "g1", "waiting"],
      ["w2", "g2", "approved"],
    ]);
    expect(db.filters).toEqual([["user_id", "u1"]]);
  });

  it("says a read that failed has failed, instead of answering that the member waits nowhere", async () => {
    db.answers = [{ data: null, error: { message: "offline" } }];
    const { result } = renderHook(() => useMyWaitlist());
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.failed).toBe(true);
    expect(result.current.entries).toEqual([]);
  });

  it.each(["refresh-failed", "throws"] as const)(
    "says so too when the session cannot be read (%s): a signed-in member is not a signed-out visitor",
    async (session) => {
      db.session = session;
      const { result } = renderHook(() => useMyWaitlist());
      await waitFor(() => expect(result.current.loading).toBe(false));
      expect(result.current.failed).toBe(true);
      expect(db.reads).toBe(0);
    },
  );

  it("keeps the rows on screen when the session stops being readable, and reads again once it is", async () => {
    // The phone wakes with an expired token on a weak connection: the refresh fails, then works.
    db.answers = [{ data: [row("w1", "g1")], error: null }];
    const { result } = renderHook(() => useMyWaitlist());
    await waitFor(() => expect(result.current.entries).toHaveLength(1));

    db.session = "refresh-failed";
    act(() => result.current.reload());
    await waitFor(() => expect(result.current.failed).toBe(true));
    expect(result.current.loading).toBe(false);
    expect(result.current.entries.map((e) => e.id)).toEqual(["w1"]);
    expect(db.reads).toBe(1);

    db.session = "ok";
    act(() => result.current.reload());
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.failed).toBe(false);
    expect(result.current.entries.map((e) => e.id)).toEqual(["w1"]);
    expect(db.reads).toBe(2);
  });

  it("reads again on reload, and the rows replace the failure", async () => {
    db.answers = [
      { data: null, error: { message: "offline" } },
      { data: [row("w1", "g1")], error: null },
    ];
    const { result } = renderHook(() => useMyWaitlist());
    await waitFor(() => expect(result.current.failed).toBe(true));

    act(() => result.current.reload());
    // While it reads again it is loading, not failed: the list shows placeholders, not the error line.
    expect(result.current.loading).toBe(true);
    expect(result.current.failed).toBe(false);
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.failed).toBe(false);
    expect(result.current.entries.map((e) => e.id)).toEqual(["w1"]);
    expect(db.reads).toBe(2);
  });

  it("keeps the rows it has when a later read fails, and still says that read failed", async () => {
    db.answers = [
      { data: [row("w1", "g1")], error: null },
      { data: null, error: { message: "offline" } },
    ];
    const { result } = renderHook(() => useMyWaitlist());
    await waitFor(() => expect(result.current.entries).toHaveLength(1));
    act(() => result.current.reload());
    await waitFor(() => expect(result.current.failed).toBe(true));
    expect(result.current.entries.map((e) => e.id)).toEqual(["w1"]);
  });

  it("is an empty, finished read for a signed-out visitor, not a failure", async () => {
    db.uid = null;
    const { result } = renderHook(() => useMyWaitlist());
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.failed).toBe(false);
    expect(result.current.entries).toEqual([]);
    expect(db.reads).toBe(0);
  });

  it("reads again by itself when the connection comes back after a failed read", async () => {
    db.answers = [
      { data: null, error: { message: "offline" } },
      { data: [row("w1", "g1")], error: null },
    ];
    const { result } = renderHook(() => useMyWaitlist());
    await waitFor(() => expect(result.current.failed).toBe(true));
    act(() => void window.dispatchEvent(new Event("online")));
    await waitFor(() => expect(result.current.entries.map((e) => e.id)).toEqual(["w1"]));
    expect(result.current.failed).toBe(false);

    // Nothing failed any more: another reconnect sends nothing.
    act(() => void window.dispatchEvent(new Event("online")));
    expect(result.current.loading).toBe(false);
    expect(db.reads).toBe(2);
  });

  describe("for the member a page shows", () => {
    it("drops the previous member's rows at once and reads the new one's", async () => {
      db.answers = [
        { data: [row("w1", "g1")], error: null },
        { data: null, error: { message: "offline" } },
      ];
      const { result, rerender } = renderHook(({ id }) => useMyWaitlist(id), {
        initialProps: { id: "u1" },
      });
      await waitFor(() => expect(result.current.entries).toHaveLength(1));

      db.uid = "u2";
      rerender({ id: "u2" });
      expect(result.current.entries).toEqual([]);
      expect(result.current.loading).toBe(true);
      // The new member's read fails: that brings none of the previous one's rows back.
      await waitFor(() => expect(result.current.loading).toBe(false));
      expect(result.current.failed).toBe(true);
      expect(result.current.entries).toEqual([]);
      expect(db.filters).toEqual([
        ["user_id", "u1"],
        ["user_id", "u2"],
      ]);
    });

    it.each([null, "someone-else"])(
      "is a failed read when the session is not theirs (%s), and nothing is asked",
      async (uid) => {
        db.uid = uid;
        const { result } = renderHook(() => useMyWaitlist("u1"));
        await waitFor(() => expect(result.current.loading).toBe(false));
        expect(result.current.failed).toBe(true);
        expect(db.reads).toBe(0);
      },
    );
  });
});
