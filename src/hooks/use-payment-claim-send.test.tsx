// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { PaymentClaimUnconfirmedError, type PaymentClaim } from "@/lib/payment-claim";
import {
  forgetHeldPaymentClaims,
  PAYMENT_CLAIM_SLOW_NOTICE_MS,
  usePaymentClaimSend,
} from "./use-payment-claim-send";

/**
 * Contract: one send at a time; every send of one viewer's proof for one game goes under one claim id until that
 * claim is recorded or the page lists it as no longer pending, even across a closed and reopened form; a recorded
 * claim locks the form; `slow` says a send has been out for PAYMENT_CLAIM_SLOW_NOTICE_MS.
 */

type Props = { viewerId: string; gameId: string; listed: { id: string; status: string }[] };
let ids = 0;
const newId = () => `id-${++ids}`;
const render = (initial: Partial<Props> = {}) =>
  renderHook((p: Props) => usePaymentClaimSend({ ...p, newId }), {
    initialProps: { viewerId: "me", gameId: "g1", listed: [], ...initial },
  });

/** A write the test settles by hand, recording every claim it was given. */
function controlledWrite() {
  const claims: PaymentClaim[] = [];
  let settle: { resolve: () => void; reject: (e: unknown) => void } | null = null;
  const write = (claim: PaymentClaim) =>
    new Promise<void>((resolve, reject) => {
      claims.push(claim);
      settle = { resolve, reject };
    });
  return {
    claims,
    write,
    resolve: () => settle!.resolve(),
    reject: (e: unknown) => settle!.reject(e),
  };
}

beforeEach(() => {
  ids = 0;
  forgetHeldPaymentClaims();
  vi.useFakeTimers();
});
afterEach(() => vi.useRealTimers());

describe("usePaymentClaimSend", () => {
  it("sends once for two taps in one tick, and reports the recorded claim", async () => {
    const { result } = render();
    const w = controlledWrite();
    let first!: Promise<unknown>;
    let second!: Promise<unknown>;
    act(() => {
      first = result.current.send(w.write);
      second = result.current.send(w.write);
    });
    await expect(second).resolves.toBeNull();
    expect(w.claims).toEqual([{ id: "id-1", sentBefore: false }]);
    expect(result.current.phase).toBe("sending");
    await act(async () => w.resolve());
    await expect(first).resolves.toEqual({ kind: "recorded", id: "id-1" });
    expect(result.current.phase).toBe("sent");
  });

  it("a recorded claim locks the form: a later tap sends nothing", async () => {
    const { result } = render();
    const w = controlledWrite();
    await act(async () => {
      const p = result.current.send(w.write);
      w.resolve();
      await p;
    });
    let again: unknown;
    await act(async () => {
      again = await result.current.send(w.write);
    });
    expect(again).toBeNull();
    expect(w.claims).toHaveLength(1);
  });

  it("after an unknown outcome, the next send is the same claim, marked as sent before", async () => {
    const { result } = render();
    const w = controlledWrite();
    let out: unknown;
    await act(async () => {
      const p = result.current.send(w.write);
      w.reject(new PaymentClaimUnconfirmedError());
      out = await p;
    });
    expect(out).toEqual({ kind: "unconfirmed" });
    expect(result.current.phase).toBe("unconfirmed");
    await act(async () => {
      const p = result.current.send(w.write);
      w.resolve();
      out = await p;
    });
    expect(w.claims).toEqual([
      { id: "id-1", sentBefore: false },
      { id: "id-1", sentBefore: true },
    ]);
    expect(out).toEqual({ kind: "recorded", id: "id-1" });
  });

  it("after a refusal the form is open again, and the id is kept: a refusal may follow an earlier unknown send", async () => {
    const { result } = render();
    const w = controlledWrite();
    const refusal = new Error("Payments are not available for this game.");
    let out: unknown;
    await act(async () => {
      const p = result.current.send(w.write);
      w.reject(refusal);
      out = await p;
    });
    expect(out).toEqual({ kind: "refused", error: refusal });
    expect(result.current.phase).toBe("idle");
    await act(async () => {
      const p = result.current.send(w.write);
      w.resolve();
      await p;
    });
    expect(w.claims.map((c) => c.id)).toEqual(["id-1", "id-1"]);
  });

  it("a form closed mid-send leaves its id to the next form for the same viewer and game", async () => {
    const first = render();
    const w = controlledWrite();
    act(() => {
      void first.result.current.send(w.write);
    });
    first.unmount();
    const second = render();
    const w2 = controlledWrite();
    act(() => {
      void second.result.current.send(w2.write);
    });
    expect(w2.claims).toEqual([{ id: "id-1", sentBefore: true }]);
    // Another game, or another viewer on this device, is another claim.
    const otherGame = render({ gameId: "g2" });
    const otherViewer = render({ viewerId: "you" });
    const w3 = controlledWrite();
    act(() => {
      void otherGame.result.current.send(w3.write);
      void otherViewer.result.current.send(w3.write);
    });
    expect(w3.claims).toEqual([
      { id: "id-2", sentBefore: false },
      { id: "id-3", sentBefore: false },
    ]);
  });

  it("a recorded claim lets its id go: the next form sends a new claim", async () => {
    const first = render();
    const w = controlledWrite();
    await act(async () => {
      const p = first.result.current.send(w.write);
      w.resolve();
      await p;
    });
    first.unmount();
    const second = render();
    act(() => {
      void second.result.current.send(w.write);
    });
    expect(w.claims.map((c) => c)).toEqual([
      { id: "id-1", sentBefore: false },
      { id: "id-2", sentBefore: false },
    ]);
  });

  it("an id the page lists as reviewed or cancelled is let go; one listed as pending is kept", async () => {
    const first = render();
    const w = controlledWrite();
    await act(async () => {
      const p = first.result.current.send(w.write);
      w.reject(new PaymentClaimUnconfirmedError());
      await p;
    });
    first.rerender({ viewerId: "me", gameId: "g1", listed: [{ id: "id-1", status: "pending" }] });
    first.unmount();
    const kept = render({ listed: [{ id: "id-1", status: "pending" }] });
    await act(async () => {
      const p = kept.result.current.send(w.write);
      w.reject(new PaymentClaimUnconfirmedError());
      await p;
    });
    kept.rerender({ viewerId: "me", gameId: "g1", listed: [{ id: "id-1", status: "rejected" }] });
    kept.unmount();
    const fresh = render();
    act(() => {
      void fresh.result.current.send(w.write);
    });
    expect(w.claims.map((c) => c.id)).toEqual(["id-1", "id-1", "id-2"]);
  });

  it("says a send is slow once it has been out for the notice time, and stops saying so when it ends", async () => {
    const { result } = render();
    const w = controlledWrite();
    act(() => {
      void result.current.send(w.write);
    });
    act(() => {
      vi.advanceTimersByTime(PAYMENT_CLAIM_SLOW_NOTICE_MS - 1);
    });
    expect(result.current.slow).toBe(false);
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(result.current.slow).toBe(true);
    await act(async () => w.reject(new PaymentClaimUnconfirmedError()));
    expect(result.current.slow).toBe(false);
    expect(PAYMENT_CLAIM_SLOW_NOTICE_MS).toBe(6000);
  });
});
