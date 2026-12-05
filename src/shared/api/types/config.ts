import type { SettingsProfileLibrary } from "../../config/settingsProfiles";
import type { JsonObject } from "../../config/tuningValidation";
import type { ProviderId } from "../providers";
import type { GpuPlacement, SessionDefinition } from "./sessions";

export interface AppConfig {
  active_provider?: ProviderId;
  active_runtime?: string;
  provider_options?: Partial<Record<ProviderId, Record<string, unknown>>>;
  recent_runtimes?: Partial<Record<ProviderId, string>>;
  settings_profiles?: SettingsProfileLibrary;
  runtime_defaults?: string[];
  config_version: number;
  models_dir: string;
  port: number;
  ngl: number;
  ctx_size: number;
  batch_size: number;
  ubatch_size: number;
  keep: number;
  cache_type_k: string;
  cache_type_v: string;
  flash_attn: string;
  n_cpu_moe: number;
  threads: number;
  temperature: number;
  top_p: number;
  top_k: number;
  spec_type: string;
  spec_draft_n_max: number;
  spec_draft_n_min: number;
  spec_draft_p_min: number;
  spec_draft_p_split: number;
  spec_draft_ngl: string;
  spec_draft_device: string;
  spec_draft_model: string;
  reasoning: string;
  reasoning_format: string;
  reasoning_effort: string;
  reasoning_budget: number;
  reasoning_budget_message: string;
  reasoning_preserve: string;
  server_args: string[];
  chat_options: JsonObject;
  mmproj: string;
  active_model: string;
  active_backend: string;
  active_build: string;
  iters: number;
  parallel: number;
  request_timeout_seconds: number;
  sleep_idle_seconds: number;
  lora_adapters: LoraAdapterConfig[];
  /** Added by the multi-session config schema; optional for older app builds. */
  stop_existing_sessions_on_load?: boolean;
  /** Hide the window to the system tray on close instead of quitting; on unless saved as `false`. */
  close_to_tray?: boolean;
  /** Start the external API listener on the saved port when the app launches; off unless saved as `true`. */
  start_api_on_launch?: boolean;
  /** Library model paths the external API lists in `GET /v1/models` even while they are not loaded; absent means none. */
  api_listed_models?: string[];
  /** First-run onboarding finished; absent on older app builds, which predate onboarding and count as finished. */
  onboarding_completed?: boolean;
  sessions?: SessionDefinition[];
  gpu?: GpuPlacement;
}

export interface LoraAdapterConfig {
  path: string;
  scale: number;
  enabled: boolean;
}
