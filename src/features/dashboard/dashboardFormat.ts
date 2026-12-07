import type {
  DashboardSnapshot,
  GpuTelemetry,
  ResourcePoint,
  SessionTelemetry,
  ThroughputPoint,
  ThroughputStats,
} from "../../shared/api/telemetry";

const GIB_BYTES = 1024 ** 3;

export type ThroughputScope = "selected" | "all";

export interface DeltaBadge {
  text: string;
  tone: "positive" | "negative" | "neutral";
}

export interface GibPairDisplay {
  used: string;
  total: string;
  percent: number | null;
}

export function formatTps(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value) || value <= 0) {
    return "—";
  }
  if (value >= 1000) return Math.round(value).toLocaleString("en-US");
  if (value >= 100) return Math.round(value).toString();
  return value.toFixed(1);
}

/** Every dashboard chart shows this fixed span ending at the snapshot time. */
export const CHART_WINDOW_MS = 120_000;

export interface ChartWindow<T> {
  /** Samples inside the window, oldest first. */
  points: T[];
  /** Each sample's position across the window, 0 (window start) to 1 (now). */
  xFractions: number[];
}

/**
 * Places samples by their timestamps on a fixed window ending at `endMs`.
 * Samples arrive only while a client polls or a request runs, so their count
 * does not measure elapsed time; positioning by time keeps the axis labels
 * true and drops samples older than the window.
 */
export function chartWindow<T extends { timestampMs: number }>(
  points: readonly T[],
  endMs: number | null | undefined,
  windowMs: number = CHART_WINDOW_MS,
): ChartWindow<T> {
  const end = endMs ?? points[points.length - 1]?.timestampMs;
  if (end === undefined || !Number.isFinite(end) || windowMs <= 0) {
    return { points: [], xFractions: [] };
  }
  const start = end - windowMs;
  const inside = points.filter((point) => point.timestampMs >= start && point.timestampMs <= end);
  return {
    points: inside,
    xFractions: inside.map((point) => (point.timestampMs - start) / windowMs),
  };
}

/**
 * Axis tick for a throughput chart. Ticks are whole multiples of the chart
 * ceiling's step, so they print without the rate's fixed decimal ("50", not
 * "50.0"), and thousands shorten to "k" to keep the y-axis column narrow.
 */
export function formatTpsTick(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return "0";
  if (value >= 1000) {
    const thousands = value / 1000;
    return `${Number.isInteger(thousands) ? thousands : thousands.toFixed(1)}k`;
  }
  return Number.isInteger(value) ? String(value) : value.toFixed(1);
}

export function formatPercent(value: number | null | undefined, decimals = 1): string {
  if (value === null || value === undefined || !Number.isFinite(value) || value < 0) {
    return "—";
  }
  return `${Math.min(100, value).toFixed(decimals)}%`;
}

export function formatDeltaPercent(
  live: number | null | undefined,
  avg: number | null | undefined,
): DeltaBadge | null {
  if (
    live === null ||
    live === undefined ||
    avg === null ||
    avg === undefined ||
    !Number.isFinite(live) ||
    !Number.isFinite(avg) ||
    live <= 0 ||
    avg <= 0
  ) {
    return null;
  }
  const delta = ((live - avg) / avg) * 100;
  if (!Number.isFinite(delta)) return null;
  const rounded = Math.abs(delta) < 0.05 ? 0 : Number(delta.toFixed(1));
  const sign = rounded > 0 ? "+" : rounded < 0 ? "-" : "";
  const tone: DeltaBadge["tone"] =
    rounded > 0.5 ? "positive" : rounded < -0.5 ? "negative" : "neutral";
  return {
    text: `${sign}${Math.abs(rounded).toFixed(1)}%`,
    tone,
  };
}

export function formatUptime(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds) || seconds < 0) {
    return "—";
  }
  const total = Math.floor(seconds);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  const mm = String(minutes).padStart(2, "0");
  const ss = String(secs).padStart(2, "0");
  if (hours > 0) {
    return `${String(hours).padStart(2, "0")}:${mm}:${ss}`;
  }
  return `${mm}:${ss}`;
}

export function formatClockTime(timestampMs: number): string {
  if (!Number.isFinite(timestampMs) || timestampMs <= 0) return "—";
  const date = new Date(timestampMs);
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  const ss = String(date.getSeconds()).padStart(2, "0");
  const tenths = String(Math.floor(date.getMilliseconds() / 100));
  return `${hh}:${mm}:${ss}.${tenths}`;
}

export function formatGibNumber(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes) || bytes < 0) {
    return "—";
  }
  const gib = bytes / GIB_BYTES;
  return gib >= 10 ? gib.toFixed(1) : gib.toFixed(2);
}

export function formatGibWithUnit(bytes: number | null | undefined): string {
  const num = formatGibNumber(bytes);
  return num === "—" ? "—" : `${num} GiB`;
}

export function formatGibPair(
  usedBytes: number | null | undefined,
  totalBytes: number | null | undefined,
): GibPairDisplay {
  const used = formatGibNumber(usedBytes);
  const total = formatGibNumber(totalBytes);
  const percent =
    usedBytes !== null &&
    usedBytes !== undefined &&
    totalBytes !== null &&
    totalBytes !== undefined &&
    Number.isFinite(usedBytes) &&
    Number.isFinite(totalBytes) &&
    totalBytes > 0
      ? Math.min(100, Math.max(0, (usedBytes / totalBytes) * 100))
      : null;
  return { used, total, percent };
}

export function sumSessionRss(sessions: readonly SessionTelemetry[]): number | null {
  let sum = 0;
  let count = 0;
  for (const session of sessions) {
    if (
      session.rssBytes !== null &&
      session.rssBytes !== undefined &&
      Number.isFinite(session.rssBytes) &&
      session.rssBytes > 0
    ) {
      sum += session.rssBytes;
      count += 1;
    }
  }
  return count > 0 ? sum : null;
}

export function selectScopedThroughput(
  snapshot: DashboardSnapshot,
  scope: ThroughputScope,
  selectedSession: SessionTelemetry | undefined,
): ThroughputStats {
  if (scope === "selected" && selectedSession) {
    return selectedSession.throughput;
  }
  return snapshot.throughput;
}

export function filterThroughputHistory(
  history: readonly ThroughputPoint[],
  scope: ThroughputScope,
  selectedSessionId: string | undefined,
): ThroughputPoint[] {
  if (scope === "selected" && selectedSessionId) {
    return history.filter((point) => point.sessionId === selectedSessionId);
  }
  return [...history];
}

export function pickDefaultSessionId(
  sessions: readonly SessionTelemetry[],
  currentId: string | null,
): string | null {
  if (currentId && sessions.some((session) => session.id === currentId)) {
    return currentId;
  }
  const active = sessions.find(
    (session) => session.state === "running" || session.state === "starting",
  );
  if (active) return active.id;
  const primary = sessions.find((session) => session.id === "default");
  if (primary) return primary.id;
  return sessions[0]?.id ?? null;
}

function finitePositive(value: number | null | undefined): number | null {
  return value !== null && value !== undefined && Number.isFinite(value) && value > 0 ? value : null;
}

function usagePercent(
  used: number | null | undefined,
  total: number | null | undefined,
): number | null {
  const usedValue = used !== null && used !== undefined && Number.isFinite(used) ? used : null;
  const totalValue = finitePositive(total);
  if (usedValue === null || totalValue === null) return null;
  return Math.min(100, Math.max(0, (usedValue / totalValue) * 100));
}

/**
 * The GPU doing the work: the one holding the most VRAM, then the busiest,
 * then the first reported. Returns `null` when no GPU is reported.
 */
export function pickActiveGpuIndex(gpus: readonly GpuTelemetry[]): number | null {
  if (gpus.length === 0) return null;
  let best = gpus[0]!;
  for (const gpu of gpus.slice(1)) {
    const usedDelta = (finitePositive(gpu.vramUsedBytes) ?? 0) - (finitePositive(best.vramUsedBytes) ?? 0);
    if (usedDelta > 0) {
      best = gpu;
    } else if (usedDelta === 0) {
      const utilDelta =
        (finitePositive(gpu.utilizationPercent) ?? 0) - (finitePositive(best.utilizationPercent) ?? 0);
      if (utilDelta > 0) best = gpu;
    }
  }
  return best.index;
}

/** Keep the user's GPU choice while that GPU is still reported, otherwise follow the active one. */
export function resolveGpuIndex(
  gpus: readonly GpuTelemetry[],
  chosenIndex: number | null,
): number | null {
  if (chosenIndex !== null && gpus.some((gpu) => gpu.index === chosenIndex)) {
    return chosenIndex;
  }
  return pickActiveGpuIndex(gpus);
}

export interface GpuSeries {
  vramPercent: (number | null)[];
  utilization: (number | null)[];
}

/**
 * VRAM-usage and compute-load chart series for one GPU. Multi-GPU samples
 * carry per-GPU values; single-GPU samples only the host totals, which then
 * belong to that GPU.
 */
export function gpuHistorySeries(
  history: readonly ResourcePoint[],
  gpuIndex: number | null,
): GpuSeries {
  const vramPercent: (number | null)[] = [];
  const utilization: (number | null)[] = [];
  for (const point of history) {
    const perGpu = point.gpus && point.gpus.length > 0 ? point.gpus : null;
    if (perGpu && gpuIndex !== null) {
      const entry = perGpu.find((gpu) => gpu.index === gpuIndex);
      vramPercent.push(usagePercent(entry?.vramUsedBytes, entry?.vramTotalBytes));
      utilization.push(entry?.utilizationPercent ?? null);
    } else {
      vramPercent.push(usagePercent(point.vramUsedBytes, point.vramTotalBytes));
      utilization.push(point.gpuUtilizationPercent ?? null);
    }
  }
  return { vramPercent, utilization };
}
