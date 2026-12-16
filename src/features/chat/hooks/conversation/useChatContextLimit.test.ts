import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@/shared/api/index";
import { testConfig } from "@/testing/appStore";
import { ASSUMED_CONTEXT_SIZE, type ContextTarget } from "../../lib/context/contextLimit";
import { useChatContextLimit } from "./useChatContextLimit";

vi.mock("@/shared/api/index", () => ({
  readEngineContextLimit: vi.fn(async () => null),
  modelContextLength: vi.fn(async () => null),
}));

beforeEach(() => {
  vi.mocked(api.readEngineContextLimit).mockReset().mockResolvedValue(null);
  vi.mocked(api.modelContextLength).mockReset().mockResolvedValue(null);
  localStorage.clear();
});

describe("useChatContextLimit", () => {
  it("clears the limit when unloaded and probes again when reloaded", async () => {
    vi.mocked(api.readEngineContextLimit).mockResolvedValueOnce(16_384);
    const liveTarget: ContextTarget = {
      baseUrl: "http://127.0.0.1:19501/v1",
      apiKey: "test-key",
      model: "hook-unload-model",
      config: { ...testConfig, active_provider: "vllm", provider_options: { vllm: {} } },
    };
    const initialProps: { target: ContextTarget | null; instance: string } = { target: liveTarget, instance: "123" };
    const { result, rerender } = renderHook(
      ({ target, instance }) => useChatContextLimit(target, instance),
      { initialProps },
    );

    await waitFor(() => expect(result.current.limit).toEqual({ size: 16_384, source: "engine" }));
    vi.mocked(api.readEngineContextLimit).mockClear();

    rerender({ target: null, instance: "" });
    expect(result.current.limit).toBeNull();
    expect(result.current.targetKey).toBeNull();

    await act(async () => {
      await Promise.resolve();
    });
    expect(result.current.limit).toBeNull();
    expect(api.readEngineContextLimit).not.toHaveBeenCalled();

    vi.mocked(api.readEngineContextLimit).mockResolvedValueOnce(32_768);
    rerender({ target: liveTarget, instance: "456" });
    await waitFor(() => expect(result.current.limit).toEqual({ size: 32_768, source: "engine" }));
    expect(api.readEngineContextLimit).toHaveBeenCalled();
  });

  it("updates the resolved limit without flickering when the configured context size changes", async () => {
    const initial: ContextTarget = {
      baseUrl: "http://127.0.0.1:19502/v1",
      apiKey: "test-key",
      model: "hook-config-model",
      config: { ...testConfig, active_provider: "llama.cpp", ctx_size: 4096 },
    };
    const { result, rerender } = renderHook(
      ({ target }: { target: ContextTarget | null }) => useChatContextLimit(target, "100"),
      { initialProps: { target: initial } },
    );

    await waitFor(() => expect(result.current.limit).toEqual({ size: 4096, source: "config" }));

    rerender({
      target: {
        ...initial,
        config: { ...testConfig, active_provider: "llama.cpp", ctx_size: 8192 },
      },
    });
    expect(result.current.limit).toEqual({ size: 4096, source: "config" });
    await waitFor(() => expect(result.current.limit).toEqual({ size: 8192, source: "config" }));
  });

  it("drops cached engine limits on unload or PID change when the reloaded engine reports none", async () => {
    vi.mocked(api.readEngineContextLimit).mockResolvedValueOnce(16_384);
    const liveTarget: ContextTarget = {
      baseUrl: "http://127.0.0.1:19503/v1",
      apiKey: "test-key",
      model: "hook-restart-model",
      config: { ...testConfig, active_provider: "vllm", provider_options: { vllm: {} } },
    };
    const initialProps: { target: ContextTarget | null; instance: string } = { target: liveTarget, instance: "123" };
    const { result, rerender } = renderHook(
      ({ target, instance }) => useChatContextLimit(target, instance),
      { initialProps },
    );

    await waitFor(() => expect(result.current.limit).toEqual({ size: 16_384, source: "engine" }));

    // Unloading clears cached engine sizes for that baseUrl; reloading with null falls back to assumed.
    rerender({ target: null, instance: "" });
    expect(result.current.limit).toBeNull();
    vi.mocked(api.readEngineContextLimit).mockResolvedValueOnce(null);
    rerender({ target: liveTarget, instance: "456" });
    await waitFor(() => expect(result.current.limit).toEqual({ size: ASSUMED_CONTEXT_SIZE, source: "assumed" }));

    // Even a direct process PID change without an intermediate unload ignores the old process size.
    vi.mocked(api.readEngineContextLimit).mockResolvedValueOnce(32_768);
    rerender({ target: liveTarget, instance: "789" });
    await waitFor(() => expect(result.current.limit).toEqual({ size: 32_768, source: "engine" }));
    vi.mocked(api.readEngineContextLimit).mockResolvedValueOnce(null);
    rerender({ target: liveTarget, instance: "790" });
    await waitFor(() => expect(result.current.limit).toEqual({ size: ASSUMED_CONTEXT_SIZE, source: "assumed" }));
  });

  it("probes again when engine.upstream_model changes", async () => {
    vi.mocked(api.readEngineContextLimit).mockResolvedValueOnce(16_384);
    const initial: ContextTarget = {
      baseUrl: "http://127.0.0.1:19504/v1",
      apiKey: "test-key",
      model: "/models/synthetic-model.gguf",
      config: { ...testConfig, active_provider: "custom.auto-synthetic" as never },
      engine: {
        provider: "custom.auto-synthetic",
        runtime_id: "connection-synthetic",
        upstream_model: "first-served-id",
        modalities: { text: true, image: false, audio: false, video: false },
        request_fields: {},
      },
    };
    const { result, rerender } = renderHook(
      ({ target }: { target: ContextTarget | null }) => useChatContextLimit(target, "100"),
      { initialProps: { target: initial } },
    );

    await waitFor(() => expect(result.current.limit).toEqual({ size: 16_384, source: "engine" }));
    expect(api.readEngineContextLimit).toHaveBeenCalledWith(initial.baseUrl, "test-key", "first-served-id", expect.any(AbortSignal));

    vi.mocked(api.readEngineContextLimit).mockClear();
    vi.mocked(api.readEngineContextLimit).mockResolvedValueOnce(524_288);
    rerender({
      target: {
        ...initial,
        engine: { ...initial.engine!, upstream_model: "second-served-id" },
      },
    });
    await waitFor(() => expect(result.current.limit).toEqual({ size: 524_288, source: "engine" }));
    expect(api.readEngineContextLimit).toHaveBeenCalledWith(initial.baseUrl, "test-key", "second-served-id", expect.any(AbortSignal));
  });
});
