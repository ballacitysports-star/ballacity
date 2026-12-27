/**
 * Counts drawn as lines or as bars, in plain SVG: the charts of /admin/location-analytics. The charting library they
 * used to need was 104 kB (gzip) of the browser code, and no other page used it.
 *
 * Pointing at the plot, or moving a finger over it, shows that row's counts in a box. Escape puts the box away until
 * the pointer moves.
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { countTicks, fittingLabels, smoothLine } from "@/lib/count-chart";

/** One line, or one set of bars: the column its counts are in, and its colour. */
type CountSeries = { key: string; color: string };

type CountChartProps = {
  rows: ReadonlyArray<Record<string, string | number>>;
  /** The column that names each row: the day, the reason, the browser. */
  labelKey: string;
  series: readonly CountSeries[];
  bars?: boolean;
  /** Slanted labels, one for every row: for names too long to stand side by side. */
  slanted?: boolean;
};

/** Room around the plot; the counts stand on the left. */
const LEFT = 44;
const TOP = 8;
const RIGHT = 8;
/** The length of an axis' tick, and how far from the axis its label stands. */
const TICK = 6;
const LABEL = 8;

const AXIS = "#666";
const GUIDE = "#ccc";

/** Label widths in the page's font. */
function labelWidths(labels: string[], fontSize: number): number[] {
  const pen = document.createElement("canvas").getContext("2d");
  if (!pen) return labels.map(() => 0);
  pen.font = `${fontSize}px ${getComputedStyle(document.body).fontFamily}`;
  return labels.map((label) => pen.measureText(label).width);
}

/** Where everything goes, in pixels from the plot's top left corner. Null while there is no room to draw in. */
function layOut(
  { rows, labelKey, series, bars, slanted }: CountChartProps,
  size: { width: number; height: number },
) {
  const width = size.width - LEFT - RIGHT;
  const height = size.height - TOP - (slanted ? 60 : 30);
  if (width <= 0 || height <= 0) return null;

  // A bar stands in the middle of its own band; a line runs from edge to edge.
  const bands = bars ? rows.length : Math.max(1, rows.length - 1);
  const band = width / bands;
  const middles = rows.map((_, i) => ((bars ? i + 0.5 : i) * width) / bands);
  const barWidth = Math.floor(band * 0.8) || band * 0.8;

  const counts = series.map(({ key }) => rows.map((row) => Number(row[key])));
  const ticks = countTicks(Math.max(...counts.flat()));
  const yOf = (count: number) => height - (height * count) / ticks[ticks.length - 1];

  const names = rows.map((row) => String(row[labelKey]));
  const fitting = (fontSize: number) =>
    slanted
      ? middles.map((x, index) => ({ index, x }))
      : fittingLabels(middles, labelWidths(names, fontSize), -LEFT, width + RIGHT);

  return {
    width,
    height,
    band,
    middles,
    ticks: ticks.map((count) => ({ count, y: yOf(count) })),
    labels: fitting(slanted ? 10 : 11).map(({ index, x }) => ({ index, x, name: names[index] })),
    // The guide lines stand further apart than the labels: as if those were in the page's own text size.
    guides: [...new Set([0, width, ...fitting(16).map(({ index }) => middles[index])])],
    // Per series and row: a point of the line, or a bar's left side, top and width.
    marks: counts.map((column) =>
      column.map((count, i) =>
        bars ? [middles[i] - band * 0.4, yOf(count), barWidth] : [middles[i], yOf(count)],
      ),
    ),
  };
}
type Layout = NonNullable<ReturnType<typeof layOut>>;

/** The lines, with a dot on the row pointed at, or the bars. */
function Marks({
  layout,
  series,
  bars,
  row,
}: {
  layout: Layout;
  series: readonly CountSeries[];
  bars: boolean;
  row: number;
}) {
  return series.map(({ key, color }, s) => {
    const marks = layout.marks[s];
    if (bars)
      return marks.map(([x, y, width], i) => (
        <rect
          key={`${key}-${i}`}
          x={x}
          y={y}
          width={width}
          height={layout.height - y}
          fill={color}
        />
      ));
    const dot = marks[row];
    return (
      <g key={key}>
        <path d={smoothLine(marks)} fill="none" stroke={color} strokeWidth={2} />
        {dot && <circle cx={dot[0]} cy={dot[1]} r={4} fill={color} stroke="#fff" strokeWidth={2} />}
      </g>
    );
  });
}

export function CountChart({
  rows,
  labelKey,
  series,
  bars = false,
  slanted = false,
}: CountChartProps) {
  const boxRef = useRef<HTMLDivElement>(null);
  const tipRef = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [pointer, setPointer] = useState<{ x: number; y: number; away?: boolean } | null>(null);

  useEffect(() => {
    const box = boxRef.current;
    if (!box) return;
    const measure = () => {
      // Down to a whole pixel: what the legend leaves is often a half one.
      const height = Math.floor(box.getBoundingClientRect().height);
      setSize({ width: box.clientWidth, height });
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(box);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setPointer((p) => p && { ...p, away: true });
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);

  const layout = useMemo(
    () => layOut({ rows, labelKey, series, bars, slanted }, size),
    [rows, labelKey, series, bars, slanted, size],
  );
  // The row pointed at: the bar whose band the pointer is in, or the nearest point of the lines.
  const index =
    layout && pointer
      ? Math.min(rows.length - 1, Math.floor(pointer.x / layout.band + (bars ? 0 : 0.5)))
      : -1;
  const row = rows[index];
  const middle = layout?.middles[index];

  // The box stands below and to the right of the pointer, or on its other side where it would leave the plot.
  useLayoutEffect(() => {
    const tip = tipRef.current;
    if (!tip || !layout || !pointer || middle === undefined) return;
    const { width, height } = tip.getBoundingClientRect();
    const place = (at: number, length: number, room: number) =>
      Math.max(0, at + 10 + length > room ? at - 10 - length : at + 10);
    const x = place(middle, width, layout.width);
    const y = place(pointer.y, height, layout.height);
    tip.style.transform = `translate(${x}px, ${y}px)`;
  }, [layout, middle, pointer]);

  const follow = (at: { clientX: number; clientY: number }) => {
    const box = boxRef.current?.getBoundingClientRect();
    if (!box || !layout) return;
    const x = Math.round(at.clientX - box.left) - LEFT;
    const y = Math.round(at.clientY - box.top) - TOP;
    const inside = x >= 0 && x <= layout.width && y >= 0 && y <= layout.height;
    setPointer(inside ? { x, y } : null);
  };

  return (
    <div
      className="relative flex h-full cursor-default flex-col"
      onMouseMove={follow}
      onMouseLeave={() => setPointer(null)}
      onTouchMove={(e) => follow(e.changedTouches[0])}
    >
      <div ref={boxRef} className="relative min-h-0 flex-1">
        {layout && (
          <svg className="absolute inset-0 h-full w-full">
            <g transform={`translate(${LEFT} ${TOP})`}>
              <g stroke={GUIDE} strokeOpacity={0.3} strokeDasharray="3 3">
                {layout.ticks.map(({ count, y }) => (
                  <line key={count} x2={layout.width} y1={y} y2={y} />
                ))}
                {layout.guides.map((x) => (
                  <line key={x} x1={x} x2={x} y2={layout.height} />
                ))}
              </g>
              <g stroke={AXIS}>
                <line x2={layout.width} y1={layout.height} y2={layout.height} />
                <line y2={layout.height} />
              </g>
              {layout.labels.map(({ index, x, name }) => (
                <g key={index} transform={`translate(0 ${layout.height})`}>
                  <line
                    x1={layout.middles[index]}
                    x2={layout.middles[index]}
                    y2={TICK}
                    stroke={AXIS}
                  />
                  <text
                    x={x}
                    y={LABEL}
                    dy="0.71em"
                    fontSize={slanted ? 10 : 11}
                    textAnchor={slanted ? "end" : "middle"}
                    transform={slanted ? `rotate(-20 ${x} ${LABEL})` : undefined}
                    fill={AXIS}
                  >
                    {name}
                  </text>
                </g>
              ))}
              {layout.ticks.map(({ count, y }) => (
                <g key={count} transform={`translate(0 ${y})`}>
                  <line x1={-TICK} stroke={AXIS} />
                  <text x={-LABEL} dy="0.355em" fontSize={11} textAnchor="end" fill={AXIS}>
                    {count}
                  </text>
                </g>
              ))}
              {middle !== undefined &&
                (bars ? (
                  <rect
                    x={middle - layout.band / 2}
                    y={0.5}
                    width={layout.band}
                    height={layout.height - 1}
                    fill={GUIDE}
                  />
                ) : (
                  <line x1={middle} x2={middle} y2={layout.height} stroke={GUIDE} />
                ))}
              <Marks layout={layout} series={series} bars={bars} row={index} />
            </g>
          </svg>
        )}
      </div>

      {!bars && (
        <ul className="-ml-4 mr-2 text-center text-[11px]">
          {series.map(({ key, color }) => (
            <li key={key} className="mr-2.5 inline-block" style={{ color }}>
              <svg viewBox="0 0 32 32" className="mr-1 inline-block h-3.5 w-3.5 align-middle">
                <path
                  d="M0,16h10.67A5.33,5.33,0,1,1,21.33,16H32M21.33,16A5.33,5.33,0,1,1,10.67,16"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth={4}
                />
              </svg>
              {key}
            </li>
          ))}
        </ul>
      )}

      <div
        ref={tipRef}
        className="pointer-events-none absolute whitespace-nowrap border border-[#ccc] bg-white p-2.5"
        style={{
          left: LEFT,
          top: TOP,
          transition: "transform 400ms ease",
          visibility: row && !pointer?.away ? "visible" : "hidden",
        }}
      >
        {row && (
          <>
            <p>{row[labelKey]}</p>
            <ul>
              {series.map(({ key, color }) => (
                <li key={key} className="py-1" style={{ color }}>
                  {key} : {row[key]}
                </li>
              ))}
            </ul>
          </>
        )}
      </div>
    </div>
  );
}
