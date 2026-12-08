// @vitest-environment node
import { describe, expect, it } from "vitest";
import type { AppConfig, GpuPlacement, SessionDefinition } from "../api/types";
import {
  isAutoSessionName,
  isRedundantSessionName,
  resolvedGpuPlacement,
  runtimeGpuDevices,
  sessionConfig,
  sessionDefinitionFromStatus,
  toggleGpuSelection,
} from "./sessionUtils";
import { defined } from "../../testing/assertDefined";

const placement: GpuPlacement = {
  gpu_ids: ["gpu-a", "gpu-b"],
  main_gpu: "gpu-a",
  split_mode: "layer",
  tensor_split: [0.25, 0.75],
  draft_gpu_id: null,
};

describe("GPU placement", () => {
  it("preserves current and legacy Metal device IDs with unified memory", () => {
    const current = runtimeGpuDevices("metal", ["MTL0: Apple Test Chip", "Vulkan0: Other GPU"]);
    expect(current).toMatchObject([{ stable_id: "runtime:metal:MTL0", vendor: "apple", integrated: true }]);
    expect(defined(runtimeGpuDevices("metal", ["Metal0: Apple Test Chip"])[0]).stable_id).toBe("runtime:metal:Metal0");
  });
  it("keeps identical devices explicit and scoped to their runtime", () => {
    const devices = runtimeGpuDevices("rocm", ["Available devices:", "ROCm1: R9700 (32768 MiB)", "ROCm0: R9700 (32768 MiB)", "Vulkan0: R9700", "ROCm0: duplicate"]);
    expect(devices.map((gpu) => gpu.stable_id)).toEqual(["runtime:rocm:ROCm1", "runtime:rocm:ROCm0"]);
    expect(toggleGpuSelection(placement, "runtime:rocm:ROCm1", devices)).toEqual({ ...placement, gpu_ids: ["runtime:rocm:ROCm1"], main_gpu: null, tensor_split: [] });
  });
});

describe("session execution settings", () => {
  const config = { active_model: "default.gguf", mmproj: "default-projector.gguf", spec_draft_model: "", temperature: 0.8, ctx_size: 4096, models_dir: "models", port: 8080, gpu: placement, chat_options: { stop: ["end"] } } as unknown as AppConfig;
  const definition: SessionDefinition = { id: "work", name: "Work", enabled: true, models: { primary_model: "work.gguf", mmproj: "", draft_model: "draft.gguf" }, gpu: { ...placement, gpu_ids: ["gpu-c"] } };

  it('imports a running session using the loaded artifact rather than its public model alias', () => {
    expect(sessionDefinitionFromStatus({ id: 'work', name: 'Work', state: 'running', model: 'served-alias', execution: { active_model: '/synthetic/loaded-model' } }, config).models.primary_model).toBe('/synthetic/loaded-model');
  });

  it("inherits the existing defaults when a stored session has no execution override", () => {
    expect(sessionConfig(config, definition)).toMatchObject({ active_model: "work.gguf", mmproj: "", temperature: 0.8, ctx_size: 4096, port: 8080, gpu: definition.gpu });
  });

  it("keeps a named session's execution and nested request settings independent", () => {
    const selected = { ...definition, execution: { ctx_size: 8192, temperature: 0.3, chat_options: { stop: ["done"] } } };
    const resolved = sessionConfig(config, selected);
    expect(resolved).toMatchObject({ active_model: "work.gguf", ctx_size: 8192, temperature: 0.3, chat_options: { stop: ["done"] } });
    (resolved.chat_options.stop as string[]).push("another");
    resolved.gpu?.gpu_ids.push("gpu-d");
    expect(selected.execution.chat_options.stop).toEqual(["done"]);
    expect(definition.gpu.gpu_ids).toEqual(["gpu-c"]);
    expect(config.temperature).toBe(0.8);
  });

  it("ignores app preferences and duplicate model bindings in an untrusted override", () => {
    const selected = { ...definition, execution: { temperature: 0.2, active_model: "other.gguf", models_dir: "private", port: 9090, gpu: placement } };
    expect(sessionConfig(config, selected)).toMatchObject({ active_model: "work.gguf", models_dir: "models", port: 8080, gpu: definition.gpu, temperature: 0.2 });
  });
});

describe("resolved GPU placement", () => {
  it("names the first selected device and the layer split that llama.cpp already defaults to", () => {
    // --main-gpu indexes the selected --device list, so index 0 is the first
    // selection; both substitutions therefore launch exactly as the legacy
    // empty values did, they just say so in the editor.
    expect(resolvedGpuPlacement({ ...placement, main_gpu: null, split_mode: "none" }))
      .toEqual({ ...placement, main_gpu: "gpu-a", split_mode: "layer" });
  });

  it("re-points a main GPU that is no longer selected", () => {
    expect(resolvedGpuPlacement({ ...placement, main_gpu: "gpu-gone" }).main_gpu).toBe("gpu-a");
  });

  it("leaves an empty selection without a main GPU to name", () => {
    const empty = resolvedGpuPlacement({ ...placement, gpu_ids: [], main_gpu: null, split_mode: "none" });
    expect(empty.main_gpu).toBeNull();
    expect(empty.split_mode).toBe("layer");
  });

  it("returns the same object when nothing needs resolving", () => {
    expect(resolvedGpuPlacement(placement)).toBe(placement);
  });
});

describe("session name helpers across model formats", () => {
  const revision = "a".repeat(40);
  const hfAppSnapshot = `/lib/hf/org/Qwen3-4B-MLX/snapshots/${revision}`;
  const hfCacheSnapshot = `C:\\cache\\models--org--Llama-3.2-3B\\snapshots\\${revision}`;
  const opaqueSnapshot = `/lib/external/snapshots/${revision}`;

  it("recognizes auto-generated names across GGUF, safetensors, snapshots, directories, and repo IDs", () => {
    expect(isAutoSessionName("", "models/Inkling.gguf")).toBe(true);
    expect(isAutoSessionName("  ", "")).toBe(true);
    expect(isAutoSessionName("Anything", "")).toBe(false);

    expect(isAutoSessionName("Inkling.gguf", String.raw`C:\models\Inkling.gguf`)).toBe(true);
    expect(isAutoSessionName("Inkling.gguf", String.raw`\\?\C:\models\Inkling-00001-of-00004.gguf`)).toBe(true);
    expect(isAutoSessionName("model.safetensors", "/models/model-0001-of-0004.safetensors")).toBe(true);
    expect(isAutoSessionName("variants · 4bit/model.safetensors", "variants · 4bit/model-0001-of-0004.safetensors")).toBe(true);
    expect(isAutoSessionName("Qwen3-4B-MLX", hfAppSnapshot)).toBe(true);
    expect(isAutoSessionName("Llama-3.2-3B", hfCacheSnapshot)).toBe(true);
    expect(isAutoSessionName(revision, opaqueSnapshot)).toBe(true);
    expect(isAutoSessionName("Converted Model 4bit", opaqueSnapshot, "Converted Model 4bit")).toBe(true);
    expect(isAutoSessionName("my-local-folder", "/models/my-local-folder")).toBe(true);
    expect(isAutoSessionName("org/model", "org/model")).toBe(true);
    expect(isAutoSessionName("model", "org/model")).toBe(true);
    expect(isAutoSessionName("llama3.2:latest", "llama3.2:latest")).toBe(true);
    expect(isAutoSessionName("encoder.onnx", "/models/encoder.onnx")).toBe(true);
    expect(isAutoSessionName("weights.bin", "/models/weights.bin")).toBe(true);
    expect(isAutoSessionName("Qwen3.5.gguf", "/models/Qwen3.5.gguf")).toBe(true);

    // Custom names—including `"Work"` for `work.gguf`—must stay protected from auto-overwrites.
    expect(isAutoSessionName("Work", "work.gguf")).toBe(false);
    expect(isAutoSessionName("Inkling", "models/Inkling.gguf")).toBe(false);
    expect(isAutoSessionName("Coder Worker", "models/coder.gguf")).toBe(false);
    expect(isAutoSessionName("비전 작업 공간", hfAppSnapshot)).toBe(false);
  });

  it("detects redundant session names while preserving custom labels and version dots", () => {
    expect(isRedundantSessionName("", "models/Inkling.gguf")).toBe(true);
    expect(isRedundantSessionName("Custom", "")).toBe(false);

    // GGUF & runtime bare aliases
    expect(isRedundantSessionName("Inkling-2-Mini-UD-Q4_K_XL.gguf", "Inkling-2-Mini-UD-Q4_K_XL")).toBe(true);
    expect(isRedundantSessionName("inkling-2-mini-ud-q4_k_xl.gguf", "Inkling-2-Mini-UD-Q4_K_XL")).toBe(true);
    expect(isRedundantSessionName("Inkling-2-Mini-UD-Q4_K_XL", "models/Inkling-2-Mini-UD-Q4_K_XL.gguf")).toBe(true);
    expect(isRedundantSessionName("Qwen3.5.gguf", "Qwen3.5")).toBe(true);
    expect(isRedundantSessionName("Qwen3.5", "models/Qwen3.5.gguf")).toBe(true);
    expect(isRedundantSessionName("Qwen3.5", "models/Qwen3.gguf")).toBe(false);

    // Non-GGUF formats: safetensors, shards, snapshots, directories, repo IDs, Ollama, ONNX/bin
    expect(isRedundantSessionName("model.safetensors", "model")).toBe(true);
    expect(isRedundantSessionName("my-model", "/models/my-model.safetensors")).toBe(true);
    expect(isRedundantSessionName("model-00001-of-00002.safetensors", "/models/model-00002-of-00002.safetensors")).toBe(true);
    expect(isRedundantSessionName("variants · 4bit/model", "variants · 4bit/model-0001-of-0004.safetensors")).toBe(true);
    expect(isRedundantSessionName("Qwen3-4B-MLX", hfAppSnapshot)).toBe(true);
    expect(isRedundantSessionName("Llama-3.2-3B", hfCacheSnapshot)).toBe(true);
    expect(isRedundantSessionName("Converted Model 4bit", opaqueSnapshot, "Converted Model 4bit")).toBe(true);
    expect(isRedundantSessionName(revision, opaqueSnapshot, "Converted Model 4bit")).toBe(true);
    expect(isRedundantSessionName("my-local-folder", String.raw`\\?\C:\models\my-local-folder`)).toBe(true);
    expect(isRedundantSessionName("model", "org/model")).toBe(true);
    expect(isRedundantSessionName("org/model", "org/model")).toBe(true);
    expect(isRedundantSessionName("llama3.2:latest", "llama3.2:latest")).toBe(true);
    expect(isRedundantSessionName("encoder.onnx", "encoder")).toBe(true);
    expect(isRedundantSessionName("weights", "/models/weights.bin")).toBe(true);

    // Custom names must never be hidden.
    expect(isRedundantSessionName("Work", "work.gguf")).toBe(false);
    expect(isRedundantSessionName("Coder Worker", "Synthetic-Coder.gguf")).toBe(false);
    expect(isRedundantSessionName("Qwen3-4B (번역)", "models/Qwen3-4B.gguf")).toBe(false);
    expect(isRedundantSessionName("비전 작업 공간", hfAppSnapshot)).toBe(false);
  });
});
