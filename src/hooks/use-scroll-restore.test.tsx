// @vitest-environment jsdom
/**
 * A list page keeps its place: after a reload, and after a quick look at another page. The page that comes next is often
 * shorter, and the browser then moves the window up before React has cleaned up the page that was left.
 */
import { StrictMode, useLayoutEffect } from "react";
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useScrollRestore } from "@/hooks/use-scroll-restore";

const KEY = "openrun:scroll:feed";
const stored = () => JSON.parse(window.sessionStorage.getItem(KEY) ?? "null") as { y: number };
const store = (y: number, ts = Date.now()) =>
  window.sessionStorage.setItem(KEY, JSON.stringify({ y, ts }));

let scrollTo: ReturnType<typeof vi.fn>;
/** The window at a place, as the browser says it. */
function windowAt(y: number) {
  Object.defineProperty(window, "scrollY", { configurable: true, value: y });
  window.dispatchEvent(new Event("scroll"));
}
const pageHeight = (h: number) =>
  Object.defineProperty(document.documentElement, "scrollHeight", { configurable: true, value: h });
const frames = () => act(async () => void (await new Promise((r) => setTimeout(r, 60))));

function List({ enabled = true }: { enabled?: boolean }) {
  useScrollRestore("feed", { pages: 12, enabled });
  return <p>list</p>;
}
/** The page that takes the list's place, shorter than where the member stood. */
function ShortPage() {
  useLayoutEffect(() => windowAt(907), []);
  return <p>game</p>;
}

beforeEach(() => {
  window.sessionStorage.clear();
  scrollTo = vi.fn(({ top }: { top: number }) => windowAt(top));
  vi.stubGlobal("scrollTo", scrollTo);
  pageHeight(4000);
  windowAt(0);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("useScrollRestore", () => {
  it("keeps the place the member left, not the one the next page forced", async () => {
    const shown = render(<List />);
    await frames();
    windowAt(2160);
    await frames();
    shown.rerender(<ShortPage />);
    await frames();
    expect(stored()).toMatchObject({ y: 2160, pages: 12 });

    // Back within a few seconds: the same place.
    shown.rerender(<List />);
    await frames();
    expect(scrollTo).toHaveBeenLastCalledWith(expect.objectContaining({ top: 2160 }));
  });

  it("finds the place again when React mounts the page twice, as it does in development", async () => {
    store(1500);
    render(
      <StrictMode>
        <List />
      </StrictMode>,
    );
    await frames();
    expect(scrollTo).toHaveBeenLastCalledWith(expect.objectContaining({ top: 1500 }));
    expect(stored().y).toBe(1500);
  });

  it("keeps the stored place when the page is left before the list was long enough for it", async () => {
    pageHeight(800);
    store(1500);
    const shown = render(<List />);
    await frames();
    expect(scrollTo).not.toHaveBeenCalled();
    shown.rerender(<ShortPage />);
    await frames();
    expect(stored().y).toBe(1500);
  });

  it("leaves a member who scrolls meanwhile where they are", async () => {
    pageHeight(800);
    store(1500);
    const shown = render(<List />);
    await frames();
    window.dispatchEvent(new Event("wheel"));
    windowAt(120);
    pageHeight(4000);
    shown.rerender(<List enabled />);
    await frames();
    expect(scrollTo).not.toHaveBeenCalled();
    expect(stored().y).toBe(120);
  });
});
