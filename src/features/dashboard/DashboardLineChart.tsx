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
  let openSegment = false;
  const baseline = Number((padTop + plotHeight).toFixed(1));

  for (let i = 0; i < values.length; i += 1) {
    const val = values[i];
    if (val === null || val === undefined || !Number.isFinite(val)) {
      if (openSegment && segmentStartX !== null) {
        areaPath += ` L ${lastX} ${baseline} L ${segmentStartX} ${baseline} Z`;
      }
      openSegment = false;
      segmentStartX = null;
      continue;
    }
    const x = Number(((i / denom) * viewWidth).toFixed(1));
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

  const built = series.map((item, idx) => ({
    item,
    gradientId: `dash-grad-${baseId}-${idx}`,
    ...buildLinePath(item.values, effectiveYMax, viewWidth, padTop, plotHeight),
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
          <span>{yMaxLabel}</span>
          {!compact && yMidLabel ? <span>{yMidLabel}</span> : null}
          <span>{yMinLabel}</span>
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

          {!hasRenderableSeries ? (
            <div className="dashboard-chart-empty">{emptyText}</div>
          ) : null}
        </div>
      </div>

      <div className={compact ? "dashboard-chart-x-axis dashboard-chart-x-axis--compact app-mono" : "dashboard-chart-x-axis app-mono"} aria-hidden="true">
        <span>{xStartLabel}</span>
        <span>{xMidLabel}</span>
        <span className="dashboard-chart-x-now">{xEndLabel}</span>
      </div>
    </div>
  );
}
