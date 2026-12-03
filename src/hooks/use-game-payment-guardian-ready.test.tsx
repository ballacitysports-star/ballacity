// @vitest-environment jsdom
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

/**
 * Contract: a guardian check (game_payment_guardian_ready, game_manual_claim_guardian_ready) has a bounded wait. Past
 * GUARDIAN_CHECK_DEADLINE_MS with no answer for the viewer's request it reads as failed (the pay page's "We couldn't
 * check…" card with Retry), never as an answer: not even the previous request's answer that stands in while the new one
 * loads. An answer that comes after the deadline is used. Retry sends a new request, cancelling one still out. The
 * placeholder for the same viewer and the 15 s re-ask while the answer is no are kept.
 */

type Answer = { data: unknown; error: { message: string } | null };
type Call = { name: string; args: unknown; signal: AbortSignal; resolve: (a: Answer) => void };

const h = vi.hoisted(() => ({ calls: [] as Call[] }));

vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    rpc: (name: string, args: unknown) => ({
      abortSignal: (signal: AbortSignal) =>
        new Promise<Answer>((resolve) => {
          h.calls.push({ name, args, signal, resolve });
        }),
    }),
  },
}));

const { GUARDIAN_CHECK_DEADLINE_MS, useGameManualClaimGuardianReady, useGamePaymentGuardianReady } =
  await import("./use-game-payment-guardian-ready");

const DEADLINE = GUARDIAN_CHECK_DEADLINE_MS;
const yes: Answer = { data: true, error: null };
const no: Answer = { data: false, error: null };

let client: QueryClient;
function wrapper({ children }: { children: ReactNode }) {
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

type Props = { gameId?: string; userId: string | null; requestKey: string };
function renderCheck(initial: Props, hook = useGamePaymentGuardianReady) {
  return renderHook((p: Props) => hook(p.gameId, p.userId, p.requestKey), {
    initialProps: initial,
    wrapper,
  });
}

/** Let react-query settle (its notifications run on a 0 ms timer) and advance the clock by `ms`. */
async function advance(ms = 0) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

async function answer(call: Call | undefined, a: Answer) {
  expect(call, "a request was sent").toBeDefined();
  await act(async () => {
    call!.resolve(a);
    await vi.advanceTimersByTimeAsync(0);
  });
}

beforeEach(() => {
  h.calls = [];
  vi.useFakeTimers();
  client = new QueryClient();
});
afterEach(() => {
  client.clear();
  vi.useRealTimers();
});

describe("useGamePaymentGuardianReady: the deadline", () => {
  it("is 6 s, as the pay page's other entry reads", () => {
    expect(GUARDIAN_CHECK_DEADLINE_MS).toBe(6000);
  });

  it("reads as loading until the deadline, then as failed with no answer, and asks only once", async () => {
    const { result } = renderCheck({ gameId: "g1", userId: "u1", requestKey: "r1" });
    await advance();
    expect(h.calls).toHaveLength(1);
    expect(h.calls[0]).toMatchObject({
      name: "game_payment_guardian_ready",
      args: { _game_id: "g1" },
    });
    await advance(DEADLINE - 1);
    expect(result.current).toMatchObject({ data: undefined, isError: false, timedOut: false });
    await advance(1);
    expect(result.current).toMatchObject({ data: undefined, isError: true, timedOut: true });
    // The request is not given up, and no second one is sent by itself.
    expect(h.calls[0]!.signal.aborted).toBe(false);
    await advance(60_000);
    expect(h.calls).toHaveLength(1);
    expect(result.current.isError).toBe(true);
  });

  it("uses an answer that comes after the deadline", async () => {
    const { result } = renderCheck({ gameId: "g1", userId: "u1", requestKey: "r1" });
    await advance(DEADLINE);
    expect(result.current.isError).toBe(true);
    await answer(h.calls[0], yes);
    expect(result.current).toMatchObject({ data: true, isError: false, timedOut: false });
  });

  it("uses a late no as a no (the guardian block), not as a failure", async () => {
    const { result } = renderCheck({ gameId: "g1", userId: "u1", requestKey: "r1" });
    await advance(DEADLINE);
    await answer(h.calls[0], no);
    expect(result.current).toMatchObject({ data: false, isError: false, timedOut: false });
  });

  it("is not timed out when the answer comes in time", async () => {
    const { result } = renderCheck({ gameId: "g1", userId: "u1", requestKey: "r1" });
    await advance(DEADLINE - 100);
    await answer(h.calls[0], yes);
    await advance(DEADLINE);
    expect(result.current).toMatchObject({ data: true, isError: false, timedOut: false });
  });

  it("asks nothing and never times out without a game or a viewer", async () => {
    const noUser = renderCheck({ gameId: "g1", userId: null, requestKey: "r1" });
    const noGame = renderCheck({ gameId: undefined, userId: "u1", requestKey: "r1" });
    await advance(DEADLINE * 2);
    expect(h.calls).toHaveLength(0);
    expect(noUser.result.current).toMatchObject({ isError: false, timedOut: false });
    expect(noGame.result.current).toMatchObject({ isError: false, timedOut: false });
  });

  it("applies to the manual-claim check too", async () => {
    const { result } = renderCheck(
      { gameId: "g1", userId: "u1", requestKey: "r1" },
      useGameManualClaimGuardianReady,
    );
    await advance(DEADLINE);
    expect(h.calls.map((c) => c.name)).toEqual(["game_manual_claim_guardian_ready"]);
    expect(result.current).toMatchObject({ data: undefined, isError: true, timedOut: true });
    await answer(h.calls[0], yes);
    expect(result.current).toMatchObject({ data: true, isError: false });
  });
});

describe("useGamePaymentGuardianReady: Retry", () => {
  it("sends a new request after the deadline, cancelling the one still out, with a new deadline", async () => {
    const { result } = renderCheck({ gameId: "g1", userId: "u1", requestKey: "r1" });
    await advance(DEADLINE);
    expect(result.current.timedOut).toBe(true);
    act(() => result.current.refetch());
    await advance();
    expect(h.calls).toHaveLength(2);
    expect(h.calls[0]!.signal.aborted).toBe(true);
    expect(h.calls[1]!.signal.aborted).toBe(false);
    // A new wait: loading again, not failed, until its own deadline.
    expect(result.current).toMatchObject({ data: undefined, isError: false, timedOut: false });
    await advance(DEADLINE - 1);
    expect(result.current.isError).toBe(false);
    await advance(1);
    expect(result.current).toMatchObject({ isError: true, timedOut: true });
    // Retry again, and this time the server answers.
    act(() => result.current.refetch());
    await advance();
    expect(h.calls).toHaveLength(3);
    await answer(h.calls[2], yes);
    expect(result.current).toMatchObject({ data: true, isError: false, timedOut: false });
  });

  it("sends a new request after a failure with nothing loaded", async () => {
    const { result } = renderCheck({ gameId: "g1", userId: "u1", requestKey: "r1" });
    await answer(h.calls[0], { data: null, error: { message: "boom" } });
    // react-query's own retry (retry: 1) after its 1 s delay.
    await advance(1000);
    expect(h.calls).toHaveLength(2);
    await answer(h.calls[1], { data: null, error: { message: "boom" } });
    expect(result.current).toMatchObject({ data: undefined, isError: true, timedOut: false });
    act(() => result.current.refetch());
    await advance();
    expect(h.calls).toHaveLength(3);
    await answer(h.calls[2], no);
    expect(result.current).toMatchObject({ data: false, isError: false });
  });

  it("asks nothing without a game or a viewer", async () => {
    const noUser = renderCheck({ gameId: "g1", userId: null, requestKey: "r1" });
    const noGame = renderCheck({ gameId: undefined, userId: "u1", requestKey: "r1" });
    act(() => noUser.result.current.refetch());
    act(() => noGame.result.current.refetch());
    await advance(DEADLINE * 2);
    expect(h.calls).toHaveLength(0);
    expect(noUser.result.current).toMatchObject({ isError: false, timedOut: false });
    expect(noGame.result.current).toMatchObject({ isError: false, timedOut: false });
  });
});

describe("useGamePaymentGuardianReady: a new try without Retry", () => {
  it("gives react-query's own new try after a failure (on focus, say) its own deadline", async () => {
    const { result } = renderCheck({ gameId: "g1", userId: "u1", requestKey: "r1" });
    await advance(DEADLINE);
    expect(result.current.timedOut).toBe(true);
    // The held request fails late, and so does react-query's one retry.
    await answer(h.calls[0], { data: null, error: { message: "boom" } });
    await advance(1000);
    await answer(h.calls[1], { data: null, error: { message: "boom" } });
    expect(result.current).toMatchObject({ data: undefined, isError: true, timedOut: false });
    // react-query asks again by itself (here as on a window focus): loading until that try's own deadline.
    await act(async () => {
      void client.refetchQueries();
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(h.calls).toHaveLength(3);
    expect(result.current).toMatchObject({ data: undefined, isError: false, timedOut: false });
    await advance(DEADLINE - 1);
    expect(result.current).toMatchObject({ isError: false, timedOut: false });
    await advance(1);
    expect(result.current).toMatchObject({ data: undefined, isError: true, timedOut: true });
  });
});

describe("useGamePaymentGuardianReady: the previous answer while a new request's loads", () => {
  it("keeps the same viewer's previous answer until the deadline, then reads as failed (never as that answer)", async () => {
    const { result, rerender } = renderCheck({ gameId: "g1", userId: "u1", requestKey: "r1" });
    await answer(h.calls[0], yes);
    expect(result.current.data).toBe(true);

    rerender({ gameId: "g1", userId: "u1", requestKey: "r2" });
    await advance();
    expect(h.calls).toHaveLength(2);
    expect(result.current).toMatchObject({ data: true, isError: false, timedOut: false });
    await advance(DEADLINE - 1);
    expect(result.current).toMatchObject({ data: true, isError: false });
    await advance(1);
    expect(result.current).toMatchObject({ data: undefined, isError: true, timedOut: true });

    // The new request's own answer, when it comes, is used.
    await answer(h.calls[1], no);
    expect(result.current).toMatchObject({ data: false, isError: false, timedOut: false });
  });

  it("keeps the previous answer when the new one comes in time", async () => {
    const { result, rerender } = renderCheck({ gameId: "g1", userId: "u1", requestKey: "r1" });
    await answer(h.calls[0], yes);
    rerender({ gameId: "g1", userId: "u1", requestKey: "r2" });
    await advance(DEADLINE - 1000);
    expect(result.current.data).toBe(true);
    await answer(h.calls[1], yes);
    await advance(DEADLINE);
    expect(result.current).toMatchObject({ data: true, isError: false, timedOut: false });
  });

  it("gives a new request its own full deadline, also after an earlier request's answer came late", async () => {
    const { result, rerender } = renderCheck({ gameId: "g1", userId: "u1", requestKey: "r1" });
    await advance(DEADLINE);
    expect(result.current.timedOut).toBe(true);
    await answer(h.calls[0], yes);
    expect(result.current).toMatchObject({ data: true, isError: false, timedOut: false });

    rerender({ gameId: "g1", userId: "u1", requestKey: "r2" });
    await advance();
    expect(h.calls).toHaveLength(2);
    await advance(DEADLINE - 1);
    expect(result.current).toMatchObject({ data: true, isError: false, timedOut: false });
    await advance(1);
    expect(result.current).toMatchObject({ data: undefined, isError: true, timedOut: true });
  });

  it("never lets another viewer's answer stand in", async () => {
    const { result, rerender } = renderCheck({ gameId: "g1", userId: "u1", requestKey: "r1" });
    await answer(h.calls[0], yes);
    rerender({ gameId: "g1", userId: "u2", requestKey: "r1" });
    await advance();
    expect(result.current).toMatchObject({ data: undefined, isError: false });
    await advance(DEADLINE);
    expect(result.current).toMatchObject({ data: undefined, isError: true, timedOut: true });
  });
});

describe("useGamePaymentGuardianReady: the re-ask while the answer is no", () => {
  it("asks again every 15 s while no, and a slow re-ask keeps the no (no deadline on a loaded answer)", async () => {
    const { result } = renderCheck({ gameId: "g1", userId: "u1", requestKey: "r1" });
    await answer(h.calls[0], no);
    expect(result.current.data).toBe(false);
    await advance(15_000);
    expect(h.calls).toHaveLength(2);
    // The re-ask hangs past the deadline: the loaded no stands, as a failed refresh keeps its last answer.
    await advance(DEADLINE * 2);
    expect(result.current).toMatchObject({ data: false, isError: false, timedOut: false });
    // It says yes at last: the guardian approved from their own device.
    await answer(h.calls[1], yes);
    expect(result.current.data).toBe(true);
    await advance(30_000);
    expect(h.calls).toHaveLength(2);
  });
});

const hooks = [
  ["the payment check", useGamePaymentGuardianReady, "game_payment_guardian_ready"],
  ["the manual-claim check", useGameManualClaimGuardianReady, "game_manual_claim_guardian_ready"],
] as const;

for (const [label, hook, rpc] of hooks) {
  describe(`${label}: the previous answer stands in for one stretch of at most the deadline`, () => {
    /** r1 answered yes, then the viewer's request changed (say their guardian's approval was withdrawn): r2 hangs. */
    async function standingIn() {
      const view = renderCheck({ gameId: "g1", userId: "u1", requestKey: "r1" }, hook);
      await answer(h.calls[0], yes);
      view.rerender({ gameId: "g1", userId: "u1", requestKey: "r2" });
      await advance();
      expect(h.calls.map((c) => c.name)).toEqual([rpc, rpc]);
      expect(view.result.current).toMatchObject({ data: true, isError: false });
      return view;
    }

    it("never brings it back on Retry after the deadline: loading, then failed, until the new request answers", async () => {
      const { result } = await standingIn();
      await advance(DEADLINE);
      expect(result.current).toMatchObject({ data: undefined, isError: true, timedOut: true });
      act(() => result.current.refetch());
      await advance();
      expect(h.calls).toHaveLength(3);
      // A new wait for the new request, with no answer standing in.
      expect(result.current).toMatchObject({ data: undefined, isError: false, timedOut: false });
      await advance(DEADLINE - 1);
      expect(result.current).toMatchObject({ data: undefined, isError: false });
      await advance(1);
      expect(result.current).toMatchObject({ data: undefined, isError: true, timedOut: true });
      // Its own answer is used.
      await answer(h.calls[2], no);
      expect(result.current).toMatchObject({ data: false, isError: false });
    });

    it("never brings it back on react-query's own new try after a failure (on focus, say)", async () => {
      const { result } = await standingIn();
      // r2 fails, and so does react-query's one retry, well within the deadline.
      await answer(h.calls[1], { data: null, error: { message: "boom" } });
      await advance(1000);
      await answer(h.calls[2], { data: null, error: { message: "boom" } });
      expect(result.current).toMatchObject({ data: undefined, isError: true });
      // As a window focus does: the observed query asks again.
      await act(async () => {
        void client.refetchQueries({ type: "active" });
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(h.calls).toHaveLength(4);
      expect(result.current).toMatchObject({ data: undefined, isError: false, timedOut: false });
      await advance(DEADLINE);
      expect(result.current).toMatchObject({ data: undefined, isError: true, timedOut: true });
    });

    it("never brings it back for a later request key once its time is up", async () => {
      const { result, rerender } = await standingIn();
      await advance(DEADLINE);
      expect(result.current).toMatchObject({ data: undefined, isError: true });
      rerender({ gameId: "g1", userId: "u1", requestKey: "r3" });
      await advance();
      expect(h.calls).toHaveLength(3);
      expect(result.current).toMatchObject({ data: undefined, isError: false, timedOut: false });
      await advance(DEADLINE);
      expect(result.current).toMatchObject({ data: undefined, isError: true, timedOut: true });
    });

    it("gives a later request key only what is left of the stretch, then waits for that request's own answer", async () => {
      const { result, rerender } = await standingIn();
      await advance(4000);
      rerender({ gameId: "g1", userId: "u1", requestKey: "r3" });
      await advance();
      expect(result.current).toMatchObject({ data: true, isError: false });
      await advance(DEADLINE - 4000 - 1);
      expect(result.current).toMatchObject({ data: true, isError: false });
      // 6 s after it first stood in: r1's answer stands in no more, and r3 has had 2 s of its own 6.
      await advance(1);
      expect(result.current).toMatchObject({ data: undefined, isError: false, timedOut: false });
      await advance(4000 - 1);
      expect(result.current).toMatchObject({ data: undefined, isError: false });
      await advance(1);
      expect(result.current).toMatchObject({ data: undefined, isError: true, timedOut: true });
    });

    it("shows it for no more than the deadline in all, however often Retry is pressed", async () => {
      const { result } = await standingIn();
      let shownMs = 0;
      for (let press = 0; press < 5; press++) {
        for (let t = 0; t < DEADLINE; t += 500) {
          if (result.current.data === true) shownMs += 500;
          await advance(500);
        }
        expect(result.current.isError).toBe(true);
        act(() => result.current.refetch());
        await advance();
      }
      expect(shownMs).toBe(DEADLINE);
      expect(h.calls).toHaveLength(7);
    });

    it("ends the stretch at a failure, even before the deadline", async () => {
      const { result } = await standingIn();
      await advance(2000);
      await answer(h.calls[1], { data: null, error: { message: "boom" } });
      // react-query's own retry keeps it pending: still standing in.
      expect(result.current).toMatchObject({ data: true, isError: false });
      await advance(1000);
      await answer(h.calls[2], { data: null, error: { message: "boom" } });
      expect(result.current).toMatchObject({ data: undefined, isError: true, timedOut: false });
      act(() => result.current.refetch());
      await advance();
      expect(result.current).toMatchObject({ data: undefined, isError: false });
    });

    it("gives a new answer a stretch of its own", async () => {
      const { result, rerender } = await standingIn();
      await advance(DEADLINE - 1000);
      await answer(h.calls[1], yes);
      expect(result.current).toMatchObject({ data: true, isError: false });
      // r2's own answer now stands in for r3, for a full deadline.
      rerender({ gameId: "g1", userId: "u1", requestKey: "r3" });
      await advance();
      await advance(DEADLINE - 1);
      expect(result.current).toMatchObject({ data: true, isError: false });
      await advance(1);
      expect(result.current).toMatchObject({ data: undefined, isError: true, timedOut: true });
    });

    it("keeps the 15 s re-ask of a no, and a later request key's no-stand-in, apart", async () => {
      const { result, rerender } = renderCheck(
        { gameId: "g1", userId: "u1", requestKey: "r1" },
        hook,
      );
      await answer(h.calls[0], no);
      await advance(15_000);
      expect(h.calls).toHaveLength(2);
      await answer(h.calls[1], no);
      // The no stands in for a new request like a yes does, for one stretch.
      rerender({ gameId: "g1", userId: "u1", requestKey: "r2" });
      await advance();
      expect(result.current).toMatchObject({ data: false, isError: false });
      await advance(DEADLINE);
      expect(result.current).toMatchObject({ data: undefined, isError: true });
    });
  });
}

describe("useGamePaymentGuardianReady: the clock runs per request", () => {
  it("starts again when the request key changes before any answer (the viewer's request read landing)", async () => {
    const { result, rerender } = renderCheck({ gameId: "g1", userId: "u1", requestKey: "none::" });
    await advance(5000);
    expect(result.current).toMatchObject({ data: undefined, isError: false });
    rerender({ gameId: "g1", userId: "u1", requestKey: "req1:approved:" });
    await advance();
    // The first request was for the old key: aborted, and a new one sent with its own deadline.
    expect(h.calls).toHaveLength(2);
    expect(h.calls[0]!.signal.aborted).toBe(true);
    await advance(DEADLINE - 1);
    expect(result.current).toMatchObject({ data: undefined, isError: false });
    // So with both hung, the card comes the request read's time plus the deadline after the page drew (11 s here).
    await advance(1);
    expect(result.current).toMatchObject({ data: undefined, isError: true, timedOut: true });
  });
});
