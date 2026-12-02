// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";

const getPolicy = vi.fn();
vi.mock("@/lib/payments", () => ({
  getGameJoinPolicy: (...a: unknown[]) => getPolicy(...a),
}));

const { useGameJoinPolicy } = await import("@/hooks/use-game-join-policy");
const {
  READ_TRY_FIRST_DEADLINE_MS: JOIN_POLICY_TRY_DEADLINE_MS,
  READ_RETRY_FIRST_MS: JOIN_POLICY_FIRST_RETRY_MS,
  READ_RETRY_MAX_MS: JOIN_POLICY_MAX_RETRY_MS,
} = await import("@/lib/read-retry");

const SETTINGS = { id: "s", game_id: "g1", host_id: "h", requires_approval: true } as never;
const UNKNOWN = { requiresApproval: null, known: false };

/** A read that answers when told to, and records the signal it was given. */
function pendingRead() {
  let resolve!: (v: { requires_approval: boolean } | null) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<{ requires_approval: boolean } | null>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function advance(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  getPolicy.mockReset();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("useGameJoinPolicy", () => {
  it("takes the flag from the settings row when the viewer reads it, and asks nothing", () => {
    const { result } = renderHook(() => useGameJoinPolicy("g1", SETTINGS));
    expect(result.current).toEqual({ requiresApproval: true, known: true });
    expect(getPolicy).not.toHaveBeenCalled();
  });

  it("is not known until the public read answers, then has the host's flag", async () => {
    const read = pendingRead();
    getPolicy.mockReturnValueOnce(read.promise);
    const { result } = renderHook(() => useGameJoinPolicy("g1", null));
    expect(result.current).toEqual(UNKNOWN);
    expect(getPolicy).toHaveBeenCalledWith("g1", expect.any(AbortSignal));
    await act(async () => read.resolve({ requires_approval: false }));
    expect(result.current).toEqual({ requiresApproval: false, known: true });
  });

  it("is known with no flag when the game has no settings row (the caller's default applies)", async () => {
    getPolicy.mockResolvedValueOnce(null);
    const { result } = renderHook(() => useGameJoinPolicy("g1", null));
    await advance(0);
    expect(result.current).toEqual({ requiresApproval: null, known: true });
  });

  it("tries again after a failed read, and is known once a try answers", async () => {
    getPolicy
      .mockRejectedValueOnce(new Error("504 PGRST003"))
      .mockResolvedValueOnce({ requires_approval: false });
    const { result } = renderHook(() => useGameJoinPolicy("g1", null));
    await advance(0);
    expect(getPolicy).toHaveBeenCalledTimes(1);
    expect(result.current).toEqual(UNKNOWN);
    await advance(JOIN_POLICY_FIRST_RETRY_MS - 1);
    expect(getPolicy).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(getPolicy).toHaveBeenCalledTimes(2);
    expect(result.current).toEqual({ requiresApproval: false, known: true });
  });

  it("doubles the pause after each failure, up to the longest pause, and keeps trying", async () => {
    getPolicy.mockRejectedValue(new Error("down"));
    renderHook(() => useGameJoinPolicy("g1", null));
    await advance(0);
    const starts: number[] = [];
    let t = 0;
    for (let i = 0; i < 9; i++) {
      // Step one millisecond at a time across the next pause, noting when the next try starts.
      const before = getPolicy.mock.calls.length;
      while (getPolicy.mock.calls.length === before) {
        await advance(1);
        t += 1;
        if (t > 200_000) throw new Error("no retry");
      }
      starts.push(t);
    }
    const pauses = starts.map((s, i) => s - (i === 0 ? 0 : starts[i - 1]!));
    expect(pauses).toEqual([1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000, 30_000, 30_000]);
    expect(JOIN_POLICY_MAX_RETRY_MS).toBe(30_000);
  });

  it("starts another try alongside one that has not answered by its deadline, and takes the first answer", async () => {
    const first = pendingRead();
    const second = pendingRead();
    getPolicy.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const { result } = renderHook(() => useGameJoinPolicy("g1", null));
    const firstSignal = getPolicy.mock.calls[0]![1] as AbortSignal;
    await advance(JOIN_POLICY_TRY_DEADLINE_MS - 1);
    expect(getPolicy).toHaveBeenCalledTimes(1);
    await advance(1);
    // The slow first try is kept; a second one is out beside it.
    expect(getPolicy).toHaveBeenCalledTimes(2);
    expect(firstSignal.aborted).toBe(false);
    expect(result.current).toEqual(UNKNOWN);
    await act(async () => second.resolve({ requires_approval: true }));
    expect(result.current).toEqual({ requiresApproval: true, known: true });
    // Once one answered, the other is no longer wanted.
    expect(firstSignal.aborted).toBe(true);
  });

  it("uses a slow first answer that comes after its deadline (another try is out beside it)", async () => {
    const first = pendingRead();
    const second = pendingRead();
    getPolicy.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const { result } = renderHook(() => useGameJoinPolicy("g1", null));
    const firstSignal = getPolicy.mock.calls[0]![1] as AbortSignal;
    await advance(JOIN_POLICY_TRY_DEADLINE_MS + 1);
    expect(getPolicy).toHaveBeenCalledTimes(2);
    expect(firstSignal.aborted).toBe(false);
    // The first try answers after its deadline, while the second is still out: its answer is the one used.
    await act(async () => first.resolve({ requires_approval: false }));
    expect(result.current).toEqual({ requiresApproval: false, known: true });
    const secondSignal = getPolicy.mock.calls[1]![1] as AbortSignal;
    expect(secondSignal.aborted).toBe(true);
    await act(async () => second.resolve({ requires_approval: true }));
    expect(result.current).toEqual({ requiresApproval: false, known: true });
  });

  it("never takes a settings row for another game as this game's answer", async () => {
    const read = pendingRead();
    getPolicy.mockReturnValueOnce(read.promise);
    const otherRow = { ...(SETTINGS as object), game_id: "g2", requires_approval: false } as never;
    const { result } = renderHook(() => useGameJoinPolicy("g1", otherRow));
    expect(result.current).toEqual(UNKNOWN);
    expect(getPolicy).toHaveBeenCalledWith("g1", expect.any(AbortSignal));
    await act(async () => read.resolve({ requires_approval: true }));
    expect(result.current).toEqual({ requiresApproval: true, known: true });
  });

  it("stops trying, and cancels the read in flight, when the page goes away", async () => {
    const read = pendingRead();
    getPolicy.mockReturnValueOnce(read.promise).mockRejectedValue(new Error("down"));
    const { unmount } = renderHook(() => useGameJoinPolicy("g1", null));
    const signal = getPolicy.mock.calls[0]![1] as AbortSignal;
    unmount();
    expect(signal.aborted).toBe(true);
    await act(async () => read.reject(new Error("AbortError")));
    await advance(JOIN_POLICY_MAX_RETRY_MS * 4);
    expect(getPolicy).toHaveBeenCalledTimes(1);
  });

  it("stops trying once the viewer reads the settings row, and takes the flag from it", async () => {
    getPolicy.mockRejectedValue(new Error("down"));
    const { result, rerender } = renderHook(
      ({ s }: { s: unknown }) => useGameJoinPolicy("g1", s as never),
      {
        initialProps: { s: null as unknown },
      },
    );
    await advance(0);
    expect(getPolicy).toHaveBeenCalledTimes(1);
    rerender({ s: SETTINGS });
    expect(result.current).toEqual({ requiresApproval: true, known: true });
    await advance(JOIN_POLICY_MAX_RETRY_MS * 4);
    expect(getPolicy).toHaveBeenCalledTimes(1);
  });

  it("keeps the flag it last read from the row, not an older public answer, once the row is gone", async () => {
    // A visitor's public read says no approval; they join and read the row; the host turns approval on; they leave.
    getPolicy.mockResolvedValueOnce({ requires_approval: false });
    const { result, rerender } = renderHook(
      ({ s }: { s: unknown }) => useGameJoinPolicy("g1", s as never),
      { initialProps: { s: null as unknown } },
    );
    await advance(0);
    expect(result.current).toEqual({ requiresApproval: false, known: true });
    rerender({ s: { ...(SETTINGS as object), requires_approval: false } });
    rerender({ s: { ...(SETTINGS as object), requires_approval: true } });
    expect(result.current).toEqual({ requiresApproval: true, known: true });
    // The fresh public read after leaving has not answered yet.
    getPolicy.mockReturnValueOnce(new Promise(() => {}));
    rerender({ s: null });
    expect(result.current).toEqual({ requiresApproval: true, known: true });
    expect(getPolicy).toHaveBeenCalledTimes(2);
  });

  it("never lets another game's answer stand in for this game's", async () => {
    getPolicy.mockResolvedValueOnce({ requires_approval: false });
    const { result, rerender } = renderHook(
      ({ id }: { id: string }) => useGameJoinPolicy(id, null),
      {
        initialProps: { id: "g1" },
      },
    );
    await advance(0);
    expect(result.current).toEqual({ requiresApproval: false, known: true });
    const g2 = pendingRead();
    getPolicy.mockReturnValueOnce(g2.promise);
    rerender({ id: "g2" });
    expect(result.current).toEqual(UNKNOWN);
    expect(getPolicy).toHaveBeenLastCalledWith("g2", expect.any(AbortSignal));
    await act(async () => g2.resolve({ requires_approval: true }));
    expect(result.current).toEqual({ requiresApproval: true, known: true });
  });

  it("asks nothing without a game", () => {
    const { result } = renderHook(() => useGameJoinPolicy(undefined, null));
    expect(result.current).toEqual(UNKNOWN);
    expect(getPolicy).not.toHaveBeenCalled();
  });
});
