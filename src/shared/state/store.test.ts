import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as api from "../api/index";
import { IpcError } from "../api/ipcError";
import { registerSessionActivityCancel, trackSessionActivityRelease } from "./sessionActivity";
import { useAppStore } from "./store";
import { useExecutionStore } from "@/features/models/hooks/useExecutionStore";
import { testConfig } from "@/testing/appStore";
import { emptyProfileLibrary, profileTargetKey } from "../config/profiles/settingsProfiles";
import { loadLocale } from "../i18n/i18nUnified";
import { defined } from "@/testing/assertDefined";
import { SESSION_STATUS_CHANGED_EVENT } from "../runtime/sessionEvents";

vi.mock("../api/index", () => ({
  isNativeRuntimeAvailable: vi.fn(() => true), getConfig: vi.fn(),
  serverStatus: vi.fn(), startServer: vi.fn(), stopServer: vi.fn(), cancelLaunch: vi.fn(), saveConfig: vi.fn(),
  onSessionLaunchChanged: vi.fn(),
}));

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

const engineStatus: api.EngineInfo = {
  provider: 'custom.status', runtime_id: 'synthetic-runtime', runtime_variant: 'external-process',
  upstream_model: 'synthetic-model', speech_model_type: null,
  modalities: { text: true, image: true, audio: false, video: false }, tasks: ['generate', 'embed'],
  request_option_keys: ['temperature', 'payload', 'unsaved'],
  request_fields: { temperature: 0.75, payload: { text: '한글🙂\n"\\', values: [null, true, -7] } },
  embedding_model: 'synthetic-embedding', embedding_namespace: 'synthetic-namespace',
  chat_supported: true, tools_auto: true, tool_parser: false,
};

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  let saved = structuredClone(testConfig);
  vi.mocked(api.getConfig).mockImplementation(async () => structuredClone(saved));
  vi.mocked(api.saveConfig).mockImplementation(async cfg => { saved = structuredClone(cfg); return cfg; });
  vi.mocked(api.serverStatus).mockResolvedValue({ state: "stopped" });
  vi.mocked(api.stopServer).mockResolvedValue(undefined);
  vi.mocked(api.cancelLaunch).mockResolvedValue(undefined);
  vi.mocked(api.onSessionLaunchChanged).mockResolvedValue(() => undefined);
});

afterEach(() => { vi.useRealTimers(); });

it('blocks auto-start during setup and honors the preference on the next completed launch', async () => {
  vi.mocked(api.getConfig).mockResolvedValue({ ...testConfig, onboarding_completed: false });
  vi.mocked(api.startServer).mockResolvedValue('http://127.0.0.1:8080');
  const { result, unmount } = renderHook(() => useAppStore({ autoStart: true, pollIntervalMs: 60_000 }));
  await waitFor(() => expect(result.current.bootState).toBe('ready'));
  expect(api.startServer).not.toHaveBeenCalled();
  expect(result.current.cfg?.onboarding_completed).toBe(false);
  await act(async () => { await result.current.updateConfig({ onboarding_completed: true }); });
  vi.mocked(api.getConfig).mockResolvedValue(result.current.cfg!);
  unmount();
  renderHook(() => useAppStore({ autoStart: true, pollIntervalMs: 60_000 }));
  await waitFor(() => expect(api.startServer).toHaveBeenCalledOnce());
});

it("sends a deletion record only with the save that carries it, through the execution store too", async () => {
  const { result } = renderHook(() => {
    const base = useAppStore({ pollIntervalMs: 60_000 });
    return { base, execution: useExecutionStore(base).store };
  });
  await waitFor(() => expect(result.current.base.bootState).toBe('ready'));
  vi.mocked(api.saveConfig).mockClear();
  await act(async () => { await result.current.execution.updateConfig({ active_model: '' }, { deletionRecord: 'record-1' }); });
  await act(async () => { await result.current.base.updateConfig({ ctx_size: 2048 }); });
  expect(vi.mocked(api.saveConfig).mock.calls.map(call => call[1])).toEqual(['record-1', undefined]);
});

it("sends each save with the settings it changed, so the backend applies only that change", async () => {
  const { result } = renderHook(() => useAppStore({ pollIntervalMs: 60_000 }));
  await waitFor(() => expect(result.current.bootState).toBe('ready'));
  const before = defined(result.current.cfg);
  vi.mocked(api.saveConfig).mockClear();
  await act(async () => { await result.current.updateConfig({ ctx_size: 12288 }); });
  await act(async () => { await result.current.updateConfig({ port: 9001 }); });
  const [first, second] = vi.mocked(api.saveConfig).mock.calls;
  expect(defined(first)[0]).toMatchObject({ ctx_size: 12288 });
  expect(defined(first)[2]).toEqual(before);
  expect(defined(second)[2]).toMatchObject({ ctx_size: 12288, port: before.port });
  expect(defined(second)[0]).toMatchObject({ ctx_size: 12288, port: 9001 });
});

it("publishes migrated profiles only after their native save succeeds", async () => {
  const original = JSON.stringify({ version: 1, models: { 'archived.gguf': { temperature: 0.3 } } });
  localStorage.setItem('aiolm-model-execution', original);
  const saving = deferred<api.AppConfig>();
  vi.mocked(api.saveConfig).mockReturnValue(saving.promise);
  const { result } = renderHook(() => useAppStore({ pollIntervalMs: 60_000 }));
  await waitFor(() => expect(api.saveConfig).toHaveBeenCalledOnce());
  expect(result.current.cfg).toBeNull();
  expect(result.current.bootState).toBe('loading');
  const candidate = defined(vi.mocked(api.saveConfig).mock.calls[0])[0];
  expect(candidate.settings_profiles).toMatchObject({ revision: 1, legacy_imported: true });
  expect(defined(candidate.settings_profiles?.applied[profileTargetKey('archived.gguf')]).settings.temperature).toBe(0.3);
  await act(async () => { saving.resolve(candidate); await saving.promise; });
  expect(result.current.bootState).toBe('ready');
  expect(result.current.cfg?.settings_profiles).toEqual(candidate.settings_profiles);
  expect(localStorage.getItem('aiolm-model-execution')).toBe(original);
});

it("keeps originals and leaves migration retryable after a failed save", async () => {
  const original = JSON.stringify({ version: 1, models: { 'archived.gguf': { temperature: 0.3 } } });
  localStorage.setItem('aiolm-model-execution', original);
  vi.mocked(api.saveConfig).mockRejectedValueOnce(new Error('disk full'));
  const { result } = renderHook(() => useAppStore({ pollIntervalMs: 60_000 }));
  await waitFor(() => expect(result.current.bootState).toBe('error'));
  expect(result.current.bootError).toContain('disk full');
  expect(result.current.cfg).toBeNull();
  expect(localStorage.getItem('aiolm-model-execution')).toBe(original);
  const first = defined(vi.mocked(api.saveConfig).mock.calls[0])[0].settings_profiles;
  await act(async () => { await result.current.loadConfig(); });
  expect(result.current.bootState).toBe('ready');
  expect(result.current.cfg?.settings_profiles).toEqual(first);
});

it("does not overwrite malformed legacy storage or mark its migration complete", async () => {
  localStorage.setItem('aiolm-model-profiles', '{invalid');
  const { result } = renderHook(() => useAppStore({ pollIntervalMs: 60_000 }));
  await waitFor(() => expect(result.current.bootState).toBe('error'));
  expect(api.saveConfig).not.toHaveBeenCalled();
  expect(localStorage.getItem('aiolm-model-profiles')).toBe('{invalid');
});

it("skips imported libraries and increments an existing library only once", async () => {
  vi.mocked(api.getConfig).mockResolvedValue({ ...testConfig, settings_profiles: { ...emptyProfileLibrary(), revision: 7 } });
  const { result } = renderHook(() => useAppStore({ pollIntervalMs: 60_000 }));
  await waitFor(() => expect(result.current.bootState).toBe('ready'));
  expect(result.current.cfg?.settings_profiles).toMatchObject({ revision: 8, legacy_imported: true });
  vi.mocked(api.getConfig).mockResolvedValue(result.current.cfg!);
  await act(async () => { await result.current.loadConfig(); });
  expect(api.saveConfig).toHaveBeenCalledOnce();
  expect(result.current.cfg?.settings_profiles?.revision).toBe(8);
});

it("serializes concurrent initialization so migration is saved only once", async () => {
  const first = renderHook(() => useAppStore({ pollIntervalMs: 60_000 }));
  const second = renderHook(() => useAppStore({ pollIntervalMs: 60_000 }));
  await waitFor(() => {
    expect(first.result.current.bootState).toBe('ready');
    expect(second.result.current.bootState).toBe('ready');
  });
  expect(api.saveConfig).toHaveBeenCalledOnce();
  expect(first.result.current.cfg?.settings_profiles).toEqual(second.result.current.cfg?.settings_profiles);
});

it("preserves the rendered snapshot when polling returns unchanged nested status", async () => {
  const snapshot: api.ServerStatus = {
    state: "running", url: "http://localhost:8080/v1", log_tail: "ready",
    engine: structuredClone(engineStatus), active_requests: 1, idle_seconds: 0,
    execution: { active_provider: engineStatus.provider, active_runtime: engineStatus.runtime_id, provider_options: { [engineStatus.provider]: engineStatus.request_fields } },
    memory: { model_mb: 10, context_mb: 1, kv_mb: 1, projector_mb: 0, adapters_mb: 0, total_mb: 12, source: "metadata" },
    lifecycle: { sleep_idle_seconds: 0, request_timeout_seconds: 60, parallel: 1 },
  };
  vi.mocked(api.serverStatus).mockImplementation(async () => structuredClone(snapshot));
  const { result } = renderHook(() => useAppStore({ pollIntervalMs: 60_000 }));
  await waitFor(() => expect(result.current.status.state).toBe("running"));
  const rendered = result.current;
  await act(async () => {
    for (let poll = 0; poll < 5; poll += 1) await result.current.refreshStatus();
  });
  expect(result.current).toBe(rendered);
});

it('clears transient notices without erasing authoritative runtime failure diagnostics', async () => {
  const failed: api.ServerStatus = {
    state: 'failed', error: 'Synthetic allocation failure', log_tail: 'Synthetic diagnostic detail',
  };
  vi.mocked(api.serverStatus).mockImplementation(async () => structuredClone(failed));
  const { result } = renderHook(() => useAppStore({ pollIntervalMs: 60_000 }));
  await waitFor(() => expect(result.current.status.state).toBe('failed'));
  const snapshot = result.current.status;
  await act(async () => { result.current.clearErrors(); });
  expect(result.current.status).toBe(snapshot);
  expect(result.current.status.error).toBe(failed.error);
  await act(async () => { await result.current.refreshStatus(); });
  expect(result.current.status).toBe(snapshot);
});

it("still publishes changed diagnostics and removes stale optional status fields", async () => {
  const initial: api.ServerStatus = {
    state: "running", log_tail: "ready",
    engine: structuredClone(engineStatus), active_requests: 1, idle_seconds: 0,
    memory: { model_mb: 10, context_mb: 1, kv_mb: 1, projector_mb: 0, adapters_mb: 0, total_mb: 12, source: "metadata" },
    lifecycle: { sleep_idle_seconds: 0, request_timeout_seconds: 60, parallel: 1 },
  };
  vi.mocked(api.serverStatus).mockResolvedValue(initial);
  const { result } = renderHook(() => useAppStore({ pollIntervalMs: 60_000 }));
  await waitFor(() => expect(result.current.status.state).toBe("running"));
  const updates: Partial<api.ServerStatus>[] = [
    { memory: { ...initial.memory!, total_mb: 20 } },
    { lifecycle: { ...initial.lifecycle!, active_requests: 1 } },
    { log_tail: "request completed" },
    { idle_seconds: 1 },
    { active_requests: 0 },
    { engine: { ...engineStatus, runtime_id: 'replacement-runtime' } },
    { engine: { ...engineStatus, modalities: { ...engineStatus.modalities, audio: true } } },
    { engine: { ...engineStatus, tasks: ['generate'] } },
    { engine: { ...engineStatus, request_fields: { ...engineStatus.request_fields, payload: { text: 'updated', values: [false, null, 7] } } } },
    { engine: { ...engineStatus, request_option_keys: ['temperature'] } },
    { engine: { ...engineStatus, chat_supported: false, tool_parser: true, request_lora: 'synthetic-adapter' } },
    { engine: { ...engineStatus, embedding_namespace: 'replacement-namespace' } },
  ];
  for (const patch of updates) {
    const next = { ...result.current.status, ...patch };
    vi.mocked(api.serverStatus).mockResolvedValue(next);
    await act(async () => { await result.current.refreshStatus(); });
    expect(result.current.status).toEqual(next);
  }
  const withoutEngine = { ...result.current.status };
  delete withoutEngine.engine;
  vi.mocked(api.serverStatus).mockResolvedValue(withoutEngine);
  await act(async () => { await result.current.refreshStatus(); });
  expect(result.current.status).toEqual(withoutEngine);
  expect(result.current.status).not.toHaveProperty('engine');
  vi.mocked(api.serverStatus).mockResolvedValue({ state: "stopped" });
  await act(async () => { await result.current.refreshStatus(); });
  expect(result.current.status).toEqual({ state: "stopped" });
});

it("changes the poll interval without reloading configuration or duplicating timers", async () => {
  vi.mocked(api.saveConfig).mockImplementation(async (cfg) => cfg);
  const { result, rerender, unmount } = renderHook(
    ({ pollIntervalMs }) => useAppStore({ pollIntervalMs }),
    { initialProps: { pollIntervalMs: 60_000 } },
  );
  await waitFor(() => expect(result.current.bootState).toBe("ready"));
  await act(async () => { await result.current.updateConfig({ port: 8081 }); });
  const saved = result.current.cfg;
  const revision = result.current.getConfigRevision();
  vi.useFakeTimers();
  rerender({ pollIntervalMs: 2_000 });
  await act(async () => { await Promise.resolve(); });
  expect(api.getConfig).toHaveBeenCalledTimes(1);
  expect(result.current.cfg).toBe(saved);
  expect(result.current.getConfigRevision()).toBe(revision);
  vi.mocked(api.serverStatus).mockClear();
  await act(async () => { await vi.advanceTimersByTimeAsync(1_999); });
  expect(api.serverStatus).not.toHaveBeenCalled();
  await act(async () => { await vi.advanceTimersByTimeAsync(1); });
  expect(api.serverStatus).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(1);
  unmount();
  expect(vi.getTimerCount()).toBe(0);
});

it("preserves defaults through queued saves and clears only explicit overrides", async () => {
  const initial = { models_dir: "", active_model: "model.gguf", mmproj: "", lora_adapters: [], runtime_defaults: ["ngl", "temperature"], ngl: 99, temperature: 1.2 } as unknown as api.AppConfig;
  vi.mocked(api.getConfig).mockResolvedValue(initial);
  vi.mocked(api.saveConfig).mockImplementation(async (cfg) => cfg);
  const { result } = renderHook(() => useAppStore({ pollIntervalMs: 60_000 }));
  await waitFor(() => expect(result.current.bootState).toBe("ready"));
  await act(async () => {
    await Promise.all([result.current.updateConfig({ temperature: 0.4 }), result.current.updateConfig({ port: 8081 })]);
  });
  expect(result.current.cfg?.runtime_defaults).toEqual(["ngl"]);
  expect(result.current.cfg?.temperature).toBe(0.4);
  expect(result.current.cfg?.port).toBe(8081);
});

it("reloads and rebases a save once when disk profiles moved ahead", async () => {
  const { result } = renderHook(() => useAppStore({ pollIntervalMs: 60_000 }));
  await waitFor(() => expect(result.current.bootState).toBe("ready"));
  const loadsBefore = vi.mocked(api.getConfig).mock.calls.length;
  const savesBefore = vi.mocked(api.saveConfig).mock.calls.length;
  // Disk moved ahead after our snapshot (lost save response, external writer).
  vi.mocked(api.getConfig).mockResolvedValue(structuredClone({ ...result.current.cfg!, port: 9999 }));
  vi.mocked(api.saveConfig).mockRejectedValueOnce(new IpcError("busy", "The saved profile revision moved ahead."));
  let saved!: api.AppConfig;
  await act(async () => { saved = await result.current.updateConfig({ port: 8081 }); });
  expect(saved.port).toBe(8081);
  expect(result.current.cfg?.port).toBe(8081);
  expect(result.current.actionError).toBeNull();
  expect(vi.mocked(api.getConfig).mock.calls.length).toBe(loadsBefore + 1);
  expect(vi.mocked(api.saveConfig).mock.calls.length).toBe(savesBefore + 2);
  expect(defined(vi.mocked(api.saveConfig).mock.calls[savesBefore + 1])[0].port).toBe(8081);
});

it("surfaces a repeated profile conflict instead of retrying forever", async () => {
  const { result } = renderHook(() => useAppStore({ pollIntervalMs: 60_000 }));
  await waitFor(() => expect(result.current.bootState).toBe("ready"));
  vi.mocked(api.saveConfig).mockRejectedValue(new IpcError("busy", "settings profiles changed since this configuration was opened; reload before saving"));
  const savesBefore = vi.mocked(api.saveConfig).mock.calls.length;
  await act(async () => { await expect(result.current.updateConfig({ port: 8081 })).rejects.toThrow("reload before saving"); });
  expect(vi.mocked(api.saveConfig).mock.calls.length).toBe(savesBefore + 2);
  expect(result.current.actionError).toContain("Configuration was not saved");
});

it("does not report a busy save as unsaved while its retry may still save it", async () => {
  const { result } = renderHook(() => useAppStore({ pollIntervalMs: 60_000 }));
  await waitFor(() => expect(result.current.bootState).toBe("ready"));
  const retry = deferred<api.AppConfig>();
  vi.mocked(api.getConfig).mockResolvedValueOnce(structuredClone(result.current.cfg!));
  vi.mocked(api.saveConfig)
    .mockRejectedValueOnce(new IpcError("busy", "another AioLM process is saving the settings; try again"))
    .mockReturnValueOnce(retry.promise);
  const savesBefore = vi.mocked(api.saveConfig).mock.calls.length;
  let operation!: Promise<api.AppConfig>;
  await act(async () => { operation = result.current.updateConfig({ port: 8081 }); await Promise.resolve(); });
  await waitFor(() => expect(vi.mocked(api.saveConfig).mock.calls.length).toBe(savesBefore + 2));
  expect(result.current.actionError).toBeNull();
  await act(async () => { retry.resolve(structuredClone({ ...result.current.cfg!, port: 8081 })); await operation; });
  expect(result.current.actionError).toBeNull();
  expect(result.current.cfg?.port).toBe(8081);
});

it("reports a busy save as unsaved when the settings cannot be reloaded to retry it", async () => {
  const { result } = renderHook(() => useAppStore({ pollIntervalMs: 60_000 }));
  await waitFor(() => expect(result.current.bootState).toBe("ready"));
  vi.mocked(api.getConfig).mockRejectedValueOnce(new Error("Synthetic read failure"));
  vi.mocked(api.saveConfig).mockRejectedValueOnce(new IpcError("busy", "another AioLM process is saving the settings; try again"));
  await act(async () => { await expect(result.current.updateConfig({ port: 8081 })).rejects.toThrow("try again"); });
  expect(result.current.actionError).toBe("Configuration was not saved: another AioLM process is saving the settings; try again");
});

it("does not reload on ordinary save failures", async () => {
  const { result } = renderHook(() => useAppStore({ pollIntervalMs: 60_000 }));
  await waitFor(() => expect(result.current.bootState).toBe("ready"));
  const loadsBefore = vi.mocked(api.getConfig).mock.calls.length;
  vi.mocked(api.saveConfig).mockRejectedValue(new IpcError("internal", "disk full"));
  await act(async () => { await expect(result.current.updateConfig({ port: 8081 })).rejects.toThrow("disk full"); });
  expect(vi.mocked(api.getConfig).mock.calls.length).toBe(loadsBefore);
});

it("heals a stale execution-store save through reload and re-expansion", async () => {
  const { result } = renderHook(() => useAppStore({ pollIntervalMs: 60_000 }));
  await waitFor(() => expect(result.current.bootState).toBe("ready"));
  // Emulate the backend revision guard from here on.
  let disk = structuredClone(result.current.cfg!);
  vi.mocked(api.saveConfig).mockImplementation(async (cfg) => {
    const same = JSON.stringify(disk.settings_profiles) === JSON.stringify(cfg.settings_profiles);
    if (!same && cfg.settings_profiles?.revision !== (disk.settings_profiles?.revision ?? 0) + 1) {
      throw new IpcError("busy", "settings profiles changed since this configuration was opened; reload before saving");
    }
    disk = structuredClone(cfg);
    return structuredClone(cfg);
  });
  // An external writer moves disk ahead without telling this window.
  disk = { ...structuredClone(disk), settings_profiles: { ...disk.settings_profiles!, revision: disk.settings_profiles!.revision + 1 } };
  const diskRev = disk.settings_profiles!.revision;
  vi.mocked(api.getConfig).mockResolvedValue(structuredClone(disk));
  const wrapped = renderHook(() => useExecutionStore(result.current));
  const savesBefore = vi.mocked(api.saveConfig).mock.calls.length;
  let saved!: api.AppConfig;
  await act(async () => { saved = await wrapped.result.current.store.updateConfig({ models_dir: "D:\\new-models" }); });
  // First attempt hits the stale revision, reload+re-expansion retries once.
  expect(vi.mocked(api.saveConfig).mock.calls.length).toBe(savesBefore + 2);
  expect(saved.models_dir).toBe("D:\\new-models");
  expect(result.current.cfg?.models_dir).toBe("D:\\new-models");
  expect(result.current.actionError).toBeNull();
  const finalRev = result.current.cfg?.settings_profiles?.revision ?? 0;
  expect(finalRev).toBeGreaterThanOrEqual(diskRev);
  expect(finalRev).toBeLessThanOrEqual(diskRev + 1);
});

it("evaluates an execution-store patch for its preview, native save and conflict retry", async () => {
  const { result } = renderHook(() => useAppStore({ pollIntervalMs: 60_000 }));
  await waitFor(() => expect(result.current.bootState).toBe("ready"));
  const previous = result.current.getConfig()!;
  const disk = structuredClone({ ...previous, port: 9999 });
  vi.mocked(api.getConfig).mockResolvedValueOnce(disk);
  vi.mocked(api.saveConfig).mockRejectedValueOnce(new IpcError("busy", "settings profiles changed since this configuration was opened; reload before saving"));
  const wrapped = renderHook(() => useExecutionStore(result.current));
  const evaluated: api.AppConfig[] = [];
  let saved!: api.AppConfig;
  await act(async () => { saved = await wrapped.result.current.store.updateConfig(fresh => { evaluated.push(fresh); return { temperature: 0.3 }; }); });
  expect(evaluated).toHaveLength(3);
  expect(evaluated[0]).toBe(previous);
  expect(evaluated[1]).toBe(previous);
  expect(evaluated[2]).not.toBe(previous);
  expect(defined(evaluated[2]).port).toBe(9999);
  expect(saved).toMatchObject({ port: 9999, temperature: 0.3 });
  expect(saved.settings_profiles?.revision).toBe((disk.settings_profiles?.revision ?? 0) + 1);
  expect(defined(saved.settings_profiles?.applied[profileTargetKey(saved.active_model)]).settings.temperature).toBe(0.3);
  expect(result.current.actionError).toBeNull();
});

it("expands a waiting execution-store save against the snapshot a preceding save published", async () => {
  const { result } = renderHook(() => useAppStore({ pollIntervalMs: 60_000 }));
  await waitFor(() => expect(result.current.bootState).toBe("ready"));
  const savesBefore = vi.mocked(api.saveConfig).mock.calls.length;
  const persisting = deferred<api.AppConfig>();
  vi.mocked(api.saveConfig).mockReturnValueOnce(persisting.promise);
  const wrapped = renderHook(() => useExecutionStore(result.current));
  const evaluated: api.AppConfig[] = [];
  let direct!: Promise<api.AppConfig>;
  let queued!: Promise<api.AppConfig>;
  await act(async () => { direct = result.current.updateConfig({ temperature: 0.5 }); });
  await waitFor(() => expect(api.saveConfig).toHaveBeenCalledTimes(savesBefore + 1));
  await act(async () => { queued = wrapped.result.current.store.updateConfig(fresh => { evaluated.push(fresh); return { ctx_size: 8192 }; }); });
  await waitFor(() => expect(evaluated).toHaveLength(1));
  // The native save responds with a normalized snapshot the preview never saw.
  const request = defined(vi.mocked(api.saveConfig).mock.calls[savesBefore])[0];
  await act(async () => { persisting.resolve({ ...structuredClone(request), top_k: 7 }); await direct; await queued; });
  expect(evaluated).toHaveLength(2);
  expect(evaluated[0]).toMatchObject({ temperature: 0.5, top_k: testConfig.top_k });
  expect(evaluated[1]).not.toBe(evaluated[0]);
  expect(evaluated[1]).toMatchObject({ temperature: 0.5, top_k: 7 });
  const saved = result.current.cfg!;
  expect(saved).toMatchObject({ temperature: 0.5, top_k: 7, ctx_size: 8192 });
  expect(defined(saved.settings_profiles?.applied[profileTargetKey(saved.active_model)]).settings).toMatchObject({ temperature: 0.5, top_k: 7, ctx_size: 8192 });
});

it("keeps repeated starts pending on the owned readiness promise and rejects a different launch", async () => {
  const ready = deferred<string>();
  vi.mocked(api.startServer).mockReturnValueOnce(ready.promise);
  const { result } = renderHook(() => useAppStore({ pollIntervalMs: 60_000 }));
  await waitFor(() => expect(result.current.bootState).toBe("ready"));
  let first!: Promise<string>;
  let repeated!: Promise<string>;
  let settled = false;
  act(() => {
    first = result.current.start();
    repeated = result.current.start();
    void repeated.then(() => { settled = true; });
  });
  await act(async () => {
    await expect(result.current.start({ ...result.current.cfg!, active_model: "different.gguf" })).rejects.toThrow("different model launch");
  });
  expect(settled).toBe(false);
  expect(api.startServer).toHaveBeenCalledOnce();
  vi.mocked(api.serverStatus).mockResolvedValue({ state: "running", url: "http://localhost:8080/v1" });
  await act(async () => { ready.resolve("http://localhost:8080/v1"); await first; await repeated; });
  expect(settled).toBe(true);
});

it("does not report a polled starting process as a successful launch without a readiness owner", async () => {
  vi.mocked(api.serverStatus).mockResolvedValue({ state: "starting" });
  const { result } = renderHook(() => useAppStore({ pollIntervalMs: 60_000 }));
  await waitFor(() => expect(result.current.bootState).toBe("ready"));
  await waitFor(() => expect(result.current.status.state).toBe("starting"));
  await act(async () => { await expect(result.current.start()).rejects.toThrow("already in progress"); });
  expect(api.startServer).not.toHaveBeenCalled();
});

it("starts a launch whose own preflight the backend already reports as starting, but no other one", async () => {
  vi.mocked(api.serverStatus).mockResolvedValue({ state: "starting", model: "prepared.gguf", pending_operation_id: "prepared-launch" });
  const ready = deferred<string>();
  vi.mocked(api.startServer).mockReturnValueOnce(ready.promise);
  const { result } = renderHook(() => useAppStore({ pollIntervalMs: 60_000 }));
  await waitFor(() => expect(result.current.bootState).toBe("ready"));
  await waitFor(() => expect(result.current.status.pending_operation_id).toBe("prepared-launch"));
  await act(async () => {
    await expect(result.current.start(result.current.cfg!, false, { persist: false, operationId: "other-launch" })).rejects.toThrow("already in progress");
    await expect(result.current.start(result.current.cfg!)).rejects.toThrow("already in progress");
  });
  expect(api.startServer).not.toHaveBeenCalled();
  let launch!: Promise<string>;
  act(() => { launch = result.current.start(result.current.cfg!, false, { persist: false, operationId: "prepared-launch" }); });
  expect(api.startServer).toHaveBeenCalledExactlyOnceWith(result.current.cfg, { persist: false, operationId: "prepared-launch" });
  vi.mocked(api.serverStatus).mockResolvedValue({ state: "running", url: "http://localhost:8080/v1" });
  await act(async () => { ready.resolve("http://localhost:8080/v1"); await launch; });
  expect(result.current.status.state).toBe("running");
});

it("re-reads model status as soon as the backend accepts or releases a load", async () => {
  let announce: (() => void) | undefined;
  const unlisten = vi.fn();
  vi.mocked(api.onSessionLaunchChanged).mockImplementation(async callback => { announce = callback; return unlisten; });
  const sessionsChanged = vi.fn();
  window.addEventListener(SESSION_STATUS_CHANGED_EVENT, sessionsChanged);
  try {
    const { result, unmount } = renderHook(() => useAppStore({ pollIntervalMs: 60_000 }));
    await waitFor(() => expect(result.current.bootState).toBe("ready"));
    await waitFor(() => expect(announce).toBeDefined());
    await waitFor(() => expect(api.serverStatus).toHaveBeenCalled());
    const reads = vi.mocked(api.serverStatus).mock.calls.length;
    vi.mocked(api.serverStatus).mockResolvedValue({ state: "starting", model: "queued.gguf" });
    await act(async () => { announce!(); });
    await waitFor(() => expect(result.current.status).toEqual({ state: "starting", model: "queued.gguf" }));
    expect(vi.mocked(api.serverStatus).mock.calls.length).toBe(reads + 1);
    expect(sessionsChanged).toHaveBeenCalledOnce();
    unmount();
    expect(unlisten).toHaveBeenCalledOnce();
  } finally {
    window.removeEventListener(SESSION_STATUS_CHANGED_EVENT, sessionsChanged);
  }
});

it("cancels an immediately handed-off start without a late target-wide stop or false success", async () => {
  const ready = deferred<string>();
  vi.mocked(api.startServer).mockReturnValueOnce(ready.promise);
  const { result } = renderHook(() => useAppStore({ pollIntervalMs: 60_000 }));
  await waitFor(() => expect(result.current.bootState).toBe("ready"));
  let start!: Promise<unknown>;
  await act(async () => {
    start = result.current.start().catch((cause: unknown) => cause);
    await result.current.stop();
  });
  expect(api.cancelLaunch).toHaveBeenCalledExactlyOnceWith(defined(defined(vi.mocked(api.startServer).mock.calls[0])[1]).operationId, 'default');
  let outcome: unknown;
  await act(async () => { ready.resolve("http://localhost:8080/v1"); outcome = await start; });
  expect(String(outcome)).toContain("server start cancelled");
  expect(api.stopServer).not.toHaveBeenCalled();
  expect(result.current.status.state).toBe("stopped");
  expect(result.current.actionError).toBeNull();
});
it("does not let an old scoped cancellation or late readiness release a newer local launch", async () => {
  const first = deferred<string>();
  const second = deferred<string>();
  vi.mocked(api.startServer).mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
  const { result } = renderHook(() => useAppStore({ pollIntervalMs: 60_000 }));
  await waitFor(() => expect(result.current.bootState).toBe("ready"));
  let firstRun!: Promise<unknown>;
  act(() => { firstRun = result.current.start(result.current.cfg!, false, { persist: false, operationId: "original-launch" }).catch((cause: unknown) => cause); });
  await act(async () => { await result.current.stop("original-launch"); });
  let secondRun!: Promise<string>;
  act(() => { secondRun = result.current.start({ ...result.current.cfg!, active_model: "replacement.gguf" }, false, { persist: false, operationId: "replacement-launch" }); });
  await act(async () => { await result.current.stop("original-launch"); });
  expect(result.current.status.state).toBe("starting");
  expect(result.current.busy).toBe(true);
  let outcome: unknown;
  await act(async () => { first.resolve("http://localhost:8080/original"); outcome = await firstRun; });
  expect(String(outcome)).toContain("server start cancelled");
  expect(result.current.status.state).toBe("starting");
  expect(result.current.busy).toBe(true);
  expect(api.stopServer).not.toHaveBeenCalled();
  expect(api.cancelLaunch).toHaveBeenNthCalledWith(1, "original-launch", "default");
  expect(api.cancelLaunch).toHaveBeenNthCalledWith(2, "original-launch", "default");
  expect(api.startServer).toHaveBeenNthCalledWith(2, expect.objectContaining({ active_model: "replacement.gguf" }), { persist: false, operationId: "replacement-launch" });
  vi.mocked(api.serverStatus).mockResolvedValue({ state: "running", url: "http://localhost:8080/replacement" });
  await act(async () => { second.resolve("http://localhost:8080/replacement"); await secondRun; });
  expect(result.current.busy).toBe(false);
  expect(result.current.actionError).toBeNull();
});

it("preserves an ordinary running no-op but refuses to claim that process for a new scoped launch", async () => {
  vi.mocked(api.serverStatus).mockResolvedValue({ state: "running", url: "http://localhost:8080/v1" });
  const { result } = renderHook(() => useAppStore({ pollIntervalMs: 60_000 }));
  await waitFor(() => expect(result.current.bootState).toBe("ready"));
  await waitFor(() => expect(result.current.status.state).toBe("running"));
  await expect(result.current.start()).resolves.toBe("http://localhost:8080/v1");
  await expect(result.current.start(result.current.cfg!, false, { operationId: "new-launch" })).rejects.toThrow("already running");
  expect(api.startServer).not.toHaveBeenCalled();
  await act(async () => { await result.current.stop(); });
  expect(api.stopServer).toHaveBeenCalledOnce();
  expect(api.cancelLaunch).not.toHaveBeenCalled();
});


it("ignores a cancelled start settling after a new start begins", async () => {
  const first = deferred<string>();
  const second = deferred<string>();
  vi.mocked(api.startServer).mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
  const { result } = renderHook(() => useAppStore({ pollIntervalMs: 60_000 }));
  await waitFor(() => expect(result.current.bootState).toBe("ready"));
  let firstRun!: Promise<unknown>;
  act(() => { firstRun = result.current.start().catch(() => undefined); });
  await act(async () => { await result.current.stop(); });
  let secondRun!: Promise<string>;
  act(() => { secondRun = result.current.start(); });
  await act(async () => { first.reject(new IpcError("cancelled", "server start cancelled")); await firstRun; });
  expect(result.current.status.state).toBe("starting");
  expect(result.current.busy).toBe(true);
  vi.mocked(api.serverStatus).mockResolvedValue({ state: "running", url: "http://localhost:8080/v1" });
  await act(async () => { second.resolve("http://localhost:8080/v1"); await secondRun; });
  expect(result.current.status.state).toBe("running");
  expect(result.current.busy).toBe(false);
});

it("names the model and launching runtime while starting and reads the outcome while the window is hidden", async () => {
  const ready = deferred<string>();
  vi.mocked(api.startServer).mockReturnValueOnce(ready.promise);
  const { result } = renderHook(() => useAppStore({ pollIntervalMs: 60_000 }));
  await waitFor(() => expect(result.current.bootState).toBe("ready"));
  let launch!: Promise<string>;
  act(() => {
    launch = result.current.start({
      ...result.current.cfg!,
      active_provider: "custom.auto-0123456789abcdef",
      active_runtime: "connection-0123456789abcdef",
      active_model: "next.gguf",
    }, false, { persist: false });
  });
  expect(result.current.status).toMatchObject({
    state: "starting",
    model: "next.gguf",
    execution: {
      active_provider: "custom.auto-0123456789abcdef",
      active_runtime: "connection-0123456789abcdef",
      active_model: "next.gguf",
    },
  });
  // Closed to the tray: polls pause, but the tray still shows this status.
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
  try {
    vi.mocked(api.serverStatus).mockResolvedValue({ state: "running", url: "http://localhost:8080/v1", model: "next.gguf" });
    await act(async () => { ready.resolve("http://localhost:8080/v1"); await launch; });
    expect(result.current.status).toEqual({ state: "running", url: "http://localhost:8080/v1", model: "next.gguf" });
    expect(result.current.busy).toBe(false);
  } finally {
    visibility.mockRestore();
  }
});

// The backend owns the start deadline; a large model can load for minutes.
const PAST_FORMER_UI_START_TIMEOUT_MS = 180_000;

it("lets a slow model start run past 120 seconds and succeed", async () => {
  const start = deferred<string>();
  vi.mocked(api.startServer).mockReturnValueOnce(start.promise);
  const { result } = renderHook(() => useAppStore({ pollIntervalMs: 60_000 }));
  await waitFor(() => expect(result.current.bootState).toBe("ready"));
  vi.useFakeTimers();
  let run!: Promise<string>;
  act(() => { run = result.current.start(); });
  await act(async () => { await vi.advanceTimersByTimeAsync(PAST_FORMER_UI_START_TIMEOUT_MS); });
  expect(result.current.status.state).toBe("starting");
  expect(result.current.busy).toBe(true);
  expect(result.current.actionError).toBeNull();
  vi.mocked(api.serverStatus).mockResolvedValue({ state: "running", url: "http://localhost:8080/v1" });
  await act(async () => { start.resolve("http://localhost:8080/v1"); await expect(run).resolves.toBe("http://localhost:8080/v1"); });
  expect(result.current.status.state).toBe("running");
  expect(result.current.busy).toBe(false);
  expect(result.current.actionError).toBeNull();
});

it("reports a start failure that merely mentions cancellation and stays quiet for a requested stop", async () => {
  const { result } = renderHook(() => useAppStore({ pollIntervalMs: 60_000 }));
  await waitFor(() => expect(result.current.bootState).toBe("ready"));
  const detail = "model file does not exist or is unreadable: /synthetic/cancelled-runs/a.gguf (No such file or directory (os error 2))";
  const failure = new IpcError("not_found", detail);
  vi.mocked(api.startServer).mockRejectedValueOnce(failure);
  await act(async () => { await expect(result.current.start()).rejects.toBe(failure); });
  expect(result.current.actionError).toContain(detail);
  const cancelled = new IpcError("cancelled", "launch superseded");
  vi.mocked(api.startServer).mockRejectedValueOnce(cancelled);
  await act(async () => { await expect(result.current.start()).rejects.toBe(cancelled); });
  expect(result.current.actionError).toBeNull();
  expect(result.current.status.state).toBe("stopped");
});

it("shows retry guidance for native Busy failures independently of their wording", async () => {
  const { result } = renderHook(() => useAppStore({ pollIntervalMs: 60_000 }));
  await waitFor(() => expect(result.current.bootState).toBe("ready"));
  const cause = new IpcError("busy", "A model operation is already running.");
  vi.mocked(api.startServer).mockRejectedValueOnce(cause);
  await act(async () => { await expect(result.current.start()).rejects.toBe(cause); });
  expect(result.current.actionError).toBe("Model load failed: Another model or runtime operation is in progress. Wait for it to finish, then try again. (A model operation is already running.)");
});

it("keeps a late failure from a stopped slow start from reporting an error", async () => {
  const first = deferred<string>();
  vi.mocked(api.startServer).mockReturnValueOnce(first.promise);
  const { result } = renderHook(() => useAppStore({ pollIntervalMs: 60_000 }));
  await waitFor(() => expect(result.current.bootState).toBe("ready"));
  vi.useFakeTimers();
  let firstRun!: Promise<unknown>;
  act(() => { firstRun = result.current.start().catch(() => undefined); });
  await act(async () => { await vi.advanceTimersByTimeAsync(PAST_FORMER_UI_START_TIMEOUT_MS); });
  await act(async () => { await result.current.stop(); });
  await act(async () => { first.reject(new Error("Server start timed out after 600 seconds.")); await firstRun; });
  expect(api.cancelLaunch).toHaveBeenCalledOnce();
  expect(result.current.status.state).toBe("stopped");
  expect(result.current.busy).toBe(false);
  expect(result.current.actionError).toBeNull();
});

it("keeps a late failure from a stopped slow start from overwriting a newer launch", async () => {
  const first = deferred<string>();
  const second = deferred<string>();
  vi.mocked(api.startServer).mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
  const { result } = renderHook(() => useAppStore({ pollIntervalMs: 60_000 }));
  await waitFor(() => expect(result.current.bootState).toBe("ready"));
  vi.useFakeTimers();
  let firstRun!: Promise<unknown>;
  act(() => { firstRun = result.current.start().catch(() => undefined); });
  await act(async () => { await vi.advanceTimersByTimeAsync(PAST_FORMER_UI_START_TIMEOUT_MS); });
  await act(async () => { await result.current.stop(); });
  expect(api.cancelLaunch).toHaveBeenCalledOnce();
  let secondRun!: Promise<string>;
  act(() => { secondRun = result.current.start(); });
  await act(async () => { first.reject(new Error("Server start timed out after 600 seconds.")); await firstRun; });
  expect(result.current.status.state).toBe("starting");
  expect(result.current.busy).toBe(true);
  expect(result.current.actionError).toBeNull();
  vi.mocked(api.serverStatus).mockResolvedValue({ state: "running", url: "http://localhost:8080/v1" });
  await act(async () => { second.resolve("http://localhost:8080/v1"); await secondRun; });
  expect(result.current.status.state).toBe("running");
  expect(result.current.busy).toBe(false);
});

it.each(['accepted', 'rolled back'] as const)('keeps config references and the local publication count coherent when a deferred save is %s', async outcome => {
  const { result } = renderHook(() => useAppStore({ pollIntervalMs: 60_000 }));
  await waitFor(() => expect(result.current.bootState).toBe('ready'));
  const previous = result.current.cfg!;
  const previousValues = structuredClone(previous);
  const revision = result.current.getConfigRevision();
  expect(revision).toBe(1);
  expect(result.current.getConfig()).toBe(previous);
  const persistence = deferred<api.AppConfig>();
  vi.mocked(api.saveConfig).mockReturnValueOnce(persistence.promise);
  let operation!: Promise<api.AppConfig>;
  await act(async () => {
    operation = result.current.updateConfig({ port: 8081 });
    await Promise.resolve();
  });
  await waitFor(() => expect(result.current.cfg?.port).toBe(8081));
  const optimistic = result.current.cfg!;
  expect(optimistic).not.toBe(previous);
  expect(result.current.getConfig()).toBe(optimistic);
  expect(result.current.getConfigRevision()).toBe(revision + 1);
  if (outcome === 'accepted') {
    const accepted = { ...optimistic, port: 8082 };
    let saved!: api.AppConfig;
    await act(async () => { persistence.resolve(accepted); saved = await operation; });
    expect(saved).toBe(accepted);
    expect(result.current.cfg).toBe(accepted);
    expect(result.current.actionError).toBeNull();
  } else {
    const failure = new Error('Synthetic disk full');
    const rejected = expect(operation).rejects.toBe(failure);
    await act(async () => { persistence.reject(failure); await rejected; });
    expect(result.current.cfg).toBe(previous);
    expect(result.current.actionError).toBe('Configuration was not saved: Synthetic disk full');
  }
  expect(result.current.getConfig()).toBe(result.current.cfg);
  expect(result.current.getConfigRevision()).toBe(revision + 2);
  expect(previous).toEqual(previousValues);
});

it('publishes a coherent reloaded snapshot and reevaluates the patch before a deferred conflict retry', async () => {
  const { result } = renderHook(() => useAppStore({ pollIntervalMs: 60_000 }));
  await waitFor(() => expect(result.current.bootState).toBe('ready'));
  const previous = result.current.cfg!;
  const revision = result.current.getConfigRevision();
  const disk = structuredClone({ ...previous, port: 9999 });
  const retry = deferred<api.AppConfig>();
  const conflict = new IpcError('busy', 'settings profiles changed since this configuration was opened; reload before saving');
  vi.mocked(api.getConfig).mockResolvedValueOnce(disk);
  vi.mocked(api.saveConfig).mockRejectedValueOnce(conflict).mockReturnValueOnce(retry.promise);
  const evaluations: Array<{ value: api.AppConfig; live: api.AppConfig | null; revision: number }> = [];
  let operation!: Promise<api.AppConfig>;
  await act(async () => {
    operation = result.current.updateConfig(fresh => {
      evaluations.push({ value: fresh, live: result.current.getConfig(), revision: result.current.getConfigRevision() });
      return { port: 8081 };
    });
    await Promise.resolve();
  });
  await waitFor(() => {
    expect(evaluations.map(entry => entry.value.port)).toEqual([previous.port, 9999]);
    expect(result.current.cfg?.port).toBe(8081);
    expect(result.current.getConfig()).toBe(result.current.cfg);
    expect(result.current.getConfigRevision()).toBe(revision + 4);
  });
  const pendingRetry = result.current.cfg!;
  const initialEvaluation = defined(evaluations[0]);
  const retryEvaluation = defined(evaluations[1]);
  expect(initialEvaluation.live).toBe(previous);
  expect(initialEvaluation.revision).toBe(revision);
  expect(retryEvaluation.live).toBe(retryEvaluation.value);
  expect(retryEvaluation.revision).toBe(revision + 3);
  expect(pendingRetry).not.toBe(previous);
  expect(pendingRetry.settings_profiles).toBe(disk.settings_profiles);
  let saved!: api.AppConfig;
  await act(async () => { retry.resolve(pendingRetry); saved = await operation; });
  expect(saved).toBe(pendingRetry);
  expect(result.current.cfg).toBe(pendingRetry);
  expect(result.current.getConfig()).toBe(pendingRetry);
  expect(result.current.getConfigRevision()).toBe(revision + 5);
  expect(result.current.actionError).toBeNull();
  expect(disk.port).toBe(9999);
});

it('uses the saved locale when a pending launch fails without translating the runtime detail', async () => {
  await loadLocale('ko');
  const pending = deferred<string>();
  vi.mocked(api.startServer).mockReturnValue(pending.promise);
  const { result } = renderHook(() => useAppStore({ pollIntervalMs: 60_000 }));
  await waitFor(() => expect(result.current.bootState).toBe('ready'));
  let launch!: Promise<string>;
  await act(async () => { launch = result.current.start(); });
  localStorage.setItem('aiolm-locale', 'ko');
  const failure = new IpcError('internal', 'CUDA out of memory', 'memory_exhausted');
  const rejected = expect(launch).rejects.toBe(failure);
  await act(async () => { pending.reject(failure); await rejected; });
  expect(result.current.actionError).toBe('모델 로드 실패: 이 설정에 필요한 메모리 또는 VRAM이 부족합니다. (CUDA out of memory)');
});

it('waits for pending session activity release before calling stopServer', async () => {
  vi.mocked(api.serverStatus).mockResolvedValueOnce({ state: "running", url: "http://localhost:8080/v1" });
  const { result } = renderHook(() => useAppStore({ pollIntervalMs: 60_000 }));
  await waitFor(() => expect(result.current.status.state).toBe("running"));

  const pendingRelease = deferred<void>();
  trackSessionActivityRelease("default", pendingRelease.promise);
  let stopping!: Promise<void>;
  await act(async () => {
    stopping = result.current.stop();
    await Promise.resolve();
  });
  expect(api.stopServer).not.toHaveBeenCalled();

  await act(async () => {
    pendingRelease.resolve();
    await stopping;
  });
  expect(api.stopServer).toHaveBeenCalledOnce();
  expect(result.current.status.state).toBe("stopped");
});

it('keeps the model running when unload is refused by the active-response guard', async () => {
  await loadLocale('ko');
  localStorage.setItem('aiolm-locale', 'ko');
  vi.mocked(api.serverStatus).mockResolvedValue({ state: "running", url: "http://localhost:8080/v1", model: "model.gguf" });
  const blocker = new IpcError("busy", "finish or stop the active response before unloading this model", "active_response");
  vi.mocked(api.stopServer).mockRejectedValueOnce(blocker);
  const { result } = renderHook(() => useAppStore({ pollIntervalMs: 60_000 }));
  await waitFor(() => expect(result.current.status.state).toBe("running"));

  await act(async () => {
    await expect(result.current.stop()).rejects.toBe(blocker);
  });
  expect(result.current.status.state).toBe("running");
  expect(result.current.status.error).toBeUndefined();
  expect(result.current.actionError).toBe("모델 언로드 실패: 진행 중인 응답을 완료하거나 중지한 후 다시 시도하세요. (finish or stop the active response before unloading this model)");
});

it('cancels an active frontend turn before calling stopServer on manual unload', async () => {
  vi.mocked(api.serverStatus).mockResolvedValueOnce({ state: "running", url: "http://localhost:8080/v1", model: "model.gguf" });
  vi.mocked(api.stopServer).mockResolvedValue(undefined);
  const { result } = renderHook(() => useAppStore({ pollIntervalMs: 60_000 }));
  await waitFor(() => expect(result.current.status.state).toBe("running"));

  const pendingRelease = deferred<void>();
  const cancelTurn = vi.fn(() => {
    trackSessionActivityRelease("default", pendingRelease.promise);
  });
  const unregister = registerSessionActivityCancel("default", cancelTurn);
  try {
    let stopping!: Promise<void>;
    await act(async () => {
      stopping = result.current.stop();
      await Promise.resolve();
    });
    expect(cancelTurn).toHaveBeenCalledOnce();
    expect(api.stopServer).not.toHaveBeenCalled();

    await act(async () => {
      pendingRelease.resolve();
      await stopping;
    });
    expect(api.stopServer).toHaveBeenCalledOnce();
    expect(result.current.status.state).toBe("stopped");
  } finally {
    unregister();
  }
});

it('waits for the initial status poll before auto-starting so a running model is not reloaded', async () => {
  const statusPending = deferred<api.ServerStatus>();
  vi.mocked(api.serverStatus).mockReturnValueOnce(statusPending.promise);
  vi.mocked(api.startServer).mockResolvedValue('http://127.0.0.1:8080/v1');

  const first = renderHook(() => useAppStore({ autoStart: true, pollIntervalMs: 60_000 }));
  await waitFor(() => expect(first.result.current.bootState).toBe('ready'));
  expect(api.startServer).not.toHaveBeenCalled();

  await act(async () => {
    statusPending.resolve({ state: 'running', url: 'http://127.0.0.1:8080/v1', model: 'live.gguf' });
    await statusPending.promise;
  });
  await waitFor(() => expect(first.result.current.status.state).toBe('running'));
  expect(api.startServer).not.toHaveBeenCalled();
  first.unmount();

  const stoppedStatusPending = deferred<api.ServerStatus>();
  vi.mocked(api.serverStatus).mockReturnValueOnce(stoppedStatusPending.promise);
  const second = renderHook(() => useAppStore({ autoStart: true, pollIntervalMs: 60_000 }));
  await waitFor(() => expect(second.result.current.bootState).toBe('ready'));
  expect(api.startServer).not.toHaveBeenCalled();

  await act(async () => {
    stoppedStatusPending.resolve({ state: 'stopped' });
    await stoppedStatusPending.promise;
  });
  await waitFor(() => expect(api.startServer).toHaveBeenCalledOnce());
  second.unmount();
});
