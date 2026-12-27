/**
 * The maths behind components/admin/CountChart: the values on the count axis, the labels that fit below the plot, and
 * the shape of a line.
 */

/** Five evenly spaced whole counts, from 0 to at least `max`: steps of 1 to 10, then 15, 20 … 100, then 150, 200 … */
export function countTicks(max: number): number[] {
  const rough = Math.max(1, max / 4);
  const unit = rough > 10 ? 10 ** Math.ceil(Math.log10(rough)) / 20 : 1;
  const step = Math.ceil(rough / unit) * unit;
  return [0, 1, 2, 3, 4].map((n) => n * step);
}

/** Between two labels, in pixels. */
const LABEL_GAP = 5;

/**
 * Which labels fit between `start` and `end` without touching, and where each one's middle goes. Picked from the last
 * one back, so the newest day keeps its label; that one moves left where it would stick out. They come back first to
 * last, the order in which a screen reader reads them.
 */
export function fittingLabels(middles: number[], widths: number[], start: number, end: number) {
  const last = middles.length - 1;
  const shown: { index: number; x: number }[] = [];
  let limit = end;
  for (let index = last; index >= 0; index--) {
    const half = widths[index] / 2;
    const x = index === last ? Math.min(middles[index], end - half) : middles[index];
    if (x - half < start || (index < last && x + half > limit)) continue;
    shown.unshift({ index, x });
    limit = x - half - LABEL_GAP;
  }
  return shown;
}

/**
 * An SVG path through evenly spaced points. The curve turns only at a point, so it never shows more than the highest or
 * less than the lowest of the counts around it (Steffen's monotone interpolation).
 */
export function smoothLine(points: number[][]): string {
  const rises = points.slice(1).map(([, y], i) => y - points[i][1]);
  const inner = rises.slice(1).map((next, i) => {
    const rise = rises[i];
    if (rise * next <= 0) return 0;
    const slope = Math.min(2 * Math.abs(rise), 2 * Math.abs(next), Math.abs(rise + next) / 2);
    return Math.sign(rise) * slope;
  });
  const lastRise = rises[rises.length - 1];
  const slopes = [
    (3 * rises[0] - (inner[0] ?? rises[0])) / 2,
    ...inner,
    (3 * lastRise - (inner[inner.length - 1] ?? lastRise)) / 2,
  ];
  return points
    .map(([x, y], i) => {
      if (i === 0) return `M${x},${y}`;
      const [fromX, fromY] = points[i - 1];
      const third = (x - fromX) / 3;
      return `C${fromX + third},${fromY + slopes[i - 1] / 3},${x - third},${y - slopes[i] / 3},${x},${y}`;
    })
    .join("");
}
