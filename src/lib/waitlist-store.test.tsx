// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";

/**
 * useGameWaitlist applies realtime changes as deltas on top of a loaded list. A change made after the load on mount
 * read the list but before the change stream was live would be missing for good, so the hook opens its channel with
 * wait (SUBSCRIBED only once changes flow) and loads the list again on every SUBSCRIBED. Loads can overlap, so the
 * newest one sent must win.
 */

type StatusHandler = (status: string, err?: Error) => void;

const db = vi.hoisted(() => ({
  // Every waitlist load, numbered from 1, answers what this returns, when it resolves.
  answer: null as null | ((n: number) => Promise<unknown[]>),
  loads: 0,
  opened: [] as { name: string; options: unknown }[],
  status: undefined as StatusHandler | undefined,
  inserts: [] as ((p: { new: unknown }) => void)[],
  uid: "u1" as string | null,
  // Every delete answers this, and records its filters.
  deleteAnswer: { error: null } as { error: unknown },
  deletes: [] as [string, unknown][][],
}));

vi.mock("@/integrations/supabase/client", () => {
  const query = () => {
    const q: Record<string, unknown> = {};
    let deleting = false;
    const filters: [string, unknown][] = [];
    for (const m of ["select", "order"]) q[m] = () => q;
    q.eq = (k: string, v: unknown) => (filters.push([k, v]), q);
    q.delete = () => ((deleting = true), q);
    q.then = (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) => {
      if (deleting) {
        db.deletes.push(filters);
        return Promise.resolve({ data: null, ...db.deleteAnswer }).then(resolve, reject);
      }
      db.loads += 1;
      const n = db.loads;
      return Promise.resolve(db.answer ? db.answer(n) : [])
        .then((data) => ({ data, error: null }))
        .then(resolve, reject);
    };
    return q;
  };
  return {
    supabase: {
      from: query,
      channel: (name: string, options?: unknown) => {
        db.opened.push({ name, options });
        const ch: Record<string, unknown> = {};
        ch.on = (_type: string, filter: { event: string }, cb: (p: { new: unknown }) => void) => {
          if (filter.event === "INSERT") db.inserts.push(cb);
          return ch;
        };
        ch.subscribe = (cb?: StatusHandler) => {
          db.status = cb;
          return ch;
        };
        return ch;
      },
      removeChannel: () => {},
    },
  };
});
vi.mock("@/lib/current-user-id", () => ({ getCurrentUserId: async () => db.uid }));

import { leaveWaitlist, useGameWaitlist } from "./waitlist-store";

const row = (id: string) => ({
  id,
  game_id: "g1",
  position: "PG",
  user_id: `user-${id}`,
  created_at: "2026-11-27T00:00:00Z",
  status: "waiting",
  reviewed_at: null,
});

afterEach(() => {
  cleanup();
  db.answer = null;
  db.loads = 0;
  db.opened = [];
  db.status = undefined;
  db.inserts = [];
  db.uid = "u1";
  db.deleteAnswer = { error: null };
  db.deletes = [];
});

describe("useGameWaitlist realtime catch-up", () => {
  it("opens its channel holding SUBSCRIBED until the server streams the changes", () => {
    renderHook(() => useGameWaitlist("g1"));
    // game_position_waitlist is in the supabase_realtime publication, so a join that waits is accepted.
    expect(db.opened).toStrictEqual([
      {
        name: "game_position_waitlist:g1",
        options: { config: { postgres_changes_options: { wait: true } } },
      },
    ]);
  });

  it("loads the whole list again on every SUBSCRIBED, and not on other statuses", async () => {
    db.answer = async (n) => (n === 1 ? [row("a")] : [row("a"), row("b")]);
    const { result } = renderHook(() => useGameWaitlist("g1"));
    await waitFor(() => expect(result.current.entries).toHaveLength(1));
    expect(result.current.loading).toBe(false);

    // Someone joined after the load on mount read the list, before the change stream was live: no INSERT came.
    await act(async () => db.status!("SUBSCRIBED"));
    await waitFor(() => expect(result.current.entries.map((e) => e.id)).toEqual(["a", "b"]));
    expect(db.loads).toBe(2);

    await act(async () => db.status!("CHANNEL_ERROR"));
    expect(db.loads).toBe(2);

    // A rejoin after a drop: changes made while it was down are not replayed.
    await act(async () => db.status!("SUBSCRIBED"));
    await waitFor(() => expect(db.loads).toBe(3));
  });

  it("an older load answering last does not replace a newer one", async () => {
    let releaseFirst: () => void = () => {};
    const firstHeld = new Promise<void>((r) => {
      releaseFirst = r;
    });
    db.answer = async (n) => {
      if (n === 1) {
        await firstHeld;
        return [row("a")];
      }
      return [row("a"), row("b")];
    };
    const { result } = renderHook(() => useGameWaitlist("g1"));
    await waitFor(() => expect(db.loads).toBe(1));
    await act(async () => db.status!("SUBSCRIBED"));
    await waitFor(() => expect(result.current.entries).toHaveLength(2));

    await act(async () => {
      releaseFirst();
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(result.current.entries.map((e) => e.id)).toEqual(["a", "b"]);
  });

  it("still applies an INSERT delta on top of the loaded list", async () => {
    db.answer = async () => [row("a")];
    const { result } = renderHook(() => useGameWaitlist("g1"));
    await waitFor(() => expect(result.current.entries).toHaveLength(1));
    await act(async () => db.inserts.forEach((h) => h({ new: row("c") })));
    expect(result.current.entries.map((e) => e.id)).toEqual(["a", "c"]);
  });
});

describe("leaveWaitlist", () => {
  it("deletes the signed-in member's own entry for that position", async () => {
    await expect(leaveWaitlist("g1", "PG")).resolves.toBeUndefined();
    expect(db.deletes).toEqual([
      [
        ["game_id", "g1"],
        ["position", "PG"],
        ["user_id", "u1"],
      ],
    ]);
  });

  it("throws the delete's error, so the page never says Removed", async () => {
    const failure = {
      message: "permission denied for table game_position_waitlist",
      code: "42501",
    };
    db.deleteAnswer = { error: failure };
    await expect(leaveWaitlist("g1", "PG")).rejects.toBe(failure);
  });

  it("throws, and deletes nothing, with no session", async () => {
    db.uid = null;
    await expect(leaveWaitlist("g1", "PG")).rejects.toThrow("AUTH_REQUIRED");
    expect(db.deletes).toEqual([]);
  });
});

/** The game page is too large to render here; its two Leave waitlist handlers are read from source. */
describe("the game page's Leave waitlist buttons", () => {
  const page = readFileSync("src/routes/games.$gameId.index.tsx", "utf8");
  const cases = [
    ["await leaveWaitlist(game.id, name);", "toast(`Removed from the ${name} waitlist.`);"],
    [
      "await Promise.all(mine.map((w) => leaveWaitlist(game.id, w.position)));",
      '"Removed from all waitlists for this game."',
    ],
  ] as const;

  for (const [call, removed] of cases) {
    it(`says Removed only after the delete answered, and the error toast when it throws: ${call}`, () => {
      const at = page.indexOf(call);
      expect(at).toBeGreaterThan(-1);
      const caught = page.indexOf("} catch (e: any) {", at);
      const said = page.indexOf(removed, at);
      expect(said).toBeGreaterThan(at);
      expect(said).toBeLessThan(caught);
      expect(page.slice(page.lastIndexOf("try {", at), at)).not.toContain("toast");
      const handler = page.slice(caught, page.indexOf("}}", caught));
      expect(handler).toContain("toast.error(");
      expect(handler).toContain("Couldn't leave the waitlist. Please try again.");
      expect(handler).not.toContain("Removed");
    });
  }
});
