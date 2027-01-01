/** Builds the line and the filled area of one small time series. Gaps stay open. */
function clampY(value: number, yMax: number, padTop: number, plotHeight: number): number {
  const ratio = yMax > 0 ? Math.min(1, Math.max(0, value / yMax)) : 0;
  return Number((padTop + plotHeight * (1 - ratio)).toFixed(1));
}

export function buildLinePath(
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
