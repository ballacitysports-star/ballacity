/** The maths behind components/admin/CountChart. */
import { describe, expect, it } from "vitest";
import { countTicks, fittingLabels, smoothLine } from "./count-chart";

describe("countTicks", () => {
  it("gives five whole counts from 0 that reach the highest one in round steps", () => {
    expect(countTicks(0)).toEqual([0, 1, 2, 3, 4]);
    expect(countTicks(5)).toEqual([0, 2, 4, 6, 8]);
    expect(countTicks(40)).toEqual([0, 10, 20, 30, 40]);
    expect(countTicks(41)).toEqual([0, 15, 30, 45, 60]);
    expect(countTicks(163)).toEqual([0, 45, 90, 135, 180]);
    expect(countTicks(1000)).toEqual([0, 250, 500, 750, 1000]);
    expect(countTicks(5000)).toEqual([0, 1500, 3000, 4500, 6000]);
  });

  it("always has room for the highest count, and little more than that", () => {
    for (let max = 5; max <= 5000; max++) {
      const ticks = countTicks(max);
      expect(ticks.every(Number.isInteger)).toBe(true);
      expect(ticks[4]).toBeGreaterThanOrEqual(max);
      expect(ticks[4]).toBeLessThanOrEqual(max * 1.6);
    }
  });
});

describe("fittingLabels", () => {
  const widths = (n: number) => Array.from({ length: n }, () => 30);

  it("shows every label where there is room", () => {
    expect(fittingLabels([0, 50, 100], widths(3), -44, 144).map((l) => l.index)).toEqual([0, 1, 2]);
  });

  it("drops labels that would touch, keeping the last one, and returns the rest first to last", () => {
    const middles = [0, 20, 40, 60, 80, 100];
    expect(fittingLabels(middles, widths(6), -44, 144)).toEqual([
      { index: 1, x: 20 },
      { index: 3, x: 60 },
      { index: 5, x: 100 },
    ]);
  });

  it("moves the last label left when it would stick out, and leaves out one that sticks out on the left", () => {
    expect(fittingLabels([0, 50, 100], widths(3), -5, 108)).toEqual([
      { index: 1, x: 50 },
      { index: 2, x: 93 },
    ]);
  });
});

describe("smoothLine", () => {
  const numbers = (d: string) => d.match(/-?[\d.]+(e-?\d+)?/g)!.map(Number);

  it("goes through every point", () => {
    const points = [
      [0, 40],
      [10, 0],
      [20, 40],
      [30, 25],
    ];
    const n = numbers(smoothLine(points));
    // A move (x, y), then one curve per point: two handles and the point itself.
    expect([[n[0], n[1]], ...[1, 2, 3].map((i) => n.slice(6 * i, 6 * i + 2))]).toEqual(points);
  });

  it("never swings past the two counts it runs between", () => {
    // Twice in a row up, and twice in a row down.
    const ys = [40, 40, 0, 10, 12, 40, 30, 5, 5, 38];
    const n = numbers(smoothLine(ys.map((y, i) => [i * 10, y])));
    for (let i = 1; i < ys.length; i++) {
      const [low, high] = [ys[i - 1], ys[i]].sort((a, b) => a - b);
      // The curve stays inside the box of its end points and handles.
      for (const handle of [n[6 * i - 3], n[6 * i - 1]]) {
        expect(handle).toBeGreaterThanOrEqual(low - 1e-9);
        expect(handle).toBeLessThanOrEqual(high + 1e-9);
      }
    }
  });

  it("draws two points, or a steady rise, as a straight line, and one as nothing but a move", () => {
    expect(
      smoothLine([
        [0, 0],
        [9, 3],
      ]),
    ).toBe("M0,0C3,1,6,2,9,3");
    expect(
      smoothLine([
        [0, 0],
        [9, 3],
        [18, 6],
      ]),
    ).toBe("M0,0C3,1,6,2,9,3C12,4,15,5,18,6");
    expect(smoothLine([[4, 7]])).toBe("M4,7");
  });
});
