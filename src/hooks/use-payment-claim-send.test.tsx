// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { act, cleanup, render as renderTree, renderHook } from "@testing-library/react";
import { PaymentClaimUnconfirmedError, type PaymentClaim } from "@/lib/payment-claim";
import {
  forgetHeldPaymentClaims,
  PAYMENT_CLAIM_OTHER_SEND_WAIT_MS,
  PAYMENT_CLAIM_SLOW_NOTICE_MS,
  useHeldPaymentClaimListing,
  usePaymentClaimSend,
} from "./use-payment-claim-send";

/**
 * Contract: one send at a time; every send of one viewer's proof for one game goes under one claim id until that
 * claim is known to be in (a send recorded it, or the page lists it in any status), even across a closed and
 * reopened form; a refused send leaves the id as sent as it was; a form whose claim the page lists after an unknown
 * outcome (or a refusal of a claim sent before) is `sent`, and `onListed` is called once; a held claim no open form
 * sent (a closed form's) is the page's to report once listed (useHeldPaymentClaimListing), whatever form is open, or
 * none; one send of a claim at a time across forms (a tap while another form's send is out waits for it, and for any
 * send that starts meanwhile, then sends that claim again under the same id, so a claim already in is read back and
 * compared with this tap's proof); a listing seen while a send is out is looked at again when it ends; a recorded claim
 * locks the form; `slow` says a send has been out for PAYMENT_CLAIM_SLOW_NOTICE_MS.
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

/** The page's side: reports a held claim it lists that no open form sent. */
const renderPage = (initial: Row[] = [], onListed = vi.fn(), viewerId: string | null = "me") => {
  const hook = renderHook(
    (p: { listed: Row[]; viewerId: string | null }) =>
      useHeldPaymentClaimListing<Row>({
        viewerId: p.viewerId,
        gameId: "g1",
        listed: p.listed,
        onListed,
      }),
    { initialProps: { listed: initial, viewerId } },
  );
  return {
    ...hook,
    list: (listed: Row[], who: string | null = viewerId) =>
      hook.rerender({ listed, viewerId: who }),
    onListed,
  };
};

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
afterEach(() => {
  // Every form and page still mounted goes, so none of them acts on the next test's sends.
  cleanup();
  vi.useRealTimers();
});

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
    let firstOut!: Promise<unknown>;
    act(() => {
      firstOut = first.result.current.send(w.write);
    });
    first.unmount();
    // The closed form's send goes on, and ends with no answer.
    await act(async () => {
      w.reject(new PaymentClaimUnconfirmedError());
      await firstOut;
    });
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
      const page = renderPage([{ id: w.claims[0]!.id, status }]);
      expect(page.onListed, status).toHaveBeenCalledTimes(1);
      const next = render({ listed: [{ id: w.claims[0]!.id, status }] });
      act(() => {
        void next.result.current.send(w.write);
      });
      expect(w.claims[1], status).toEqual({
        id: expect.not.stringMatching(w.claims[0]!.id),
        sentBefore: false,
      });
      next.unmount();
      page.unmount();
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

  it("a claim a closed form sent is the page's to report once listed, whatever form is open: once, and that form stays open", async () => {
    // The player closed the form after an unknown outcome (with one method the page opens a fresh one; with more, the
    // picker shows), or left the page and came back. The id is held, as sent.
    for (const openForm of ["none", "fresh"] as const) {
      for (const listedAt of ["mount", "later"] as const) {
        const label = `${openForm}/${listedAt}`;
        forgetHeldPaymentClaims();
        ids = 0;
        const first = render();
        const w = controlledWrite();
        await sendOnce(first, w, "unknown");
        first.unmount();
        const row = { id: "id-1", status: "pending" };
        const listed = listedAt === "mount" ? [row] : [];
        const next = openForm === "fresh" ? render({ listed }) : null;
        const page = renderPage(listed);
        if (listedAt === "later") {
          expect(page.onListed, label).not.toHaveBeenCalled();
          next?.list([row]);
          page.list([row]);
        }
        expect(page.onListed, label).toHaveBeenCalledTimes(1);
        expect(page.onListed, label).toHaveBeenCalledWith(row);
        page.list([{ ...row }]);
        expect(page.onListed, label).toHaveBeenCalledTimes(1);
        // An open form did not send the claim: it says nothing of it, and stays as it was.
        if (next) {
          expect(next.onListed, label).not.toHaveBeenCalled();
          expect(next.result.current.phase, label).toBe("idle");
          // The claim is in and reported: this form's proof is a new claim.
          act(() => {
            void next.result.current.send(w.write);
          });
          expect(w.claims[1], label).toEqual({ id: "id-2", sentBefore: false });
          next.unmount();
        }
        page.unmount();
      }
    }
  });

  it("a held id that was never sent is let go when listed, with nothing to report", async () => {
    const first = render();
    const w = controlledWrite();
    await sendOnce(first, w, refusal());
    first.unmount();
    const page = renderPage([{ id: "id-1", status: "pending" }]);
    expect(page.onListed).not.toHaveBeenCalled();
    const next = render({ listed: [{ id: "id-1", status: "pending" }] });
    expect(next.onListed).not.toHaveBeenCalled();
    expect(next.result.current.phase).toBe("idle");
    act(() => {
      void next.result.current.send(w.write);
    });
    expect(w.claims.map((c) => c.id)).toEqual(["id-1", "id-2"]);
  });

  it("a form that taps while a closed form's send of the claim is out waits for it: one send at a time", async () => {
    for (const outcome of ["ok", "unknown", "refused"] as const) {
      forgetHeldPaymentClaims();
      ids = 0;
      const first = render();
      const w = controlledWrite();
      let firstOut!: Promise<unknown>;
      act(() => {
        firstOut = first.result.current.send(w.write);
      });
      // The player leaves the page mid-send and comes back.
      first.unmount();
      const next = render();
      const w2 = controlledWrite();
      let out!: Promise<unknown>;
      act(() => {
        out = next.result.current.send(w2.write);
      });
      expect(next.result.current.phase, outcome).toBe("sending");
      expect(w2.claims, outcome).toHaveLength(0);
      // A listing meanwhile is the send's to report, not this form's.
      next.list([{ id: "id-1", status: "pending" }]);
      expect(next.onListed, outcome).not.toHaveBeenCalled();
      next.list([]);
      await act(async () => {
        if (outcome === "ok") w.resolve();
        else w.reject(outcome === "unknown" ? new PaymentClaimUnconfirmedError() : refusal());
        await firstOut;
      });
      // Then this tap sends the same claim: one the first send got in (and its caller reported) is read back and
      // compared with this tap's proof; unknown or refused, it goes as sent as the first send left it.
      expect(w2.claims, outcome).toEqual([{ id: "id-1", sentBefore: outcome !== "refused" }]);
      expect(next.onListed, outcome).not.toHaveBeenCalled();
      await act(async () => {
        w2.resolve();
        await out;
      });
      await expect(out, outcome).resolves.toMatchObject({ kind: "recorded", id: "id-1" });
      next.unmount();
    }
  });

  it("the page leaves a listing to a send of the claim that is out, and looks again when it ends", async () => {
    for (const outcome of ["ok", "unknown"] as const) {
      forgetHeldPaymentClaims();
      ids = 0;
      const first = render();
      const w = controlledWrite();
      let firstOut!: Promise<unknown>;
      act(() => {
        firstOut = first.result.current.send(w.write);
      });
      first.unmount();
      // The page lists the claim while the closed form's send is out, and then not again.
      const row = { id: "id-1", status: "pending" };
      const page = renderPage([row]);
      expect(page.onListed, outcome).not.toHaveBeenCalled();
      await act(async () => {
        if (outcome === "ok") w.resolve();
        else w.reject(new PaymentClaimUnconfirmedError());
        await firstOut;
      });
      if (outcome === "ok") {
        // Recorded: the send's caller reports it, and the id is let go with nothing left for the page.
        await expect(firstOut).resolves.toMatchObject({ kind: "recorded", id: "id-1" });
        expect(page.onListed, outcome).not.toHaveBeenCalled();
      } else {
        // Unknown: the listing the page already has shows the claim in, with no new listing needed.
        await expect(firstOut).resolves.toEqual({ kind: "unconfirmed" });
        expect(page.onListed, outcome).toHaveBeenCalledTimes(1);
        expect(page.onListed, outcome).toHaveBeenCalledWith(row);
      }
      page.list([{ ...row }]);
      expect(page.onListed, outcome).toHaveBeenCalledTimes(outcome === "ok" ? 0 : 1);
      page.unmount();
    }
  });

  it("a send waited out holds up no listing: a form's own claim listed then is in at once, and reported once", async () => {
    // A's send never ends in time; B's tap goes after the wait, and ends unknown while A's is still out.
    const a = render();
    const wa = controlledWrite();
    let aOut!: Promise<unknown>;
    act(() => {
      aOut = a.result.current.send(wa.write);
    });
    a.unmount();
    const b = render();
    const page = renderPage();
    const wb = controlledWrite();
    let bOut!: Promise<unknown>;
    act(() => {
      bOut = b.result.current.send(wb.write);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(PAYMENT_CLAIM_OTHER_SEND_WAIT_MS);
    });
    expect(wb.claims).toEqual([{ id: "id-1", sentBefore: true }]);
    await act(async () => {
      wb.reject(new PaymentClaimUnconfirmedError());
      await bOut;
    });
    expect(b.result.current.phase).toBe("unconfirmed");
    const row = { id: "id-1", status: "pending" };
    b.list([row]);
    expect(b.onListed).toHaveBeenCalledTimes(1);
    expect(b.onListed).toHaveBeenCalledWith(row);
    expect(b.result.current.phase).toBe("sent");
    // A's send ends after all, refused: nothing more is reported, by the form or the page.
    page.list([row]);
    await act(async () => {
      wa.reject(refusal());
      await aOut;
    });
    page.list([{ ...row }]);
    expect(b.onListed).toHaveBeenCalledTimes(1);
    expect(page.onListed).not.toHaveBeenCalled();
  });

  it("a send waited out holds up no listing: the page reports a closed form's claim at once", async () => {
    // A's send never ends in time; B's goes after the wait and ends unknown; B is closed, and the page lists the claim.
    const a = render();
    const wa = controlledWrite();
    act(() => {
      void a.result.current.send(wa.write);
    });
    a.unmount();
    const b = render();
    const wb = controlledWrite();
    let bOut!: Promise<unknown>;
    act(() => {
      bOut = b.result.current.send(wb.write);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(PAYMENT_CLAIM_OTHER_SEND_WAIT_MS);
    });
    await act(async () => {
      wb.reject(new PaymentClaimUnconfirmedError());
      await bOut;
    });
    b.unmount();
    const row = { id: "id-1", status: "pending" };
    const page = renderPage([row]);
    expect(page.onListed).toHaveBeenCalledTimes(1);
    expect(page.onListed).toHaveBeenCalledWith(row);
  });

  it("taps waiting on one send go one at a time, every one under the same claim id", async () => {
    for (const ending of ["ends", "never ends"] as const) {
      forgetHeldPaymentClaims();
      ids = 0;
      // A is closed mid-send; B and C (two forms the player opened since, or two tabs' worth of taps) wait on it.
      const a = render();
      const wa = controlledWrite();
      let aOut!: Promise<unknown>;
      act(() => {
        aOut = a.result.current.send(wa.write);
      });
      a.unmount();
      const b = render();
      const c = render();
      const wb = controlledWrite();
      const wc = controlledWrite();
      act(() => {
        void b.result.current.send(wb.write);
        void c.result.current.send(wc.write);
      });
      if (ending === "ends") {
        await act(async () => {
          wa.reject(new PaymentClaimUnconfirmedError());
          await aOut;
        });
      } else {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(PAYMENT_CLAIM_OTHER_SEND_WAIT_MS);
        });
      }
      // One of them sends; the other waits for that send.
      expect(wb.claims.length + wc.claims.length, ending).toBe(1);
      const [firstGo, secondGo] = wb.claims.length ? [wb, wc] : [wc, wb];
      await act(async () => {
        await vi.advanceTimersByTimeAsync(PAYMENT_CLAIM_OTHER_SEND_WAIT_MS - 1);
      });
      expect(secondGo.claims, ending).toHaveLength(0);
      await act(async () => firstGo.resolve());
      expect(firstGo.claims, ending).toEqual([{ id: "id-1", sentBefore: true }]);
      expect(secondGo.claims, ending).toEqual([{ id: "id-1", sentBefore: true }]);
      expect(ids, ending).toBe(1);
      b.unmount();
      c.unmount();
    }
  });

  it("a tap does not wait again for a send another tap waited out", async () => {
    const a = render();
    const wa = controlledWrite();
    act(() => {
      void a.result.current.send(wa.write);
    });
    a.unmount();
    const b = render();
    const wb = controlledWrite();
    act(() => {
      void b.result.current.send(wb.write);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(PAYMENT_CLAIM_OTHER_SEND_WAIT_MS);
    });
    await act(async () => wb.reject(new PaymentClaimUnconfirmedError()));
    b.unmount();
    const c = render();
    const wc = controlledWrite();
    act(() => {
      void c.result.current.send(wc.write);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(wc.claims).toEqual([{ id: "id-1", sentBefore: true }]);
  });

  it("a form's claim sent with no answer goes again under its id after another send of it got it in", async () => {
    // A's send never ends in time; B's goes after the wait and ends unknown; then A's lands (and lets the id go).
    const a = render();
    const wa = controlledWrite();
    let aOut!: Promise<unknown>;
    act(() => {
      aOut = a.result.current.send(wa.write);
    });
    a.unmount();
    const b = render();
    const wb = controlledWrite();
    let bOut!: Promise<unknown>;
    act(() => {
      bOut = b.result.current.send(wb.write);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(PAYMENT_CLAIM_OTHER_SEND_WAIT_MS);
    });
    await act(async () => {
      wb.reject(new PaymentClaimUnconfirmedError());
      await bOut;
    });
    await act(async () => {
      wa.resolve();
      await aOut;
    });
    // B's next tap is the same claim, read back: not a second one.
    act(() => {
      void b.result.current.send(wb.write);
    });
    expect(wb.claims).toEqual([
      { id: "id-1", sentBefore: true },
      { id: "id-1", sentBefore: true },
    ]);
  });

  it("a send refused after a later send of the claim went out leaves the claim as sent", async () => {
    // A (the first send) never ends in time; B's goes after the wait; A's is then refused (its upload failed), and B's
    // ends unknown. B's may be in: the next form re-sends it as sent before.
    const a = render();
    const wa = controlledWrite();
    let aOut!: Promise<unknown>;
    act(() => {
      aOut = a.result.current.send(wa.write);
    });
    a.unmount();
    const b = render();
    const wb = controlledWrite();
    let bOut!: Promise<unknown>;
    act(() => {
      bOut = b.result.current.send(wb.write);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(PAYMENT_CLAIM_OTHER_SEND_WAIT_MS);
    });
    await act(async () => {
      wa.reject(refusal());
      await aOut;
    });
    await act(async () => {
      wb.reject(new PaymentClaimUnconfirmedError());
      await bOut;
    });
    b.unmount();
    const d = render();
    const wd = controlledWrite();
    act(() => {
      void d.result.current.send(wd.write);
    });
    expect(wd.claims).toEqual([{ id: "id-1", sentBefore: true }]);
  });

  it("waits for a closed form's send that never ends only so long, then sends the claim itself", async () => {
    // Only a proof upload with no end can keep a send out this long.
    const first = render();
    const w = controlledWrite();
    act(() => {
      void first.result.current.send(w.write);
    });
    first.unmount();
    const next = render();
    const w2 = controlledWrite();
    act(() => {
      void next.result.current.send(w2.write);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(PAYMENT_CLAIM_OTHER_SEND_WAIT_MS - 1);
    });
    expect(w2.claims).toHaveLength(0);
    expect(next.result.current.slow).toBe(true);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(w2.claims).toEqual([{ id: "id-1", sentBefore: true }]);
    expect(next.result.current.phase).toBe("sending");
    // And it is this send's to settle: recorded.
    await act(async () => w2.resolve());
    expect(next.result.current.phase).toBe("sent");
  });

  it("a form waiting on a closed form's unknown send, whose list shows the claim, sends it again to compare", async () => {
    const first = render();
    const w = controlledWrite();
    let firstOut!: Promise<unknown>;
    act(() => {
      firstOut = first.result.current.send(w.write);
    });
    first.unmount();
    const next = render();
    const w2 = controlledWrite();
    let out!: Promise<unknown>;
    act(() => {
      out = next.result.current.send(w2.write);
    });
    const row = { id: "id-1", status: "pending" };
    next.list([row]);
    await act(async () => {
      w.reject(new PaymentClaimUnconfirmedError());
      await firstOut;
    });
    // Read back under the same id (createPaymentSubmission finds it), so this tap's own proof is compared with it.
    expect(w2.claims).toEqual([{ id: "id-1", sentBefore: true }]);
    expect(next.onListed).not.toHaveBeenCalled();
    await act(async () => {
      w2.resolve();
      await out;
    });
    await expect(out).resolves.toMatchObject({ kind: "recorded", id: "id-1" });
    expect(next.onListed).not.toHaveBeenCalled();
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

describe("useHeldPaymentClaimListing", () => {
  it("reports a held, sent claim once it is listed, in any status, then lets it go", async () => {
    for (const status of ["pending", "verified", "rejected", "cancelled"]) {
      forgetHeldPaymentClaims();
      ids = 0;
      const form = render();
      const w = controlledWrite();
      await sendOnce(form, w, "unknown");
      form.unmount();
      const page = renderPage([{ id: "older-claim", status: "verified" }]);
      expect(page.onListed, status).not.toHaveBeenCalled();
      page.list([{ id: "id-1", status }]);
      expect(page.onListed, status).toHaveBeenCalledTimes(1);
      expect(page.onListed, status).toHaveBeenCalledWith({ id: "id-1", status });
      page.list([{ id: "id-1", status }]);
      expect(page.onListed, status).toHaveBeenCalledTimes(1);
      page.unmount();
    }
  });

  it("does nothing for another viewer's held claim, or until it has a viewer (the page waits for its game)", async () => {
    const form = render();
    const w = controlledWrite();
    await sendOnce(form, w, "unknown");
    form.unmount();
    const row = { id: "id-1", status: "pending" };
    const someoneElse = renderPage([row], vi.fn(), "you");
    expect(someoneElse.onListed).not.toHaveBeenCalled();
    // No viewer yet: the held claim is kept, and reported once there is one.
    const page = renderPage([row], vi.fn(), null);
    page.list([{ ...row }], null);
    expect(page.onListed).not.toHaveBeenCalled();
    page.list([row], "me");
    expect(page.onListed).toHaveBeenCalledTimes(1);
    expect(page.onListed).toHaveBeenCalledWith(row);
  });

  it("leaves an open form's own claim to that form: reported once, by the form", async () => {
    // The page and its proof form see the same list; the form's effect runs first, as a child's does.
    const pageListed = vi.fn();
    const formListed = vi.fn();
    let send!: ReturnType<typeof usePaymentClaimSend<Row>>["send"];
    function Form({ listed }: { listed: Row[] }) {
      send = usePaymentClaimSend<Row>({
        viewerId: "me",
        gameId: "g1",
        listed,
        onListed: formListed,
        newId,
      }).send;
      return null;
    }
    function Page({ listed }: { listed: Row[] }) {
      useHeldPaymentClaimListing<Row>({
        viewerId: "me",
        gameId: "g1",
        listed,
        onListed: pageListed,
      });
      return createElement(Form, { listed });
    }
    const tree = renderTree(createElement(Page, { listed: [] }));
    const w = controlledWrite();
    let out!: Promise<unknown>;
    act(() => {
      out = send(w.write);
    });
    await act(async () => {
      w.reject(new PaymentClaimUnconfirmedError());
      await out;
    });
    const row = { id: "id-1", status: "pending" };
    tree.rerender(createElement(Page, { listed: [row] }));
    expect(formListed).toHaveBeenCalledTimes(1);
    expect(formListed).toHaveBeenCalledWith(row);
    expect(pageListed).not.toHaveBeenCalled();
    tree.rerender(createElement(Page, { listed: [{ ...row }] }));
    expect(formListed).toHaveBeenCalledTimes(1);
    expect(pageListed).not.toHaveBeenCalled();
    tree.unmount();
  });
});
