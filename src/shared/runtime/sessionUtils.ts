import type { AppConfig, GpuPlacement, GpuDevice, SessionDefinition, SessionStatus } from "../api/types";
import { executionSettings, sessionExecutionSettings } from "../config/executionSettings";
import {
  formatModelLabel,
  isModelFilePath,
  modelDisplayName,
  normalizeDisplayPath,
  normalizeDisplayText,
  stripModelShardSuffix,
} from "../lib/displayPaths";
import { loadedModelPath } from './loadedModel';

export const DEFAULT_SESSION_ID = "default";
export { SESSION_STATUS_CHANGED_EVENT, notifySessionStatusChanged } from './sessionEvents.ts';

export function emptyGpuPlacement(): GpuPlacement {
  return { gpu_ids: [], main_gpu: null, split_mode: "none", tensor_split: [], draft_gpu_id: null };
}

export function cloneGpuPlacement(value: GpuPlacement | null | undefined): GpuPlacement {
  return {
    gpu_ids: [...(value?.gpu_ids ?? [])],
    main_gpu: value?.main_gpu ?? null,
    split_mode: value?.split_mode ?? "none",
    tensor_split: [...(value?.tensor_split ?? [])],
    draft_gpu_id: value?.draft_gpu_id ?? null,
  };
}

export function defaultSessionDefinition(cfg: AppConfig): SessionDefinition {
  return {
    id: `session-${Date.now().toString(36)}`,
    name: "",
    models: { primary_model: cfg.active_model ?? "", mmproj: cfg.mmproj ?? "", draft_model: cfg.spec_draft_model ?? "" },
    gpu: cloneGpuPlacement(cfg.gpu),
    enabled: true,
  };
}

/**
 * A fresh session for `cfg`'s model and execution settings. Sessions always
 * load alongside each other, so this is how a second model is started while
 * another one is up. The name stays empty until the first save, which names it
 * after the model the user finally picked.
 */
export function newSessionDefinition(cfg: AppConfig): SessionDefinition {
  return { ...defaultSessionDefinition(cfg), execution: sessionExecutionSettings(cfg) };
}

export function sessionPort(status: Pick<SessionStatus, "port" | "url"> | null | undefined, fallback = 0): number {
  if (typeof status?.port === "number" && status.port > 0) return status.port;
  const match = status?.url?.match(/:(\d+)(?:\/|$)/);
  return match ? Number(match[1]) : fallback;
}

/** The placement as the editors show it, with no "automatic" left to render.
 *
 * The main-GPU and split-mode pickers no longer offer an empty choice, so both
 * fields must name something concrete once devices are selected. The values
 * chosen here are llama.cpp's own defaults — `--main-gpu` indexes the selected
 * `--device` list, so the first selected device is index 0, and `layer` is the
 * default split — which is why a placement saved in the legacy form launches
 * identically. Storage keeps whatever it holds until an edit is saved. */
export function resolvedGpuPlacement(placement: GpuPlacement): GpuPlacement {
  const main = placement.gpu_ids.length === 0 ? null
    : placement.main_gpu && placement.gpu_ids.includes(placement.main_gpu) ? placement.main_gpu : placement.gpu_ids[0];
  const split = placement.split_mode === "none" ? "layer" : placement.split_mode;
  return placement.main_gpu === main && placement.split_mode === split ? placement : { ...placement, main_gpu: main, split_mode: split };
}

/** Whether the reported engine can answer a chat; an engine that reports nothing is assumed to. */
export function isChatCapable(status: Pick<SessionStatus, "engine">): boolean {
  return status.engine?.chat_supported !== false && (status.engine?.tasks?.includes("generate") ?? true);
}

export function missingGpuIds(placement: GpuPlacement | null | undefined, devices: GpuDevice[]): string[] {
  const ids = new Set(devices.map((device) => device.stable_id).filter((id): id is string => Boolean(id)));
  return [...new Set([...(placement?.gpu_ids ?? []), placement?.main_gpu, placement?.draft_gpu_id].filter((id): id is string => Boolean(id)))].filter((id) => !ids.has(id));
}

/**
 * A GPU's display name and, for a physical card, the identity that tells two
 * cards of the same model apart. A runtime-reported device already names its
 * runtime index ("CUDA0 · …"), and its `runtime:` id is internal, so it has none.
 */
export function gpuDeviceParts(device: GpuDevice, index: number): { name: string; identity: string | null } {
  if (device.stable_id?.startsWith("runtime:")) return { name: device.name, identity: null };
  return { name: `GPU ${index} · ${device.name}`, identity: device.stable_id || null };
}

export function gpuDeviceLabel(device: GpuDevice, index: number): string {
  const { name, identity } = gpuDeviceParts(device, index);
  return identity ? `${name} · ${identity}` : name;
}

/** Runtime indices are explicit choices, not unverified physical-card identities. */
export function runtimeGpuDevices(backend: string, lines: string[]): GpuDevice[] {
  const prefix = ({ rocm: "ROCm", cuda: "CUDA", vulkan: "Vulkan", sycl: "SYCL", metal: "(?:MTL|Metal)" } as Record<string, string>)[backend];
  if (!prefix) return [];
  const seen = new Set<string>();
  return lines.flatMap((line) => {
    const match = line.trim().match(new RegExp(`^(${prefix}\\d+):\\s*(.+)$`));
    if (!match) return [];
    // Both capture groups are mandatory in a successful match.
    const id = match[1]!;
    const name = match[2]!;
    if (seen.has(id)) return [];
    seen.add(id);
    const appleMetal = backend === "metal" && /\bApple\b/i.test(name);
    const vendor = backend === "rocm" ? "amd" : backend === "cuda" ? "nvidia" : backend === "sycl" ? "intel" : appleMetal ? "apple" : "unknown";
    return [{ name: `${id} · ${name}`, stable_id: `runtime:${backend}:${id}`, vendor, integrated: appleMetal }];
  });
}

export function toggleGpuSelection(placement: GpuPlacement, id: string, devices: GpuDevice[]): GpuPlacement {
  const available = new Set(devices.map((device) => device.stable_id));
  const retained = placement.gpu_ids.filter((value) => available.has(value));
  const gpu_ids = retained.includes(id) ? retained.filter((value) => value !== id) : [...retained, id];
  return { ...placement, gpu_ids, tensor_split: [],
    main_gpu: placement.main_gpu && gpu_ids.includes(placement.main_gpu) ? placement.main_gpu : null,
    draft_gpu_id: placement.draft_gpu_id && available.has(placement.draft_gpu_id) ? placement.draft_gpu_id : null,
  };
}

export function sessionConfig(cfg: AppConfig, definition: SessionDefinition): AppConfig {
  return {
    ...cfg,
    ...executionSettings(definition.execution ?? {}),
    active_model: definition.models.primary_model,
    mmproj: definition.models.mmproj,
    spec_draft_model: definition.models.draft_model,
    gpu: cloneGpuPlacement(definition.gpu),
  };
}

export function sessionDefinitionFromStatus(status: SessionStatus, cfg: AppConfig): SessionDefinition {
  return {
    id: status.id,
    name: status.name || status.id,
    models: { primary_model: loadedModelPath(status), mmproj: status.mmproj ?? "", draft_model: status.draft_model ?? "" },
    gpu: cloneGpuPlacement(status.gpu ?? status.execution?.gpu),
    enabled: true,
    ...(status.execution ? { execution: sessionExecutionSettings({ ...cfg, ...executionSettings(status.execution) }) } : {}),
  };
}

export function sessionStatusLabel(state: SessionStatus["state"]): "running" | "starting" | "stopped" | "crashed" | "failed" | "stopping" {
  if (state === "running") return "running";
  if (state === "starting") return "starting";
  if (state === "crashed") return "crashed";
  if (state === "failed") return "failed";
  if (state === "stopping") return "stopping";
  return "stopped";
}

const MODEL_FILE_EXTENSION_RE = /\.(?:gguf|safetensors|onnx|bin|pt|pth|ckpt|npz|mlmodel|mlpackage|ggml)$/i;

function stripModelFileExtension(value: string): string {
  return value.replace(MODEL_FILE_EXTENSION_RE, "");
}

function modelLabelCandidates(model: string, displayedModelName = ""): Set<string> {
  const candidates = new Set<string>();
  const add = (value: string) => {
    const cleaned = normalizeDisplayText(value).trim();
    if (!cleaned) return;
    candidates.add(cleaned);
    candidates.add(stripModelShardSuffix(cleaned));
  };
  if (displayedModelName.trim()) {
    add(displayedModelName);
    add(normalizeDisplayPath(displayedModelName));
  }
  if (model.trim()) {
    add(modelDisplayName(model));
    add(formatModelLabel(model));
    add(normalizeDisplayPath(model));
  }
  return candidates;
}

/**
 * Whether `sessionName` is empty or was auto-filled from `model` (including
 * resolved snapshot names, shard-grouped names, and repo IDs), rather than a
 * user-chosen label. Kept exact on bare names so custom labels like `"Work"`
 * for `work.gguf` are not overwritten when switching models.
 */
export function isAutoSessionName(sessionName: string, model: string, resolvedModelName = ""): boolean {
  const cleaned = normalizeDisplayText(sessionName).trim();
  if (!cleaned) return true;
  if (!model.trim() && !resolvedModelName.trim()) return false;
  const candidates = modelLabelCandidates(model, resolvedModelName);
  const stripped = stripModelShardSuffix(cleaned);
  return candidates.has(cleaned) || candidates.has(stripped) || candidates.has(normalizeDisplayPath(cleaned));
}

/**
 * Whether showing `sessionName` beneath `model` repeats the model name (for
 * example an auto-saved filename alongside a bare runtime model ID, a split
 * shard alongside its grouped name, or a snapshot title/path).
 */
export function isRedundantSessionName(sessionName: string, model: string, displayedModelName = ""): boolean {
  const cleaned = normalizeDisplayText(sessionName).trim();
  if (!cleaned) return true;
  if (!model.trim() && !displayedModelName.trim()) return false;
  if (isAutoSessionName(cleaned, model, displayedModelName)) return true;
  const candidates = modelLabelCandidates(model, displayedModelName);
  const stripped = stripModelShardSuffix(cleaned);
  const strippedLower = stripped.toLowerCase();
  const normalizedLower = normalizeDisplayPath(cleaned).toLowerCase();
  const fileDisplay = isModelFilePath(cleaned) ? modelDisplayName(cleaned) : "";
  const fileDisplayLower = fileDisplay.toLowerCase();
  const comparable = fileDisplay || stripped;
  const comparableHasExtension = MODEL_FILE_EXTENSION_RE.test(comparable);
  const comparableStem = stripModelFileExtension(comparable);
  for (const candidate of candidates) {
    const candidateLower = candidate.toLowerCase();
    if (strippedLower === candidateLower || normalizedLower === candidateLower) return true;
    if (fileDisplayLower && fileDisplayLower === candidateLower) return true;
    const candidateHasExtension = MODEL_FILE_EXTENSION_RE.test(candidate);
    if (comparableHasExtension !== candidateHasExtension) {
      const candidateStem = stripModelFileExtension(candidate);
      if (comparableHasExtension ? comparableStem.toLowerCase() === candidateStem.toLowerCase() : comparableStem === candidateStem) {
        return true;
      }
    }
  }
  return false;
}
