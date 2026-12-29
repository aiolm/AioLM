import { invoke, type LayoutReadPhase } from "./transport.ts";

export type ServerRequestPhase =
  | "queued"
  | "preparing"
  | "prefill"
  | "decoding"
  | "tool"
  | "processing";

export interface SlotProgress {
  slotId: number;
  taskId?: number | null;
  phase: "prefill" | "decoding" | "processing";
  nCtx?: number | null;
  promptTokensProcessed?: number | null;
  promptTokensTotal?: number | null;
  promptTokensCached?: number | null;
  decodedTokens?: number | null;
  maxTokens?: number | null;
}

export interface SessionQueueTelemetry {
  running: number;
  queued?: number | null;
  slotCapacity?: number | null;
  source: "engine" | "relay";
  requestPhases?: Partial<Record<ServerRequestPhase, number>>;
  slots: SlotProgress[];
}

export interface ActiveRequestProgress {
  id: string;
  sessionId: string;
  model?: string | null;
  source: "chat" | "api" | "title" | "compact";
  endpoint: string;
  phase: ServerRequestPhase;
  startedAtMs: number;
  elapsedMs: number;
  promptTokensProcessed?: number | null;
  promptTokensTotal?: number | null;
  promptTokensCached?: number | null;
  decodedTokens?: number | null;
  maxTokens?: number | null;
  liveTps?: number | null;
}

export interface TelemetryEvent {
  seq: number;
  timestampMs: number;
  level: string;
  category: string;
  sessionId?: string | null;
  message: string;
  inferenceRates?: string;
}

export interface TerminalLine {
  seq: number;
  timestampMs: number;
  stream: string;
  text: string;
}

/**
 * What a GPU's own memory region is, as far as its source shows:
 * discrete VRAM, reserved system memory, a driver-reported dedicated region,
 * shared memory only, or capacities that cannot be paired with usage.
 */
export type LocalMemoryKind = "dedicated" | "reserved" | "reported" | "none" | "unknown";

/**
 * Live readings for one GPU. A missing reading is `null`; a measured zero
 * stays `0`.
 */
export interface GpuTelemetry {
  /** Identifies the device for the session; selection and history follow it. */
  deviceKey: string;
  /** Display order. */
  index: number;
  name: string;
  vendor: string;
  localMemoryKind: LocalMemoryKind;
  /** Usage of the local region; reported only when it counts that same region. */
  localUsedBytes?: number | null;
  localTotalBytes?: number | null;
  /** System capacity assigned to the GPU alongside a separate video capacity. */
  additionalDedicatedSystemBytes?: number | null;
  sharedUsedBytes?: number | null;
  /** The source's shared-memory limit for this GPU; never summed across GPUs. */
  sharedLimitBytes?: number | null;
  /** Metal's recommended working set: a recommendation, not a capacity. */
  recommendedWorkingSetBytes?: number | null;
  utilizationPercent?: number | null;
  temperatureC?: number | null;
  powerWatts?: number | null;
  powerLimitWatts?: number | null;
}

/** One GPU's share of a resource sample, recorded for every reported GPU. */
export interface GpuHistoryPoint {
  deviceKey: string;
  localUsedBytes?: number | null;
  localTotalBytes?: number | null;
  sharedUsedBytes?: number | null;
  utilizationPercent?: number | null;
}

export interface ResourcePoint {
  /** Ascending sampler sequence number (stream cursor). */
  seq?: number;
  timestampMs: number;
  cpuPercent?: number | null;
  ramUsedBytes?: number | null;
  ramTotalBytes?: number | null;
  gpuUtilizationPercent?: number | null;
  gpuTemperatureC?: number | null;
  gpuPowerWatts?: number | null;
  /** Per-GPU values; GPU memory is charted only from these, never summed. */
  gpus?: GpuHistoryPoint[];
}

/** Current host CPU/RAM/GPU readings without chart history. */
export interface SystemStatus {
  cpuPercent?: number | null;
  cpuFrequencyMhz?: number | null;
  cpuName: string;
  logicalCores: number;
  /** Absent when the platform does not report physical cores. */
  physicalCores?: number | null;
  ramUsedBytes?: number | null;
  ramTotalBytes?: number | null;
  ramPercent?: number | null;
  ramSpeedMts?: number | null;
  ramType?: string | null;
  ramUnified?: boolean;
  gpus: GpuTelemetry[];
}

export interface SystemTelemetry extends SystemStatus {
  history: ResourcePoint[];
}

export interface ThroughputStats {
  livePpTps?: number | null;
  liveTgTps?: number | null;
  lastPpTps?: number | null;
  lastTgTps?: number | null;
  avgPpTps?: number | null;
  avgTgTps?: number | null;
  lastTtftMs?: number | null;
  avgTtftMs?: number | null;
  completedRequests: number;
  totalPromptTokens: number;
  totalDecodeTokens: number;
}

export interface ModelThroughputStats {
  model: string;
  throughput: ThroughputStats;
  lastPpEstimated?: boolean;
  lastActivityMs?: number | null;
}

/** One completed request's speeds and the context they ran at. */
export interface ThroughputPoint {
  /** Ascending tracker sequence number (stream cursor). */
  seq?: number;
  timestampMs: number;
  sessionId: string;
  /** Display name of the model the session served when the request ran. */
  model?: string | null;
  source: string;
  contextTokens?: number | null;
  /** Prompt tokens this request processed; cached ones are not counted. */
  promptTokens?: number | null;
  decodeTokens?: number | null;
  ppTps?: number | null;
  /** `ppTps` comes from the time to the first token, not engine timings. */
  ppEstimated?: boolean;
  tgTps?: number | null;
  ttftMs?: number | null;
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
  /** Prompt tokens in context when the request started, cached ones included. */
  contextTokens?: number | null;
}

export interface InferenceObservation {
  requestMs?: number;
  outputSpanMs?: number;
  outputBytes?: number;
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
  queue?: SessionQueueTelemetry;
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
  modelThroughput?: ModelThroughputStats[];
  throughputHistory: ThroughputPoint[];
  sessions: SessionTelemetry[];
  events: TelemetryEvent[];
  activeRequests?: ActiveRequestProgress[];
}

/** Position already received from one backend ring; a new `epoch` means the ring was cleared or recreated. */
export interface StreamCursor {
  epoch: number;
  seq: number;
}

/** What the Dashboard already holds; a missing or stale cursor makes that part a full resync. */
export interface DashboardStreamCursor {
  resources?: StreamCursor;
  throughput?: StreamCursor;
  events?: StreamCursor;
  terminalSessionId?: string;
  terminal?: StreamCursor;
  eventLimit?: number;
  terminalLimit?: number;
}

export interface HistoryDelta<T> {
  epoch: number;
  lastSeq: number;
  /** Replace held points with `points` instead of appending. */
  reset: boolean;
  points: T[];
}

export interface EventDelta {
  epoch: number;
  lastSeq: number;
  reset: boolean;
  entries: TelemetryEvent[];
}

export interface TerminalDelta {
  sessionId: string;
  epoch: number;
  lastSeq: number;
  reset: boolean;
  /** Newly committed lines; the cursor advances past them. */
  lines: TerminalLine[];
  /** Unfinished in-flight lines, replaced wholesale on every frame. */
  pending: TerminalLine[];
}

export interface DashboardStreamFrame {
  timestampMs: number;
  api: ApiListenerSnapshot;
  system: SystemStatus;
  resourceHistory: HistoryDelta<ResourcePoint>;
  throughput: ThroughputStats;
  modelThroughput?: ModelThroughputStats[];
  throughputHistory: HistoryDelta<ThroughputPoint>;
  sessions: SessionTelemetry[];
  events: EventDelta;
  terminal?: TerminalDelta | null;
  activeRequests?: ActiveRequestProgress[];
}

/** Fetches an aggregated host, GPU, throughput, session, and event snapshot for the Dashboard. */
export const dashboardSnapshot = (phase: LayoutReadPhase = "refresh"): Promise<DashboardSnapshot> =>
  invoke<DashboardSnapshot>("dashboard_snapshot", undefined, phase);

/** Fetches current readings plus only the chart points, events, and terminal lines after `cursor`. */
export const dashboardStream = (cursor: DashboardStreamCursor): Promise<DashboardStreamFrame> =>
  invoke<DashboardStreamFrame>("dashboard_stream", { cursor }, "refresh");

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

/** Resets the Dashboard's overall and per-model inference speed averages, counters and history. */
export const telemetryResetThroughput = (): Promise<void> =>
  invoke<void>("telemetry_reset_throughput", undefined, "refresh");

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
export const telemetryRecordInference = (report: InferenceReport, observation?: InferenceObservation): Promise<void> =>
  invoke<void>("telemetry_record_inference", observation ? { report, observation } : { report }, "refresh");

/** Registers an in-flight frontend request (chat turn, auto-title, compaction) in telemetry. */
export const telemetryRequestStart = (params: {
  requestId: string;
  sessionId: string;
  source?: "chat" | "title" | "compact";
  endpoint?: string;
  model?: string;
  phase?: ServerRequestPhase;
  maxTokens?: number;
}): Promise<void> =>
  invoke<void>("telemetry_request_start", params, "refresh");

/** Updates live phase or token progress for an in-flight frontend request. */
export const telemetryRequestUpdate = (params: {
  requestId: string;
  phase?: ServerRequestPhase;
  promptTokensProcessed?: number;
  promptTokensTotal?: number;
  promptTokensCached?: number;
  decodedTokens?: number;
  liveTps?: number;
}): Promise<void> =>
  invoke<void>("telemetry_request_update", params, "refresh");

/** Marks an in-flight frontend request as finished in telemetry (idempotent). */
export const telemetryRequestEnd = (requestId: string): Promise<void> =>
  invoke<void>("telemetry_request_end", { requestId }, "refresh");
