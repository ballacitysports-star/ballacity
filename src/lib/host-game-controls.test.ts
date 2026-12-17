// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";

/**
 * The game page's quick host settings (Close joins / Reopen, Start game, the signup and cancellation cutoffs) used to
 * fire the write and say "Joining closed." / "Game started. Have fun!" / the cutoff sentence at once, whatever the
 * database answered. The success words now wait for the write; a failed write, or one that changed no row (requireRow),
 * says so instead and asks the store to put the change back (undoOnError; hosted-games-store.undo.test.tsx covers the
 * store's side).
 */
const h = vi.hoisted(() => ({
  update: vi.fn(),
  toast: { success: vi.fn(), error: vi.fn() },
}));
vi.mock("sonner", () => ({ toast: h.toast }));
vi.mock("@/lib/hosted-games-store", () => ({ updateHostedGame: h.update }));

import { saveHostSetting, useHostSettingSave } from "./host-game-controls";

const CLOSE = { saved: "Joining closed.", failed: "Couldn't save that change. Try again." };

beforeEach(() => {
  h.update.mockReset();
  h.toast.success.mockReset();
  h.toast.error.mockReset();
});

describe("saveHostSetting", () => {
  it("says the success words once the write has resolved, and asks for the change to be put back on failure", async () => {
    let finish!: (g: unknown) => void;
    h.update.mockReturnValue(new Promise((r) => (finish = r)));
    const saving = saveHostSetting("g1", { joinsClosed: true }, CLOSE);
    expect(h.update).toHaveBeenCalledWith(
      "g1",
      { joinsClosed: true },
      { undoOnError: true, requireRow: true },
    );
    await Promise.resolve();
    expect(h.toast.success).not.toHaveBeenCalled();
    finish({ id: "g1", joinsClosed: true });
    await expect(saving).resolves.toBe(true);
    expect(h.toast.success).toHaveBeenCalledWith("Joining closed.");
    expect(h.toast.error).not.toHaveBeenCalled();
  });

  it.each([
    ["Close joins", { joinsClosed: true }, CLOSE],
    [
      "Start game",
      { status: "in_progress", joinsClosed: true },
      { saved: "Game started. Have fun!", failed: "Couldn't save that change. Try again." },
    ],
    [
      "the cancellation cutoff",
      { cancelCutoffMin: 120 },
      {
        saved: "Cancellations within 2 hours of start will count as late.",
        failed: "Couldn't save the cancellation cutoff. Try again.",
      },
    ],
  ])(
    "a failed write of %s says its failure words and never the success words",
    async (_l, patch, words) => {
      h.update.mockRejectedValue({
        message: "new row violates row-level security policy",
        code: "42501",
      });
      await expect(saveHostSetting("g1", patch as never, words)).resolves.toBe(false);
      expect(h.toast.error).toHaveBeenCalledWith(words.failed);
      expect(h.toast.success).not.toHaveBeenCalled();
    },
  );

  it("does not say the change was saved when this browser does not hold the game (nothing was written)", async () => {
    h.update.mockResolvedValue(undefined);
    await expect(saveHostSetting("g1", { joinsClosed: true }, CLOSE)).resolves.toBe(false);
    expect(h.toast.success).not.toHaveBeenCalled();
    expect(h.toast.error).toHaveBeenCalledWith(CLOSE.failed);
  });
});

describe("useHostSettingSave", () => {
  // Close joins, then Reopen before the close has answered: with both out, a refused close then a refused reopen put
  // the page back to the close's unsaved value. One save at a time, the reopen is never sent while the close is out.
  it("sends one save at a time and says so while it is out", async () => {
    let finish!: (g: unknown) => void;
    h.update.mockReturnValue(new Promise((r) => (finish = r)));
    const { result } = renderHook(() => useHostSettingSave());
    expect(result.current.saving).toBe(false);
    act(() => result.current.save("g1", { joinsClosed: true }, CLOSE));
    expect(result.current.saving).toBe(true);
    act(() =>
      result.current.save(
        "g1",
        { joinsClosed: false },
        { saved: "Joining reopened.", failed: CLOSE.failed },
      ),
    );
    expect(h.update).toHaveBeenCalledTimes(1);
    expect(h.update).toHaveBeenCalledWith(
      "g1",
      { joinsClosed: true },
      { undoOnError: true, requireRow: true },
    );
    await act(async () => finish(undefined));
    expect(result.current.saving).toBe(false);
    expect(h.toast.error).toHaveBeenCalledWith(CLOSE.failed);
    expect(h.toast.success).not.toHaveBeenCalled();
    // Once it has answered, the next save goes.
    h.update.mockResolvedValue({ id: "g1", joinsClosed: true });
    await act(async () => result.current.save("g1", { joinsClosed: true }, CLOSE));
    expect(h.update).toHaveBeenCalledTimes(2);
    expect(h.toast.success).toHaveBeenCalledWith("Joining closed.");
    expect(result.current.saving).toBe(false);
  });

  it("lets the next save go after a failed one", async () => {
    h.update.mockRejectedValueOnce({ message: "Failed to fetch" });
    const { result } = renderHook(() => useHostSettingSave());
    await act(async () => result.current.save("g1", { joinsClosed: true }, CLOSE));
    expect(result.current.saving).toBe(false);
    expect(h.toast.error).toHaveBeenCalledWith(CLOSE.failed);
    h.update.mockResolvedValueOnce({ id: "g1", joinsClosed: true });
    await act(async () => result.current.save("g1", { joinsClosed: true }, CLOSE));
    expect(h.update).toHaveBeenCalledTimes(2);
    expect(h.toast.success).toHaveBeenCalledWith("Joining closed.");
  });
});
