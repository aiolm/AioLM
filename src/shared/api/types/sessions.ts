import type { ExecutionSettings, SessionExecutionSettings } from "../../config/executionSettings";
import type { EngineInfo } from "../providers";

/** A saved server session is a primary model plus optional sidecars. */
export interface SessionModels {
  primary_model: string;
  mmproj: string;
  draft_model: string;
}

export type SplitMode = "none" | "single" | "layer" | "row" | "tensor";

export interface GpuPlacement {
  gpu_ids: string[];
  main_gpu?: string | null;
  split_mode: SplitMode;
  tensor_split: number[];
  draft_gpu_id?: string | null;
}

export interface SessionDefinition {
  id: string;
  name: string;
  models: SessionModels;
  gpu: GpuPlacement;
  enabled: boolean;
  execution?: SessionExecutionSettings;
  /** Legacy preset reference read during migration. Saving current profile values
   * records the session assignment in settings_profiles.applied and removes this field. */
  model_profile_id?: string;
}

export interface SessionStatus {
  engine?: EngineInfo;
  id: string;
  name: string;
  state: ServerState;
  url?: string;
  /** The backend may provide this directly; the UI also derives it from url. */
  port?: number;
  model?: string;
  mmproj?: string;
  draft_model?: string;
  api_key?: string;
  pid?: number;
  active_requests?: number;
  idle_seconds?: number;
  log_tail?: string;
  error?: string;
  error_code?: string;
  gpu?: GpuPlacement;
  execution?: Partial<ExecutionSettings>;
  /** The llama.cpp build the model process runs from, or will run from while it
   * is starting (read from its load request); absent for other engines. */
  runtime?: { backend: string; build: string };
  /** The same for a model on another engine: the provider runtime it runs or
   * will run from. Neither field is set only for a load that names no runtime. */
  provider_runtime?: { provider: string; runtime_id: string };
}

export interface SessionListResult {
  sessions: SessionStatus[];
}

/** Status for selectors and badges, without diagnostic or request credentials. */
export type SessionSummary = Omit<SessionStatus, "api_key" | "log_tail" | "error" | "error_code" | "execution">;

export type ServerState = "stopped" | "starting" | "running" | "stopping" | "failed" | "crashed";

export interface ServerStatus {
  engine?: EngineInfo;
  state: ServerState;
  /** The operation whose accepted load request this `starting` state reports,
   * before that load has a process; absent once it spawns or for other states. */
  pending_operation_id?: string;
  url?: string;
  model?: string;
  api_key?: string;
  mmproj?: string;
  pid?: number;
  log_tail?: string;
  error?: string;
  error_code?: string;
  active_requests?: number;
  idle_seconds?: number;
  memory?: MemoryEstimate;
  lifecycle?: LifecycleDiagnostics;
  execution?: Partial<ExecutionSettings>;
}

/**
 * The public API listener, which runs independently of any loaded model.
 * `url` is the OpenAI base URL and ends in `/v1`; `port` is the configured
 * public port, reported even while the listener is stopped.
 */
export interface ApiServerStatus {
  running: boolean;
  url?: string | null;
  api_key?: string | null;
  port: number;
}

export interface MemoryEstimate {
  model_mb: number;
  context_mb: number;
  kv_mb: number;
  projector_mb: number;
  adapters_mb: number;
  total_mb: number;
  available_mb?: number;
  source: "metadata" | "filesystem" | "unknown";
}

/**
 * Pre-load point estimates for the edited configuration, never live usage readings.
 * `null` means unavailable; `0` is a valid estimate. RAM/SSD include configured placement
 * and capacity overflow. `disk_bytes`, `model_bytes` and `auxiliary_bytes` are stored file sizes only.
 */
export interface ResourceEstimate {
  vram_bytes: number | null;
  ram_offload_bytes: number | null;
  ssd_offload_bytes: number | null;
  /** VRAM the configuration requests before it is limited by physical capacity. */
  required_vram_bytes: number | null;
  /** Fixed host memory reserved by the runtime, excluding RAM offload. */
  host_memory_bytes: number | null;
  /** Physical totals, not current free memory. */
  vram_capacity_bytes: number | null;
  ram_capacity_bytes: number | null;
  disk_bytes: number;
  disk_complete: boolean;
  model_bytes: number;
  auxiliary_bytes: number;
  kv_bytes: number | null;
  /**
   * How closely the figures follow the launch: `approximate` when some options or
   * auxiliary files are not modeled, `rough` when the main model uses a generic
   * layout or its file size. `null` only when there are no memory figures.
   */
  accuracy: "standard" | "approximate" | "rough" | null;
  notes: string[];
}

export interface LifecycleDiagnostics {
  idle_seconds?: number;
  sleep_idle_seconds: number;
  request_timeout_seconds: number;
  parallel: number;
  active_requests?: number;
  auto_unload_due?: boolean;
  effective_model?: string;
  /** llama.cpp backend; null when unavailable or when a different engine owns the runtime. */
  effective_backend?: string | null;
  last_ready_at?: string;
}
