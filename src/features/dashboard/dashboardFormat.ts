import type {
  DashboardSnapshot,
  GpuTelemetry,
  ResourcePoint,
  SessionTelemetry,
  SystemStatus,
  ThroughputPoint,
  ThroughputStats,
} from "../../shared/api/telemetry";
import { modelDisplayName } from "../../shared/lib/displayPaths";

const GIB_BYTES = 1024 ** 3;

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

export function formatTokenCount(tokens: number | null | undefined): string {
  if (tokens === null || tokens === undefined || !Number.isFinite(tokens) || tokens < 0) {
    return "—";
  }
  if (tokens < 1000) return Math.round(tokens).toString();
  if (tokens >= 1_000_000) {
    return `${Number((tokens / 1_000_000).toFixed(1))}M`;
  }
  const thousands = tokens / 1000;
  if (thousands >= 999.95) return "1M";
  return `${Number(thousands.toFixed(1))}k`;
}

export function formatDurationMs(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms <= 0) {
    return "—";
  }
  const roundedMs = Math.round(ms);
  if (roundedMs < 1000) return `${roundedMs}ms`;
  const seconds = ms / 1000;
  return `${seconds.toFixed(seconds >= 10 ? 1 : 2)}s`;
}

export function normalizeModelKey(raw: string | null | undefined): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  const resolved = modelDisplayName(trimmed).trim();
  return resolved.length > 0 ? resolved : null;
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

export function formatGibPair(
  usedBytes: number | null | undefined,
  totalBytes: number | null | undefined,
): GibPairDisplay {
  const used = formatGibNumber(usedBytes);
  const total = formatGibNumber(totalBytes);
  return { used, total, percent: usagePercent(usedBytes, totalBytes) };
}

export function formatCpuFrequency(mhz: number | null | undefined): string | null {
  if (mhz === null || mhz === undefined || !Number.isFinite(mhz) || mhz <= 0) {
    return null;
  }
  if (mhz >= 1000) {
    return `${(mhz / 1000).toFixed(2)} GHz`;
  }
  return `${Math.round(mhz)} MHz`;
}

export function formatRamSpeed(speedMts: number | null | undefined): string | null {
  if (speedMts === null || speedMts === undefined || !Number.isFinite(speedMts) || speedMts <= 0) {
    return null;
  }
  return `${Math.round(speedMts)} MT/s`;
}

/**
 * The RAM card's spec line. Unified memory is named by the card title, so
 * only its type remains here; its speed is not reported.
 */
export function formatRamSpec(
  system: Pick<SystemStatus, "ramType" | "ramSpeedMts" | "ramUnified"> | null | undefined,
): string | null {
  if (!system) return null;
  const ramType = system.ramType?.trim() || null;
  if (system.ramUnified) return ramType;
  const speed = formatRamSpeed(system.ramSpeedMts);
  const parts = [ramType, speed].filter((part): part is string => Boolean(part));
  return parts.length > 0 ? parts.join(" · ") : null;
}

/**
 * The part of a runtime id worth showing under a session's model name.
 * Discovered runtimes are keyed by a SHA-256 digest, external Python runtimes
 * by `external-` plus a path digest, and imported ones carry a random hex
 * suffix. Those digests tell a reader nothing, so hex segments of 12 or more
 * characters are dropped; an id with nothing readable left is omitted, while
 * readable ids such as `b10636-cuda` stay whole.
 */
export function readableRuntimeId(runtimeId: string | null | undefined): string | null {
  const readable = (runtimeId?.trim() ?? "")
    .split("-")
    .filter(segment => segment && !/^[0-9a-f]{12,}$/i.test(segment))
    .join("-");
  return readable && readable.toLowerCase() !== "external" ? readable : null;
}

/** A ready session is "inferring" only while it has requests in flight. */
export function sessionDisplayState(session: Pick<SessionTelemetry, "state" | "activeRequests">): string {
  if (session.state !== "running") return session.state;
  return session.activeRequests > 0 ? "inferring" : "loaded";
}

export interface ModelThroughputRow {
  model: string;
  loaded: boolean;
  inferring: boolean;
  activeRequests: number;
  throughput: ThroughputStats;
  lastPpEstimated: boolean;
  lastActivityMs: number | null;
}

const EMPTY_STATS: ThroughputStats = {
  livePpTps: null,
  liveTgTps: null,
  lastPpTps: null,
  lastTgTps: null,
  avgPpTps: null,
  avgTgTps: null,
  lastTtftMs: null,
  avgTtftMs: null,
  completedRequests: 0,
  totalPromptTokens: 0,
  totalDecodeTokens: 0,
};

function positiveRate(value: number | null | undefined): number | null {
  return value !== null && value !== undefined && Number.isFinite(value) && value > 0 ? value : null;
}

function sumPositive(a: number | null | undefined, b: number | null | undefined): number | null {
  const va = positiveRate(a);
  const vb = positiveRate(b);
  if (va === null) return vb;
  if (vb === null) return va;
  return va + vb;
}

function avgValues(values: readonly (number | null | undefined)[]): number | null {
  let sum = 0;
  let count = 0;
  for (const val of values) {
    const valid = positiveRate(val);
    if (valid !== null) {
      sum += valid;
      count += 1;
    }
  }
  return count > 0 ? sum / count : null;
}

function deriveStatsFromPoints(
  points: readonly ThroughputPoint[],
  livePpTps: number | null,
  liveTgTps: number | null,
): { throughput: ThroughputStats; lastPpEstimated: boolean; lastActivityMs: number | null } {
  let lastPpTps: number | null = null;
  let lastPpEstimated = false;
  let lastTgTps: number | null = null;
  let lastTtftMs: number | null = null;
  let lastActivityMs: number | null = null;
  let totalPromptTokens = 0;
  let totalDecodeTokens = 0;
  const ppVals: number[] = [];
  const tgVals: number[] = [];
  const ttftVals: number[] = [];

  for (const pt of points) {
    if (Number.isFinite(pt.timestampMs) && pt.timestampMs > 0) {
      lastActivityMs = lastActivityMs === null ? pt.timestampMs : Math.max(lastActivityMs, pt.timestampMs);
    }
    if (pt.promptTokens && Number.isFinite(pt.promptTokens)) {
      totalPromptTokens += pt.promptTokens;
    }
    if (pt.decodeTokens && Number.isFinite(pt.decodeTokens)) {
      totalDecodeTokens += pt.decodeTokens;
    }
    const pp = positiveRate(pt.ppTps);
    if (pp !== null) {
      lastPpTps = pp;
      lastPpEstimated = Boolean(pt.ppEstimated);
      ppVals.push(pp);
    }
    const tg = positiveRate(pt.tgTps);
    if (tg !== null) {
      lastTgTps = tg;
      tgVals.push(tg);
    }
    const ttft = positiveRate(pt.ttftMs);
    if (ttft !== null) {
      lastTtftMs = ttft;
      ttftVals.push(ttft);
    }
  }

  return {
    throughput: {
      livePpTps,
      liveTgTps,
      lastPpTps,
      lastTgTps,
      avgPpTps: avgValues(ppVals),
      avgTgTps: avgValues(tgVals),
      lastTtftMs,
      avgTtftMs: avgValues(ttftVals),
      completedRequests: points.length,
      totalPromptTokens,
      totalDecodeTokens,
    },
    lastPpEstimated,
    lastActivityMs,
  };
}

function mergeSessionStats(sessions: readonly SessionTelemetry[]): ThroughputStats {
  let livePpTps: number | null = null;
  let liveTgTps: number | null = null;
  let lastPpTps: number | null = null;
  let lastTgTps: number | null = null;
  let lastTtftMs: number | null = null;
  let completedRequests = 0;
  let totalPromptTokens = 0;
  let totalDecodeTokens = 0;
  const ppAvgs: (number | null | undefined)[] = [];
  const tgAvgs: (number | null | undefined)[] = [];
  const ttftAvgs: (number | null | undefined)[] = [];

  for (const session of sessions) {
    const tp = session.throughput;
    livePpTps = sumPositive(livePpTps, tp.livePpTps);
    liveTgTps = sumPositive(liveTgTps, tp.liveTgTps);
    if (positiveRate(tp.lastPpTps) !== null) lastPpTps = positiveRate(tp.lastPpTps);
    if (positiveRate(tp.lastTgTps) !== null) lastTgTps = positiveRate(tp.lastTgTps);
    if (positiveRate(tp.lastTtftMs) !== null) lastTtftMs = positiveRate(tp.lastTtftMs);
    completedRequests += tp.completedRequests;
    totalPromptTokens += tp.totalPromptTokens;
    totalDecodeTokens += tp.totalDecodeTokens;
    ppAvgs.push(tp.avgPpTps);
    tgAvgs.push(tp.avgTgTps);
    ttftAvgs.push(tp.avgTtftMs);
  }

  return {
    livePpTps,
    liveTgTps,
    lastPpTps,
    lastTgTps,
    avgPpTps: avgValues(ppAvgs),
    avgTgTps: avgValues(tgAvgs),
    lastTtftMs,
    avgTtftMs: avgValues(ttftAvgs),
    completedRequests,
    totalPromptTokens,
    totalDecodeTokens,
  };
}

export function buildModelThroughputRows(snapshot: DashboardSnapshot | null): ModelThroughputRow[] {
  if (!snapshot) return [];

  const sessionMeta = new Map<
    string,
    {
      order: number;
      loaded: boolean;
      inferring: boolean;
      activeRequests: number;
      sessions: SessionTelemetry[];
    }
  >();
  const sessionIdToModel = new Map<string, string>();
  let orderCounter = 0;

  for (const session of snapshot.sessions) {
    const key = normalizeModelKey(session.model);
    if (!key) continue;
    sessionIdToModel.set(session.id, key);
    const isLoaded = session.state === "running" || session.state === "starting";
    const isInferring = session.activeRequests > 0;
    const existing = sessionMeta.get(key);
    if (existing) {
      existing.loaded = existing.loaded || isLoaded;
      existing.inferring = existing.inferring || isInferring;
      existing.activeRequests += session.activeRequests;
      existing.sessions.push(session);
    } else {
      sessionMeta.set(key, {
        order: orderCounter,
        loaded: isLoaded,
        inferring: isInferring,
        activeRequests: session.activeRequests,
        sessions: [session],
      });
      orderCounter += 1;
    }
  }

  const pointsByModel = new Map<string, ThroughputPoint[]>();
  for (const point of snapshot.throughputHistory) {
    const key = normalizeModelKey(point.model) ?? sessionIdToModel.get(point.sessionId);
    if (!key) continue;
    const list = pointsByModel.get(key);
    if (list) list.push(point);
    else pointsByModel.set(key, [point]);
  }

  const rowsByModel = new Map<string, ModelThroughputRow>();

  if (snapshot.modelThroughput !== undefined) {
    for (const entry of snapshot.modelThroughput) {
      const key = normalizeModelKey(entry.model);
      if (!key) continue;
      const meta = sessionMeta.get(key);
      rowsByModel.set(key, {
        model: key,
        loaded: meta?.loaded ?? false,
        inferring: meta?.inferring ?? false,
        activeRequests: meta?.activeRequests ?? 0,
        throughput: entry.throughput,
        lastPpEstimated: Boolean(entry.lastPpEstimated),
        lastActivityMs: entry.lastActivityMs ?? null,
      });
    }

    for (const [key, meta] of sessionMeta.entries()) {
      if (rowsByModel.has(key)) continue;
      const points = pointsByModel.get(key) ?? [];
      const merged = mergeSessionStats(meta.sessions);
      const fromPoints = points.length > 0 ? deriveStatsFromPoints(points, merged.livePpTps ?? null, merged.liveTgTps ?? null) : null;
      const useMerged = merged.completedRequests > 0 || !fromPoints;
      rowsByModel.set(key, {
        model: key,
        loaded: meta.loaded,
        inferring: meta.inferring,
        activeRequests: meta.activeRequests,
        throughput: useMerged ? merged : fromPoints.throughput,
        lastPpEstimated: fromPoints?.lastPpEstimated ?? false,
        lastActivityMs: fromPoints?.lastActivityMs ?? null,
      });
    }
  } else {
    for (const [key, meta] of sessionMeta.entries()) {
      const merged = mergeSessionStats(meta.sessions);
      const points = pointsByModel.get(key) ?? [];
      const fromPoints = points.length > 0 ? deriveStatsFromPoints(points, merged.livePpTps ?? null, merged.liveTgTps ?? null) : null;
      const throughput: ThroughputStats =
        merged.completedRequests > 0
          ? {
              ...merged,
              lastTtftMs: merged.lastTtftMs ?? fromPoints?.throughput.lastTtftMs ?? null,
              avgTtftMs: merged.avgTtftMs ?? fromPoints?.throughput.avgTtftMs ?? null,
            }
          : (fromPoints?.throughput ?? {
              ...EMPTY_STATS,
              livePpTps: merged.livePpTps ?? null,
              liveTgTps: merged.liveTgTps ?? null,
            });
      rowsByModel.set(key, {
        model: key,
        loaded: meta.loaded,
        inferring: meta.inferring,
        activeRequests: meta.activeRequests,
        throughput,
        lastPpEstimated: fromPoints?.lastPpEstimated ?? false,
        lastActivityMs: fromPoints?.lastActivityMs ?? null,
      });
    }

    for (const [key, points] of pointsByModel.entries()) {
      if (rowsByModel.has(key)) continue;
      const derived = deriveStatsFromPoints(points, null, null);
      rowsByModel.set(key, {
        model: key,
        loaded: false,
        inferring: false,
        activeRequests: 0,
        throughput: derived.throughput,
        lastPpEstimated: derived.lastPpEstimated,
        lastActivityMs: derived.lastActivityMs,
      });
    }
  }

  return [...rowsByModel.values()].sort((a, b) => {
    const aActive = a.loaded || a.inferring;
    const bActive = b.loaded || b.inferring;
    if (aActive !== bActive) return aActive ? -1 : 1;
    if (aActive && bActive) {
      const orderA = sessionMeta.get(a.model)?.order ?? Number.MAX_SAFE_INTEGER;
      const orderB = sessionMeta.get(b.model)?.order ?? Number.MAX_SAFE_INTEGER;
      if (orderA !== orderB) return orderA - orderB;
    }
    const timeA = a.lastActivityMs ?? -1;
    const timeB = b.lastActivityMs ?? -1;
    if (timeA !== timeB) return timeB - timeA;
    return a.model < b.model ? -1 : a.model > b.model ? 1 : 0;
  });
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
  if (usedValue === null || totalValue === null || usedValue < 0 || usedValue > totalValue) {
    return null;
  }
  return (usedValue / totalValue) * 100;
}

const MIB_BYTES = 1024 ** 2;

/**
 * A memory size with its unit: MiB below 1 GiB (a small firmware reservation
 * such as 512 MiB), GiB otherwise.
 */
export function formatMemorySize(bytes: number | null | undefined): string | null {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes) || bytes < 0) return null;
  if (bytes > 0 && bytes < GIB_BYTES) return `${Math.round(bytes / MIB_BYTES)} MiB`;
  return `${formatGibNumber(bytes)} GiB`;
}

/**
 * Whether the memory card charts this GPU's local memory as VRAM: discrete
 * VRAM, or a reserved or driver-reported dedicated region of at least 1 GiB.
 */
export function hasVramCardMemory(gpu: GpuTelemetry): boolean {
  const total = finitePositive(gpu.localTotalBytes);
  if (total === null) return false;
  if (gpu.localMemoryKind === "dedicated") return true;
  return (gpu.localMemoryKind === "reserved" || gpu.localMemoryKind === "reported") && total >= GIB_BYTES;
}

/**
 * The memory reading that shows how much a GPU holds: its local usage for
 * dedicated or reserved memory, otherwise its shared usage.
 */
export function representativeMemoryBytes(gpu: GpuTelemetry): number | null {
  const local = gpu.localMemoryKind === "dedicated" || gpu.localMemoryKind === "reserved" || gpu.localMemoryKind === "reported";
  return finitePositive(local ? gpu.localUsedBytes : gpu.sharedUsedBytes);
}

/**
 * The GPU doing the work: the one holding the most memory, then the
 * busiest, then the first reported. Returns `null` when no GPU is reported.
 */
export function pickActiveGpuKey(gpus: readonly GpuTelemetry[]): string | null {
  if (gpus.length === 0) return null;
  let best = gpus[0]!;
  for (const gpu of gpus.slice(1)) {
    const usedDelta = (representativeMemoryBytes(gpu) ?? 0) - (representativeMemoryBytes(best) ?? 0);
    if (usedDelta > 0) {
      best = gpu;
    } else if (usedDelta === 0) {
      const utilDelta =
        (finitePositive(gpu.utilizationPercent) ?? 0) - (finitePositive(best.utilizationPercent) ?? 0);
      if (utilDelta > 0) best = gpu;
    }
  }
  return best.deviceKey;
}

/** Keep the user's GPU choice while that GPU is still listed, otherwise follow the active one. */
export function resolveGpuKey(
  gpus: readonly GpuTelemetry[],
  chosenKey: string | null,
): string | null {
  if (chosenKey !== null && gpus.some((gpu) => gpu.deviceKey === chosenKey)) {
    return chosenKey;
  }
  return pickActiveGpuKey(gpus);
}

export interface GpuSeries {
  /** Local usage in bytes, validated against the capacity in each sample. */
  localBytes: (number | null)[];
  /** Shared-memory usage in bytes. */
  sharedBytes: (number | null)[];
  utilization: (number | null)[];
}

/**
 * Local-memory and compute-load chart series for one GPU, read from each
 * sample's per-GPU values by device key. A sample without that GPU leaves a
 * gap rather than borrowing another device's or a host total.
 */
export function gpuHistorySeries(
  history: readonly ResourcePoint[],
  deviceKey: string | null,
): GpuSeries {
  const localBytes: (number | null)[] = [];
  const sharedBytes: (number | null)[] = [];
  const utilization: (number | null)[] = [];
  for (const point of history) {
    const entry =
      deviceKey === null ? undefined : point.gpus?.find((gpu) => gpu.deviceKey === deviceKey);
    const local = entry?.localUsedBytes;
    localBytes.push(usagePercent(local, entry?.localTotalBytes) === null ? null : local ?? null);
    const shared = entry?.sharedUsedBytes;
    sharedBytes.push(shared !== null && shared !== undefined && Number.isFinite(shared) && shared >= 0 ? shared : null);
    utilization.push(entry?.utilizationPercent ?? null);
  }
  return { localBytes, sharedBytes, utilization };
}

export interface MemoryChart {
  values: (number | null)[];
  yMax: number;
  maxLabel: string;
  midLabel: string;
  minLabel: string;
}

/**
 * Usage in GiB. A dedicated region uses its capacity as the chart ceiling;
 * shared usage scales to the visible samples.
 */
export function memoryUsageChart(
  usedBytes: readonly (number | null)[],
  capacityBytes?: number | null,
): MemoryChart {
  const capacity = finitePositive(capacityBytes);
  const values = usedBytes.map((bytes) => (
    bytes === null || (capacity !== null && bytes > capacity) ? null : bytes / GIB_BYTES
  ));
  let yMax = capacity === null ? 1 : capacity / GIB_BYTES;
  if (capacity === null) {
    const peak = Math.max(0, ...values.filter((value): value is number => value !== null));
    while (yMax < peak * 1.1) yMax *= 2;
  }
  return {
    values,
    yMax,
    maxLabel: `${Number(yMax.toFixed(2))} GiB`,
    midLabel: `${Number((yMax / 2).toFixed(2))} GiB`,
    minLabel: "0",
  };
}
