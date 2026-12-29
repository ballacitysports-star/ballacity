// @vitest-environment jsdom
/**
 * The charts of /admin/location-analytics: what they draw, and the box with a row's counts. The maths behind them has
 * its own test (src/lib/count-chart.test.ts).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { CountChart } from "./CountChart";

/** jsdom lays nothing out: a chart of 552 by 238 pixels leaves a plot of 500 by 200 below plain labels. */
const WIDTH = 552;
const HEIGHT = 238;
/** What the charts on screen do when their box is resized. */
const onResize = new Set<() => void>();

beforeEach(() => {
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(WIDTH);
  // Only the box with a row's counts sets its visibility; it is 100 by 50.
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
    this: HTMLElement,
  ) {
    return this.style.visibility ? new DOMRect(0, 0, 100, 50) : new DOMRect(0, 0, WIDTH, HEIGHT);
  });
  // Six pixels a letter.
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
    measureText: (text: string) => ({ width: text.length * 6 }),
  } as unknown as CanvasRenderingContext2D);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(private callback: () => void) {}
      observe() {
        onResize.add(this.callback);
      }
      disconnect() {
        onResize.delete(this.callback);
      }
    },
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const LINES = [
  { key: "blocked", color: "red" },
  { key: "timeout", color: "blue" },
];
const DAYS = Array.from({ length: 11 }, (_, i) => ({
  date: `12-${10 + i}`,
  blocked: 1,
  timeout: i,
}));
const COUNTS = [{ key: "count", color: "green" }];
const BROWSERS = [
  { browser: "Chrome", count: 4 },
  { browser: "Safari", count: 1 },
];

const texts = (el: Element) => [...el.querySelectorAll("svg text")].map((t) => t.textContent);
/** Each bar's left side, width and height, to the pixel. */
const bars = (el: Element) =>
  [...el.querySelectorAll('rect[fill="green"]')].map((r) =>
    ["x", "width", "height"].map((side) => Math.round(Number(r.getAttribute(side)))),
  );
/** Each line's colour, and where it ends, to the pixel. */
const lineEnds = (el: Element) =>
  [...el.querySelectorAll("path[stroke-width='2']")].map((p) => [
    p.getAttribute("stroke"),
    ...p
      .getAttribute("d")!
      .split(",")
      .slice(-2)
      .map((n) => Math.round(Number(n))),
  ]);
/** The box with a row's counts, or null while it is put away. */
const box = (el: Element) => {
  const node = el.querySelector("p")?.parentElement;
  return node?.style.visibility === "visible" ? node.textContent : null;
};
/** Where that box stands. */
const place = (el: Element) => el.querySelector("p")!.parentElement!.style.transform;

describe("CountChart", () => {
  it("draws a line per series over the days, with the counts, the days that fit and a legend", () => {
    const { container, rerender } = render(
      <CountChart rows={DAYS} labelKey="date" series={LINES} />,
    );
    // The last day is on the plot's right edge, with 1 blocked and 10 timeouts; the axis goes to 12.
    expect(lineEnds(container)).toEqual([
      ["red", 500, 183],
      ["blue", 500, 33],
    ]);
    const labels = [...container.querySelectorAll("svg text")];
    // 30 pixels wide and 50 apart, so all of them fit; the last one moves left to stay within the chart.
    expect(labels.slice(0, 11).map((t) => [t.textContent, t.getAttribute("x")])).toEqual(
      DAYS.map((d, i) => [d.date, `${Math.min(50 * i, 493)}`]),
    );
    expect(
      labels.slice(11).map((t) => [t.textContent, t.parentElement!.getAttribute("transform")]),
    ).toEqual(["0", "3", "6", "9", "12"].map((n, i) => [n, `translate(0 ${200 - 50 * i})`]));
    expect(screen.getAllByRole("listitem").map((li) => li.textContent)).toEqual([
      "blocked",
      "timeout",
    ]);
    rerender(<CountChart rows={DAYS} labelKey="date" series={[...LINES].reverse()} />);
    expect(lineEnds(container)).toEqual([
      ["blue", 500, 33],
      ["red", 500, 183],
    ]);
  });

  it("names every bar when the labels are slanted, and otherwise those that fit", () => {
    // Bars 50 pixels apart, with names of 54.
    const rows = [..."ABCDEFGHIJ"].map((letter) => ({ reason: `Reason ${letter}`, count: 1 }));
    const chart = (slanted: boolean) => (
      <CountChart rows={rows} labelKey="reason" series={COUNTS} bars slanted={slanted} />
    );
    const names = () => texts(container).filter((t) => t?.startsWith("Reason"));
    const { container, rerender } = render(chart(true));
    expect(names()).toEqual(rows.map((r) => r.reason));
    // Slanted names need more room below the plot.
    const first = () => container.querySelector("svg text")!;
    expect(first().getAttribute("transform")).toBe("rotate(-20 25 8)");
    expect(first().parentElement!.getAttribute("transform")).toBe("translate(0 170)");
    rerender(chart(false));
    expect(names()).toEqual(["Reason B", "Reason D", "Reason F", "Reason H", "Reason J"]);
    expect(first().getAttribute("transform")).toBeNull();
    expect(first().parentElement!.getAttribute("transform")).toBe("translate(0 200)");
  });

  it("shows the counts of the day pointed at, until the pointer leaves the plot", () => {
    const { container } = render(<CountChart rows={DAYS} labelKey="date" series={LINES} />);
    expect(box(container)).toBeNull();
    // The plot starts at 44, 8, and the days are 50 apart: 80 pixels in is nearest to the third one.
    const plot = container.querySelector("svg")!;
    fireEvent.mouseMove(plot, { clientX: 44 + 80, clientY: 60 });
    expect(box(container)).toBe("12-12blocked : 1timeout : 2");
    // Beside that day, below the pointer; a line marks the day.
    expect(place(container)).toBe("translate(110px, 62px)");
    expect(container.querySelector('line[stroke="#ccc"]')!.getAttribute("x1")).toBe("100");
    // Read last, after the legend.
    expect(container.textContent).toMatch(/blockedtimeout12-12blocked : 1timeout : 2$/);
    expect(container.querySelectorAll("circle")).toHaveLength(2);
    // Over the counts on the left, beside the plot.
    fireEvent.mouseMove(plot, { clientX: 20, clientY: 60 });
    expect(box(container)).toBeNull();
    expect(container.querySelectorAll("circle")).toHaveLength(0);
    fireEvent.mouseMove(plot, { clientX: 44 + 500, clientY: 60 });
    expect(box(container)).toBe("12-20blocked : 1timeout : 10");
    // On the day's other side, where it would leave the plot.
    expect(place(container)).toBe("translate(390px, 62px)");
    fireEvent.mouseLeave(container.firstElementChild!);
    expect(box(container)).toBeNull();
  });

  it("puts the box away on Escape until the pointer moves, and follows a finger too", () => {
    const { container } = render(
      <CountChart rows={BROWSERS} labelKey="browser" series={COUNTS} bars />,
    );
    const plot = container.querySelector("svg")!;
    fireEvent.touchMove(plot, { changedTouches: [{ clientX: 44 + 240, clientY: 60 }] });
    expect(box(container)).toBe("Chromecount : 4");
    fireEvent.keyDown(document, { key: "Tab" });
    expect(box(container)).toBe("Chromecount : 4");
    fireEvent.keyDown(document, { key: "Escape" });
    expect(box(container)).toBeNull();
    fireEvent.mouseMove(plot, { clientX: 44 + 260, clientY: 60 });
    expect(box(container)).toBe("Safaricount : 1");
  });

  it("draws the finished picture straight away, also when the counts change", () => {
    const chart = (rows: typeof BROWSERS) => (
      <CountChart rows={rows} labelKey="browser" series={COUNTS} bars />
    );
    const { container, rerender } = render(chart(BROWSERS));
    expect(bars(container)).toEqual([
      [25, 200, 200],
      [275, 200, 50],
    ]);
    rerender(chart([{ browser: "Chrome", count: 2 }, BROWSERS[1]]));
    expect(bars(container)).toEqual([
      [25, 200, 100],
      [275, 200, 50],
    ]);
  });

  it("draws again to the new size when its box is resized", () => {
    const { container } = render(<CountChart rows={DAYS} labelKey="date" series={LINES} />);
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(WIDTH - 200);
    act(() => onResize.forEach((draw) => draw()));
    expect(lineEnds(container)).toEqual([
      ["red", 300, 183],
      ["blue", 300, 33],
    ]);
  });

  it("stops watching its box and the Escape key when it goes", () => {
    const added = vi.spyOn(document, "addEventListener");
    const removed = vi.spyOn(document, "removeEventListener");
    const { unmount } = render(<CountChart rows={DAYS} labelKey="date" series={LINES} />);
    const keys = added.mock.calls.filter(([type]) => type === "keydown");
    expect(keys).toHaveLength(1);
    expect(onResize.size).toBe(1);
    unmount();
    expect(removed).toHaveBeenCalledWith("keydown", keys[0][1]);
    expect(onResize.size).toBe(0);
  });

  it("draws nothing without room, and no rows without counts", () => {
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(0);
    const { container, unmount } = render(
      <CountChart rows={BROWSERS} labelKey="browser" series={COUNTS} bars />,
    );
    expect(container.querySelector("svg")).toBeNull();
    unmount();
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(WIDTH);
    const empty = render(<CountChart rows={[]} labelKey="browser" series={COUNTS} bars />);
    expect(texts(empty.container)).toEqual(["0", "1", "2", "3", "4"]);
    expect(bars(empty.container)).toEqual([]);
  });
});
