// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, renderHook } from "@testing-library/react";
import { useAutosave } from "./use-autosave";

afterEach(cleanup);

type V = { name: string };

function setup(opts: {
  save?: (v: V) => Promise<void> | void;
  validate?: (v: V) => string | null;
}) {
  return renderHook(
    ({ value }: { value: V }) =>
      useAutosave<V>({
        value,
        save: opts.save ?? (() => {}),
        validate: opts.validate,
        delay: 10_000,
      }),
    { initialProps: { value: { name: "Sam" } } },
  );
}

describe("useAutosave flush result", () => {
  it("is true when nothing changed", async () => {
    const { result } = setup({});
    let ok: boolean | undefined;
    await act(async () => {
      ok = await result.current.flush();
    });
    expect(ok).toBe(true);
  });

  it("is true after a successful save", async () => {
    const save = vi.fn(async () => {});
    const { result, rerender } = setup({ save });
    rerender({ value: { name: "Sammy" } });
    let ok: boolean | undefined;
    await act(async () => {
      ok = await result.current.flush();
    });
    expect(save).toHaveBeenCalledTimes(1);
    expect(ok).toBe(true);
  });

  it("is false when the value is refused as invalid, and nothing is saved", async () => {
    const save = vi.fn(async () => {});
    const { result, rerender } = setup({
      save,
      validate: (v) => (v.name.trim() ? null : "name is required"),
    });
    rerender({ value: { name: "" } });
    let ok: boolean | undefined;
    await act(async () => {
      ok = await result.current.flush();
    });
    expect(save).not.toHaveBeenCalled();
    expect(ok).toBe(false);
    expect(result.current.status).toBe("invalid");
  });

  it("is false when the save fails", async () => {
    const { result, rerender } = setup({
      save: async () => {
        throw new Error("nope");
      },
    });
    rerender({ value: { name: "Sammy" } });
    let ok: boolean | undefined;
    await act(async () => {
      ok = await result.current.flush();
    });
    expect(ok).toBe(false);
    expect(result.current.status).toBe("error");
  });
});

describe("useAutosave when the value goes back to what is saved", () => {
  it("drops the refusal of the value in between", () => {
    const { result, rerender } = setup({
      validate: (v) => (v.name.trim() ? null : "name is required"),
    });
    rerender({ value: { name: "" } });
    expect(result.current.status).toBe("invalid");
    expect(result.current.reason).toBe("name is required");
    rerender({ value: { name: "Sam" } });
    expect(result.current.status).toBe("idle");
    expect(result.current.reason).toBeNull();
  });

  it("sends it again after a failed save, which may have been stored", async () => {
    const save = vi.fn<(v: V) => Promise<void>>(async () => {
      throw new Error("no answer");
    });
    const { result, rerender } = setup({ save });
    rerender({ value: { name: "Sammy" } });
    await act(async () => {
      await result.current.flush();
    });
    expect(result.current.status).toBe("error");

    save.mockImplementation(async () => {});
    rerender({ value: { name: "Sam" } });
    expect(result.current.status).toBe("dirty");
    let ok: boolean | undefined;
    await act(async () => {
      ok = await result.current.flush();
    });
    expect(save.mock.calls.map(([v]) => v.name)).toEqual(["Sammy", "Sam"]);
    expect(ok).toBe(true);
    expect(result.current.status).toBe("saved");
    expect(result.current.error).toBeNull();
  });
});

describe("useAutosave when the value changes while a save is running", () => {
  afterEach(() => void vi.useRealTimers());

  /** A save of "Sammy" that has no answer yet, and an edit to "Samuel" made meanwhile. */
  function editDuringSave(
    saveNewer: () => Promise<void> = async () => {},
    validate?: (v: V) => string | null,
  ) {
    let answer!: () => void;
    const save = vi.fn<(v: V) => Promise<void>>((v) =>
      v.name === "Sammy" ? new Promise<void>((resolve) => (answer = resolve)) : saveNewer(),
    );
    const hook = setup({ save, validate });
    hook.rerender({ value: { name: "Sammy" } });
    act(() => void hook.result.current.flush());
    hook.rerender({ value: { name: "Samuel" } });
    const sent = () => save.mock.calls.map(([v]) => v.name);
    expect(sent()).toEqual(["Sammy"]);
    return { ...hook, sent, answer: () => answer() };
  }

  it("flush saves the newer value as well before it says so", async () => {
    const { result, sent, answer } = editDuringSave();
    const flushed = result.current.flush();
    await act(async () => {
      answer();
      await flushed;
    });
    expect(sent()).toEqual(["Sammy", "Samuel"]);
    expect(await flushed).toBe(true);
    expect(result.current.status).toBe("saved");
  });

  it("flush is false when only the newer value fails, and it is not sent again by itself", async () => {
    vi.useFakeTimers();
    const { result, sent, answer } = editDuringSave(async () => {
      throw new Error("nope");
    });
    const flushed = result.current.flush();
    await act(async () => {
      answer();
      await flushed;
    });
    expect(await flushed).toBe(false);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20_000);
    });
    expect(sent()).toEqual(["Sammy", "Samuel"]);
    expect(result.current.status).toBe("error");
  });

  it("two calls to flush send the newer value once", async () => {
    const { result, sent, answer } = editDuringSave();
    const flushed = Promise.all([result.current.flush(), result.current.flush()]);
    await act(async () => {
      answer();
      await flushed;
    });
    expect(await flushed).toEqual([true, true]);
    expect(sent()).toEqual(["Sammy", "Samuel"]);
  });

  it("saves the newer value after the save when its delay ran out during it", async () => {
    vi.useFakeTimers();
    const { result, sent, answer } = editDuringSave();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(sent()).toEqual(["Sammy"]);
    await act(async () => {
      answer();
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(result.current.status).toBe("dirty");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(sent()).toEqual(["Sammy", "Samuel"]);
    expect(result.current.status).toBe("saved");
  });

  it("saves the earlier value again when the edit is undone during its save", async () => {
    vi.useFakeTimers();
    const { result, rerender, sent, answer } = editDuringSave();
    rerender({ value: { name: "Sam" } });
    await act(async () => {
      answer();
      await vi.advanceTimersByTimeAsync(0);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(sent()).toEqual(["Sammy", "Sam"]);
    expect(result.current.status).toBe("saved");
  });

  it("keeps saying why the newer value is refused when the save ends", async () => {
    const { result, rerender, sent, answer } = editDuringSave(undefined, (v) =>
      v.name ? null : "name is required",
    );
    rerender({ value: { name: "" } });
    expect(result.current.status).toBe("invalid");
    await act(async () => answer());
    expect(sent()).toEqual(["Sammy"]);
    expect(result.current.status).toBe("invalid");
    expect(result.current.reason).toBe("name is required");
  });

  it("does not send the same value twice when that save fails", async () => {
    const save = vi.fn<(v: V) => Promise<void>>(async () => {
      throw new Error("nope");
    });
    const { result, rerender } = setup({ save });
    rerender({ value: { name: "Sammy" } });
    let oks: boolean[] = [];
    await act(async () => {
      oks = await Promise.all([result.current.flush(), result.current.flush()]);
    });
    expect(oks).toEqual([false, false]);
    expect(save).toHaveBeenCalledTimes(1);
  });

  it("saves the newer value when the page is left", async () => {
    const { sent, answer, unmount } = editDuringSave();
    unmount();
    answer();
    await vi.waitFor(() => expect(sent()).toEqual(["Sammy", "Samuel"]));
  });
});
