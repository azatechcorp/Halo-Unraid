import { memo, useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';

export interface Series {
  name: string;
  data: number[];
  color: string;
}

function smoothPath(pts: readonly (readonly [number, number])[], minY: number, maxY: number): string {
  if (!pts.length) return '';
  if (pts.length === 1) return `M${pts[0][0].toFixed(1)},${pts[0][1].toFixed(1)}`;
  const clampY = (v: number) => Math.max(minY, Math.min(maxY, v));
  let d = `M${pts[0][0].toFixed(1)},${pts[0][1].toFixed(1)}`;
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[i - 1] ?? pts[i];
    const p1 = pts[i];
    const p2 = pts[i + 1];
    const p3 = pts[i + 2] ?? p2;
    const c1x = p1[0] + (p2[0] - p0[0]) / 6;
    const c1y = clampY(p1[1] + (p2[1] - p0[1]) / 6);
    const c2x = p2[0] - (p3[0] - p1[0]) / 6;
    const c2y = clampY(p2[1] - (p3[1] - p1[1]) / 6);
    d += ` C${c1x.toFixed(1)},${c1y.toFixed(1)} ${c2x.toFixed(1)},${c2y.toFixed(1)} ${p2[0].toFixed(1)},${p2[1].toFixed(1)}`;
  }
  return d;
}

const PAD_R = 6;
const PAD_T = 8;
const PAD_B = 18;

interface PlotProps {
  uid: string;
  series: Series[];
  w: number;
  height: number;
  padL: number;
  top: number;
  n: number;
  grid: number[];
  spanLabel: string;
  format: (v: number) => string;
}

const ChartPlot = memo(function ChartPlot({
  uid,
  series,
  w,
  height,
  padL,
  top,
  n,
  grid,
  spanLabel,
  format,
}: PlotProps) {
  const plotW = Math.max(40, w - PAD_R - padL);
  const plotH = Math.max(24, height - PAD_B - PAD_T);

  const curves = useMemo(() => {
    if (n < 2) return [];
    const xOf = (i: number) => padL + (i / Math.max(1, n - 1)) * plotW;
    const yOf = (v: number) => height - PAD_B - (Math.max(0, Math.min(top, v)) / top) * plotH;
    return series.map((s) => {
      const pts = s.data.map((v, i) => [xOf(i), yOf(v)] as const);
      const line = smoothPath(pts, PAD_T, height - PAD_B);
      const area = `${line} L${xOf(pts.length - 1).toFixed(1)},${height - PAD_B} L${padL},${height - PAD_B} Z`;
      return { name: s.name, color: s.color, line, area };
    });
  }, [series, height, padL, top, n, plotW, plotH]);

  const yOfGrid = (v: number) => height - PAD_B - (Math.max(0, Math.min(top, v)) / top) * plotH;

  return (
    <>
      <defs>
        {series.map((s, si) => (
          <linearGradient key={s.name} id={`${uid}-g${si}`} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor={s.color} stopOpacity={si === 0 ? 0.28 : 0.2} />
            <stop offset="100%" stopColor={s.color} stopOpacity={0.01} />
          </linearGradient>
        ))}
      </defs>
      {grid.map((g, gi) => {
        const yg = yOfGrid(g);
        return (
          <g key={gi}>
            <line x1={padL} x2={w - PAD_R} y1={yg} y2={yg} stroke="var(--line)" strokeDasharray="2 4" />
            <text x={padL - 8} y={yg + 3} fontSize="10" fill="var(--subtle)" textAnchor="end" className="tabular">
              {format(g)}
            </text>
          </g>
        );
      })}
      <line x1={padL} x2={w - PAD_R} y1={height - PAD_B} y2={height - PAD_B} stroke="var(--line)" />
      <text x={padL} y={height - 2} fontSize="10" fill="var(--subtle)">
        {spanLabel}
      </text>
      <text x={w - PAD_R} y={height - 2} fontSize="10" fill="var(--subtle)" textAnchor="end">
        now
      </text>
      {curves.map((c, si) => (
        <g key={c.name}>
          <path d={c.area} fill={`url(#${uid}-g${si})`} />
          <path
            d={c.line}
            fill="none"
            stroke={c.color}
            strokeWidth={2}
            strokeLinejoin="round"
            strokeLinecap="round"
            vectorEffect="non-scaling-stroke"
          />
        </g>
      ))}
    </>
  );
});

const ChartLegend = memo(function ChartLegend({ series }: { series: Series[] }) {
  return (
    <div className="mb-2.5 flex flex-wrap gap-4 text-xs text-muted" aria-hidden>
      {series.map((s) => (
        <span key={s.name} className="inline-flex items-center gap-2">
          <span className="h-0.5 w-4 rounded-full" style={{ background: s.color }} />
          {s.name}
        </span>
      ))}
    </div>
  );
});

const ChartA11yTable = memo(function ChartA11yTable({
  label,
  series,
  format,
}: {
  label: string;
  series: Series[];
  format: (v: number) => string;
}) {
  return (
    <table className="sr-only">
      <caption>{label} (latest and peak values)</caption>
      <thead>
        <tr>
          <th scope="col">Series</th>
          <th scope="col">Now</th>
          <th scope="col">Peak</th>
        </tr>
      </thead>
      <tbody>
        {series.map((s) => (
          <tr key={s.name}>
            <td>{s.name}</td>
            <td>{format(s.data[s.data.length - 1] ?? 0)}</td>
            <td>{format(s.data.length ? Math.max(...s.data) : 0)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
});

export const AreaChart = memo(function AreaChart({
  series,
  height = 180,
  format,
  label,
  secondsPerPoint = 1,
  legend = true,
  max,
  minMax,
  padL = 64,
}: {
  series: Series[];
  height?: number;
  format: (v: number) => string;
  label: string;
  secondsPerPoint?: number;
  legend?: boolean;
  max?: number;
  minMax?: number;
  padL?: number;
}) {
  const uid = useId();
  const svgRef = useRef<SVGSVGElement>(null);
  const boxRef = useRef<HTMLElement>(null);
  const rectRef = useRef<{ left: number; width: number } | null>(null);
  const hoverRef = useRef<number | null>(null);
  const [w, setW] = useState(520);
  const [hover, setHover] = useState<number | null>(null);
  const [kbReadout, setKbReadout] = useState(false);

  useEffect(() => {
    const el = boxRef.current;
    if (!el) return;
    const ro = new ResizeObserver(([entry]) => {
      rectRef.current = null;
      const nextW = Math.max(180, Math.round(entry.contentRect.width));
      setW((prev) => (prev === nextW ? prev : nextW));
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const n = Math.max(0, ...series.map((s) => s.data.length));
  const fixedMax = max !== undefined && max > 0;
  const floorMax = minMax && minMax > 0 ? minMax : 1;
  const top = useMemo(
    () => (fixedMax ? max : Math.max(floorMax, ...series.flatMap((s) => s.data)) * 1.15),
    [series, fixedMax, max, floorMax],
  );
  const grid = useMemo(
    () =>
      fixedMax
        ? [0.25, 0.5, 0.75, 1].map((f) => max * f)
        : [0.25, 0.5, 0.75, 1].map((f) => (top * f) / 1.15),
    [fixedMax, max, top],
  );

  const plotW = Math.max(40, w - PAD_R - padL);
  const plotH = Math.max(24, height - PAD_B - PAD_T);
  const x = (i: number) => padL + (i / Math.max(1, n - 1)) * plotW;
  const y = (v: number) => height - PAD_B - (Math.max(0, Math.min(top, v)) / top) * plotH;

  const setHoverIndex = useCallback((next: number | null) => {
    if (hoverRef.current !== next) {
      hoverRef.current = next;
      setHover(next);
    }
  }, []);

  const onEnter = useCallback(() => {
    const el = svgRef.current;
    if (el) {
      const r = el.getBoundingClientRect();
      rectRef.current = { left: r.left, width: r.width };
    }
  }, []);

  const onMove = useCallback(
    (e: React.PointerEvent) => {
      if (n < 2) return;
      let r = rectRef.current;
      if (!r && svgRef.current) {
        const b = svgRef.current.getBoundingClientRect();
        r = { left: b.left, width: b.width };
        rectRef.current = r;
      }
      if (!r) return;
      const usable = Math.max(1, r.width - padL - PAD_R);
      const idx = Math.max(0, Math.min(n - 1, Math.round(((e.clientX - r.left - padL) / usable) * (n - 1))));
      setKbReadout(false);
      setHoverIndex(idx);
    },
    [n, padL, setHoverIndex],
  );

  const onLeave = useCallback(() => {
    rectRef.current = null;
    setKbReadout(false);
    setHoverIndex(null);
  }, [setHoverIndex]);

  const onKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (n < 2) return;
      if (e.key === 'ArrowLeft') {
        e.preventDefault();
        setKbReadout(true);
        setHoverIndex(Math.max(0, (hoverRef.current ?? n - 1) - 1));
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        setKbReadout(true);
        setHoverIndex(Math.min(n - 1, (hoverRef.current ?? n - 1) + 1));
      } else if (e.key === 'Home') {
        e.preventDefault();
        setKbReadout(true);
        setHoverIndex(0);
      } else if (e.key === 'End') {
        e.preventDefault();
        setKbReadout(true);
        setHoverIndex(n - 1);
      } else if (e.key === 'Escape') {
        setKbReadout(false);
        setHoverIndex(null);
      }
    },
    [n, setHoverIndex],
  );

  const clampedHover = hover !== null && n >= 2 ? Math.min(n - 1, hover) : null;
  const spanSec = Math.round(Math.max(0, n - 1) * secondsPerPoint);
  const spanLabel = spanSec >= 120 ? `−${Math.round(spanSec / 60)}m` : `−${spanSec}s`;
  const hoverAgo = clampedHover !== null ? Math.round((n - 1 - clampedHover) * secondsPerPoint) : 0;
  const hoverX = clampedHover !== null ? x(clampedHover) : 0;
  const hoverLeft =
    clampedHover !== null
      ? hoverX > w * 0.62
        ? Math.max(4, hoverX - 166)
        : Math.min(w - 164, hoverX + 12)
      : 0;

  return (
    <figure ref={boxRef} className="relative m-0 min-w-0 [contain:layout_style]">
      {legend && <ChartLegend series={series} />}
      <svg
        ref={svgRef}
        viewBox={`0 0 ${w} ${height}`}
        className="w-full touch-pan-y overflow-hidden rounded-lg outline-none focus-visible:ring-2 focus-visible:ring-accent"
        style={{ height }}
        tabIndex={0}
        onPointerEnter={onEnter}
        onPointerMove={onMove}
        onPointerLeave={onLeave}
        onKeyDown={onKeyDown}
        onBlur={() => {
          setKbReadout(false);
          setHoverIndex(null);
        }}
        role="img"
        aria-label={label}
      >
        <ChartPlot
          uid={uid}
          series={series}
          w={w}
          height={height}
          padL={padL}
          top={top}
          n={n}
          grid={grid}
          spanLabel={spanLabel}
          format={format}
        />
        {clampedHover !== null && (
          <g>
            <line
              x1={hoverX}
              x2={hoverX}
              y1={PAD_T}
              y2={height - PAD_B}
              stroke="var(--line-strong)"
              strokeDasharray="3 3"
            />
            {series.map((s) =>
              clampedHover < s.data.length ? (
                <circle
                  key={s.name}
                  cx={hoverX}
                  cy={y(s.data[clampedHover])}
                  r={4}
                  fill={s.color}
                  stroke="var(--raised)"
                  strokeWidth={2}
                />
              ) : null,
            )}
          </g>
        )}
      </svg>
      {clampedHover !== null && (
        <div
          className="pointer-events-none absolute left-0 top-4 z-10 w-[156px] rounded-xl border border-line-strong bg-raised/98 px-3 py-2 text-xs shadow-xl [contain:layout_style]"
          style={{ transform: `translate3d(${Math.round(hoverLeft)}px, 0, 0)` }}
        >
          <p className="mb-1 text-[11px] text-subtle tabular">{hoverAgo === 0 ? 'now' : `−${hoverAgo}s`}</p>
          {series.map((s) => (
            <p key={s.name} className="flex items-center gap-2 tabular">
              <span className="size-2 flex-none rounded-full" style={{ background: s.color }} />
              <span className="text-muted">{s.name}</span>
              <span className="ml-auto pl-2 font-medium text-ink">{format(s.data[clampedHover] ?? 0)}</span>
            </p>
          ))}
        </div>
      )}
      <span className="sr-only" aria-live="polite" aria-atomic="true">
        {kbReadout && clampedHover !== null
          ? `${hoverAgo === 0 ? 'now' : `${hoverAgo} seconds ago`}: ${series
              .map((s) => `${s.name} ${format(s.data[clampedHover] ?? 0)}`)
              .join(', ')}`
          : ''}
      </span>
      <ChartA11yTable label={label} series={series} format={format} />
    </figure>
  );
});
