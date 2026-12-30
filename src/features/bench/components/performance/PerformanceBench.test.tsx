import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from 'node:crypto';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import BenchPanel from "../../Bench";
import { I18nProvider } from "@/shared/i18n/i18n";
import * as api from "@/shared/api/index";
import type { AppStore } from "@/shared/state/store";
import { getTaskSnapshot, removeTask } from "@/shared/state/taskRegistry";
import type { PerformanceBenchmarkRecord } from "@/shared/api/benchmarkHistory";
import { PERFORMANCE_HISTORY_KEY } from "../../lib/performance/performanceRecords";
import * as performanceRecords from "../../lib/performance/performanceRecords";
import { readBenchmarkTargetSelection, saveBenchmarkTargetSelection } from "../../lib/performance/benchmarkTargetStorage";
import { useModelSettings, type ModelSettingsContext } from "@/shared/state/modelSettingsContext";
import { testConfig } from '@/testing/appStore';
import { defined } from '@/testing/assertDefined';
import { servingBenchmark } from '@/testing/servingBenchmark';
import { benchmarkCopy } from '../../copy/benchmarkCopy';
import { materializeProfileApplication, MODEL_PROFILE_KEYS, profileSettingsSnapshot, profileTargetKey, type SettingsProfile } from '@/shared/config/profiles/settingsProfiles';

import { effectiveSchema, schemaOption } from '@/testing/effectiveSchema';
vi.mock("@/shared/state/modelSettingsContext", async (importOriginal) => ({ ...await importOriginal<typeof import("@/shared/state/modelSettingsContext")>(), useModelSettings: vi.fn(() => null) }));

vi.mock("@/shared/api/index", () => ({
  deviceProfile: vi.fn(), onPerformanceBenchmarkProgress: vi.fn(), runPerformanceBench: vi.fn(), benchCancel: vi.fn(),
  performanceBenchAdmission: vi.fn(),
  sessionList: vi.fn(async () => []), normalizeSessionList: vi.fn((value: unknown): unknown[] => Array.isArray(value) ? value : []), sessionStop: vi.fn(async () => undefined),
  sessionSummaryList: vi.fn(async () => []),
  isNativeRuntimeAvailable: () => false,
  providerRuntimes: vi.fn(async () => []), providerOptionSchema: vi.fn(async () => effectiveSchema([])),
  runtimeHelpTarget: vi.fn(), runtimeHelpDiscoverSelected: vi.fn(), runtimeHelpAccept: vi.fn(),
  runtimeHelpCancelSelected: vi.fn(async () => true),
}));

const cfg = { active_model: "C:/models/test.gguf", active_backend: "cpu", active_build: "b1", iters: 3, runtime_defaults: [] } as unknown as api.AppConfig;
let store: AppStore;
let emit: (event: api.PerformanceBenchmarkProgress) => void;
const unlisten = vi.fn();
const mocked = vi.mocked(api);

function row(overrides: Partial<api.PerformanceBenchmarkRow> = {}): api.PerformanceBenchmarkRow {
  const concurrency = overrides.concurrency ?? 1;
  return { ...defined(servingBenchmark().result.rows[0]), id: "single-4096-1",
    first_output_ms: 50, concurrency,
    input_sha256_by_request: Array.from({ length: concurrency }, (_, slot) => inputHash(4096, concurrency, 1, slot)),
    finish_reasons: Array.from({ length: concurrency }, () => 'stop' as const),
    first_output_ms_by_request: Array.from({ length: concurrency }, () => 50),
    last_output_ms_by_request: Array.from({ length: concurrency }, () => 180),
    completion_tokens_by_request: Array.from({ length: concurrency }, () => null), ...overrides };
}
const inputHash = (...point: number[]) => createHash('sha256').update(point.join('/')).digest('hex');
function result(runId: string, rows: api.PerformanceBenchmarkRow[] = [], status: api.PerformanceBenchmarkResult["status"] = "complete"): api.PerformanceBenchmarkResult {
  const request = mocked.runPerformanceBench.mock.calls.find(([, request]) => request.run_id === runId)?.[1]
    ?? { run_id: runId, method: { id: 'openai-chat-serving', version: 6 }, context_profile: 'code_python', prompt_bytes: [4096], max_output_tokens: 128, concurrencies: [1], repetitions: 1, warmup: false, request_usage: false } satisfies api.PerformanceBenchmarkRequest;
  const observations = status === 'complete' ? request.prompt_bytes.flatMap(bytes => request.concurrencies.flatMap(concurrency =>
    Array.from({ length: request.repetitions }, (_, i) => rows.find(row => row.input_bytes === bytes && row.concurrency === concurrency && row.repetition === i + 1)
      ?? row({ id: `${bytes}/${concurrency}/${i + 1}`, input_bytes: bytes, concurrency, repetition: i + 1, max_output_tokens: request.max_output_tokens, finish_reasons: Array.from({ length: concurrency }, () => 'not_reported') })))) : rows;
  const measurements = observations.map(row => ({ ...row, input_sha256_by_request: Array.from({ length: row.concurrency },
    (_, slot) => inputHash(row.input_bytes, row.concurrency, row.repetition, slot)) }));
  const fixture = servingBenchmark();
  return { ...fixture.result, run_id: runId, rows: measurements, status, args: ["-m", cfg.active_model], provenance: {
    ...fixture.result.provenance!, method: request.method, recorded_model_label: 'test.gguf',
    workload: { corpus: request.context_profile, corpus_version: 2, inputs: request.prompt_bytes.map(bytes => ({
      bytes, sha256: inputHash(bytes, defined(request.concurrencies[0]), 1, 0),
    })),
      max_output_tokens: request.max_output_tokens, concurrencies: request.concurrencies, repetitions: request.repetitions, warmup: false, request_usage: request.request_usage,
      cache_policy: 'cold_prompt', prompt_nonce: '0123456789abcdef0123456789abcdef' },
    execution: { topology: 'attached', memory_scope: 'unavailable', settings: [
      { target: 'request', scope: [], name: 'max_tokens', value: request.max_output_tokens, unit: 'tokens', role: null },
      { target: 'request', scope: [], name: 'stream', value: true, unit: null, role: null },
      ...(request.request_usage ? [{ target: 'request' as const, scope: [], name: 'stream_options.include_usage', value: true, unit: null, role: null }] : []),
      { target: 'request', scope: [], name: 'temperature', value: 0, unit: null, role: null },
    ] },
  } };
}
function historyRecord(id: string, label = 'test.gguf'): PerformanceBenchmarkRecord {
  const saved = servingBenchmark();
  saved.id = saved.request.run_id = saved.result.run_id = id;
  saved.model = `models/${label}`;
  saved.result.provenance!.recorded_model_label = label;
  return saved;
}

function storedHistory(): PerformanceBenchmarkRecord[] {
  const entries: unknown = JSON.parse(localStorage.getItem(PERFORMANCE_HISTORY_KEY) ?? "[]");
  if (!Array.isArray(entries) || !entries.every(performanceRecords.isPerformanceRecord)) throw new Error('Invalid saved benchmark history');
  return entries;
}
function seedBenchmarkTarget(config: api.AppConfig) {
  const provider = config.active_provider ?? 'llama.cpp';
  const runtime = {
    ...(config.active_provider !== undefined ? { active_provider: config.active_provider } : {}),
    ...(config.active_runtime !== undefined ? { active_runtime: config.active_runtime } : {}),
    ...(config.active_backend !== undefined ? { active_backend: config.active_backend } : {}),
    ...(config.active_build !== undefined ? { active_build: config.active_build } : {}),
  };
  const applied = config.settings_profiles?.applied[profileTargetKey(config.active_model, 'default', provider)];
  const application = applied ?? {
    provider,
    model: config.active_model,
    settings: profileSettingsSnapshot(config),
    system_prompt: '',
  };
  saveBenchmarkTargetSelection({ runtime, application, temporary: false });
}
function renderPanel(selectedStore = store, options: { seedTarget?: boolean } = {}) {
  if (options.seedTarget !== false && selectedStore.cfg) seedBenchmarkTarget(selectedStore.cfg);
  return render(<I18nProvider initialLocale="en"><BenchPanel store={selectedStore} /></I18nProvider>);
}

function assignedConfig(overrides: Partial<api.AppConfig> = {}, id = 'profile-benchmark') {
  const value = { ...structuredClone(testConfig), runtime_defaults: [], ...overrides };
  const profile: SettingsProfile = { id, name: id, scope: 'global', legacy: true, coverage: [...MODEL_PROFILE_KEYS], revision: 1,
    settings: profileSettingsSnapshot(value), system_prompt: 'Saved profile prompt' };
  const application = materializeProfileApplication(value, profile.system_prompt!, profile);
  value.settings_profiles = { version: 1, revision: 1, entries: [profile], default_profile_id: id, legacy_imported: true,
    applied: { [profileTargetKey(value.active_model)]: application } };
  return { config: value, application, profile };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(useModelSettings).mockReturnValue(null);
  mocked.sessionList.mockResolvedValue([]);
  mocked.sessionSummaryList.mockImplementation(async () => mocked.normalizeSessionList(await mocked.sessionList()));
  localStorage.clear();
  for (const task of getTaskSnapshot()) removeTask(task.id);
  store = { cfg, status: { state: "stopped" }, busy: false, updateConfig: vi.fn(), refreshStatus: vi.fn().mockResolvedValue(undefined), stop: vi.fn().mockResolvedValue(undefined) } as unknown as AppStore;
  mocked.deviceProfile.mockResolvedValue(null as unknown as api.DeviceReport);
  mocked.onPerformanceBenchmarkProgress.mockImplementation(async (callback) => { emit = callback; return unlisten; });
  mocked.benchCancel.mockResolvedValue(undefined);
  mocked.performanceBenchAdmission.mockResolvedValue({ status: 'supported', reason: 'ready' });
  mocked.providerOptionSchema.mockResolvedValue(effectiveSchema([]));
  mocked.runtimeHelpTarget.mockReset();
  mocked.runtimeHelpDiscoverSelected.mockReset();
  mocked.runtimeHelpAccept.mockReset();
  mocked.runPerformanceBench.mockImplementation(async (_cfg, request) => result(request.run_id, [row()]));
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe("Performance benchmark workflow", () => {
  it.each(['en', 'ko', 'ja', 'zh'] as const)('preserves serving observations and unavailable token metrics in %s', async locale => {
    const copy = benchmarkCopy(locale);
    seedBenchmarkTarget(store.cfg!);
    render(<I18nProvider initialLocale={locale}><BenchPanel store={store} /></I18nProvider>);
    expect(screen.getByText(copy.outputCap)).toBeVisible();
    await waitFor(() => expect(screen.getByRole('button', { name: copy.run })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: copy.run }));
    const table = await screen.findByRole('table', { name: copy.servingResults });
    const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    expect(within(table).getByRole('columnheader', { name: new RegExp(`^${escapeRegExp(copy.tableInput)}${escapeRegExp(copy.bytes)}$`) })).toBeVisible();
    expect(within(table).getByRole('columnheader', { name: new RegExp(`^${escapeRegExp(copy.tableReportedRate)}`) })).toBeVisible();
    expect(within(table).getAllByText(copy.unavailable).length).toBeGreaterThan(0);
  });



  it('lets a narrow serving result table reveal observed metrics with the keyboard', async () => {
    renderPanel();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Run benchmark' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Run benchmark' }));
    const table = (await screen.findByRole('table', { name: 'API serving results' })).parentElement!;
    Object.defineProperties(table, { clientWidth: { configurable: true, value: 320 }, scrollWidth: { configurable: true, value: 960 } });
    fireEvent(window, new Event('resize'));
    table.focus();
    fireEvent.keyDown(table, { key: 'ArrowRight' });
    expect(table.scrollLeft).toBeGreaterThan(0);
    expect(within(table).getByRole('columnheader', { name: /per req/ })).toBeVisible();
    expect(within(table).getByRole('columnheader', { name: /Peak memory/ })).toBeVisible();
    fireEvent.keyDown(table, { key: 'End' });
    expect(table.scrollLeft).toBe(640);
    fireEvent.keyDown(table, { key: 'Home' });
    expect(table.scrollLeft).toBe(0);
  });

  const settings: ModelSettingsContext = { open: vi.fn(), suspended: false, resume: vi.fn(), getRequestConfig: (_id, value) => value, getRequestProfile: () => null };

  it('can retry unknown support without starting or modifying the target', async () => {
    mocked.performanceBenchAdmission.mockRejectedValueOnce(new Error('Metadata temporarily unavailable'));
    renderPanel();
    expect(await screen.findByText(/Benchmark support is not verified/)).toBeVisible();
    expect(screen.getByRole('button', { name: 'Run benchmark' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Run benchmark' })).toBeEnabled());
    expect(mocked.runPerformanceBench).not.toHaveBeenCalled();
    expect(store.updateConfig).not.toHaveBeenCalled();
  });

  it('unblocks the unchanged benchmark target after reviewing its refreshed runtime options', async () => {
    const selected = assignedConfig({
      active_provider: 'custom.benchmark', active_runtime: 'synthetic-build',
      provider_options: { 'custom.benchmark': { limit: 7 } },
    });
    store = { ...store, cfg: selected.config };
    const saved = structuredClone(selected.config);
    let accepted = false;
    const option = schemaOption({ key: 'limit', flag: '--limit', target: 'launch', group: 'runtime', kind: { type: 'integer' } });
    const current = effectiveSchema([], [option]);
    mocked.providerOptionSchema.mockImplementation(async () => accepted ? current : { ...current, help_state: 'stale' });
    mocked.performanceBenchAdmission.mockImplementation(async () => accepted
      ? { status: 'supported', reason: 'ready' }
      : { status: 'unknown', reason: 'configuration', detail: 'Saved runtime help needs review' });
    const fingerprint = 'a'.repeat(64);
    const request = { args: ['--help'], scope: [] };
    mocked.runtimeHelpTarget.mockResolvedValue({
      engine: 'custom.benchmark', runtime: 'synthetic-build', program: 'synthetic-engine', fixed: true, prefix: [], request,
    });
    mocked.runtimeHelpDiscoverSelected.mockResolvedValue([{
      identity: { fingerprint, executable_sha256: 'b'.repeat(64), artifacts_sha256: {}, parser_version: 1 },
      scope: [], stdout: { text: '', clean_text: '', encoding: 'utf-8', decoding_loss: false, truncated: false },
      stderr: { text: '', clean_text: '', encoding: 'utf-8', decoding_loss: false, truncated: false },
      success: true, cancelled: false, timed_out: false, elapsed_ms: 1,
    }, {
      engine: 'custom.benchmark', runtime: 'synthetic-build', fingerprint, help_complete: true, schema: current.schema,
      retained: [], diff: { added: [], removed: [], changed: ['limit'], retained_unknown: [] },
    }]);
    mocked.runtimeHelpAccept.mockImplementation(async () => {
      accepted = true;
      return { version: 1, fingerprint, request };
    });
    renderPanel();
    await screen.findByText(/Benchmark support is not verified/);
    const run = screen.getByRole('button', { name: 'Run benchmark' });
    expect(run).toBeDisabled();
    const environment = screen.getByRole('region', { name: 'Execution environment' });
    fireEvent.click(within(environment).getByText('Key settings', { selector: 'summary' }));
    const recheck = await within(environment).findByRole('button', { name: 'Recheck options' });
    await waitFor(() => expect(recheck).not.toHaveAttribute('aria-disabled', 'true'));
    fireEvent.click(recheck);
    const accept = await within(environment).findByRole('button', { name: 'Use these options' });
    expect(run).toBeDisabled();
    fireEvent.click(accept);
    await waitFor(() => expect(run).toBeEnabled());
    expect(await within(environment).findByText('--limit')).toBeVisible();
    expect(store.cfg).toEqual(saved);
    expect(mocked.runPerformanceBench).not.toHaveBeenCalled();
  });

  it.each([
    ['en', 'Run benchmark', /cannot accept the standard streaming chat workload/],
    ['ko', '벤치마크 실행', /표준 스트리밍 채팅 워크로드를 처리할 수 없습니다/],
    ['ja', 'ベンチマークを実行', /標準ストリーミングチャット処理に対応していません/],
    ['zh', '运行基准测试', /无法接受标准流式聊天工作负载/],
  ] as const)('blocks non-chat targets with an explanation in %s', async (locale, runLabel, reason) => {
    mocked.performanceBenchAdmission.mockResolvedValue({ status: 'unsupported', reason: 'request' });
    seedBenchmarkTarget(store.cfg!);
    render(<I18nProvider initialLocale={locale}><BenchPanel store={store} /></I18nProvider>);
    expect(await screen.findByText(reason)).toBeVisible();
    const run = screen.getByRole('button', { name: runLabel });
    expect(run).toBeDisabled();
    fireEvent.click(run);
    expect(mocked.runPerformanceBench).not.toHaveBeenCalled();
    expect(localStorage.getItem(PERFORMANCE_HISTORY_KEY)).toBeNull();
  });

  it('keeps the current target blocked while pending and ignores an older supported reply', async () => {
    vi.mocked(useModelSettings).mockReturnValue(settings);
    const replies: Array<(value: api.PerformanceBenchmarkAdmission) => void> = [];
    // This project targets ES2020, before Promise.withResolvers.
    mocked.performanceBenchAdmission.mockImplementation(() => new Promise(resolve => replies.push(resolve)));
    renderPanel();
    expect(screen.getByRole('button', { name: 'Run benchmark' })).toBeDisabled();
    await waitFor(() => expect(replies).toHaveLength(1));
    fireEvent.click(screen.getByRole('button', { name: 'Model settings' }));
    const edit = defined(vi.mocked(settings.open).mock.calls[0])[0];
    const next = assignedConfig({ active_model: 'models/new-target.gguf' });
    store.cfg = { ...store.cfg!, settings_profiles: next.config.settings_profiles };
    await act(async () => { await edit.onApply?.(next.config, next.application); });
    await waitFor(() => expect(replies).toHaveLength(2));
    await act(async () => { defined(replies[0])({ status: 'supported', reason: 'ready' }); });
    expect(screen.getByRole('button', { name: 'Run benchmark' })).toBeDisabled();
    await act(async () => { defined(replies[1])({ status: 'supported', reason: 'ready' }); });
    expect(screen.getByRole('button', { name: 'Run benchmark' })).toBeEnabled();
  });

  it('offers safe configuration when target support cannot be verified', async () => {
    vi.mocked(useModelSettings).mockReturnValue(settings);
    mocked.performanceBenchAdmission.mockRejectedValueOnce(new Error('Probe metadata unavailable'));
    renderPanel();
    expect(await screen.findByText(/Benchmark support is not verified/)).toBeVisible();
    expect(screen.getByRole('button', { name: 'Run benchmark' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Configure benchmark target' }));
    expect(defined(vi.mocked(settings.open).mock.calls[0])[0].target.kind).toBe('benchmark');
    expect(store.updateConfig).not.toHaveBeenCalled();
    expect(mocked.runPerformanceBench).not.toHaveBeenCalled();
  });

  it('does not add rejected unstarted attempts to saved measurement history', async () => {
    mocked.runPerformanceBench.mockRejectedValue(new Error('Standard chat admission rejected'));
    renderPanel();
    for (let attempt = 0; attempt < 2; attempt++) {
      await waitFor(() => expect(screen.getByRole('button', { name: 'Run benchmark' })).toBeEnabled());
      fireEvent.click(screen.getByRole('button', { name: 'Run benchmark' }));
      expect(await screen.findByRole('alert')).toHaveTextContent('Standard chat admission rejected');
      await waitFor(() => expect(screen.getByRole('button', { name: 'Run benchmark' })).toBeEnabled());
    }
    expect(mocked.runPerformanceBench).toHaveBeenCalledTimes(2);
    expect(localStorage.getItem(PERFORMANCE_HISTORY_KEY)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Export result' })).not.toBeInTheDocument();
  });

  it('confirms deletion, selects a remaining result and clears the last result from storage and the screen', async () => {
    const older = historyRecord('older', 'older.gguf');
    localStorage.setItem(PERFORMANCE_HISTORY_KEY, JSON.stringify([older]));
    const { unmount } = renderPanel();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Run benchmark' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Run benchmark' }));
    const remove = await screen.findByRole('button', { name: 'Delete result' });
    fireEvent.click(screen.getByText('Export and manage'));
    expect(remove).toBeVisible();
    await waitFor(() => expect(remove).toBeEnabled());
    expect(performanceRecords.readPerformanceHistory()).toHaveLength(2);
    fireEvent.click(remove);
    let dialog = screen.getByRole('dialog', { name: 'Delete this result?' });
    expect(dialog).toHaveTextContent('test.gguf');
    expect(dialog).not.toHaveTextContent('C:/models');
    expect(dialog).toHaveTextContent('Results shared on the website and their management access are kept.');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(performanceRecords.readPerformanceHistory()).toHaveLength(2);
    fireEvent.click(remove);
    dialog = screen.getByRole('dialog', { name: 'Delete this result?' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete result' }));
    await screen.findByText('Result deleted.');
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(performanceRecords.readPerformanceHistory()).toEqual([older]);
    expect(screen.getByRole('combobox', { name: 'Result history' })).toHaveTextContent('older.gguf');
    fireEvent.click(screen.getByRole('button', { name: 'Delete result' }));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Delete result' }));
    await screen.findByText('No results yet');
    expect(performanceRecords.readPerformanceHistory()).toEqual([]);
    expect(screen.queryByRole('button', { name: 'Copy Markdown' })).not.toBeInTheDocument();
    expect(screen.queryByText('Run configuration')).not.toBeInTheDocument();
    unmount();
    renderPanel();
    expect(screen.queryByRole('combobox', { name: 'Result history' })).not.toBeInTheDocument();
  });

  it("applies a benchmark model independently and freezes its configuration for a run", async () => {
    vi.mocked(useModelSettings).mockReturnValue(settings);
    const { rerender } = renderPanel();
    fireEvent.click(screen.getByRole("button", { name: "Model settings" }));
    const request = defined(vi.mocked(settings.open).mock.calls[0])[0];
    expect(request.target.kind).toBe("benchmark");
    const { config: target, application } = assignedConfig({ active_model: "models/benchmark.gguf", ctx_size: 8192, temperature: 0.2, server_args: ["--no-mmap"] });
    store.cfg = { ...store.cfg!, settings_profiles: target.settings_profiles };
    await act(async () => { await request.onApply?.(target, application); });
    expect(store.updateConfig).not.toHaveBeenCalled();
    expect(store.stop).not.toHaveBeenCalled();
    expect(store.cfg?.active_model).toBe(cfg.active_model);
    await waitFor(() => expect(screen.getByRole("button", { name: "Run benchmark" })).toBeEnabled());
    let finish!: (value: api.PerformanceBenchmarkResult) => void;
    mocked.runPerformanceBench.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    fireEvent.click(screen.getByRole("button", { name: "Run benchmark" }));
    await waitFor(() => expect(mocked.runPerformanceBench).toHaveBeenCalledOnce());
    const [runConfig, runRequest] = defined(mocked.runPerformanceBench.mock.calls[0]);
    expect(runConfig).toMatchObject({ active_model: target.active_model, ctx_size: 8192, server_args: ["--no-mmap"] });
    expect(runConfig.settings_profiles?.applied[profileTargetKey(target.active_model)]).toMatchObject({ profile_id: application.profile_id });
    target.server_args.push("--no-mlock");
    rerender(<I18nProvider initialLocale="en"><BenchPanel store={{ ...store, cfg: { ...store.cfg, active_model: "models/another.gguf" } }} /></I18nProvider>);
    expect(screen.getByTitle("models/benchmark.gguf")).toBeVisible();
    expect(screen.getByRole("button", { name: "Model settings" })).toBeDisabled();
    expect(screen.getByRole('region', { name: 'Execution environment' })).toHaveTextContent(application.profile_name!);
    expect(within(screen.getByRole('region', { name: 'Execution environment' })).getByText('GPU layers').nextSibling).toHaveTextContent(String(runConfig.ngl));
    expect(runConfig.server_args).toEqual(["--no-mmap"]);
    await act(async () => finish(result(runRequest.run_id, [row()])));
    const record = defined(storedHistory()[0]);
    expect(record.model).toBe("models/benchmark.gguf");
    expect(screen.getByTitle("models/benchmark.gguf")).toBeVisible();
    expect(store.updateConfig).not.toHaveBeenCalled();
  });

  it('offers one model settings entry point instead of a dropdown-style model button beside it', () => {
    vi.mocked(useModelSettings).mockReturnValue(settings);
    renderPanel();
    const entry = screen.getByRole('button', { name: 'Model settings' });
    expect(screen.queryByRole('button', { name: /^Choose model/ })).not.toBeInTheDocument();
    expect(screen.queryByText('▾')).not.toBeInTheDocument();
    // The model is plain identity text; only the explicit settings button is interactive.
    expect(screen.getByText('test.gguf').closest('button')).toBeNull();
    fireEvent.click(entry);
    expect(settings.open).toHaveBeenCalledTimes(1);
    expect(settings.open).toHaveBeenCalledWith(expect.objectContaining({ target: expect.objectContaining({ kind: 'benchmark' }) as unknown, section: 'model' }));
  });

  it('places CPU specifications with the selected profile instead of the page heading', async () => {
    const selected = assignedConfig({ ngl: 12, threads: 6 });
    store.cfg = selected.config;
    mocked.deviceProfile.mockResolvedValue({ profile: { cpu: { name: 'Example Processor', logical_cores: 12, physical_cores: 6 }, gpus: [] }, system_memory_bytes: 32 * 1024 ** 3, backends: [] } as unknown as api.DeviceReport);
    renderPanel();
    const summary = screen.getByRole('region', { name: 'Execution environment' });
    await waitFor(() => expect(summary).toHaveTextContent('Example Processor'));
    expect(summary).toHaveTextContent(selected.profile.name);
    expect(summary).toHaveTextContent('32.00 GiB RAM');
    expect(screen.getByRole('heading', { name: 'Benchmark' }).closest('header')).not.toHaveTextContent('Example Processor');
    expect(within(summary).getByText('GPU layers').nextSibling).toHaveTextContent('12');
    expect(within(summary).getByText('CPU threads').nextSibling).toHaveTextContent('6');
  });

  it('reopens and runs the selected profile at its latest saved revision without changing workload controls', async () => {
    vi.mocked(useModelSettings).mockReturnValue(settings);
    const original = assignedConfig({ ngl: 4, ctx_size: 8192, temperature: 0.2 });
    store.cfg = original.config;
    let current = original.config;
    store.getConfig = () => current;
    renderPanel();
    fireEvent.click(screen.getByRole('button', { name: "Model settings" }));
    const request = defined(vi.mocked(settings.open).mock.calls[0])[0];
    expect(request.application).toMatchObject({ profile_id: original.profile.id, profile_revision: 1 });
    await act(async () => { await request.onApply?.(original.config, original.application); });
    const revised = { ...original.profile, revision: 2, settings: { ...original.profile.settings, ngl: 12, ctx_size: 32768, temperature: 1.2 }, system_prompt: 'Updated saved prompt' };
    current = { ...original.config, settings_profiles: { ...original.config.settings_profiles!, revision: 2, entries: [revised] } };
    fireEvent.click(screen.getByRole('button', { name: "Model settings" }));
    const reopened = defined(vi.mocked(settings.open).mock.calls[1])[0];
    expect(reopened.application).toMatchObject({ profile_id: original.profile.id, profile_revision: 2, system_prompt: 'Updated saved prompt' });
    expect(reopened.config).toMatchObject({ ngl: 12, ctx_size: 32768, temperature: 1.2 });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Run benchmark' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Run benchmark' }));
    await waitFor(() => expect(mocked.runPerformanceBench).toHaveBeenCalledOnce());
    const runConfig = defined(mocked.runPerformanceBench.mock.calls[0])[0];
    expect(runConfig).toMatchObject({ ngl: 12, ctx_size: 32768, temperature: 1.2 });
    expect(runConfig.settings_profiles?.applied[profileTargetKey(runConfig.active_model)]).toMatchObject({ profile_id: revised.id, profile_revision: 2 });
    expect(runConfig.settings_profiles?.entries.filter(profile => (profile.provider ?? 'llama.cpp') === 'llama.cpp')[0]).toEqual({ ...revised, provider: 'llama.cpp' });
    expect(store.updateConfig).not.toHaveBeenCalled();
  });

  it('uses the designated default when the benchmark profile was deleted before a run', async () => {
    vi.mocked(useModelSettings).mockReturnValue(settings);
    const original = assignedConfig({ ngl: 4, ctx_size: 8192, temperature: 0.2 });
    store.cfg = original.config;
    let current = original.config;
    store.getConfig = () => current;
    renderPanel();
    const fallback = assignedConfig({ active_model: original.config.active_model, ngl: 16, ctx_size: 16384, temperature: 0.7 }, 'profile-fallback');
    current = fallback.config;
    await waitFor(() => expect(screen.getByRole('button', { name: 'Run benchmark' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Run benchmark' }));
    await waitFor(() => expect(mocked.runPerformanceBench).toHaveBeenCalledOnce());
    const runConfig = defined(mocked.runPerformanceBench.mock.calls[0])[0];
    expect(runConfig).toMatchObject({ active_model: original.config.active_model, ngl: 16, ctx_size: 16384, temperature: 0.7 });
    expect(runConfig.settings_profiles?.applied[profileTargetKey(runConfig.active_model)]).toMatchObject({ profile_id: 'profile-fallback' });
    expect(runConfig.settings_profiles?.entries.filter(profile => (profile.provider ?? 'llama.cpp') === 'llama.cpp').map(profile => profile.id)).toEqual(['profile-fallback']);
    expect(store.updateConfig).not.toHaveBeenCalled();
  });

  it('starts completely unselected without reading default execution settings until the user chooses a target', () => {
    const open = vi.fn<ModelSettingsContext['open']>();
    vi.mocked(useModelSettings).mockReturnValue({ ...settings, open });
    store.cfg = {
      ...structuredClone(testConfig),
      active_model: 'C:/models/default-chat.gguf',
      active_backend: 'vulkan',
      active_build: 'b99',
      ngl: 33,
      ctx_size: 16384,
      runtime_defaults: [],
    };
    renderPanel(store, { seedTarget: false });

    expect(screen.getByText('Open Model settings to choose a runtime, profile, and model.')).toBeVisible();
    expect(screen.queryByRole('region', { name: 'Execution environment' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Use default execution settings' })).not.toBeInTheDocument();
    expect(screen.queryByText(/Checking benchmark support/)).not.toBeInTheDocument();
    const runButton = screen.getByRole('button', { name: 'Run benchmark' });
    expect(runButton).toBeDisabled();
    expect(runButton).toHaveAttribute('title', 'Open Model settings to choose a runtime, profile, and model.');
    expect(mocked.performanceBenchAdmission).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Model settings' }));
    expect(open).toHaveBeenCalledOnce();
    const request = defined(open.mock.calls[0])[0];
    expect(request.target).toEqual({ kind: 'benchmark', id: 'performance-benchmark-active' });
    expect(request.section).toBe('runtime');
    expect(request.temporary).toBe(false);
    expect(request.config).toMatchObject({
      active_provider: 'llama.cpp',
      active_model: '',
      active_runtime: '',
      active_backend: '',
      active_build: '',
      ngl: 99,
      ctx_size: 4096,
    });
  });

  it('persists the benchmark target independently from store.cfg across remounts', async () => {
    const open = vi.fn<ModelSettingsContext['open']>();
    vi.mocked(useModelSettings).mockReturnValue({ ...settings, open });
    const initialStoreConfig = assignedConfig({
      active_model: 'models/chat-only.gguf',
      active_backend: 'cpu',
      active_build: 'b1',
      ngl: 5,
    });
    store.cfg = initialStoreConfig.config;
    const firstRender = renderPanel(store, { seedTarget: false });

    fireEvent.click(screen.getByRole('button', { name: 'Model settings' }));
    const benchAssigned = assignedConfig({
      active_model: 'models/bench-only.gguf',
      active_backend: 'vulkan',
      active_build: 'b200',
      ngl: 42,
      ctx_size: 8192,
    }, 'profile-bench-custom');
    await act(async () => {
      await defined(open.mock.calls[0])[0].onApply?.(benchAssigned.config, benchAssigned.application);
    });

    expect(store.updateConfig).not.toHaveBeenCalled();
    expect(readBenchmarkTargetSelection()?.application?.model).toBe('models/bench-only.gguf');
    firstRender.unmount();

    const changedStore: AppStore = {
      ...store,
      cfg: {
        ...benchAssigned.config,
        active_provider: 'vllm',
        active_runtime: 'other-runtime',
        active_backend: 'cpu',
        active_build: 'b999',
        active_model: 'models/other-chat.gguf',
        ngl: 2,
        server_args: ['--chat-only'],
      },
    };
    renderPanel(changedStore, { seedTarget: false });

    expect(screen.getByTitle('models/bench-only.gguf')).toBeVisible();
    const env = screen.getByRole('region', { name: 'Execution environment' });
    expect(env).toHaveTextContent('vulkan');
    expect(within(env).getByText('GPU layers').nextElementSibling).toHaveTextContent('42');
    expect(env).not.toHaveTextContent('other-runtime');
    expect(screen.queryByTitle('models/other-chat.gguf')).not.toBeInTheDocument();
  });

  it('switches saved profiles for the current engine from Execution environment without mutating store.cfg', async () => {
    const fast = assignedConfig({
      active_model: 'models/bench.gguf',
      active_backend: 'vulkan',
      active_build: 'b200',
      ngl: 32,
      ctx_size: 8192,
    }, 'profile-fast');
    const balanced: SettingsProfile = {
      ...fast.profile,
      id: 'profile-balanced',
      name: 'Balanced',
      settings: { ...fast.profile.settings, ngl: 16, ctx_size: 16384 },
    };
    const vllmOnly: SettingsProfile = {
      id: 'profile-vllm-only',
      provider: 'vllm',
      name: 'vLLM Only',
      scope: 'global',
      revision: 1,
      settings: { provider_options: { vllm: {} } },
    };
    fast.config.settings_profiles!.entries.push(balanced, vllmOnly);
    store.cfg = fast.config;
    renderPanel();

    const env = screen.getByRole('region', { name: 'Execution environment' });
    fireEvent.click(within(env).getByRole('combobox', { name: 'Profile' }));
    expect(await screen.findByRole('option', { name: 'profile-fast' })).toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'Balanced' })).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: 'vLLM Only' })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('option', { name: 'Balanced' }));

    expect(within(env).getByText('GPU layers').nextElementSibling).toHaveTextContent('16');
    expect(within(env).getByText('Context tokens').nextElementSibling).toHaveTextContent('16384');
    expect(store.updateConfig).not.toHaveBeenCalled();
    expect(readBenchmarkTargetSelection()?.application?.profile_id).toBe('profile-balanced');

    await waitFor(() => expect(screen.getByRole('button', { name: 'Run benchmark' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Run benchmark' }));
    await waitFor(() => expect(mocked.runPerformanceBench).toHaveBeenCalledOnce());
    expect(defined(mocked.runPerformanceBench.mock.calls[0])[0]).toMatchObject({
      active_model: 'models/bench.gguf',
      active_backend: 'vulkan',
      active_build: 'b200',
      ngl: 16,
      ctx_size: 16384,
    });
  });

  it("disables the run button without a redundant setup-gap banner when no runtime is selected", async () => {
    const settings: ModelSettingsContext = { open: vi.fn(), suspended: false, resume: vi.fn(), getRequestConfig: (_id, config) => config, getRequestProfile: () => null };
    vi.mocked(useModelSettings).mockReturnValue(settings);
    renderPanel({ ...store, cfg: { ...cfg, active_backend: "", active_build: "" } });
    const runButton = await screen.findByRole("button", { name: "Run benchmark" });
    expect(runButton).toBeDisabled();
    expect(runButton).toHaveAttribute("title", "No runtime is selected.");
    expect(screen.queryByText("No runtime is selected.")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Model settings" }));
    expect(settings.open).toHaveBeenCalledWith(expect.objectContaining({ section: "model" }));
  });

  it("blocks measuring while a named session is running", async () => {
    vi.mocked(useModelSettings).mockReturnValue(settings);
    mocked.sessionList.mockResolvedValue([{ id: "work", name: "Work", state: "running", model: "models/work.gguf" }]);
    renderPanel();
    await act(async () => {});
    expect(screen.getByRole("button", { name: "Run benchmark" })).toBeDisabled();
    expect(mocked.sessionStop).not.toHaveBeenCalled();
    expect(mocked.runPerformanceBench).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Model settings" }));
    expect(settings.open).toHaveBeenCalled();
    expect(mocked.sessionStop).not.toHaveBeenCalled();
  });


  it('measures the selected workload with a 128-token cap once per point while locking its controls', async () => {
    let finish!: (value: api.PerformanceBenchmarkResult) => void;
    mocked.runPerformanceBench.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    renderPanel();
    const corpus = screen.getByRole('combobox', { name: 'Prompt content' });
    fireEvent.click(corpus);
    fireEvent.click(screen.getByRole('option', { name: 'Prose · Korean' }));
    expect(screen.queryByRole('combobox', { name: 'Output tokens' })).not.toBeInTheDocument();
    expect(screen.queryByRole('combobox', { name: 'Repetitions' })).not.toBeInTheDocument();
    const concurrency = within(screen.getByRole('group', { name: 'Concurrent requests' })).getAllByRole('checkbox');
    expect(concurrency.map(box => box.closest('label')?.textContent)).toEqual(['1×', '2×', '4×', '8×']);
    fireEvent.click(screen.getByRole('checkbox', { name: '4×' }));
    fireEvent.click(screen.getByRole('checkbox', { name: '8×' }));
    fireEvent.click(screen.getByRole('checkbox', { name: '1×' }));
    fireEvent.click(screen.getByRole('checkbox', { name: '1×' }));
    fireEvent.click(screen.getByRole('checkbox', { name: '4K' }));
    fireEvent.click(screen.getByRole('checkbox', { name: '4K' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Run benchmark' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Run benchmark' }));
    await waitFor(() => expect(mocked.runPerformanceBench).toHaveBeenCalledOnce());
    expect(corpus).toBeDisabled();
    expect(screen.getByRole('checkbox', { name: '8×' })).toBeDisabled();
    const request = defined(mocked.runPerformanceBench.mock.calls[0])[1];
    expect(request).toMatchObject({ method: { id: 'openai-chat-serving', version: 6 }, max_output_tokens: 128, concurrencies: [1, 2, 4, 8], repetitions: 1, warmup: false, request_usage: true });
    const admissionRequest = defined(mocked.performanceBenchAdmission.mock.calls.at(-1))[1];
    expect({ ...admissionRequest, run_id: request.run_id }).toEqual(request);
    await act(async () => finish(result(request.run_id)));
    const saved = defined(performanceRecords.readPerformanceHistory()[0]);
    expect(saved.request).toMatchObject({ method: { version: 6 }, context_profile: 'novel_ko', max_output_tokens: 128, repetitions: 1, warmup: false, request_usage: true });
    expect(saved.result.rows).toHaveLength(8);
    expect(corpus).toBeEnabled();
  });

  it("requires an input size and the loaded model to unload before measuring", async () => {
    const { rerender } = renderPanel();
    const inputs = within(screen.getByRole("group", { name: "Input UTF-8 bytes" })).getAllByRole("checkbox");
    expect(inputs.map(box => box.closest("label")?.textContent)).toEqual(["1K", "4K", "8K", "16K", "32K", "64K", "128K", "256K", "1M"]);
    fireEvent.click(screen.getByRole("checkbox", { name: "1K" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "4K" }));
    expect(screen.getByRole("button", { name: "Run benchmark" })).toBeDisabled();
    fireEvent.click(screen.getByRole("checkbox", { name: "4K" }));
    rerender(<I18nProvider initialLocale="en"><BenchPanel store={{ ...store, status: { state: "running" } }} /></I18nProvider>);
    expect(screen.getByRole("button", { name: "Run benchmark" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Unload model" }));
    await waitFor(() => expect(store.stop).toHaveBeenCalledOnce());
    expect(mocked.runPerformanceBench).not.toHaveBeenCalled();
  });

  it("subscribes before starting and ignores events from another run", async () => {
    let ready!: (value: () => void) => void;
    mocked.onPerformanceBenchmarkProgress.mockImplementation((callback) => { emit = callback; return new Promise((resolve) => { ready = resolve; }); });
    let finish!: (value: api.PerformanceBenchmarkResult) => void;
    mocked.runPerformanceBench.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    renderPanel();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Run benchmark' })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Run benchmark" }));
    expect(mocked.runPerformanceBench).not.toHaveBeenCalled();
    await act(async () => { ready(unlisten); });
    const request = defined(mocked.runPerformanceBench.mock.calls[0])[1];
    act(() => emit({ run_id: "another-run", phase: "single", completed: 1, total: 6, row: row({ first_output_ms: 999 }) }));
    expect(screen.queryByText("999.0")).not.toBeInTheDocument();
    act(() => {
      emit({ run_id: request.run_id, phase: "single", completed: 1, total: 6, row: row() });
      emit({ run_id: request.run_id, phase: "single", completed: 1, total: 6, row: row() });
    });
    const table = screen.getByRole("table", { name: "API serving results" });
    expect(within(table).getAllByRole("row")).toHaveLength(2);
    expect(Number(screen.getByRole("progressbar").getAttribute("value"))).toBeCloseTo(100 / 6);
    await act(async () => finish(result(request.run_id, [row()])));
  });

  it("shows one benchmark and preserves progress and cancelled partial results while the page is hidden", async () => {
    let finish!: (value: api.PerformanceBenchmarkResult) => void;
    mocked.runPerformanceBench.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    seedBenchmarkTarget(store.cfg!);
    const page = (hidden: boolean) => <I18nProvider initialLocale="en"><div hidden={hidden}><BenchPanel store={store} /></div></I18nProvider>;
    const { rerender } = render(page(false));
    expect(screen.getByRole("heading", { name: "Benchmark" })).toBeInTheDocument();
    expect(screen.queryByRole("tablist")).not.toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Run benchmark' })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Run benchmark" }));
    await waitFor(() => expect(mocked.runPerformanceBench).toHaveBeenCalledOnce());
    const request = defined(mocked.runPerformanceBench.mock.calls[0])[1];
    rerender(page(true));
    act(() => emit({ run_id: request.run_id, phase: "single", completed: 1, total: 6, row: row() }));
    expect(getTaskSnapshot().find((task) => task.id === "performance-benchmark-active")).toMatchObject({ received: 1, total: 6, progressUnit: "count" });
    rerender(page(false));
    expect(mocked.runPerformanceBench).toHaveBeenCalledOnce();
    expect(screen.getByRole("table", { name: "API serving results" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Cancel benchmark" }));
    await waitFor(() => expect(mocked.benchCancel).toHaveBeenCalledOnce());
    expect(screen.getByRole("button", { name: "Cancelling…" })).toBeDisabled();
    const interrupted = row({ id: 'cancelled-batch', concurrency: 2, output_bytes: 4, error: 'connection closed' });
    act(() => emit({ run_id: request.run_id, phase: 'batch', completed: 2, total: 6, row: interrupted }));
    expect(screen.queryByRole('table', { name: 'Concurrent requests' })).not.toBeInTheDocument();
    await act(async () => finish(result(request.run_id, [row(), interrupted], "cancelled")));
    const saved = defined(storedHistory()[0]);
    expect(saved.result.status).toBe("cancelled");
    expect(saved.result.rows).toHaveLength(1);
    expect(screen.queryByRole('table', { name: 'Concurrent requests' })).not.toBeInTheDocument();
    expect(getTaskSnapshot().find((task) => task.id === "performance-benchmark-active")?.state).toBe("cancelled");
  });

  it('leaves no result or export controls when cancelled before a measurement completes', async () => {
    let finish!: (value: api.PerformanceBenchmarkResult) => void;
    mocked.runPerformanceBench.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    renderPanel();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Run benchmark' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Run benchmark' }));
    await waitFor(() => expect(mocked.runPerformanceBench).toHaveBeenCalledOnce());
    const request = defined(mocked.runPerformanceBench.mock.calls[0])[1];
    fireEvent.click(screen.getByRole('button', { name: 'Cancel benchmark' }));
    await act(async () => finish(result(request.run_id, [], 'cancelled')));
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Export result' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Copy Markdown' })).not.toBeInTheDocument();
    expect(screen.queryByRole('combobox', { name: 'Result history' })).not.toBeInTheDocument();
    expect(JSON.parse(localStorage.getItem(PERFORMANCE_HISTORY_KEY) ?? '[]')).toEqual([]);
    expect(screen.getByText('No results yet')).toBeVisible();
    expect(getTaskSnapshot().find(task => task.id === 'performance-benchmark-active')?.state).toBe('cancelled');
  });

  it('keeps recorded model, source and runtime identity after the selected model changes', async () => {
    mocked.runPerformanceBench.mockImplementationOnce(async (_config, request) => {
      const measured = result(request.run_id, [row()]);
      measured.provenance!.recorded_model_label = 'Frozen model label';
      measured.provenance!.runtime = { name: 'sglang', version: 'recorded-version', backend: null, build: 'recorded-build', variant: null, plugin_version: null };
      measured.provenance!.model = { format: 'hf-safetensors', status: 'unidentified', sha256: null, size_bytes: null, repository: 'example/recorded-model', revision: 'a'.repeat(40) };
      return measured;
    });
    const { rerender } = renderPanel();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Run benchmark' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Run benchmark' }));
    await screen.findByRole('button', { name: 'Export result' });
    rerender(<I18nProvider initialLocale="en"><BenchPanel store={{ ...store, cfg: { ...cfg, active_model: 'models/replaced.gguf', active_build: 'replacement-build' } }} /></I18nProvider>);
    expect(screen.getByText('Frozen model label')).toBeVisible();
    const configuration = screen.getByText('Run configuration').closest('details')!;
    expect(configuration).toHaveTextContent('recorded-version');
    expect(configuration).toHaveTextContent('recorded-build');
    expect(configuration).toHaveTextContent('example/recorded-model');
    expect(configuration).toHaveTextContent('a'.repeat(40));
    expect(configuration).not.toHaveTextContent('replacement-build');
    expect(configuration).not.toHaveTextContent('models/replaced.gguf');
    expect(configuration).toHaveTextContent('unavailable');
    expect(screen.getByRole('button', { name: 'Export result' })).toBeEnabled();
  });

  it("keeps successful measurements exportable when history storage is unavailable", async () => {
    renderPanel();
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("QuotaExceededError"); });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Run benchmark' })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Run benchmark" }));
    await screen.findByText("The result could not be saved to history. It remains on this screen and can be exported to a file.");
    expect(screen.getByRole("button", { name: "Export result" })).toBeEnabled();
    expect(screen.getAllByRole("table", { name: "API serving results" }).length).toBeGreaterThan(0);
    expect(getTaskSnapshot().find((task) => task.id === "performance-benchmark-active")?.state).toBe("completed");
  });

  it('retains unreadable browser history and offers the current successful measurement for export', async () => {
    const original = '{unreadable-history-kept-for-recovery';
    localStorage.setItem(PERFORMANCE_HISTORY_KEY, original);
    renderPanel();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Run benchmark' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Run benchmark' }));
    await screen.findByText('The result could not be saved to history. It remains on this screen and can be exported to a file.');
    expect(localStorage.getItem(PERFORMANCE_HISTORY_KEY)).toBe(original);
    expect(screen.getByRole('button', { name: 'Export result' })).toBeEnabled();
    expect(within(screen.getByRole('table', { name: 'API serving results' })).getAllByText('200.0').length).toBeGreaterThan(0);
  });

  it("offers one file export and no redundant history selector for the only current result", async () => {
    const csv = vi.spyOn(performanceRecords, "performanceCsv");
    vi.stubGlobal("URL", class extends URL {
      static override createObjectURL = vi.fn(() => "blob:benchmark");
      static override revokeObjectURL = vi.fn();
    });
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);
    renderPanel();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Run benchmark' })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Run benchmark" }));
    const exportButton = await screen.findByRole("button", { name: "Export result" });
    fireEvent.click(screen.getByText("Export and manage"));
    expect(exportButton).toBeVisible();
    expect(screen.queryByRole("button", { name: "Export all history" })).not.toBeInTheDocument();
    expect(screen.queryByRole("combobox", { name: "Result history" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("combobox", { name: "Export format" }));
    fireEvent.click(screen.getByRole("option", { name: "CSV (.csv)" }));
    fireEvent.click(exportButton);
    const saved: unknown = JSON.parse(localStorage.getItem(PERFORMANCE_HISTORY_KEY) ?? "[]");
    expect(saved).toHaveLength(1);
    expect(csv).toHaveBeenCalledWith(saved, "en");
    expect(vi.spyOn(URL, 'revokeObjectURL')).not.toHaveBeenCalled();
    expect(await screen.findByText("Download started.")).toBeVisible();
  });

  it("shows one effective llama-server argument per line, keeps negative values with options, and lets users switch shell formats and copy", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    mocked.runPerformanceBench.mockImplementation(async (_cfg, request) => ({
      ...result(request.run_id, [row()]),
      args: [String.raw`\\?\C:\models\llama-server.exe`, "--model", String.raw`\\?\UNC\fileserver\share\한글 test.gguf`, "--ctx-size", "4096", "--sleep-idle-seconds", "-1", "--cont-batching", "--no-webui"],
    }));
    renderPanel();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Run benchmark' })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Run benchmark" }));
    const summary = await screen.findByText("Launch command");
    const details = summary.closest("details")!;
    fireEvent.click(summary);
    const pre = details.querySelector("pre")!;
    // Switch to explicit POSIX quoting so host UA does not affect the exact expected string.
    fireEvent.click(within(details).getByRole("combobox", { name: "Shown and copied as" }));
    fireEvent.click(screen.getByRole("option", { name: "POSIX argument quoting" }));
    expect(pre.textContent).toBe([
      "'C:\\models\\llama-server.exe' \\",
      "  --model '\\\\fileserver\\share\\한글 test.gguf' \\",
      "  --ctx-size 4096 \\",
      "  --sleep-idle-seconds -1 \\",
      "  --cont-batching \\",
      "  --no-webui",
    ].join("\n"));
    expect(details.textContent).not.toContain("\\\\?\\");
    expect(within(details).queryByRole("combobox", { name: "Command" })).not.toBeInTheDocument();
    expect(within(details).queryByText(/does not include the command that runs the inference engine/)).not.toBeInTheDocument();

    const multiline = within(details).getByRole("checkbox", { name: "One option per line" });
    fireEvent.click(multiline);
    expect(pre.textContent).toBe(
      "'C:\\models\\llama-server.exe' --model '\\\\fileserver\\share\\한글 test.gguf' --ctx-size 4096 --sleep-idle-seconds -1 --cont-batching --no-webui",
    );

    fireEvent.click(within(details).getByRole("button", { name: "Copy command" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(pre.textContent));
    expect(await within(details).findByText("Copied")).toBeVisible();
  });

  it("shows direct engine command and helper command toggle plus secret notice for automatic recorded runs", async () => {
    mocked.runPerformanceBench.mockImplementation(async (_cfg, request) => ({
      ...result(request.run_id, [row()]),
      args: ["/synthetic/aiolm-helper", "serve", "--", "aiolm-auto-argv-v1", '{"version":1}'],
      engine_args: ["/synthetic/engine", "serve", "--model", "/synthetic/한글 model.gguf", "--api-key", "[redacted]"],
    }));
    renderPanel();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Run benchmark' })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Run benchmark" }));
    const summary = await screen.findByText("Launch command");
    const details = summary.closest("details")!;
    fireEvent.click(summary);
    const pre = details.querySelector("pre")!;
    fireEvent.click(within(details).getByRole("combobox", { name: "Shown and copied as" }));
    fireEvent.click(screen.getByRole("option", { name: "POSIX argument quoting" }));
    expect(pre.textContent).toBe("/synthetic/engine serve \\\n  --model '/synthetic/한글 model.gguf' \\\n  --api-key '[redacted]'");
    expect(within(details).getByText(/stand for hidden secret values/)).toBeVisible();
    expect(within(details).getByText(/for this benchmark run/)).toBeVisible();

    fireEvent.click(within(details).getByRole("combobox", { name: "Command" }));
    fireEvent.click(screen.getByRole("option", { name: "Command AioLM runs" }));
    expect(pre.textContent).toBe("/synthetic/aiolm-helper serve \\\n  -- aiolm-auto-argv-v1 '{\"version\":1}'");
    expect(within(details).queryByText(/stand for hidden secret values/)).not.toBeInTheDocument();
  });

  it("keeps the command kind choice for a saved automatic run that recorded the engine command", async () => {
    const saved = historyRecord('saved-engine');
    saved.result.args = ["/synthetic/aiolm", "--internal-runtime-auto", "serve", "/synthetic/connection.json"];
    saved.result.engine_args = ["/synthetic/engine", "serve", "--port", "8080"];
    localStorage.setItem(PERFORMANCE_HISTORY_KEY, JSON.stringify([saved]));
    renderPanel();
    fireEvent.click(screen.getByRole("combobox", { name: "Result history" }));
    fireEvent.click(defined(within(screen.getByRole("listbox")).getAllByRole("option")[1]));
    const summary = await screen.findByText("Launch command");
    const details = summary.closest("details")!;
    fireEvent.click(summary);
    fireEvent.click(within(details).getByRole("checkbox", { name: "One option per line" }));
    const pre = details.querySelector("pre")!;
    expect(pre.textContent).toContain("/synthetic/engine serve --port 8080");
    expect(within(details).queryByText(/does not include the command that runs the inference engine/)).not.toBeInTheDocument();
    fireEvent.click(within(details).getByRole("combobox", { name: "Command" }));
    fireEvent.click(screen.getByRole("option", { name: "Command AioLM runs" }));
    expect(pre.textContent).toContain("/synthetic/aiolm --internal-runtime-auto serve /synthetic/connection.json");
  });

  it("explains the unrecorded {port} binding only for the recorded engine command", async () => {
    mocked.runPerformanceBench.mockImplementation(async (_cfg, request) => ({
      ...result(request.run_id, [row()]),
      args: ["/synthetic/aiolm", "--internal-runtime-auto", "serve", "/synthetic/connection.json", "43210"],
      engine_args: ["/synthetic/engine", "serve", "--host=127.0.0.1", "--port={port}"],
    }));
    renderPanel();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Run benchmark' })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Run benchmark" }));
    const summary = await screen.findByText("Launch command");
    const details = summary.closest("details")!;
    fireEvent.click(summary);
    fireEvent.click(within(details).getByRole("combobox", { name: "Shown and copied as" }));
    fireEvent.click(screen.getByRole("option", { name: "POSIX argument quoting" }));
    fireEvent.click(within(details).getByRole("checkbox", { name: "One option per line" }));
    const pre = details.querySelector("pre")!;
    expect(pre.textContent).toBe("/synthetic/engine serve --host=127.0.0.1 '--port={port}'");
    expect(pre.textContent).not.toContain("43210");
    expect(within(details).getByText(/marks the port, which was not recorded/)).toBeVisible();
    fireEvent.click(within(details).getByRole("combobox", { name: "Command" }));
    fireEvent.click(screen.getByRole("option", { name: "Command AioLM runs" }));
    expect(pre.textContent).toContain("43210");
    expect(within(details).queryByText(/marks the port, which was not recorded/)).not.toBeInTheDocument();
  });

  it("tells a failed engine command capture apart from a record made before capture existed", async () => {
    mocked.runPerformanceBench.mockImplementation(async (_cfg, request) => ({
      ...result(request.run_id, [row()]),
      args: ["/synthetic/aiolm", "--internal-runtime-auto", "serve", "/synthetic/connection.json"],
      engine_args_error: "synthetic capture failure",
    }));
    renderPanel();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Run benchmark' })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Run benchmark" }));
    const summary = await screen.findByText("Launch command");
    const details = summary.closest("details")!;
    fireEvent.click(summary);
    expect(within(details).queryByRole("combobox", { name: "Command" })).not.toBeInTheDocument();
    expect(within(details).getByText(/could not be recorded for this run.*synthetic capture failure/)).toBeVisible();
    expect(within(details).queryByText(/does not include the command that runs the inference engine/)).not.toBeInTheDocument();
  });

  it("shows only the helper command and says why for an automatic run recorded without the engine command", async () => {
    mocked.runPerformanceBench.mockImplementation(async (_cfg, request) => {
      const base = result(request.run_id, [row()]);
      return {
        ...base,
        provenance: {
          ...base.provenance!,
          execution: { ...base.provenance!.execution, topology: "owned" },
        },
        args: ["/synthetic/aiolm", "--internal-runtime-auto", "serve", "/synthetic/connection.json", "--", "aiolm-auto-argv-v1", '{"version":1}'],
      };
    });
    renderPanel();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Run benchmark' })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Run benchmark" }));
    const summary = await screen.findByText("Launch command");
    const details = summary.closest("details")!;
    fireEvent.click(summary);
    fireEvent.click(within(details).getByRole("combobox", { name: "Shown and copied as" }));
    fireEvent.click(screen.getByRole("option", { name: "POSIX argument quoting" }));
    fireEvent.click(within(details).getByRole("checkbox", { name: "One option per line" }));
    expect(details.querySelector("pre")!.textContent).toBe(
      "/synthetic/aiolm --internal-runtime-auto serve /synthetic/connection.json -- aiolm-auto-argv-v1 '{\"version\":1}'",
    );
    expect(within(details).queryByRole("combobox", { name: "Command" })).not.toBeInTheDocument();
    expect(within(details).getByText(/does not include the command that runs the inference engine directly/)).toBeVisible();
    expect(within(details).queryByText(/connected to an already-running server/)).not.toBeInTheDocument();
  });

  it("explains attached proxy helper runs instead of suggesting a re-run", async () => {
    mocked.runPerformanceBench.mockImplementation(async (_cfg, request) => {
      const base = result(request.run_id, [row()]);
      return {
        ...base,
        provenance: {
          ...base.provenance!,
          execution: { ...base.provenance!.execution, topology: "attached" },
        },
        args: ["/synthetic/aiolm", "--internal-runtime-auto", "serve", "/synthetic/connection.json", "/synthetic/model-reference.json", "43210"],
      };
    });
    renderPanel();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Run benchmark' })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Run benchmark" }));
    const summary = await screen.findByText("Launch command");
    const details = summary.closest("details")!;
    fireEvent.click(summary);
    expect(within(details).queryByRole("combobox", { name: "Command" })).not.toBeInTheDocument();
    expect(within(details).getByText(/connected to an already-running server through AioLM's proxy helper/)).toBeVisible();
    expect(within(details).queryByText(/does not include the command that runs the inference engine directly/)).not.toBeInTheDocument();
  });

  it("keeps current and history exports separate when the new result could not be saved", async () => {
    renderPanel();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Run benchmark' })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Run benchmark" }));
    await screen.findByRole("button", { name: "Export result" });
    const prior = storedHistory();
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("QuotaExceededError"); });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Run benchmark' })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Run benchmark" }));
    await screen.findByText("The result could not be saved to history. It remains on this screen and can be exported to a file.");
    const csv = vi.spyOn(performanceRecords, "performanceCsv");
    vi.stubGlobal("URL", class extends URL {
      static override createObjectURL = vi.fn(() => "blob:benchmark");
      static override revokeObjectURL = vi.fn();
    });
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);
    fireEvent.click(screen.getByRole("combobox", { name: "Export format" }));
    fireEvent.click(screen.getByRole("option", { name: "CSV (.csv)" }));
    fireEvent.click(screen.getByRole("button", { name: "Export result" }));
    const currentExport = defined(csv.mock.calls[0])[0];
    expect(currentExport).toHaveLength(1);
    expect(defined(currentExport[0]).id).not.toBe(defined(prior[0]).id);
    await waitFor(() => expect(screen.getByRole("button", { name: "Export all history" })).toBeEnabled());
    fireEvent.click(screen.getByRole("combobox", { name: "Export format" }));
    fireEvent.click(screen.getByRole("option", { name: "CSV (.csv)" }));
    fireEvent.click(screen.getByRole("button", { name: "Export all history" }));
    await waitFor(() => expect(defined(csv.mock.calls[1])[0]).toEqual(prior));
    await waitFor(() => expect(screen.getByRole("combobox", { name: "Result history" })).toBeEnabled());
    fireEvent.click(screen.getByRole("combobox", { name: "Result history" }));
    expect(within(screen.getByRole("listbox")).getAllByRole("option")).toHaveLength(2);
    fireEvent.click(screen.getByRole("combobox", { name: "Result history" }));
  });

  it("loads saved serving results and copies Markdown tables", async () => {
    const saved = historyRecord('saved');
    localStorage.setItem(PERFORMANCE_HISTORY_KEY, JSON.stringify([saved]));
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    renderPanel();
    expect(screen.getByRole("button", { name: "Export all history" })).toBeEnabled();
    fireEvent.click(screen.getByRole("combobox", { name: "Result history" }));
    fireEvent.click(defined(within(screen.getByRole("listbox")).getAllByRole("option")[1]));
    expect(screen.getByRole("button", { name: "Export result" })).toBeEnabled();
    expect(screen.queryByRole("button", { name: "Export all history" })).not.toBeInTheDocument();
    expect(within(screen.getByRole("table", { name: "API serving results" })).getAllByText("N/A").length).toBeGreaterThan(0);
    fireEvent.click(screen.getByRole("button", { name: "Copy Markdown" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledOnce());
    expect(defined(writeText.mock.calls[0])[0]).toContain('|');
    expect(defined(writeText.mock.calls[0])[0]).not.toContain('run_id,created_at,model');
    expect(screen.getByRole("button", { name: "Copied" })).toBeInTheDocument();
  });

  it.each(['success', 'failure'] as const)('ignores a delayed clipboard %s after selecting another history result', async ending => {
    localStorage.setItem(PERFORMANCE_HISTORY_KEY, JSON.stringify([historyRecord('first', 'first.gguf'), historyRecord('second', 'second.gguf')]));
    let resolve!: () => void;
    let reject!: (error: Error) => void;
    const pending = new Promise<void>((done, fail) => { resolve = done; reject = fail; });
    const writeText = vi.fn().mockReturnValueOnce(pending).mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    renderPanel();
    const choose = (model: string) => {
      fireEvent.click(screen.getByRole('combobox', { name: 'Result history' }));
      fireEvent.click(screen.getByRole('option', { name: new RegExp(model) }));
    };
    choose('first.gguf');
    fireEvent.click(screen.getByRole('button', { name: 'Copy Markdown' }));
    expect(defined(writeText.mock.calls[0])[0]).toContain('first.gguf');
    const copying = screen.getByRole('button', { name: 'Copy Markdown' });
    expect(copying).toBeDisabled();
    fireEvent.click(copying);
    expect(writeText).toHaveBeenCalledOnce();
    choose('second.gguf');
    await act(async () => { if (ending === 'success') resolve(); else reject(new Error('Clipboard unavailable for first')); });
    expect(screen.queryByRole('button', { name: 'Copied' })).not.toBeInTheDocument();
    expect(screen.queryByText('Clipboard unavailable for first')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Copy Markdown' }));
    await screen.findByRole('button', { name: 'Copied' });
    expect(defined(writeText.mock.calls[1])[0]).toContain('second.gguf');
  });

  it("localizes loading and cleanup progress instead of showing backend English messages", async () => {
    let finish!: (value: api.PerformanceBenchmarkResult) => void;
    mocked.runPerformanceBench.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    seedBenchmarkTarget(store.cfg!);
    render(<I18nProvider initialLocale="ko"><BenchPanel store={store} /></I18nProvider>);
    await waitFor(() => expect(screen.getByRole('button', { name: '벤치마크 실행' })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "벤치마크 실행" }));
    await waitFor(() => expect(mocked.runPerformanceBench).toHaveBeenCalledOnce());
    const request = defined(mocked.runPerformanceBench.mock.calls[0])[1];
    act(() => emit({ run_id: request.run_id, phase: "loading", completed: 0, total: 6, message: "Loading benchmark server" }));
    expect(screen.getAllByText("모델 준비 중…").length).toBeGreaterThan(0);
    expect(screen.queryByText("Loading benchmark server")).not.toBeInTheDocument();
    act(() => emit({ run_id: request.run_id, phase: "warmup", completed: 0, total: 6 }));
    expect(screen.getAllByText("측정하지 않는 예열 요청을 보내는 중…").length).toBeGreaterThan(0);
    act(() => emit({ run_id: request.run_id, phase: "cleanup", completed: 6, total: 6, message: "Stopping benchmark server" }));
    expect(screen.getAllByText("벤치마크 마무리 중…").length).toBeGreaterThan(0);
    expect(getTaskSnapshot().find((task) => task.id === "performance-benchmark-active")?.phase).toBe("벤치마크 마무리 중…");
    await act(async () => finish(result(request.run_id)));
  });

  it("warns when concurrent requests did not all produce output at the same time", async () => {
    let finish!: (value: api.PerformanceBenchmarkResult) => void;
    mocked.runPerformanceBench.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    seedBenchmarkTarget(store.cfg!);
    renderPanel();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Run benchmark' })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Run benchmark" }));
    await waitFor(() => expect(mocked.runPerformanceBench).toHaveBeenCalledOnce());
    const request = defined(mocked.runPerformanceBench.mock.calls[0])[1];
    const warning = benchmarkCopy('en').overlapWarning;
    act(() => emit({ run_id: request.run_id, phase: "batch", completed: 1, total: 6,
      row: row({ id: 'parallel', concurrency: 2, first_output_ms_by_request: [20, 30], last_output_ms_by_request: [180, 170] }) }));
    expect(screen.getByRole("table", { name: "API serving results" })).toBeInTheDocument();
    expect(screen.queryByText(warning)).not.toBeInTheDocument();
    act(() => emit({ run_id: request.run_id, phase: "batch", completed: 2, total: 6,
      row: row({ id: 'queued', repetition: 2, concurrency: 2, first_output_ms_by_request: [20, 100], last_output_ms_by_request: [90, 180] }) }));
    expect(screen.getByText(warning)).toBeVisible();
    await act(async () => finish(result(request.run_id)));
  });

  it("separates a failed current run from saved success and exports every history record", async () => {
    const previous = historyRecord('previous');
    localStorage.setItem(PERFORMANCE_HISTORY_KEY, JSON.stringify([previous]));
    mocked.runPerformanceBench.mockImplementationOnce(async (_cfg, request) => ({
      ...result(request.run_id, [], 'failed'), message: 'Current benchmark failed to start',
    }));
    renderPanel();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Run benchmark' })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Run benchmark" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Current benchmark failed to start");
    fireEvent.click(screen.getByRole("combobox", { name: "Result history" }));
    expect(within(screen.getByRole("listbox")).getAllByRole("option")).toHaveLength(2);
    fireEvent.click(screen.getByRole("combobox", { name: "Result history" }));
    fireEvent.click(screen.getByRole("combobox", { name: "Result history" }));
    fireEvent.click(defined(within(screen.getByRole("listbox")).getAllByRole("option")[1]));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.queryByText("Current benchmark failed to start")).not.toBeInTheDocument();
    const disclosure = screen.getByText("Run configuration").closest("details")!;
    fireEvent.click(screen.getByText("Run configuration"));
    expect(disclosure).toHaveTextContent('Example engine');
    expect(disclosure).toHaveTextContent('128');
    expect(disclosure).not.toHaveTextContent('Current benchmark failed to start');
    const csv = vi.spyOn(performanceRecords, "performanceCsv");
    vi.stubGlobal("URL", class extends URL {
      static override createObjectURL = vi.fn(() => "blob:benchmark");
      static override revokeObjectURL = vi.fn();
    });
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);
    fireEvent.click(screen.getByRole("combobox", { name: "Export format" }));
    fireEvent.click(screen.getByRole("option", { name: "CSV (.csv)" }));
    fireEvent.click(screen.getByRole("button", { name: "Export all history" }));
    await waitFor(() => expect(csv).toHaveBeenCalledOnce());
    expect(defined(csv.mock.calls[0])[0]).toHaveLength(2);
    expect(defined(csv.mock.calls[0])[0].map((item) => item.result.status)).toEqual(["failed", "complete"]);
    expect(vi.spyOn(URL, 'revokeObjectURL')).not.toHaveBeenCalled();
  });

  it('preserves a selected non-llama runtime and blocks starting while the server is stopping', async () => {
    const open = vi.fn<ModelSettingsContext['open']>();
    vi.mocked(useModelSettings).mockReturnValue({
      open, suspended: false, resume: vi.fn(), getRequestConfig: (_id, value) => value, getRequestProfile: () => null,
    } satisfies ModelSettingsContext);
    mocked.runPerformanceBench.mockImplementation(async (_cfg, request) => result(request.run_id));
    const view = renderPanel();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Run benchmark' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Model settings' }));
    const openReq = defined(open.mock.calls[0])[0];
    const vllmCfg: api.AppConfig = { ...testConfig, ...openReq.config, active_provider: 'vllm', active_runtime: 'vllm-rt' };
    const application = { ...defined(openReq.application), provider: 'vllm' as const, settings: profileSettingsSnapshot(vllmCfg) };
    await act(async () => openReq.onApply?.(vllmCfg, application));
    const run = screen.getByRole('button', { name: 'Run benchmark' });
    await waitFor(() => expect(run).toBeEnabled());
    fireEvent.click(run);
    await waitFor(() => expect(mocked.runPerformanceBench).toHaveBeenCalledOnce());
    expect(defined(mocked.runPerformanceBench.mock.calls[0])[0]).toMatchObject({
      active_provider: 'vllm',
      active_runtime: 'vllm-rt',
    });

    await waitFor(() => expect(screen.getByRole('button', { name: 'Run benchmark' })).toBeEnabled());
    const stoppingStore: AppStore = { ...store, status: { ...store.status, state: 'stopping' } };
    view.rerender(<I18nProvider initialLocale="en"><BenchPanel store={stoppingStore} /></I18nProvider>);
    expect(screen.getByRole('button', { name: 'Run benchmark' })).toBeDisabled();
  });

  it('does not revert benchmark phase to running if benchCancel fails after settling', async () => {
    let finish!: (value: api.PerformanceBenchmarkResult) => void;
    let rejectCancel!: (reason: Error) => void;
    mocked.runPerformanceBench.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    mocked.benchCancel.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectCancel = reject; }));
    renderPanel();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Run benchmark' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Run benchmark' }));
    await waitFor(() => expect(mocked.runPerformanceBench).toHaveBeenCalledOnce());
    const request = defined(mocked.runPerformanceBench.mock.calls[0])[1];
    fireEvent.click(screen.getByRole('button', { name: 'Cancel benchmark' }));
    await act(async () => finish(result(request.run_id)));
    await act(async () => rejectCancel(new Error('late cancel transport failure')));
    expect(screen.queryByText('late cancel transport failure')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Run benchmark' })).toBeEnabled();
  });

  it('shows pending benchmark admission inline in .performance-run-status without injecting a banner', async () => {
    mocked.performanceBenchAdmission.mockImplementation(() => new Promise(() => {}));
    const { container } = renderPanel();
    await waitFor(() => expect(container.querySelector('.performance-run-status')).toHaveTextContent('Checking benchmark support for this target…'));
    expect(container.querySelector('.performance-notice, .performance-workspace .app-feedback')).toBeNull();
    expect(screen.getByRole('button', { name: 'Run benchmark' })).toBeDisabled();
  });

  it('does not show engine-specific pre-run context warnings and applies temporary benchmark overrides cleanly', async () => {
    const open = vi.fn<ModelSettingsContext['open']>();
    vi.mocked(useModelSettings).mockReturnValue({
      open, suspended: false, resume: vi.fn(), getRequestConfig: (_id, value) => value, getRequestProfile: () => null,
    } satisfies ModelSettingsContext);
    const { config: narrow, application, profile } = assignedConfig({ ctx_size: 4096, parallel: 0, runtime_defaults: ['ctx_size', 'parallel'] });
    const savedSnapshot = structuredClone(narrow);
    store = { ...store, cfg: narrow };

    renderPanel();
    fireEvent.click(screen.getByRole('checkbox', { name: '16K' }));
    fireEvent.click(screen.getByRole('checkbox', { name: '4×' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Run benchmark' })).toBeEnabled());
    expect(screen.queryByRole('button', { name: 'Adjust context settings' })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Model settings' }));
    const openReq = defined(open.mock.calls[0])[0];
    expect(openReq.temporary).toBe(false);
    const temporaryCfg = { ...defined(openReq.config), ctx_size: 32768, runtime_defaults: ['parallel'] };
    const temporaryApp = materializeProfileApplication(temporaryCfg, application.system_prompt, profile);
    await act(async () => openReq.onApply?.(temporaryCfg, temporaryApp, { temporary: true }));

    expect(store.updateConfig).not.toHaveBeenCalled();
    expect(store.cfg).toEqual(savedSnapshot);
    const environment = screen.getByRole('region', { name: 'Execution environment' });
    expect(within(environment).getByText('Benchmark override')).toBeVisible();
    expect(within(environment).getByText('Context tokens').nextElementSibling).toHaveTextContent('32768');

    await waitFor(() => expect(screen.getByRole('button', { name: 'Run benchmark' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Run benchmark' }));
    await waitFor(() => expect(mocked.runPerformanceBench).toHaveBeenCalledOnce());
    expect(defined(mocked.runPerformanceBench.mock.calls[0])[0]).toMatchObject({ ctx_size: 32768 });

    fireEvent.click(screen.getByRole('button', { name: 'Model settings' }));
    const reopened = defined(open.mock.calls[1])[0];
    expect(reopened.temporary).toBe(true);
    expect(reopened.config).toMatchObject({ ctx_size: 32768 });

    fireEvent.click(within(environment).getByRole('combobox', { name: 'Profile' }));
    fireEvent.click(await screen.findByRole('option', { name: profile.name }));
    expect(within(environment).queryByText('Benchmark override')).not.toBeInTheDocument();
    expect(within(environment).getByText('Context tokens').nextElementSibling).toHaveTextContent('4096');
  });

  it('offers engine-neutral partial recovery for managed and attached targets', async () => {
    const open = vi.fn<ModelSettingsContext['open']>();
    vi.mocked(useModelSettings).mockReturnValue({
      open, suspended: false, resume: vi.fn(), getRequestConfig: (_id, value) => value, getRequestProfile: () => null,
    } satisfies ModelSettingsContext);

    const partialRows = [
      row({ id: '4096/1/1', input_bytes: 4096, concurrency: 1 }),
      row({ id: '4096/2/1', input_bytes: 4096, concurrency: 2 }),
      row({ id: '4096/4/1', input_bytes: 4096, concurrency: 4 }),
      row({ id: '16384/1/1', input_bytes: 16384, concurrency: 1 }),
    ];
    mocked.runPerformanceBench.mockImplementationOnce(async (_cfg, request) => {
      const base = result(request.run_id, partialRows, 'partial');
      return {
        ...base,
        message: 'point b16384/c2/o128, repetition 1: runtime returned a completion error: Context size has been exceeded.',
        provenance: {
          ...base.provenance!,
          execution: { ...base.provenance!.execution, topology: 'owned' },
        },
      };
    }).mockImplementationOnce(async (_cfg, request) => {
      const base = result(request.run_id, partialRows, 'partial');
      return {
        ...base,
        message: 'point b16384/c2/o128, repetition 1: upstream server error',
        provenance: {
          ...base.provenance!,
          execution: { ...base.provenance!.execution, topology: 'attached' },
        },
      };
    });

    renderPanel();
    fireEvent.click(screen.getByRole('checkbox', { name: '1K' }));
    fireEvent.click(screen.getByRole('checkbox', { name: '16K' }));
    fireEvent.click(screen.getByRole('checkbox', { name: '4×' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Run benchmark' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Run benchmark' }));

    expect(await screen.findByText(/runtime returned a completion error: Context size has been exceeded\./)).toBeVisible();
    const launchSettingsBtn = screen.getByRole('button', { name: 'Benchmark launch settings' });
    fireEvent.click(launchSettingsBtn);
    expect(open).toHaveBeenCalledWith(expect.objectContaining({ section: 'tuning' }));

    const selectPassedBtn = screen.getByRole('button', { name: 'Select passed conditions (3)' });
    fireEvent.click(selectPassedBtn);
    expect(screen.getByRole('checkbox', { name: '4K' })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: '16K' })).not.toBeChecked();
    expect(screen.getByRole('checkbox', { name: '1×' })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: '2×' })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: '4×' })).toBeChecked();
    expect(screen.queryByRole('button', { name: 'Select passed conditions (3)' })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('checkbox', { name: '16K' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Run benchmark' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Run benchmark' }));
    expect(await screen.findByText(/upstream server error/)).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Benchmark launch settings' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Select passed conditions (3)' })).toBeVisible();
  });
});
