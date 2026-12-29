// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";

/**
 * The game page's read of the payment settings while the host's editor waits for them (EditGameModal opens its form
 * only once they are read, since its Save sends every payment setting back). The page's status read swallowed a
 * failure and nothing read the settings again, so the editor opened on the defaults. Now they are read until a read
 * answers, and an answer lands only if no newer read has (src/lib/read-order.ts).
 */
const getSettings = vi.fn();
vi.mock("@/lib/payments", () => ({
  getGamePaymentSettings: (...a: unknown[]) => getSettings(...a),
}));

const { useEditorSettingsRead } = await import("@/hooks/use-editor-settings-read");
const { newReadOrder, claimNewestRead } = await import("@/lib/read-order");
const { READ_RETRY_FIRST_MS, READ_TRY_FIRST_DEADLINE_MS, READ_TRY_MAX_DEADLINE_MS } =
  await import("@/lib/read-retry");

const OLD = { id: "s1", game_id: "g1", host_id: "host-1", requires_approval: true } as never;
const NEW = { id: "s1", game_id: "g1", host_id: "host-1", requires_approval: false } as never;
const KEY = "g1:host-1";

/** A read that answers when told to. */
function pendingRead() {
  let resolve!: (v: unknown) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise((res, rej) => {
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

type Props = { gameId: string | null; readKey: string | null };

function setup(initial: Props) {
  const reads = newReadOrder();
  const onLanded = vi.fn();
  const view = renderHook((p: Props) => useEditorSettingsRead({ ...p, reads, onLanded }), {
    initialProps: initial,
  });
  return { reads, onLanded, ...view };
}

beforeEach(() => {
  vi.useFakeTimers();
  getSettings.mockReset();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("useEditorSettingsRead", () => {
  it("reads nothing while the editor does not wait", async () => {
    const { result, onLanded } = setup({ gameId: null, readKey: null });
    await advance(READ_RETRY_FIRST_MS * 4);
    expect(getSettings).not.toHaveBeenCalled();
    expect(onLanded).not.toHaveBeenCalled();
    expect(result.current).toBe(false);
  });

  it("hands back the row with the game and viewer it was read for, numbered like the status reads", async () => {
    getSettings.mockResolvedValueOnce(OLD);
    const { onLanded, reads } = setup({ gameId: "g1", readKey: KEY });
    await advance(0);
    expect(getSettings).toHaveBeenCalledWith("g1", expect.any(AbortSignal));
    expect(onLanded).toHaveBeenCalledTimes(1);
    expect(onLanded).toHaveBeenCalledWith(OLD, KEY);
    expect(reads).toEqual({ sent: 1, newestApplied: 1 });
  });

  it("hands back null when the read answers that the game has no settings row", async () => {
    getSettings.mockResolvedValueOnce(null);
    const { onLanded } = setup({ gameId: "g1", readKey: KEY });
    await advance(0);
    expect(onLanded).toHaveBeenCalledWith(null, KEY);
  });

  it("never takes a failed read as 'no settings': it says it is trying again and reads until one answers", async () => {
    getSettings.mockRejectedValueOnce(new Error("504 PGRST003"));
    getSettings.mockRejectedValueOnce(new Error("Failed to fetch"));
    getSettings.mockResolvedValueOnce(OLD);
    const { result, onLanded } = setup({ gameId: "g1", readKey: KEY });
    expect(result.current).toBe(false);
    await advance(0);
    expect(result.current).toBe(true);
    expect(onLanded).not.toHaveBeenCalled();
    await advance(READ_RETRY_FIRST_MS);
    expect(getSettings).toHaveBeenCalledTimes(2);
    expect(onLanded).not.toHaveBeenCalled();
    await advance(READ_RETRY_FIRST_MS * 2);
    expect(getSettings).toHaveBeenCalledTimes(3);
    expect(onLanded).toHaveBeenCalledTimes(1);
    expect(onLanded).toHaveBeenCalledWith(OLD, KEY);
  });

  it("does not land an answer older than a read that already landed, and reads again so the editor does not wait for good", async () => {
    const first = pendingRead();
    const second = pendingRead();
    getSettings.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const { onLanded, reads } = setup({ gameId: "g1", readKey: KEY });
    // A status read sent after this one lands first, without marking the settings read for this game and viewer
    // (it was for another game, or the page was leaving), so the editor still waits.
    const statusReadNo = ++reads.sent;
    expect(claimNewestRead(reads, statusReadNo)).toBe(true);
    await act(async () => first.resolve(OLD));
    expect(onLanded).not.toHaveBeenCalled();
    // Read again at once, with a number newer than the status read's.
    expect(getSettings).toHaveBeenCalledTimes(2);
    await act(async () => second.resolve(NEW));
    expect(onLanded).toHaveBeenCalledTimes(1);
    expect(onLanded).toHaveBeenCalledWith(NEW, KEY);
    expect(reads.newestApplied).toBe(3);
  });

  it("stops when the editor stops waiting: a try still out does not land and nothing is tried again", async () => {
    const first = pendingRead();
    getSettings.mockReturnValueOnce(first.promise);
    const { onLanded, rerender, result } = setup({ gameId: "g1", readKey: KEY });
    rerender({ gameId: null, readKey: null });
    await act(async () => first.resolve(OLD));
    await advance(READ_RETRY_FIRST_MS * 8);
    expect(onLanded).not.toHaveBeenCalled();
    expect(getSettings).toHaveBeenCalledTimes(1);
    expect(result.current).toBe(false);
  });

  it("does not hand one viewer's read to another: a read sent for the old key is dropped", async () => {
    const forHost = pendingRead();
    getSettings.mockReturnValueOnce(forHost.promise).mockResolvedValueOnce(NEW);
    const { onLanded, rerender } = setup({ gameId: "g1", readKey: KEY });
    rerender({ gameId: "g1", readKey: "g1:co-host-2" });
    await advance(0);
    await act(async () => forHost.resolve(OLD));
    expect(onLanded).toHaveBeenCalledTimes(1);
    expect(onLanded).toHaveBeenCalledWith(NEW, "g1:co-host-2");
  });

  it("cancels the request of each try that is let go, and the one still out when the editor stops waiting", async () => {
    // Each try hands its request its AbortSignal (src/lib/read-retry.ts). While every request is lost, tries start at
    // 0, 8 and 24 s, and the one at 40 s lets the third go.
    getSettings.mockImplementation(() => new Promise(() => {}));
    const { rerender } = setup({ gameId: "g1", readKey: KEY });
    await advance(READ_TRY_FIRST_DEADLINE_MS + 2 * READ_TRY_MAX_DEADLINE_MS);
    const cancelled = () =>
      getSettings.mock.calls.map((c) => (c[1] as AbortSignal | undefined)?.aborted);
    expect(cancelled()).toEqual([false, false, true, false]);
    rerender({ gameId: null, readKey: null });
    expect(cancelled()).toEqual([true, true, true, true]);
  });
});
