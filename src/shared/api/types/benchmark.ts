import type {
  BenchmarkEnvironment,
  BenchmarkModelMetadata,
  ServingBenchmarkRow,
  ServingExecution,
  ServingRuntimeIdentity,
  ServingWorkload,
} from "@aiolm/benchmark-contracts";

export type BenchmarkContextProfile = "code_python" | "code_mixed" | "novel_ko" | "novel_en" | "novel_ja";

export interface BenchmarkModelIdentity {
  status: "sha256" | "unidentified" | "multipart";
  sha256: string | null;
  size_bytes: number | null;
  format?: "gguf" | "hf-safetensors" | "mlx" | "unknown";
  revision?: string;
  repository?: string;
  local_fingerprint?: string;
  metadata?: BenchmarkModelMetadata | null;
}

/** The single Cold Prompt streaming-chat measurement method. */
export interface PerformanceBenchmarkRequest {
  run_id: string;
  method: { id: "openai-chat-serving"; version: 5 };
  context_profile: BenchmarkContextProfile;
  prompt_bytes: number[];
  max_output_tokens: number;
  concurrencies: number[];
  repetitions: number;
  warmup: boolean;
  request_usage: boolean;
}

export interface PerformanceBenchmarkAdmission {
  status: "supported" | "unsupported" | "unknown";
  reason: "ready" | "request" | "configuration";
  detail?: string;
}

export interface PerformanceBenchmarkRow extends ServingBenchmarkRow {
  id: string;
  error?: string | null;
}

export interface PerformanceBenchmarkProvenance {
  schema_version: 3;
  app_version: string;
  method: { id: "openai-chat-serving"; version: 5 };
  workload: ServingWorkload;
  runtime: ServingRuntimeIdentity;
  model: BenchmarkModelIdentity;
  environment: BenchmarkEnvironment & {
    scope: "aiolm_host";
    execution: BenchmarkEnvironment["execution"] & { devices: string[] };
    detection: string;
  };
  execution: ServingExecution;
  /** Private display label frozen at launch, never a public model identity. */
  recorded_model_label: string;
}

export interface PerformanceBenchmarkResult {
  run_id: string;
  rows: PerformanceBenchmarkRow[];
  status: "complete" | "partial" | "cancelled" | "failed";
  message?: string | null;
  /** Private sanitized program/argv, never used to reconstruct public settings. */
  args: string[];
  /** Private sanitized inference engine command when AioLM runs the engine through a helper.
   * The helper picks the engine's port itself, so a port binding is recorded as `{port}`. */
  engine_args?: string[];
  /** Why a helper run's engine command could not be recorded; the measurement still ran.
   * Records made before engine commands were recorded have neither field. */
  engine_args_error?: string;
  provenance?: PerformanceBenchmarkProvenance;
}

export interface PerformanceBenchmarkProgress {
  run_id: string;
  phase: "loading" | "warmup" | "single" | "batch" | "cleanup";
  completed: number;
  total: number;
  row?: PerformanceBenchmarkRow | null;
  message?: string | null;
}
