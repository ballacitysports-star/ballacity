// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";

/**
 * Contract: the PayPal config is optional and loads beside the pay screen, with its own deadline. Until it settles
 * (answer, failure or deadline) the page must not treat it as "no PayPal"; after that, a slow, failed or empty answer
 * leaves it null. A failure or the deadline is `failed`, which is never "no PayPal" (only an answer is). Retry asks
 * again.
 */

vi.mock("@/lib/paypal.functions", () => ({ getPayPalCheckoutConfig: vi.fn() }));

const { payOptionsView, usePayPalCheckoutConfig } =
  await import("@/hooks/use-paypal-checkout-config");

const CFG = { clientId: "client-1", merchantId: "merchant-1" };

afterEach(() => {
  vi.useRealTimers();
});

describe("usePayPalCheckoutConfig", () => {
  it("is unsettled with no config while the answer is pending, then the config", async () => {
    let resolve!: (v: typeof CFG) => void;
    const fetchConfig = vi.fn(() => new Promise<typeof CFG>((r) => (resolve = r)));
    const { result } = renderHook(() => usePayPalCheckoutConfig("g2", fetchConfig));
    expect(result.current).toEqual({ config: null, settled: false, failed: false });
    expect(fetchConfig).toHaveBeenCalledWith("g2");
    await act(async () => resolve(CFG));
    expect(result.current).toEqual({ config: CFG, settled: true, failed: false });
  });

  it("settles with no config when PayPal is not set up or the lookup fails, and only the failure is failed", async () => {
    const empty = renderHook(() =>
      usePayPalCheckoutConfig("g2", async () => ({ clientId: null, merchantId: null })),
    );
    const failing = renderHook(() =>
      usePayPalCheckoutConfig("g2", async () => {
        throw new Error("server down");
      }),
    );
    await act(async () => {});
    expect(empty.result.current).toEqual({ config: null, settled: true, failed: false });
    expect(failing.result.current).toEqual({ config: null, settled: true, failed: true });
  });

  it("settles at its deadline as failed when the lookup hangs, and still takes a late answer", async () => {
    vi.useFakeTimers();
    let resolve!: (v: typeof CFG) => void;
    const fetchConfig = vi.fn(() => new Promise<typeof CFG>((r) => (resolve = r)));
    const { result } = renderHook(() => usePayPalCheckoutConfig("g2", fetchConfig, 0, 6000));
    act(() => {
      vi.advanceTimersByTime(5999);
    });
    expect(result.current.settled).toBe(false);
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(result.current).toEqual({ config: null, settled: true, failed: true });
    await act(async () => resolve(CFG));
    expect(result.current).toEqual({ config: CFG, settled: true, failed: false });
  });

  it("a late answer that PayPal is not set up clears the failure, so the page can say so", async () => {
    vi.useFakeTimers();
    let resolve!: (v: { clientId: null; merchantId: null }) => void;
    const fetchConfig = vi.fn(
      () => new Promise<{ clientId: null; merchantId: null }>((r) => (resolve = r)),
    );
    const { result } = renderHook(() => usePayPalCheckoutConfig("g2", fetchConfig, 0, 6000));
    act(() => {
      vi.advanceTimersByTime(6000);
    });
    expect(result.current.failed).toBe(true);
    await act(async () => resolve({ clientId: null, merchantId: null }));
    expect(result.current).toEqual({ config: null, settled: true, failed: false });
  });

  it("an answer before the deadline is not overruled by it", async () => {
    vi.useFakeTimers();
    const { result } = renderHook(() =>
      usePayPalCheckoutConfig("g2", async () => ({ clientId: null, merchantId: null }), 0, 6000),
    );
    await act(async () => {});
    act(() => {
      vi.advanceTimersByTime(6000);
    });
    expect(result.current).toEqual({ config: null, settled: true, failed: false });
  });

  it("asks again when the retry key changes", async () => {
    const fetchConfig = vi.fn().mockRejectedValueOnce(new Error("blip")).mockResolvedValueOnce(CFG);
    const { result, rerender } = renderHook(
      ({ attempt }: { attempt: number }) => usePayPalCheckoutConfig("g2", fetchConfig, attempt),
      { initialProps: { attempt: 0 } },
    );
    await act(async () => {});
    expect(result.current).toEqual({ config: null, settled: true, failed: true });
    rerender({ attempt: 1 });
    expect(result.current).toEqual({ config: null, settled: false, failed: false });
    await act(async () => {});
    expect(fetchConfig).toHaveBeenCalledTimes(2);
    expect(result.current).toEqual({ config: CFG, settled: true, failed: false });
  });

  it("asks nothing until there is a game", () => {
    const fetchConfig = vi.fn(async () => CFG);
    const { result } = renderHook(() => usePayPalCheckoutConfig(undefined, fetchConfig));
    expect(fetchConfig).not.toHaveBeenCalled();
    expect(result.current).toEqual({ config: null, settled: true, failed: false });
  });

  it("drops a late answer for a game the page has left", async () => {
    const answers: Record<string, (v: typeof CFG) => void> = {};
    const fetchConfig = vi.fn((id: string) => new Promise<typeof CFG>((r) => (answers[id] = r)));
    const { result, rerender } = renderHook(
      ({ id }: { id: string }) => usePayPalCheckoutConfig(id, fetchConfig),
      { initialProps: { id: "g1" } },
    );
    rerender({ id: "g2" });
    await act(async () => answers.g1!({ clientId: "old", merchantId: "old" }));
    expect(result.current).toEqual({ config: null, settled: false, failed: false });
    await act(async () => answers.g2!(CFG));
    expect(result.current).toEqual({ config: CFG, settled: true, failed: false });
  });

  /**
   * A lookup the page no longer waits on (the host's Retry, or another game) that fails late is not the new lookup
   * failing: the new one is still pending, or has answered, and must not read as "Couldn't reach the payment service."
   */
  describe("a superseded lookup that fails late", () => {
    type Lookup = { resolve: (v: typeof CFG) => void; reject: (e: unknown) => void };
    function heldLookups() {
      const lookups: Lookup[] = [];
      const fetchConfig = vi.fn(
        () =>
          new Promise<typeof CFG>((resolve, reject) => {
            lookups.push({ resolve, reject });
          }),
      );
      return { lookups, fetchConfig };
    }
    const supersede = {
      "after Retry": (rerender: (p: { id: string; attempt: number }) => void) =>
        rerender({ id: "g1", attempt: 1 }),
      "after the game changes": (rerender: (p: { id: string; attempt: number }) => void) =>
        rerender({ id: "g2", attempt: 0 }),
    };

    it.each(Object.keys(supersede) as (keyof typeof supersede)[])(
      "%s: the new lookup is not marked failed, before or after it answers",
      async (how) => {
        const { lookups, fetchConfig } = heldLookups();
        const { result, rerender } = renderHook(
          ({ id, attempt }: { id: string; attempt: number }) =>
            usePayPalCheckoutConfig(id, fetchConfig, attempt),
          { initialProps: { id: "g1", attempt: 0 } },
        );
        supersede[how](rerender);
        expect(fetchConfig).toHaveBeenCalledTimes(2);
        await act(async () => lookups[0]!.reject(new Error("server down")));
        expect(result.current).toEqual({ config: null, settled: false, failed: false });
        await act(async () => lookups[1]!.resolve(CFG));
        expect(result.current).toEqual({ config: CFG, settled: true, failed: false });
      },
    );

    it.each(Object.keys(supersede) as (keyof typeof supersede)[])(
      "%s: a failure after the new lookup answered leaves its answer as it was",
      async (how) => {
        const { lookups, fetchConfig } = heldLookups();
        const { result, rerender } = renderHook(
          ({ id, attempt }: { id: string; attempt: number }) =>
            usePayPalCheckoutConfig(id, fetchConfig, attempt),
          { initialProps: { id: "g1", attempt: 0 } },
        );
        supersede[how](rerender);
        await act(async () => lookups[1]!.resolve(CFG));
        expect(result.current).toEqual({ config: CFG, settled: true, failed: false });
        await act(async () => lookups[0]!.reject(new Error("server down")));
        expect(result.current).toEqual({ config: CFG, settled: true, failed: false });
      },
    );
  });
});

describe("payOptionsView", () => {
  const pending = { config: null, settled: false, failed: false };
  const none = { config: null, settled: true, failed: false };
  const ready = { config: CFG, settled: true, failed: false };
  const failed = { config: null, settled: true, failed: true };

  it("never says the host has no payment while PayPal is still pending", () => {
    expect(payOptionsView({ hasOtherMethods: false, paypal: pending })).toBe("loading");
    expect(payOptionsView({ hasOtherMethods: false, paypal: none })).toBe("empty");
  });

  it("shows the options as soon as there is anything to offer", () => {
    expect(payOptionsView({ hasOtherMethods: true, paypal: pending })).toBe("options");
    expect(payOptionsView({ hasOtherMethods: false, paypal: ready })).toBe("options");
    expect(payOptionsView({ hasOtherMethods: true, paypal: none })).toBe("options");
    expect(payOptionsView({ hasOtherMethods: true, paypal: failed })).toBe("options");
  });

  it("a failed or timed-out lookup with nothing else to offer is 'failed', never 'empty'", () => {
    expect(payOptionsView({ hasOtherMethods: false, paypal: failed })).toBe("failed");
  });
});
