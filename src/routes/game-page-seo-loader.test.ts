/**
 * The game page's route loader (src/routes/games.$gameId.index.tsx) and its head facts.
 *
 * The router shows /games/<id> only once this loader has finished, on a first load (on the server) and on a tap from
 * inside the app (in the browser). The loader's only read is getPublicGameSeo, which decorates the tab title and the
 * share card. So a slow read must not hold the page: after GAME_SEO_DEADLINE_MS the loader finishes with no facts,
 * which gives the generic head, as a failed read always has.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const seoRead = vi.hoisted(() => ({
  next: (): Promise<unknown> => Promise.resolve(null),
  calls: 0,
}));
vi.mock("@/lib/city-pages.functions", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getPublicGameSeo: () => {
    seoRead.calls += 1;
    return seoRead.next();
  },
}));

import { Route as GameIndexRoute } from "@/routes/games.$gameId.index";
import { GAME_SEO_DEADLINE_MS } from "@/lib/game-head";

type LoaderData = { gameId: string; seo: unknown };
const runLoader = () =>
  (GameIndexRoute.options.loader as unknown as (ctx: unknown) => Promise<LoaderData>)({
    params: { gameId: "g1" },
  });

describe("the game page's loader", () => {
  beforeEach(() => {
    seoRead.calls = 0;
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("passes the head facts through when the read answers", async () => {
    const seo = { title: "Thursday run" };
    seoRead.next = () => Promise.resolve(seo);
    await expect(runLoader()).resolves.toEqual({ gameId: "g1", seo });
    expect(seoRead.calls).toBe(1);
  });

  it("finishes with no facts (the generic head) when the read fails", async () => {
    seoRead.next = () => Promise.reject(new Error("503"));
    await expect(runLoader()).resolves.toEqual({ gameId: "g1", seo: null });
  });

  it("finishes with no facts at the deadline when the read never answers, so the page is not held", async () => {
    vi.useFakeTimers();
    seoRead.next = () => new Promise(() => {});
    let settled: LoaderData | "pending" = "pending";
    void runLoader().then((v) => (settled = v));
    await vi.advanceTimersByTimeAsync(GAME_SEO_DEADLINE_MS - 1);
    expect(settled).toBe("pending");
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toEqual({ gameId: "g1", seo: null });
  });

  it("gives the read a few seconds: the deadline is not so short that a normal read loses the head", () => {
    expect(GAME_SEO_DEADLINE_MS).toBeGreaterThanOrEqual(2000);
    expect(GAME_SEO_DEADLINE_MS).toBeLessThanOrEqual(5000);
  });
});
