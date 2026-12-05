import type { ModelArtifact, ModelCatalogSelection, ModelCompatibility } from "../providers";

export interface GgufModel {
  artifact?: ModelArtifact;
  compatibility?: ModelCompatibility[];
  name: string;
  path: string;
  size_mb: number;
  is_vision: boolean;
  shards?: { files: string[]; total: number; missing: number[] };
}

/** What a GGUF file's own header states about the model. */
export interface ModelMetadata {
  download_repository?: string;
  directory_repository?: string;
  author?: string;
  organization?: string;
  quantized_by?: string;
  repo_url?: string;
  context_length?: number;
  architecture?: string;
  size_label?: string;
  quantization?: string;
  model_type?: string;
  finetune?: string;
  license?: string;
  tags?: string[];
  languages?: string[];
  expert_count?: number;
  expert_used_count?: number;
}

export interface ModelScanResult {
  models: GgufModel[];
  truncated: boolean;
  selection?: ModelCatalogSelection;
}

export interface HfModel {
  id: string;
  author: string;
  downloads: number;
  likes: number;
  last_modified: string;
  pipeline_tag?: string;
  tags: string[];
  gated: boolean;
}

export interface HfFile {
  path: string;
  size_bytes: number;
  oid?: string;
  is_mmproj: boolean;
  /** Same-repository loading assets exist; launch compatibility is checked separately. */
  companions_available?: boolean;
  download_url: string;
}

export interface HfSnapshotFile {
  path: string;
  size_bytes: number;
  oid?: string;
}

/**
 * One read of a repository's file tree. Safetensors choices include nested
 * model folders; `has_root_safetensors` separately offers the whole snapshot.
 * The snapshot planner validates dependencies; neither certifies runtime
 * compatibility.
 */
export interface HfRepositoryInspection {
  gguf_files: HfFile[];
  safetensors_files: HfSnapshotFile[];
  has_root_safetensors: boolean;
}

export interface DownloadedModel {
  repo_id: string;
  /** First shard for a split model; otherwise the selected file. */
  file_path: string;
  path: string;
  /** Total bytes across the model's files, including reused completed shards. */
  size_bytes: number;
}

export interface ModelDownloadProgress {
  download_id?: string;
  repo_id: string;
  file_path: string;
  /** `verifying` re-reads data kept from an earlier, interrupted attempt. */
  phase: "starting" | "verifying" | "downloading" | "cancelled" | "complete";
  received: number;
  total: number;
}

/** A model download that stopped before finishing and can be continued. */
export interface PendingDownload {
  id: string;
  repo_id: string;
  /** The requested GGUF file or selected Safetensors weight; null for a whole snapshot. */
  file_path: string | null;
  /** Immutable planned commit; null only for an older recovery record. */
  revision: string | null;
  snapshot: boolean;
  models_dir: string;
  include_companions: boolean;
  label: string;
  total: number;
  /** Bytes already on disk, measured when the list was read. */
  received: number;
  updated_at: number;
  files: { path: string; size: number }[];
}

export interface LocalModelInfo {
  id: string;
  object?: string;
  created?: number;
  owned_by?: string;
  /** AioLM's API marks a model listed by the user that is not loaded with `false`. */
  loaded?: boolean;
}

export interface DownloadProgress {
  backend: string;
  build: string;
  phase: string;
  received: number;
  total: number;
}

/** A saved session whose model bundle names a model about to be deleted. Each value is the saved string. */
export interface SessionDeletionBinding {
  id: string;
  name: string;
  primary_model: string | null;
  mmproj: string | null;
  draft_model: string | null;
}

/**
 * Saved values that name a model file or snapshot about to be deleted, as the
 * backend's own path rules judge them. Each value is the saved string itself,
 * so a later save changes only an entry that still holds it.
 */
export interface ModelDeletionPlan {
  active_model: string | null;
  mmproj: string | null;
  spec_draft_model: string | null;
  api_listed_models: string[];
  sessions: SessionDeletionBinding[];
  /** Settings applied per model (not per session) to the deleted model. */
  profile_applications: { key: string; model: string }[];
  /** Applied settings whose projector or draft model names the deleted model. */
  profile_settings: { key: string; mmproj: string | null; spec_draft_model: string | null }[];
  /** Reusable settings profiles whose projector or draft model names the deleted model. */
  profile_entries: { id: string; mmproj: string | null; spec_draft_model: string | null }[];
}

/** A saved value a deletion's release changed: what it held and what the release wrote. */
export interface ReleasedValue {
  previous: string;
  written: string;
}

export type ReleasedSelection = Partial<Record<'active_model' | 'mmproj' | 'spec_draft_model' | 'spec_type', ReleasedValue>>;

/** A deletion an earlier run finished whose references are still to clean. */
export interface PendingModelDeletionCleanup {
  id: string;
  paths: string[];
  plan: ModelDeletionPlan;
}
