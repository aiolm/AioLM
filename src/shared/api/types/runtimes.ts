/**
 * A runtime (engine) download that stopped before finishing and can be
 * continued. Cancelling or quitting keeps the partial archive beside its
 * bytes-known-so-far entry, and the next install resumes it with an HTTP
 * Range request - the engine-archive twin of `PendingDownload`.
 */
export interface PendingRuntimeDownload {
  id: string;
  /** "release" installs the latest published build; "pr" installs a PR artifact. */
  kind: "release" | "pr";
  backend: string;
  build: string;
  /** PR source like "#123"; null for a release. */
  source: string | null;
  /** The head commit the user confirmed; null for a release. */
  commit: string | null;
  /** Main release asset basename, for display. */
  file_name: string;
  /** Sum of file totals once response headers revealed them; 0 before that. */
  total: number;
  /** Bytes already on disk, measured when the list was read. */
  received: number;
  updated_at: number;
  files: { name: string; total: number | null }[];
}

export type GpuVendor = "nvidia" | "amd" | "intel" | "apple" | "unknown";

export interface GpuDevice {
  vendor: GpuVendor;
  name: string;
  vram_mb?: number;
  driver?: string;
  pci_id?: string;
  integrated: boolean;
  /** Stable physical-device id; never use the transient array index as a key. */
  stable_id?: string;
}

/** What the machine reports about its processor. */
export interface CpuInfo {
  name: string;
  /** Schedulable threads, which is what a thread-count setting is measured against. */
  logical_cores: number;
  /**
   * Physical cores, fewer than `logical_cores` on a processor with
   * simultaneous multithreading. Null when this machine does not report it, and
   * absent from records written before it was collected; never derived from the
   * thread count.
   */
  physical_cores?: number | null;
}

export interface DeviceProfile {
  schema_version: number;
  os: string;
  arch: string;
  cpu: CpuInfo;
  gpus: GpuDevice[];
  detection: string;
  /** Stable, non-identifying device-class key for the benchmark service. */
  fingerprint: string;
}

/** Verdict from the local backend-recommendation policy. */
export type BackendFit = "recommended" | "compatible" | "unsupported";

export interface BackendSuitability {
  backend: string;
  fit: BackendFit;
  /** Reason key resolved by the UI catalog, not a display string. */
  reason: string;
  device?: string;
  /** Prerequisite key when a matching backend requires host software (for example Windows ROCm SDK). */
  prerequisite?: string;
}

export interface DeviceReport {
  profile: DeviceProfile;
  backends: BackendSuitability[];
  /** OS-reported physical RAM; absent on older desktop builds. */
  system_memory_bytes?: number | null;
}

export interface RuntimeVersion {
  semver: string;
  build: number;
  commit: string;
}

export interface RuntimeSource {
  pull_request: number;
  /** Head repository — `ggml-org/llama.cpp` or a contributor's fork. */
  repository: string;
  /** Head branch at build time. A label, not an identity: `commit` is that. */
  head_ref?: string;
  author?: string;
  /** `open`, `closed` or `merged`, as of the build. */
  state?: string;
  fork?: boolean;
  commit: string;
  /**
   * SHA-256 of the archive as this machine downloaded it, computed locally.
   * GitHub publishes no digest for a source archive, so this records what was
   * built — it is not an independent verification of the download.
   */
  archive_sha256: string;
  /** How the extracted tree was tied back to `commit`. */
  commit_check?: string;
  url: string;
}

/**
 * A PR runtime keeps one directory per pull request, so rebuilding the same PR
 * replaces the previous commit. Present only on a fresh install that displaced
 * a different commit — never when listing.
 */
export interface RuntimeReplacement {
  previous_commit: string;
  previous_pull_request: number;
}

/** Reasons a pull request deserves a second look. None of them refuse a build. */
export type PrAdvisory = "draft" | "closed" | "merged" | "fork" | "no-head-ref";

export interface PullRequestArtifactPreview {
  name: string;
  sha256: string;
  bytes: number;
}

/** What the user is shown before agreeing to build a pull request locally. */
export interface PullRequestPreview {
  pull_request: number;
  title: string;
  state: string;
  draft: boolean;
  author: string;
  repository: string;
  head_ref: string;
  commit: string;
  fork: boolean;
  url: string;
  archive_url: string;
  updated_at: string;
  advisories: PrAdvisory[];
  /** Present when a verified, platform-matching prebuilt PR artifact exists. */
  artifact?: PullRequestArtifactPreview | null;
  /** Non-fatal artifact lookup error, when GitHub could not be queried reliably. */
  artifact_error?: string | null;
}

export interface InstalledRuntime {
  build: string;
  backend: string;
  dir: string;
  size_mb: number;
  /** Absent until the runtime is installed or probed by a build that records it. */
  version?: RuntimeVersion;
  /** Present for a runtime built from an upstream pull request. */
  source?: RuntimeSource;
  /** Set when this install displaced a PR build of a different commit. */
  replaced?: RuntimeReplacement;
}

export interface RuntimeBundleInfo {
  path: string;
  backend: string;
  build: string;
  archive_sha256: string;
  bytes: number;
}

export interface LatestInfo {
  build: string;
  file_name: string;
  url: string;
  digest?: string;
}

export interface RuntimeCapabilities {
  backend: string;
  build: string;
  executable: string;
  state: "available" | "failed preflight" | "not installed" | "unsupported by this runtime build" | "unknown";
  version: string;
  flags: string[];
  /** Exact help from the selected executable, including build-specific options. */
  server_help?: string;
  devices: string[];
  diagnostics: string[];
  bench_available?: boolean;
  supports_dflash?: boolean;
}
