import { beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@/shared/api/index";
import { testConfig } from "@/testing/appStore";
import {
  ASSUMED_CONTEXT_SIZE, CONTEXT_LIMIT_CHANGED_EVENT, canSetContextSize, clearEngineContextLimits,
  contextOverflow, isKnownLimit, learnContextLimit, resolveContextLimit, setUserContextSize,
  userContextSize, type ContextTarget,
} from "./contextLimit";

vi.mock("@/shared/api/index", () => ({
  readEngineContextLimit: vi.fn(async () => null),
  modelContextLength: vi.fn(async () => null),
}));

let port = 19000;
/** A fresh engine address per test, since learned sizes are kept per engine and model. */
function target(overrides: Partial<ContextTarget> = {}): ContextTarget {
  port += 1;
  return { baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: "test-key", model: "synthetic-model", config: { ...testConfig, active_provider: "vllm", provider_options: { vllm: {} } }, ...overrides };
}

beforeEach(() => {
  vi.mocked(api.readEngineContextLimit).mockReset().mockResolvedValue(null);
  vi.mocked(api.modelContextLength).mockReset().mockResolvedValue(null);
  localStorage.clear();
});

describe("resolveContextLimit", () => {
  it("prefers the size the running engine reports over the settings", async () => {
    vi.mocked(api.readEngineContextLimit).mockResolvedValue(16384);
    const llama = target({ config: { ...testConfig, active_provider: "llama.cpp", ctx_size: 4096 } });
    await expect(resolveContextLimit(llama)).resolves.toEqual({ size: 16384, source: "engine" });
    expect(api.readEngineContextLimit).toHaveBeenCalledWith(llama.baseUrl, "test-key", "synthetic-model", undefined);
  });

  it("keeps the last reported size when a later read gets no answer", async () => {
    const engine = target();
    vi.mocked(api.readEngineContextLimit).mockResolvedValueOnce(8192);
    await resolveContextLimit(engine);
    await expect(resolveContextLimit(engine)).resolves.toEqual({ size: 8192, source: "engine" });
  });

  it("falls back to the settings, then the user's size, then the model's maximum, then an assumed size", async () => {
    await expect(resolveContextLimit(target({ config: { ...testConfig, active_provider: "vllm", provider_options: { vllm: { max_model_len: 2048 } } } })))
      .resolves.toEqual({ size: 2048, source: "config" });

    const withUser = target();
    setUserContextSize(withUser, 12000);
    await expect(resolveContextLimit(withUser)).resolves.toEqual({ size: 12000, source: "user" });

    vi.mocked(api.modelContextLength).mockResolvedValue(32768);
    await expect(resolveContextLimit(target({ model: "/models/synthetic-a" }))).resolves.toEqual({ size: 32768, source: "model" });

    vi.mocked(api.modelContextLength).mockResolvedValue(null);
    await expect(resolveContextLimit(target({ model: "/models/synthetic-b" }))).resolves.toEqual({ size: ASSUMED_CONTEXT_SIZE, source: "assumed" });
  });

  it("probes the engine with engine.upstream_model while keeping local model identity for cache and user sizes", async () => {
    vi.mocked(api.readEngineContextLimit).mockResolvedValueOnce(524_288);
    const localModelPath = "/models/synthetic/Qwen4-35B-00001-of-00002.gguf";
    const external = target({
      model: localModelPath,
      config: { ...testConfig, active_provider: "custom.auto-synthetic" as never },
      engine: {
        provider: "custom.auto-synthetic",
        runtime_id: "connection-synthetic",
        upstream_model: "Qwen4-35B",
        modalities: { text: true, image: false, audio: false, video: false },
        request_fields: {},
      },
    });
    await expect(resolveContextLimit(external)).resolves.toEqual({ size: 524_288, source: "engine" });
    expect(api.readEngineContextLimit).toHaveBeenCalledWith(external.baseUrl, "test-key", "Qwen4-35B", undefined);

    setUserContextSize(external, 65_536);
    expect(userContextSize({ ...external, engine: undefined })).toBe(65_536);
    expect(userContextSize({ ...external, model: "/models/synthetic/other.gguf" })).toBeNull();
  });

  it("does not take an external engine's size from the model file it may run with less of", async () => {
    vi.mocked(api.modelContextLength).mockResolvedValue(131072);
    const external = target({ model: "/models/synthetic-c", config: { ...testConfig, active_provider: "custom.synthetic" as never }, engine: undefined });
    await expect(resolveContextLimit(external)).resolves.toEqual({ size: ASSUMED_CONTEXT_SIZE, source: "assumed" });
    expect(api.modelContextLength).not.toHaveBeenCalled();
  });

  it("uses a size the engine named when it rejected a request, and says so", async () => {
    const engine = target();
    const changed = vi.fn();
    window.addEventListener(CONTEXT_LIMIT_CHANGED_EVENT, changed);
    learnContextLimit(engine, 6144);
    window.removeEventListener(CONTEXT_LIMIT_CHANGED_EVENT, changed);
    expect(changed).toHaveBeenCalledOnce();
    await expect(resolveContextLimit(engine)).resolves.toEqual({ size: 6144, source: "engine" });
  });

  it("falls back through config -> user -> model -> assumed without querying or reusing an offline engine cache when baseUrl is empty", async () => {
    const live = target({ model: "offline-remembered-model" });
    vi.mocked(api.readEngineContextLimit).mockResolvedValueOnce(16384);
    await expect(resolveContextLimit(live)).resolves.toEqual({ size: 16384, source: "engine" });

    vi.mocked(api.readEngineContextLimit).mockClear();
    await expect(resolveContextLimit({ ...live, baseUrl: "" })).resolves.toEqual({ size: ASSUMED_CONTEXT_SIZE, source: "assumed" });
    expect(api.readEngineContextLimit).not.toHaveBeenCalled();

    // Without a live baseUrl, resolution falls back through config -> user -> model -> assumed.
    await expect(resolveContextLimit({
      ...target({ model: "offline-fallback-a", config: { ...testConfig, active_provider: "vllm", provider_options: { vllm: { max_model_len: 8192 } } } }),
      baseUrl: "",
    })).resolves.toEqual({ size: 8192, source: "config" });

    const offlineUser = { ...target({ model: "offline-fallback-b" }), baseUrl: "" };
    setUserContextSize(offlineUser, 24_576);
    await expect(resolveContextLimit(offlineUser)).resolves.toEqual({ size: 24_576, source: "user" });

    vi.mocked(api.modelContextLength).mockResolvedValueOnce(32_768);
    await expect(resolveContextLimit({ ...target({ model: "/models/offline-fallback-c" }), baseUrl: "" }))
      .resolves.toEqual({ size: 32_768, source: "model" });

    await expect(resolveContextLimit({ ...target({ model: "/models/offline-fallback-d" }), baseUrl: "" }))
      .resolves.toEqual({ size: ASSUMED_CONTEXT_SIZE, source: "assumed" });
    expect(api.readEngineContextLimit).not.toHaveBeenCalled();

    // Starting on a new live URL probes the running server.
    vi.mocked(api.readEngineContextLimit).mockResolvedValueOnce(32_768);
    const restarted = target({ model: "offline-remembered-model" });
    await expect(resolveContextLimit(restarted)).resolves.toEqual({ size: 32_768, source: "engine" });
    expect(api.readEngineContextLimit).toHaveBeenCalledWith(restarted.baseUrl, "test-key", "offline-remembered-model", undefined);
  });

  it("scopes engine cache entries to process instance and clears entries per baseUrl", async () => {
    const base = target({ model: "restarted-model", instance: "pid-1" });
    vi.mocked(api.readEngineContextLimit).mockResolvedValueOnce(16_384);
    await expect(resolveContextLimit(base)).resolves.toEqual({ size: 16_384, source: "engine" });

    // A restarted process (new instance) whose endpoint returns null must not inherit pid-1's size.
    vi.mocked(api.readEngineContextLimit).mockResolvedValueOnce(null);
    await expect(resolveContextLimit({ ...base, instance: "pid-2" })).resolves.toEqual({ size: ASSUMED_CONTEXT_SIZE, source: "assumed" });

    // Overflow learning on pid-2 also does not carry over when switching to pid-3 or after clearing baseUrl.
    learnContextLimit({ ...base, instance: "pid-2" }, 12_288);
    await expect(resolveContextLimit({ ...base, instance: "pid-2" })).resolves.toEqual({ size: 12_288, source: "engine" });
    await expect(resolveContextLimit({ ...base, instance: "pid-3" })).resolves.toEqual({ size: ASSUMED_CONTEXT_SIZE, source: "assumed" });

    const other = target({ model: "other-model", instance: "pid-9" });
    learnContextLimit(other, 24_576);
    const changed = vi.fn();
    window.addEventListener(CONTEXT_LIMIT_CHANGED_EVENT, changed);
    clearEngineContextLimits(base.baseUrl);
    clearEngineContextLimits(base.baseUrl);
    window.removeEventListener(CONTEXT_LIMIT_CHANGED_EVENT, changed);
    expect(changed).toHaveBeenCalledOnce();
    await expect(resolveContextLimit({ ...base, instance: "pid-2" })).resolves.toEqual({ size: ASSUMED_CONTEXT_SIZE, source: "assumed" });
    await expect(resolveContextLimit(other)).resolves.toEqual({ size: 24_576, source: "engine" });
  });
});

describe("user context sizes", () => {
  it("saves a size per engine and model and clears it again", () => {
    const engine = target();
    setUserContextSize(engine, 65536);
    expect(userContextSize(engine)).toBe(65536);
    expect(userContextSize({ ...engine, model: "another-model" })).toBeNull();
    setUserContextSize(engine, null);
    expect(userContextSize(engine)).toBeNull();
  });

  it("ignores sizes that are not whole numbers of at least 256", () => {
    const engine = target();
    setUserContextSize(engine, 100);
    expect(userContextSize(engine)).toBeNull();
    localStorage.setItem("aiolm.chat.contextSizes", JSON.stringify({ "vllm\nsynthetic-model": 1.5 }));
    expect(userContextSize(engine)).toBeNull();
  });

  it("is offered only where nothing more reliable gives the size", () => {
    expect(canSetContextSize({ size: 4096, source: "assumed" })).toBe(true);
    expect(canSetContextSize({ size: 4096, source: "model" })).toBe(true);
    expect(canSetContextSize({ size: 4096, source: "user" })).toBe(true);
    expect(canSetContextSize({ size: 4096, source: "engine" })).toBe(false);
    expect(canSetContextSize({ size: 4096, source: "config" })).toBe(false);
    expect(isKnownLimit({ size: 4096, source: "assumed" })).toBe(false);
  });
});

describe("contextOverflow", () => {
  it("recognizes each engine's rejection and the size it names", () => {
    expect(contextOverflow(new Error('HTTP 400: {"error":{"code":400,"message":"request (7684 tokens) exceeds the available context size (4096 tokens), try increasing it","type":"exceed_context_size_error"}}')))
      .toEqual({ size: 4096 });
    expect(contextOverflow(new Error("HTTP 400: This model's maximum context length is 32768 tokens. However, you requested 40000 tokens.")))
      .toEqual({ size: 32768 });
    expect(contextOverflow(new Error("HTTP 400: The input (9000 tokens) is longer than the model's context length (8192 tokens).")))
      .toEqual({ size: 8192 });
    expect(contextOverflow(new Error('HTTP 400: {"error":{"code":"context_length_exceeded"}}'))).toEqual({ size: null });
  });

  it("leaves other failures alone", () => {
    expect(contextOverflow(new Error("HTTP 500: internal error"))).toBeNull();
    expect(contextOverflow("connection refused")).toBeNull();
    expect(contextOverflow(null)).toBeNull();
  });
});
