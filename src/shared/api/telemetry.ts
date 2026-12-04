import { invoke, type LayoutReadPhase } from "./transport.ts";

export interface TelemetryEvent {
  seq: number;
  timestampMs: number;
  level: string;
  category: string;
  sessionId?: string | null;
  message: string;
}

export interface TerminalLine {
  seq: number;
  timestampMs: number;
  stream: string;
  text: string;
}

export interface GpuTelemetry {
  index: number;
  name: string;
  vendor: string;
  vramUsedBytes?: number | null;
  vramTotalBytes?: number | null;
  utilizationPercent?: number | null;
  temperatureC?: number | null;
  powerWatts?: number | null;
  powerLimitWatts?: number | null;
}

export interface ResourcePoint {
  timestampMs: number;
  cpuPercent?: number | null;
  ramUsedBytes?: number | null;
  ramTotalBytes?: number | null;
  vramUsedBytes?: number | null;
  vramTotalBytes?: number | null;
  gpuUtilizationPercent?: number | null;
  gpuTemperatureC?: number | null;
  gpuPowerWatts?: number | null;
}

export interface SystemTelemetry {
  cpuPercent?: number | null;
  cpuName: string;
  logicalCores: number;
  ramUsedBytes?: number | null;
  ramTotalBytes?: number | null;
  ramPercent?: number | null;
  gpus: GpuTelemetry[];
  history: ResourcePoint[];
}

export interface ThroughputStats {
  livePpTps?: number | null;
  liveTgTps?: number | null;
  lastPpTps?: number | null;
  lastTgTps?: number | null;
  avgPpTps?: number | null;
  avgTgTps?: number | null;
  completedRequests: number;
  totalPromptTokens: number;
  totalDecodeTokens: number;
}

export interface ThroughputPoint {
  timestampMs: number;
  sessionId: string;
  source: string;
  phase: string;
  ppTps?: number | null;
  tgTps?: number | null;
}

export interface InferenceReport {
  sessionId: string;
  source: "chat" | "api";
  phase: "live" | "complete";
  promptTps?: number | null;
  decodeTps?: number | null;
  promptTokens?: number | null;
  decodeTokens?: number | null;
  ttftMs?: number | null;
}

export interface ApiListenerSnapshot {
  running: boolean;
  url?: string | null;
  port: number;
}

export interface SessionTelemetry {
  id: string;
  name: string;
  state: string;
  provider?: string | null;
  runtimeId?: string | null;
  model?: string | null;
  url?: string | null;
  pid?: number | null;
  activeRequests: number;
  uptimeSeconds?: number | null;
  idleSeconds: number;
  rssBytes?: number | null;
  throughput: ThroughputStats;
  error?: string | null;
}

export interface DashboardSnapshot {
  timestampMs: number;
  api: ApiListenerSnapshot;
  system: SystemTelemetry;
  throughput: ThroughputStats;
  throughputHistory: ThroughputPoint[];
  sessions: SessionTelemetry[];
  events: TelemetryEvent[];
}

/** Fetches an aggregated host, GPU, throughput, session, and event snapshot for the Dashboard. */
export const dashboardSnapshot = (phase: LayoutReadPhase = "refresh"): Promise<DashboardSnapshot> =>
  invoke<DashboardSnapshot>("dashboard_snapshot", undefined, phase);

/** Lists structured runtime, session, and API gateway events recorded since `sinceSeq`. */
export const telemetryEvents = (options?: { sinceSeq?: number; limit?: number }): Promise<TelemetryEvent[]> =>
  invoke<TelemetryEvent[]>(
    "telemetry_events",
    {
      ...(options?.sinceSeq !== undefined ? { sinceSeq: options.sinceSeq } : {}),
      ...(options?.limit !== undefined ? { limit: options.limit } : {}),
    },
    "refresh",
  );

/** Clears all entries from the structured telemetry event ring. */
export const telemetryClearEvents = (): Promise<void> =>
  invoke<void>("telemetry_clear_events", undefined, "refresh");

/** Fetches buffered raw stdout/stderr terminal lines for a runtime session. */
export const telemetryTerminalLines = (
  sessionId: string,
  options?: { sinceSeq?: number; limit?: number },
): Promise<TerminalLine[]> =>
  invoke<TerminalLine[]>(
    "telemetry_terminal_lines",
    {
      sessionId,
      ...(options?.sinceSeq !== undefined ? { sinceSeq: options.sinceSeq } : {}),
      ...(options?.limit !== undefined ? { limit: options.limit } : {}),
    },
    "refresh",
  );

/** Clears the buffered raw stdout/stderr terminal lines for a runtime session. */
export const telemetryClearTerminal = (sessionId: string): Promise<void> =>
  invoke<void>("telemetry_clear_terminal", { sessionId }, "refresh");

/** Reports live or completed inference throughput metrics from internal chat streams. */
export const telemetryRecordInference = (report: InferenceReport): Promise<void> =>
  invoke<void>("telemetry_record_inference", { report }, "refresh");
