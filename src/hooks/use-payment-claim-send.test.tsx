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
 * claim is known to be in (a send recorded it, or the page lists it in any status), even across a closed and
 * reopened form; a refused send leaves the id as sent as it was; a form whose claim the page lists after an unknown
 * outcome (or a refusal of a claim sent before) is `sent`, and `onListed` is called once; a recorded claim locks the
 * form; `slow` says a send has been out for PAYMENT_CLAIM_SLOW_NOTICE_MS.
 */

type Row = { id: string; status: string };
type Props = { viewerId: string; gameId: string; listed: Row[] };
let ids = 0;
const newId = () => `id-${++ids}`;
const render = (initial: Partial<Props> = {}, onListed = vi.fn()) => {
  const hook = renderHook((p: Props) => usePaymentClaimSend<Row>({ ...p, newId, onListed }), {
    initialProps: { viewerId: "me", gameId: "g1", listed: [], ...initial },
  });
  const list = (listed: Row[], more: Partial<Props> = {}) =>
    hook.rerender({ viewerId: "me", gameId: "g1", listed, ...more });
  return { ...hook, list, onListed };
};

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

type Hook = ReturnType<typeof render>;
/** One whole send: starts it, settles it as `outcome`, returns what send answered. */
async function sendOnce(
  h: Hook,
  w: ReturnType<typeof controlledWrite>,
  outcome: "ok" | "unknown" | Error,
) {
  let out: unknown;
  await act(async () => {
    const p = h.result.current.send(w.write);
    if (outcome === "ok") w.resolve();
    else w.reject(outcome === "unknown" ? new PaymentClaimUnconfirmedError() : outcome);
    out = await p;
  });
  return out;
}
const refusal = () => new Error("Payments are not available for this game.");

beforeEach(() => {
  ids = 0;
  forgetHeldPaymentClaims();
  vi.useFakeTimers();
});
afterEach(() => vi.useRealTimers());

describe("usePaymentClaimSend", () => {
  it("sends once for two taps in one tick, and reports the recorded claim with the write's value", async () => {
    const h = render();
    const claims: PaymentClaim[] = [];
    let resolve!: (v: string) => void;
    const write = (claim: PaymentClaim) =>
      new Promise<string>((r) => {
        claims.push(claim);
        resolve = r;
      });
    let first!: Promise<unknown>;
    let second!: Promise<unknown>;
    act(() => {
      first = h.result.current.send(write);
      second = h.result.current.send(write);
    });
    await expect(second).resolves.toBeNull();
    expect(claims).toEqual([{ id: "id-1", sentBefore: false }]);
    expect(h.result.current.phase).toBe("sending");
    await act(async () => resolve("written"));
    await expect(first).resolves.toEqual({ kind: "recorded", id: "id-1", value: "written" });
    expect(h.result.current.phase).toBe("sent");
  });

  it("a recorded claim locks the form: a later tap sends nothing", async () => {
    const h = render();
    const w = controlledWrite();
    await sendOnce(h, w, "ok");
    let again: unknown;
    await act(async () => {
      again = await h.result.current.send(w.write);
    });
    expect(again).toBeNull();
    expect(w.claims).toHaveLength(1);
  });

  it("after an unknown outcome, the next send is the same claim, marked as sent before", async () => {
    const h = render();
    const w = controlledWrite();
    expect(await sendOnce(h, w, "unknown")).toEqual({ kind: "unconfirmed" });
    expect(h.result.current.phase).toBe("unconfirmed");
    expect(await sendOnce(h, w, "ok")).toEqual({ kind: "recorded", id: "id-1", value: undefined });
    expect(w.claims).toEqual([
      { id: "id-1", sentBefore: false },
      { id: "id-1", sentBefore: true },
    ]);
  });

  it("a refusal keeps the id, as sent as it was: never sent stays never sent", async () => {
    const h = render();
    const w = controlledWrite();
    const error = refusal();
    expect(await sendOnce(h, w, error)).toEqual({ kind: "refused", error });
    expect(h.result.current.phase).toBe("idle");
    await sendOnce(h, w, refusal());
    await sendOnce(h, w, "ok");
    // A refused send wrote nothing: the next one is no re-send, so a refusal is not looked up first.
    expect(w.claims).toEqual([
      { id: "id-1", sentBefore: false },
      { id: "id-1", sentBefore: false },
      { id: "id-1", sentBefore: false },
    ]);
  });

  it("a refusal after an unknown outcome keeps the claim marked as sent before", async () => {
    const h = render();
    const w = controlledWrite();
    await sendOnce(h, w, "unknown");
    await sendOnce(h, w, refusal());
    await sendOnce(h, w, "ok");
    expect(w.claims.map((c) => c.sentBefore)).toEqual([false, true, true]);
    expect(new Set(w.claims.map((c) => c.id))).toEqual(new Set(["id-1"]));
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
    await sendOnce(first, w, "ok");
    first.unmount();
    const second = render();
    act(() => {
      void second.result.current.send(w.write);
    });
    expect(w.claims).toEqual([
      { id: "id-1", sentBefore: false },
      { id: "id-2", sentBefore: false },
    ]);
  });

  it("a held id the page lists, in any status, is let go: a later form's different proof is a new claim", async () => {
    for (const status of ["pending", "verified", "rejected", "disputed", "cancelled"]) {
      forgetHeldPaymentClaims();
      const first = render();
      const w = controlledWrite();
      await sendOnce(first, w, "unknown");
      first.unmount();
      // The page, with no form open, lists the claim.
      const page = render({ listed: [{ id: w.claims[0]!.id, status }] });
      page.unmount();
      const next = render({ listed: [{ id: w.claims[0]!.id, status }] });
      act(() => {
        void next.result.current.send(w.write);
      });
      expect(w.claims[1], status).toEqual({
        id: expect.not.stringMatching(w.claims[0]!.id),
        sentBefore: false,
      });
      next.unmount();
    }
  });

  it("this form's claim listed after an unknown outcome is in: the form is sent, onListed once, no second claim", async () => {
    for (const status of ["pending", "verified", "rejected"]) {
      forgetHeldPaymentClaims();
      const h = render();
      const w = controlledWrite();
      await sendOnce(h, w, "unknown");
      const row = { id: w.claims[0]!.id, status };
      h.list([row]);
      expect(h.result.current.phase, status).toBe("sent");
      expect(h.onListed, status).toHaveBeenCalledTimes(1);
      expect(h.onListed, status).toHaveBeenCalledWith(row);
      // The same list again, or a newer one, does not call it again.
      h.list([row]);
      h.list([{ ...row, status: "verified" }]);
      expect(h.onListed, status).toHaveBeenCalledTimes(1);
      // The line under the button said to tap again; a tap now sends nothing.
      let again: unknown;
      await act(async () => {
        again = await h.result.current.send(w.write);
      });
      expect(again, status).toBeNull();
      expect(w.claims, status).toHaveLength(1);
      h.unmount();
    }
  });

  it("a claim sent before and then refused is in once listed, too", async () => {
    const h = render();
    const w = controlledWrite();
    await sendOnce(h, w, "unknown");
    await sendOnce(h, w, refusal());
    expect(h.result.current.phase).toBe("idle");
    h.list([{ id: "id-1", status: "pending" }]);
    expect(h.result.current.phase).toBe("sent");
    expect(h.onListed).toHaveBeenCalledTimes(1);
  });

  it("a never-sent claim the page cannot list, and other claims it lists, change nothing", async () => {
    const h = render();
    const w = controlledWrite();
    await sendOnce(h, w, refusal());
    h.list([{ id: "older-claim", status: "verified" }]);
    expect(h.result.current.phase).toBe("idle");
    expect(h.onListed).not.toHaveBeenCalled();
  });

  it("a listing while the send is out waits for the send: recorded by it, onListed never", async () => {
    const h = render();
    const w = controlledWrite();
    act(() => {
      void h.result.current.send(w.write);
    });
    h.list([{ id: "id-1", status: "pending" }]);
    expect(h.result.current.phase).toBe("sending");
    expect(h.onListed).not.toHaveBeenCalled();
    await act(async () => w.resolve());
    expect(h.result.current.phase).toBe("sent");
    expect(h.onListed).not.toHaveBeenCalled();
  });

  it("a send that ends unknown while the page already lists its claim ends as listed, with onListed once", async () => {
    const h = render();
    const w = controlledWrite();
    let out!: Promise<unknown>;
    act(() => {
      out = h.result.current.send(w.write);
    });
    h.list([{ id: "id-1", status: "pending" }]);
    await act(async () => w.reject(new PaymentClaimUnconfirmedError()));
    await expect(out).resolves.toEqual({ kind: "listed", id: "id-1" });
    expect(h.result.current.phase).toBe("sent");
    expect(h.onListed).toHaveBeenCalledTimes(1);
    expect(h.onListed).toHaveBeenCalledWith({ id: "id-1", status: "pending" });
    // And the id is let go: a later form's proof is a new claim.
    h.unmount();
    const next = render();
    act(() => {
      void next.result.current.send(w.write);
    });
    expect(w.claims.map((c) => c.id)).toEqual(["id-1", "id-2"]);
  });

  it("says a send is slow once it has been out for the notice time, and stops saying so when it ends", async () => {
    const h = render();
    const w = controlledWrite();
    act(() => {
      void h.result.current.send(w.write);
    });
    act(() => {
      vi.advanceTimersByTime(PAYMENT_CLAIM_SLOW_NOTICE_MS - 1);
    });
    expect(h.result.current.slow).toBe(false);
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(h.result.current.slow).toBe(true);
    await act(async () => w.reject(new PaymentClaimUnconfirmedError()));
    expect(h.result.current.slow).toBe(false);
    expect(PAYMENT_CLAIM_SLOW_NOTICE_MS).toBe(6000);
  });
});
