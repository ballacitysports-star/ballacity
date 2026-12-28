// @vitest-environment jsdom
/**
 * The read of a member's hidden games. Me's Upcoming list and Home's "I joined" and "I host" lists say "nothing
 * here" from an empty answer, so the read must never answer empty for a session it could not use: asked without
 * one, the database answers as it would a visitor, with no rows and no error.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  session: "ok" as "ok" | "none" | "refresh-failed" | "throws" | "never-answers",
  rows: [] as Array<Record<string, unknown>>,
  error: null as null | { message: string },
  queries: 0,
  /** The request never answers. */
  hangs: false,
  /** The signal the last request was sent with. */
  signal: null as AbortSignal | null,
}));

vi.mock("@/integrations/supabase/client", () => {
  const query = {
    select: () => query,
    not: () => query,
    order: () => query,
    limit: () => query,
    abortSignal: (signal: AbortSignal) => {
      db.queries += 1;
      db.signal = signal;
      if (db.hangs) return new Promise(() => undefined);
      return Promise.resolve({ data: db.error ? null : db.rows, error: db.error });
    },
  };
  const channel = { on: () => channel, subscribe: () => channel };
  return {
    supabase: {
      from: () => query,
      channel: () => channel,
      removeChannel: () => undefined,
      auth: {
        onAuthStateChange: () => ({ data: { subscription: { unsubscribe() {} } } }),
        // What supabase-js answers: the session, none, or none with the error of a refresh that failed.
        getSession: async () => {
          if (db.session === "never-answers") return new Promise(() => undefined);
          if (db.session === "throws") throw new Error("storage unavailable");
          if (db.session === "refresh-failed") {
            return { data: { session: null }, error: { message: "Failed to fetch" } };
          }
          return {
            data: { session: db.session === "ok" ? { user: { id: "me" } } : null },
            error: null,
          };
        },
      },
    },
  };
});

import { fetchMyHiddenGames, HOSTED_GAMES_READ_DEADLINE_MS } from "./hosted-games-store";

const hiddenRow = {
  id: "g-hidden",
  host_id: "me",
  title: "Private run",
  sport: "Basketball",
  date: "2027-01-05T18:00:00.000Z",
  hidden_at: "2026-12-20T10:00:00.000Z",
};

beforeEach(() => {
  db.session = "ok";
  db.rows = [];
  db.error = null;
  db.queries = 0;
  db.hangs = false;
  db.signal = null;
});
afterEach(() => {
  vi.useRealTimers();
});

describe("fetchMyHiddenGames", () => {
  it("answers the member's hidden games", async () => {
    db.rows = [hiddenRow];
    const games = await fetchMyHiddenGames();
    expect(games.map((g) => g.id)).toEqual(["g-hidden"]);
  });

  it("answers none when the member has none", async () => {
    await expect(fetchMyHiddenGames()).resolves.toEqual([]);
    expect(db.queries).toBe(1);
  });

  it.each(["refresh-failed", "throws"] as const)(
    "fails, and does not ask as a visitor, when the session cannot be read (%s)",
    async (session) => {
      db.session = session;
      // What the database would answer a visitor: no rows, no error.
      db.rows = [];
      await expect(fetchMyHiddenGames()).rejects.toBeTruthy();
      expect(db.queries).toBe(0);
    },
  );

  it("fails when nobody is signed in: there is no member whose games these would be", async () => {
    db.session = "none";
    await expect(fetchMyHiddenGames()).rejects.toThrow("Couldn't load your games");
    expect(db.queries).toBe(0);
  });

  it("passes the database's own error on", async () => {
    db.error = { message: "boom" };
    await expect(fetchMyHiddenGames()).rejects.toEqual({ message: "boom" });
  });

  describe("a read that never answers", () => {
    /** Starts the read and records how it ends, without waiting for it. */
    function start(outer?: AbortSignal) {
      const ended = { how: "pending" as "pending" | "answered" | "failed" };
      void fetchMyHiddenGames(outer).then(
        () => (ended.how = "answered"),
        () => (ended.how = "failed"),
      );
      return ended;
    }

    it("fails at the time limit the games have, and drops its request", async () => {
      vi.useFakeTimers();
      db.hangs = true;
      const ended = start();
      await vi.advanceTimersByTimeAsync(HOSTED_GAMES_READ_DEADLINE_MS - 1);
      expect(ended.how).toBe("pending");
      expect(db.queries).toBe(1);
      expect(db.signal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      // A failed read, which the page can say and send again: not placeholders with no end, and not "none".
      expect(ended.how).toBe("failed");
      expect(db.signal?.aborted).toBe(true);
    });

    it("fails at the time limit when it is the session that never answers", async () => {
      vi.useFakeTimers();
      db.session = "never-answers";
      const ended = start();
      await vi.advanceTimersByTimeAsync(HOSTED_GAMES_READ_DEADLINE_MS);
      expect(ended.how).toBe("failed");
      expect(db.queries).toBe(0);
    });

    it("drops its request as soon as the caller no longer wants it", async () => {
      vi.useFakeTimers();
      db.hangs = true;
      const caller = new AbortController();
      start(caller.signal);
      await vi.advanceTimersByTimeAsync(50);
      expect(db.signal?.aborted).toBe(false);
      caller.abort();
      expect(db.signal?.aborted).toBe(true);
    });
  });

  it("sends the request with a signal even when the caller gives none", async () => {
    await fetchMyHiddenGames();
    expect(db.signal).toBeInstanceOf(AbortSignal);
    expect(db.signal?.aborted).toBe(false);
  });
});
