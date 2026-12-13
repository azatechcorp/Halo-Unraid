import { memo, useId, useMemo } from 'react';

export const Sparkline = memo(function Sparkline({
  data,
  max,
  height = 44,
  color = 'var(--accent)',
  className,
  label,
}: {
  data: number[];
  max?: number;
  height?: number;
  color?: string;
  className?: string;
  label: string;
}) {
  const id = useId();
  const width = 200;

  const { line, area } = useMemo(() => {
    if (data.length < 2) return { line: '', area: '' };
    const ceiling = max ?? Math.max(...data, 1) * 1.15;
    const step = width / (data.length - 1);
    const pts = data.map(
      (v, i) => [i * step, height - 2 - (Math.min(Math.max(0, v), ceiling) / ceiling) * (height - 6)] as const,
    );

    let d = `M${pts[0][0]},${pts[0][1]}`;
    for (let i = 0; i < pts.length - 1; i++) {
      const p0 = pts[i - 1] ?? pts[i];
      const p1 = pts[i];
      const p2 = pts[i + 1];
      const p3 = pts[i + 2] ?? p2;
      const c1x = p1[0] + (p2[0] - p0[0]) / 6;
      const c1y = Math.max(2, Math.min(height - 2, p1[1] + (p2[1] - p0[1]) / 6));
      const c2x = p2[0] - (p3[0] - p1[0]) / 6;
      const c2y = Math.max(2, Math.min(height - 2, p2[1] - (p3[1] - p1[1]) / 6));
      d += ` C${c1x},${c1y} ${c2x},${c2y} ${p2[0]},${p2[1]}`;
    }
    return { line: d, area: `${d} L${width},${height} L0,${height} Z` };
  }, [data, max, height]);

  return (
    <svg
      viewBox={`0 0 ${width} ${height}`}
      preserveAspectRatio="none"
      className={className}
      style={{ height, width: '100%' }}
      role="img"
      aria-label={label}
    >
      <defs>
        <linearGradient id={id} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor={color} stopOpacity="0.28" />
          <stop offset="1" stopColor={color} stopOpacity="0" />
        </linearGradient>
      </defs>
      {area && <path d={area} fill={`url(#${id})`} />}
      {line && (
        <path
          d={line}
          fill="none"
          stroke={color}
          strokeWidth="2"
          vectorEffect="non-scaling-stroke"
          strokeLinecap="round"
        />
      )}
    </svg>
  );
});
