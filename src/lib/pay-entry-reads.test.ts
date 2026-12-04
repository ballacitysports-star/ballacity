import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  loadPayEntry,
  noticePastDeadline,
  PAY_ENTRY_READ_DEADLINE_MS,
  PastDeadline,
  readPastDeadline,
  type PayEntryLoaded,
  type PayEntryReads,
} from "@/lib/pay-entry-reads";
import type { GamePaymentSettings, GamePaymentTerms, PaymentMethod } from "@/lib/payments";

const D = PAY_ENTRY_READ_DEADLINE_MS;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** A read answered after `ms` (a failure when `fail` is set). */
function after<T>(ms: number, value: T, fail = false): Promise<T> {
  return new Promise<T>((resolve, reject) =>
    setTimeout(() => (fail ? reject(new Error("504 PGRST003")) : resolve(value)), ms),
  );
}

async function advance(ms: number) {
  await vi.advanceTimersByTimeAsync(ms);
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("noticePastDeadline", () => {
  it("is quiet for a read that answers in time, and leaves no timer behind", async () => {
    const onPast = vi.fn();
    const p = noticePastDeadline(after(D - 1, "ok"), D, onPast);
    await advance(D - 1);
    await expect(p).resolves.toBe("ok");
    expect(vi.getTimerCount()).toBe(0);
    await advance(D * 2);
    expect(onPast).not.toHaveBeenCalled();
  });

  it("calls once at the deadline and still settles with the late answer", async () => {
    const onPast = vi.fn();
    const p = noticePastDeadline(after(D + 5000, "late"), D, onPast);
    await advance(D - 1);
    expect(onPast).not.toHaveBeenCalled();
    await advance(1);
    expect(onPast).toHaveBeenCalledTimes(1);
    await advance(5000);
    await expect(p).resolves.toBe("late");
    expect(onPast).toHaveBeenCalledTimes(1);
  });

  it("passes a late failure on as a failure", async () => {
    const onPast = vi.fn();
    const p = noticePastDeadline(after(D + 1, null, true), D, onPast);
    const seen = p.catch((e: Error) => e.message);
    await advance(D + 1);
    expect(onPast).toHaveBeenCalledTimes(1);
    await expect(seen).resolves.toBe("504 PGRST003");
  });

  it("is quiet for a failure before the deadline", async () => {
    const onPast = vi.fn();
    const p = noticePastDeadline(after(10, null, true), D, onPast);
    const seen = p.catch(() => "failed");
    await advance(D * 2);
    await expect(seen).resolves.toBe("failed");
    expect(onPast).not.toHaveBeenCalled();
  });

  it("clears its timer when the signal aborts, and sets none for an aborted signal", async () => {
    const onPast = vi.fn();
    const controller = new AbortController();
    void noticePastDeadline(new Promise(() => {}), D, onPast, controller.signal);
    expect(vi.getTimerCount()).toBe(1);
    controller.abort();
    expect(vi.getTimerCount()).toBe(0);
    void noticePastDeadline(new Promise(() => {}), D, onPast, controller.signal);
    expect(vi.getTimerCount()).toBe(0);
    await advance(D * 2);
    expect(onPast).not.toHaveBeenCalled();
  });
});

describe("readPastDeadline", () => {
  function handlers() {
    const calls: string[] = [];
    return {
      calls,
      onAnswer: vi.fn((a: unknown) => calls.push(`answer:${String(a)}`)),
      onFailure: vi.fn((why: unknown) =>
        calls.push(why instanceof PastDeadline ? "deadline" : `failed:${(why as Error).message}`),
      ),
    };
  }

  it("passes an answer in time on, with no failure", async () => {
    const h = handlers();
    readPastDeadline(after(100, "a"), { signal: new AbortController().signal, ...h });
    await advance(D * 2);
    expect(h.calls).toEqual(["answer:a"]);
  });

  it("reports the deadline once, then still passes the late answer on", async () => {
    const h = handlers();
    readPastDeadline(after(D * 5, "late"), { signal: new AbortController().signal, ...h });
    await advance(D);
    expect(h.calls).toEqual(["deadline"]);
    await advance(D * 4);
    expect(h.calls).toEqual(["deadline", "answer:late"]);
  });

  it("reports one failure only: a failure after the deadline adds nothing", async () => {
    const h = handlers();
    readPastDeadline(after(D + 10, null, true), { signal: new AbortController().signal, ...h });
    await advance(D + 10);
    expect(h.calls).toEqual(["deadline"]);
  });

  it("reports a failure before the deadline, and no deadline after it", async () => {
    const h = handlers();
    readPastDeadline(after(10, null, true), { signal: new AbortController().signal, ...h });
    await advance(D * 2);
    expect(h.calls).toEqual(["failed:504 PGRST003"]);
  });

  it("uses the deadline it is given", async () => {
    const h = handlers();
    readPastDeadline(new Promise(() => {}), {
      signal: new AbortController().signal,
      deadlineMs: 50,
      ...h,
    });
    await advance(49);
    expect(h.calls).toEqual([]);
    await advance(1);
    expect(h.calls).toEqual(["deadline"]);
  });

  it("calls nothing once aborted: not the deadline, not a late answer", async () => {
    const h = handlers();
    const controller = new AbortController();
    readPastDeadline(after(D * 2, "late"), { signal: controller.signal, ...h });
    await advance(D - 1);
    controller.abort();
    await advance(D * 3);
    expect(h.calls).toEqual([]);
  });

  it("drops the late answer when aborted after the deadline", async () => {
    const h = handlers();
    const controller = new AbortController();
    readPastDeadline(after(D * 2, "late"), { signal: controller.signal, ...h });
    await advance(D);
    controller.abort();
    await advance(D * 3);
    expect(h.calls).toEqual(["deadline"]);
  });
});

const HOST = "host-1";
const OTHER_PAYEE = "payee-2";
const ROW = {
  game_id: "g1",
  host_id: OTHER_PAYEE,
  requires_approval: false,
  entry_fee: 10,
} as unknown as GamePaymentSettings;
const METHODS = [{ id: "m1" }] as unknown as PaymentMethod[];
const TERMS = { entry_fee: 12 } as unknown as GamePaymentTerms;

type Overrides = Partial<{
  settings: () => Promise<GamePaymentSettings | null>;
  policy: () => Promise<{ requires_approval: boolean } | null>;
  terms: () => Promise<GamePaymentTerms | null>;
  methods: () => Promise<PaymentMethod[]>;
}>;

function setup(overrides: Overrides = {}, approved = () => false) {
  const reads = {
    settings: vi.fn(overrides.settings ?? (async () => ROW)),
    policy: vi.fn(overrides.policy ?? (async () => ({ requires_approval: false }))),
    terms: vi.fn(overrides.terms ?? (async () => TERMS)),
    methods: vi.fn(overrides.methods ?? (async () => METHODS)),
  };
  const controller = new AbortController();
  const events: string[] = [];
  const cb = {
    onStalled: vi.fn((read: string) => events.push(`stalled:${read}`)),
    onTerms: vi.fn((_terms: GamePaymentTerms | null) => events.push("terms")),
    onLoaded: vi.fn((_loaded: PayEntryLoaded) => events.push("loaded")),
    onFailed: vi.fn((_error: unknown) => events.push("failed")),
  };
  const done = loadPayEntry({
    gameId: "g1",
    gameHostId: HOST,
    approved,
    reads: reads as unknown as PayEntryReads,
    signal: controller.signal,
    ...cb,
  });
  return { reads, controller, events, cb, done };
}

describe("loadPayEntry", () => {
  it("with the settings row: lists the row's payee's methods and asks neither the policy nor the terms", async () => {
    const { reads, events, cb } = setup();
    await advance(0);
    expect(reads.policy).not.toHaveBeenCalled();
    expect(reads.terms).not.toHaveBeenCalled();
    expect(reads.methods).toHaveBeenCalledWith(OTHER_PAYEE, "g1");
    expect(events).toEqual(["loaded"]);
    expect(cb.onLoaded).toHaveBeenCalledWith({
      settings: ROW,
      setup: { hostId: OTHER_PAYEE, requiresApproval: false, source: "settings" },
      held: false,
      methods: METHODS,
    });
  });

  it("keeps a settings answer that comes after the deadline: the Retry shows, then the page loads", async () => {
    const { reads, events, cb } = setup({ settings: () => after(D + 4000, ROW) });
    await advance(D - 1);
    expect(events).toEqual([]);
    await advance(1);
    expect(events).toEqual(["stalled:settings"]);
    // The next read waits for the late answer.
    expect(reads.methods).not.toHaveBeenCalled();
    await advance(4000);
    expect(reads.methods).toHaveBeenCalledTimes(1);
    expect(events).toEqual(["stalled:settings", "loaded"]);
    expect(cb.onLoaded.mock.calls[0]![0]).toMatchObject({ settings: ROW, methods: METHODS });
  });

  it("gives every read its own deadline, and loads after all of them ran late", async () => {
    const { events } = setup({
      settings: () => after(D + 1000, null),
      policy: () => after(D + 1000, { requires_approval: false }),
      methods: () => after(D + 1000, METHODS),
    });
    await advance(D);
    expect(events).toEqual(["stalled:settings"]);
    await advance(1000 + D);
    expect(events).toEqual(["stalled:settings", "stalled:policy"]);
    // The policy's answer sends the methods read (and the terms read beside it, which answers at once here).
    await advance(1000 + D);
    expect(events).toEqual(["stalled:settings", "stalled:policy", "terms", "stalled:methods"]);
    await advance(1000);
    expect(events).toEqual([
      "stalled:settings",
      "stalled:policy",
      "terms",
      "stalled:methods",
      "loaded",
    ]);
  });

  it("without the row: asks the public policy, lists the game host's methods and reads the terms beside them", async () => {
    const { reads, cb } = setup({ settings: async () => null });
    await advance(0);
    expect(reads.policy).toHaveBeenCalledWith("g1");
    expect(reads.terms).toHaveBeenCalledWith("g1");
    expect(reads.methods).toHaveBeenCalledWith(HOST, "g1");
    expect(cb.onLoaded).toHaveBeenCalledWith({
      settings: null,
      setup: { hostId: HOST, requiresApproval: false, source: "public" },
      held: false,
      methods: METHODS,
    });
    expect(cb.onTerms).toHaveBeenCalledWith(TERMS);
  });

  it("never waits on the terms, and still passes them on however late they come", async () => {
    const { events, cb } = setup({
      settings: async () => null,
      terms: () => after(D * 10, TERMS),
    });
    await advance(0);
    expect(events).toEqual(["loaded"]);
    await advance(D * 10);
    expect(events).toEqual(["loaded", "terms"]);
    expect(cb.onTerms).toHaveBeenCalledWith(TERMS);
    expect(cb.onStalled).not.toHaveBeenCalled();
  });

  it("takes a failed terms read as no terms: no callback, no failure, no Retry", async () => {
    const { events } = setup({
      settings: async () => null,
      terms: async () => {
        throw new Error("function missing");
      },
    });
    await advance(D * 2);
    expect(events).toEqual(["loaded"]);
  });

  it("a failed policy read is a failure, never 'no approval needed', and lists no methods", async () => {
    const { reads, events } = setup({
      settings: async () => null,
      policy: async () => {
        throw new Error("504");
      },
    });
    await advance(D * 2);
    expect(events).toEqual(["failed"]);
    expect(reads.methods).not.toHaveBeenCalled();
    expect(reads.terms).not.toHaveBeenCalled();
  });

  it("a policy answer after the deadline still loads", async () => {
    const { events, cb } = setup({
      settings: async () => null,
      policy: () => after(D + 2000, { requires_approval: false }),
    });
    await advance(D + 2000);
    expect(events).toEqual(["stalled:policy", "terms", "loaded"]);
    expect(cb.onLoaded.mock.calls[0]![0]).toMatchObject({ methods: METHODS, held: false });
  });

  it("holds back the methods of a host who approves players first, until the viewer is approved", async () => {
    const { reads, cb } = setup({
      settings: async () => null,
      policy: async () => ({ requires_approval: true }),
    });
    await advance(0);
    expect(reads.methods).not.toHaveBeenCalled();
    expect(cb.onLoaded).toHaveBeenCalledWith({
      settings: null,
      setup: { hostId: HOST, requiresApproval: true, source: "public" },
      held: true,
      methods: [],
    });
  });

  it("reads the approval when the setup is known, not when the load starts", async () => {
    let approved = false;
    const { reads, cb } = setup(
      {
        settings: async () => null,
        policy: () => after(D + 1000, { requires_approval: true }),
      },
      () => approved,
    );
    await advance(D);
    approved = true;
    await advance(1000);
    expect(reads.methods).toHaveBeenCalledWith(HOST, "g1");
    expect(cb.onLoaded.mock.calls[0]![0]).toMatchObject({ held: false, methods: METHODS });
  });

  it("with no settings row anywhere: no setup, no methods", async () => {
    const { reads, cb } = setup({ settings: async () => null, policy: async () => null });
    await advance(0);
    expect(reads.methods).not.toHaveBeenCalled();
    expect(cb.onLoaded).toHaveBeenCalledWith({
      settings: null,
      setup: null,
      held: false,
      methods: [],
    });
  });

  it("a methods answer after the deadline still loads; a failed one is a failure", async () => {
    const late = setup({ methods: () => after(D + 500, METHODS) });
    await advance(D + 500);
    expect(late.events).toEqual(["stalled:methods", "loaded"]);
    const failing = setup({ methods: () => after(D + 500, [], true) });
    await advance(D + 500);
    expect(failing.events).toEqual(["stalled:methods", "failed"]);
  });

  it("a failed settings read is a failure, before or after the deadline", async () => {
    const early = setup({ settings: () => after(10, null, true) });
    await advance(D * 2);
    expect(early.events).toEqual(["failed"]);
    const late = setup({ settings: () => after(D + 10, null, true) });
    await advance(D + 10);
    expect(late.events).toEqual(["stalled:settings", "failed"]);
  });

  it("a read that never answers leaves the Retry up and nothing else", async () => {
    const { events, controller } = setup({ settings: () => new Promise(() => {}) });
    await advance(D * 20);
    expect(events).toEqual(["stalled:settings"]);
    controller.abort();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("calls nothing once aborted (a Retry or the page going away), and sends no further read", async () => {
    const settings = deferred<GamePaymentSettings | null>();
    const { reads, events, controller, done } = setup({ settings: () => settings.promise });
    await advance(D);
    expect(events).toEqual(["stalled:settings"]);
    controller.abort();
    settings.resolve(null);
    await done;
    await advance(D * 5);
    expect(events).toEqual(["stalled:settings"]);
    expect(reads.policy).not.toHaveBeenCalled();
    expect(reads.methods).not.toHaveBeenCalled();
  });

  it("drops terms that answer after an abort", async () => {
    const terms = deferred<GamePaymentTerms | null>();
    const { events, controller } = setup({
      settings: async () => null,
      terms: () => terms.promise,
    });
    await advance(0);
    expect(events).toEqual(["loaded"]);
    controller.abort();
    terms.resolve(TERMS);
    await advance(0);
    expect(events).toEqual(["loaded"]);
  });

  it("calls no stall for a deadline that would fall after an abort", async () => {
    const { events, controller } = setup({ methods: () => new Promise(() => {}) });
    await advance(D - 1);
    controller.abort();
    await advance(D * 3);
    expect(events).toEqual([]);
  });
});
