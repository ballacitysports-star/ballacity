// @vitest-environment jsdom
/**
 * HashScrollTarget: a block a link opens at with `#<id>`. With `settleMs` (Me's "Upcoming" list, where Home's "My
 * games" lands) it is held at the top while the page above it is still loading, and let go the moment the person
 * touches the page or the time is up; only then is the page told it has arrived, so it can take the hash away.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render } from "@testing-library/react";
import { HashScrollTarget } from "./HashScrollTarget";

type Resize = { callback: () => void; observed: Element[]; disconnected: boolean };

const observers: Resize[] = [];
const scrolls: ScrollIntoViewOptions[] = [];

class FakeResizeObserver {
  private readonly self: Resize;
  constructor(callback: () => void) {
    this.self = { callback, observed: [], disconnected: false };
    observers.push(this.self);
  }
  observe(el: Element) {
    this.self.observed.push(el);
  }
  disconnect() {
    this.self.disconnected = true;
  }
  unobserve() {}
}

const at = (hash: string) => window.history.replaceState(null, "", `/profile${hash}`);
/** The page above the block changed height: every observer that is still watching is told. */
const pageResized = () => {
  for (const o of observers) if (!o.disconnected) o.callback();
};

beforeEach(() => {
  vi.useFakeTimers();
  observers.length = 0;
  scrolls.length = 0;
  vi.stubGlobal("ResizeObserver", FakeResizeObserver);
  Element.prototype.scrollIntoView = function (options?: boolean | ScrollIntoViewOptions) {
    scrolls.push(typeof options === "object" ? options : {});
  };
  at("#my-games");
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  at("");
});

const held = (onArrived: () => void) =>
  render(
    <HashScrollTarget id="my-games" settleMs={1500} onArrived={onArrived}>
      <p>list</p>
    </HashScrollTarget>,
  );

describe("HashScrollTarget", () => {
  it("draws the block with its id and does nothing when the link did not ask for it", () => {
    at("#something-else");
    const onArrived = vi.fn();
    const { container } = held(onArrived);
    expect(container.querySelector("#my-games")?.textContent).toBe("list");
    expect(scrolls).toEqual([]);
    expect(observers).toEqual([]);
    vi.advanceTimersByTime(5000);
    expect(onArrived).not.toHaveBeenCalled();
  });

  it("without a settle time, scrolls smoothly once and says it has arrived", () => {
    at("#attendance");
    const onArrived = vi.fn();
    render(
      <HashScrollTarget id="attendance" onArrived={onArrived}>
        <p>roster</p>
      </HashScrollTarget>,
    );
    expect(scrolls).toEqual([{ behavior: "smooth", block: "start" }]);
    expect(onArrived).toHaveBeenCalledTimes(1);
    expect(observers).toEqual([]);
  });

  it("jumps to the block with no animation and is not done yet", () => {
    const onArrived = vi.fn();
    held(onArrived);
    expect(scrolls).toEqual([{ behavior: "instant", block: "start" }]);
    expect(onArrived).not.toHaveBeenCalled();
  });

  it("puts the block back each time the page above it changes height", () => {
    held(vi.fn());
    expect(observers).toHaveLength(1);
    expect(observers[0]!.observed).toEqual([document.body]);
    pageResized();
    pageResized();
    expect(scrolls).toHaveLength(3);
    expect(scrolls.every((s) => s.behavior === "instant")).toBe(true);
  });

  it("lets go when the time is up, and says so once", () => {
    const onArrived = vi.fn();
    held(onArrived);
    vi.advanceTimersByTime(1499);
    expect(onArrived).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(onArrived).toHaveBeenCalledTimes(1);
    expect(observers[0]!.disconnected).toBe(true);
    // Let go for good: the page growing later does not pull the person back.
    pageResized();
    expect(scrolls).toHaveLength(1);
    vi.advanceTimersByTime(10_000);
    expect(onArrived).toHaveBeenCalledTimes(1);
  });

  for (const event of ["wheel", "touchstart", "pointerdown", "keydown"]) {
    it(`lets go the moment the person takes over the page (${event}), and says so once`, () => {
      const onArrived = vi.fn();
      held(onArrived);
      act(() => {
        window.dispatchEvent(new Event(event));
      });
      expect(onArrived).toHaveBeenCalledTimes(1);
      expect(observers[0]!.disconnected).toBe(true);
      pageResized();
      expect(scrolls).toHaveLength(1);
      // Neither a second touch nor the timer says it again.
      act(() => {
        window.dispatchEvent(new Event(event));
      });
      vi.advanceTimersByTime(5000);
      expect(onArrived).toHaveBeenCalledTimes(1);
    });
  }

  it("leaves the hash for the next visit when the page is left before it settled", () => {
    const onArrived = vi.fn();
    const view = held(onArrived);
    view.unmount();
    expect(observers[0]!.disconnected).toBe(true);
    vi.advanceTimersByTime(5000);
    act(() => {
      window.dispatchEvent(new Event("pointerdown"));
    });
    expect(onArrived).not.toHaveBeenCalled();
  });

  it("uses the newest onArrived, without starting over when the page hands it a new one", () => {
    const first = vi.fn();
    const second = vi.fn();
    const view = held(first);
    view.rerender(
      <HashScrollTarget id="my-games" settleMs={1500} onArrived={second}>
        <p>list</p>
      </HashScrollTarget>,
    );
    expect(scrolls).toHaveLength(1);
    vi.advanceTimersByTime(1500);
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledTimes(1);
  });

  it("still holds and settles where the browser has no ResizeObserver", () => {
    vi.stubGlobal("ResizeObserver", undefined);
    const onArrived = vi.fn();
    held(onArrived);
    expect(scrolls).toHaveLength(1);
    vi.advanceTimersByTime(1500);
    expect(onArrived).toHaveBeenCalledTimes(1);
  });
});
