import type {
  DashboardSnapshot,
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
