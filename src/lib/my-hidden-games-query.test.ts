/**
 * The hidden games read as Home and Me ask it through React Query, with the real QueryClient: what the query is
 * given, and that a Try again really sends the read once more while a first read is still out.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryObserver } from "@tanstack/react-query";

const read = vi.hoisted(() => ({
  /** How each call answers, in order: "hang" never settles, an array is the answer, an Error is thrown. */
  script: [] as Array<"hang" | Error | Array<{ id: string }>>,
  signals: [] as AbortSignal[],
}));

vi.mock("@/lib/hosted-games-store", () => ({
  fetchMyHiddenGames: (signal: AbortSignal) => {
    read.signals.push(signal);
    const next = read.script.shift() ?? [];
    if (next === "hang") return new Promise(() => undefined);
    return next instanceof Error ? Promise.reject(next) : Promise.resolve(next);
  },
}));

import { myHiddenGamesQuery, resendMyHiddenGames } from "./my-hidden-games-query";

const ME = "me";
let client: QueryClient;
let stop: (() => void) | undefined;

/** Watches the query the way a page does. */
function watch(userId: string = ME) {
  const observer = new QueryObserver(client, { ...myHiddenGamesQuery(userId), retryDelay: 0 });
  stop = observer.subscribe(() => undefined);
  return observer;
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
  client = new QueryClient();
  read.script = [];
  read.signals = [];
});
afterEach(() => {
  stop?.();
  stop = undefined;
  client.clear();
});

describe("myHiddenGamesQuery", () => {
  it("is one read per member, under the key Home and Me share", () => {
    expect(myHiddenGamesQuery(ME).queryKey).toEqual(["my-hidden-games", ME]);
    expect(myHiddenGamesQuery("other").queryKey).toEqual(["my-hidden-games", "other"]);
  });

  it("hands the read React Query's signal, so a read that is no longer wanted is dropped", async () => {
    read.script = ["hang"];
    watch();
    await settle();
    expect(read.signals).toHaveLength(1);
    expect(read.signals[0]).toBeInstanceOf(AbortSignal);
    expect(read.signals[0].aborted).toBe(false);
    await client.cancelQueries({ queryKey: ["my-hidden-games", ME] });
    expect(read.signals[0].aborted).toBe(true);
  });

  it("tries a failed read once more, then says it failed", async () => {
    read.script = [new Error("dropped"), new Error("dropped again"), [{ id: "never asked" }]];
    const observer = watch();
    await vi.waitFor(() => expect(observer.getCurrentResult().isError).toBe(true));
    expect(read.signals).toHaveLength(2);
    expect(myHiddenGamesQuery(ME).retry).toBe(1);
  });
});

describe("resendMyHiddenGames", () => {
  it("is needed: asking the query to refetch sends nothing while its first read is still out", async () => {
    read.script = ["hang", [{ id: "g-hidden" }]];
    const observer = watch();
    await settle();
    void observer.refetch();
    void observer.refetch();
    await settle();
    expect(read.signals).toHaveLength(1);
    expect(observer.getCurrentResult().data).toBeUndefined();
  });

  it("ends the read still out and sends a new one, whose answer the page gets", async () => {
    read.script = ["hang", [{ id: "g-hidden" }]];
    const observer = watch();
    await settle();
    await resendMyHiddenGames(client, ME);
    expect(read.signals).toHaveLength(2);
    // The stalled request is dropped, not left holding a connection.
    expect(read.signals[0].aborted).toBe(true);
    expect(read.signals[1].aborted).toBe(false);
    expect(observer.getCurrentResult().data).toEqual([{ id: "g-hidden" }]);
    expect(observer.getCurrentResult().isError).toBe(false);
  });

  it("sends a read that failed again", async () => {
    read.script = [new Error("dropped"), new Error("dropped again"), [{ id: "g-hidden" }]];
    const observer = watch();
    await vi.waitFor(() => expect(observer.getCurrentResult().isError).toBe(true));
    await resendMyHiddenGames(client, ME);
    expect(observer.getCurrentResult().data).toEqual([{ id: "g-hidden" }]);
  });

  it("keeps an answer already held while the new read is out", async () => {
    read.script = [[{ id: "g-hidden" }], "hang"];
    const observer = watch();
    await vi.waitFor(() => expect(observer.getCurrentResult().data).toBeDefined());
    void resendMyHiddenGames(client, ME);
    await settle();
    expect(read.signals).toHaveLength(2);
    expect(observer.getCurrentResult().data).toEqual([{ id: "g-hidden" }]);
  });

  it("leaves another member's read alone", async () => {
    read.script = ["hang", "hang"];
    watch("other");
    await settle();
    await Promise.race([resendMyHiddenGames(client, ME), settle()]);
    expect(read.signals).toHaveLength(1);
    expect(read.signals[0].aborted).toBe(false);
  });

  it("sends nothing when no page is showing the read", async () => {
    await resendMyHiddenGames(client, ME);
    expect(read.signals).toHaveLength(0);
  });
});
