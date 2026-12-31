import { useId } from "react";

export interface ChartSeries {
  id: string;
  label: string;
  color: string;
  values: (number | null)[];
  fill?: boolean;
  dashed?: boolean;
}

export interface DashboardLineChartProps {
  title: string;
  rightMeta?: string;
  series: readonly ChartSeries[];
  /**
   * Horizontal position of each value index, 0 (left edge) to 1 (right edge).
   * Omitted, values are spread evenly by index.
   */
  xFractions?: readonly number[];
  /** Neighbors farther apart than this fraction of the width are not joined. */
  maxGapFraction?: number;
  yMax: number;
  yMaxLabel: string;
  yMidLabel?: string;
  yMinLabel: string;
  averageLine?: {
    value: number;
    color: string;
    label: string;
  };
  xStartLabel: string;
  xMidLabel: string;
  xEndLabel: string;
  emptyText: string;
  compact?: boolean;
  hideHeader?: boolean;
}

function clampY(value: number, yMax: number, padTop: number, plotHeight: number): number {
  const ratio = yMax > 0 ? Math.min(1, Math.max(0, value / yMax)) : 0;
  return Number((padTop + plotHeight * (1 - ratio)).toFixed(1));
}

function buildLinePath(
  values: (number | null)[],
  xFractions: readonly number[] | undefined,
  maxGapFraction: number,
  yMax: number,
  viewWidth: number,
  padTop: number,
  plotHeight: number,
): {
  strokePath: string;
  areaPath: string;
} {
  const validIndices: number[] = [];
  for (let i = 0; i < values.length; i += 1) {
    const val = values[i];
    if (val !== null && val !== undefined && Number.isFinite(val)) {
      validIndices.push(i);
    }
  }
  if (validIndices.length < 2) {
    return { strokePath: "", areaPath: "" };
  }

  const denom = Math.max(1, values.length - 1);
  let strokePath = "";
  let areaPath = "";
  let segmentStartX: number | null = null;
  let lastX = 0;
  let lastFraction = 0;
  let openSegment = false;
  const baseline = Number((padTop + plotHeight).toFixed(1));

  for (let i = 0; i < values.length; i += 1) {
    const val = values[i];
    const missing = val === null || val === undefined || !Number.isFinite(val);
    const fraction = xFractions?.[i] ?? i / denom;
    if (missing || (openSegment && fraction - lastFraction > maxGapFraction)) {
      if (openSegment && segmentStartX !== null) {
        areaPath += ` L ${lastX} ${baseline} L ${segmentStartX} ${baseline} Z`;
      }
      openSegment = false;
      segmentStartX = null;
    }
    if (missing) continue;
    const x = Number((Math.min(1, Math.max(0, fraction)) * viewWidth).toFixed(1));
    const y = clampY(val, yMax, padTop, plotHeight);
    if (!openSegment) {
      strokePath += `${strokePath ? " " : ""}M ${x} ${y}`;
      areaPath += `${areaPath ? " " : ""}M ${x} ${baseline} L ${x} ${y}`;
      segmentStartX = x;
      openSegment = true;
    } else {
      strokePath += ` L ${x} ${y}`;
      areaPath += ` L ${x} ${y}`;
    }
    lastX = x;
    lastFraction = fraction;
  }

  if (openSegment && segmentStartX !== null) {
    areaPath += ` L ${lastX} ${baseline} L ${segmentStartX} ${baseline} Z`;
  }

  return { strokePath, areaPath };
}

export default function DashboardLineChart({
  title,
  rightMeta,
  series,
  xFractions,
  maxGapFraction = Infinity,
  yMax,
  yMaxLabel,
  yMidLabel,
  yMinLabel,
  averageLine,
  xStartLabel,
  xMidLabel,
  xEndLabel,
  emptyText,
  compact = false,
  hideHeader = false,
}: DashboardLineChartProps) {
  const baseId = useId().replace(/:/g, "");
  const effectiveYMax = yMax > 0 && Number.isFinite(yMax) ? yMax : 100;
  const viewWidth = compact ? 320 : 480;
  const viewHeight = compact ? 58 : 88;
  const padTop = compact ? 5 : 6;
  const padBottom = compact ? 4 : 5;
  const plotHeight = viewHeight - padTop - padBottom;
  // Tick labels are placed at the same fractions of the box as the gridlines,
  // so each label stays centered on its line at any rendered height.
  const toTopPercent = (y: number) => Number(((y / viewHeight) * 100).toFixed(2));
  const yTicks = [
    { key: "max", label: yMaxLabel, topPercent: toTopPercent(padTop) },
    ...(yMidLabel
      ? [{ key: "mid", label: yMidLabel, topPercent: toTopPercent(padTop + plotHeight / 2) }]
      : []),
    { key: "min", label: yMinLabel, topPercent: toTopPercent(padTop + plotHeight) },
  ];

  const built = series.map((item, idx) => ({
    item,
    gradientId: `dash-grad-${baseId}-${idx}`,
    ...buildLinePath(item.values, xFractions, maxGapFraction, effectiveYMax, viewWidth, padTop, plotHeight),
  }));

  const hasRenderableSeries = built.some((entry) => entry.strokePath.length > 0);
  const avgY =
    averageLine && Number.isFinite(averageLine.value) && averageLine.value > 0
      ? clampY(averageLine.value, effectiveYMax, padTop, plotHeight)
      : null;

  return (
    <div className={compact ? "dashboard-chart-block dashboard-chart-block--compact" : "dashboard-chart-block"}>
      {!hideHeader ? (
        <div className="dashboard-chart-head">
          <div className="dashboard-chart-title-group">
            <h3 className="dashboard-chart-title">{title}</h3>
            <div className="dashboard-chart-legends">
              {series.map((item) => (
                <span key={item.id} className="dashboard-chart-legend">
                  <span
                    className={
                      item.dashed
                        ? "dashboard-legend-swatch dashboard-legend-swatch--dashed"
                        : "dashboard-legend-swatch"
                    }
                    style={{ color: item.color }}
                    aria-hidden="true"
                  />
                  <span>{item.label}</span>
                </span>
              ))}
              {averageLine ? (
                <span className="dashboard-chart-legend">
                  <span
                    className="dashboard-legend-swatch dashboard-legend-swatch--dashed"
                    style={{ color: averageLine.color }}
                    aria-hidden="true"
                  />
                  <span>{averageLine.label}</span>
                </span>
              ) : null}
            </div>
          </div>
          {rightMeta ? <span className="dashboard-chart-meta app-mono">{rightMeta}</span> : null}
        </div>
      ) : null}

      <div className={compact ? "dashboard-chart-canvas-wrap dashboard-chart-canvas-wrap--compact" : "dashboard-chart-canvas-wrap"}>
        <div className="dashboard-chart-y-axis" aria-hidden="true">
          {/* Hidden copies give the column the widest label's width. */}
          {yTicks.map((tick) => (
            <span key={`sizer-${tick.key}`} className="dashboard-chart-y-sizer">
              {tick.label}
            </span>
          ))}
          {yTicks.map((tick) => (
            <span
              key={tick.key}
              className="dashboard-chart-y-label"
              style={{ top: `${tick.topPercent}%` }}
            >
              {tick.label}
            </span>
          ))}
        </div>

        <div className={compact ? "dashboard-chart-svg-box dashboard-chart-svg-box--compact" : "dashboard-chart-svg-box"}>
          <svg
            className="dashboard-chart-svg"
            viewBox={`0 0 ${viewWidth} ${viewHeight}`}
            preserveAspectRatio="none"
            role="img"
            aria-label={`${title}${rightMeta ? ` (${rightMeta})` : ""}`}
          >
            <defs>
              {built.map((entry) =>
                entry.item.fill ? (
                  <linearGradient
                    key={entry.gradientId}
                    id={entry.gradientId}
                    x1="0"
                    y1="0"
                    x2="0"
                    y2="1"
                  >
                    <stop offset="0%" stopColor={entry.item.color} stopOpacity="0.24" />
                    <stop offset="100%" stopColor={entry.item.color} stopOpacity="0.02" />
                  </linearGradient>
                ) : null,
              )}
            </defs>

            <line
              x1="0"
              y1={padTop}
              x2={viewWidth}
              y2={padTop}
              className="dashboard-chart-gridline"
            />
            <line
              x1="0"
              y1={Number((padTop + plotHeight / 2).toFixed(1))}
              x2={viewWidth}
              y2={Number((padTop + plotHeight / 2).toFixed(1))}
              className="dashboard-chart-gridline"
            />
            <line
              x1="0"
              y1={padTop + plotHeight}
              x2={viewWidth}
              y2={padTop + plotHeight}
              className="dashboard-chart-gridline"
            />

            {avgY !== null && averageLine ? (
              <line
                x1="0"
                y1={avgY}
                x2={viewWidth}
                y2={avgY}
                stroke={averageLine.color}
                strokeWidth="1.25"
                strokeDasharray="4 4"
                opacity="0.72"
                vectorEffect="non-scaling-stroke"
              />
            ) : null}

            {built.map((entry) =>
              entry.item.fill && entry.areaPath ? (
                <path
                  key={`${entry.item.id}-area`}
                  d={entry.areaPath}
                  fill={`url(#${entry.gradientId})`}
                />
              ) : null,
            )}

            {built.map((entry) =>
              entry.strokePath ? (
                <path
                  key={`${entry.item.id}-line`}
                  d={entry.strokePath}
                  fill="none"
                  stroke={entry.item.color}
                  strokeWidth="2"
                  strokeDasharray={entry.item.dashed ? "5 4" : undefined}
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  vectorEffect="non-scaling-stroke"
                />
              ) : null,
            )}
          </svg>

          {/* Short marks hang below the baseline at the exact x of each
              axis label; drawn in HTML so they keep a fixed pixel size
              while the SVG stretches. */}
          <div
            className="dashboard-chart-x-ticks"
            style={{ top: `${toTopPercent(padTop + plotHeight)}%` }}
            aria-hidden="true"
          >
            <span className="dashboard-chart-x-tick dashboard-chart-x-tick--start" />
            <span className="dashboard-chart-x-tick dashboard-chart-x-tick--mid" />
            <span className="dashboard-chart-x-tick dashboard-chart-x-tick--now" />
          </div>

          {!hasRenderableSeries ? (
            <div className="dashboard-chart-empty">{emptyText}</div>
          ) : null}
        </div>

        {/* Shares the plot's grid column, so its ends meet the plot's edges. */}
        <div className="dashboard-chart-x-axis app-mono" aria-hidden="true">
          <span className="dashboard-chart-x-start">{xStartLabel}</span>
          <span className="dashboard-chart-x-mid">{xMidLabel}</span>
          <span className="dashboard-chart-x-now">{xEndLabel}</span>
        </div>
      </div>
    </div>
  );
}
