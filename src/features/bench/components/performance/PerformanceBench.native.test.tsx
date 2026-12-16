import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import BenchPanel from '../../Bench';
import { I18nProvider } from '@/shared/i18n/i18n';
import * as repository from '../../lib/sharing/benchmarkRepository';
import { exportBenchmarkResults } from '../../lib/performance/benchmarkExport';
import { testConfig } from '@/testing/appStore';
import type { AppStore } from '@/shared/state/store';
import type { PerformanceBenchmarkRecord } from '@/shared/api/benchmarkHistory';
import { getTaskSnapshot, removeTask } from '@/shared/state/taskRegistry';
import { snapshotModelName } from '@/shared/api/providers';
import type { SnapshotDisplayName } from '@/shared/api/providers';
import { effectiveSchema } from '@/testing/effectiveSchema';
import { servingBenchmark } from '@/testing/servingBenchmark';
import { saveBenchmarkTargetSelection } from '../../lib/performance/benchmarkTargetStorage';

vi.mock('@/shared/state/modelSettingsContext', async (importOriginal) => ({ ...await importOriginal<typeof import('@/shared/state/modelSettingsContext')>(), useModelSettings: () => null }));
vi.mock('@/shared/api/transport', () => ({ isNativeRuntimeAvailable: () => true, listen: vi.fn(async () => () => undefined) }));
vi.mock(import('@/shared/api/providers'), async original => ({ ...await original(), snapshotModelName: vi.fn() }));
vi.mock('@/shared/api/benchmarkSharing', () => ({
  benchmarkSharingOwnedList: vi.fn(async () => ({ items: [], next_cursor: null })),
  benchmarkSharingRecoveryCopy: vi.fn(async () => true),
  benchmarkSharingRecoveryExport: vi.fn(async () => true),
  benchmarkSharingRecoveryImport: vi.fn(async () => null),
  benchmarkSharingOpenManagement: vi.fn(async () => undefined),
  benchmarkSharingPrepare: vi.fn(),
  benchmarkSharingBeginVerification: vi.fn(),
  benchmarkSharingPollVerification: vi.fn(),
  benchmarkSharingSubmit: vi.fn(),
  benchmarkSharingCancel: vi.fn(async () => undefined),
}));
vi.mock('../../lib/sharing/benchmarkOutbox', () => ({ enqueuePublicationBenchmark: vi.fn(), getQueuedBenchmark: vi.fn(async () => undefined), dispatchSelectedBenchmark: vi.fn(async () => 0), retryQueuedBenchmark: vi.fn() }));
vi.mock('@/shared/api/index', () => ({
  isNativeRuntimeAvailable: () => true,
  deviceProfile: vi.fn(async () => null),
  rtProbe: vi.fn(async () => ({ backend: 'cpu', build: 'b123', devices: [], diagnostics: [], server_help: '' })),
  providerRuntimes: vi.fn(async () => []),
  providerOptionSchema: vi.fn(async () => effectiveSchema([])),
  onPerformanceBenchmarkProgress: vi.fn(async () => () => undefined),
  runPerformanceBench: vi.fn(),
  performanceBenchAdmission: vi.fn(async () => ({ status: 'supported', reason: 'ready' })),
}));
vi.mock('../../lib/sharing/benchmarkRepository', () => ({ deleteBenchmarkHistoryRecord: vi.fn(), initializeBenchmarkHistory: vi.fn(), loadBenchmarkHistoryPage: vi.fn(), rememberBenchmarkResult: vi.fn(), loadAllBenchmarkHistory: vi.fn() }));
vi.mock('../../lib/performance/benchmarkExport', () => ({ exportBenchmarkResults: vi.fn() }));

function historyRecord(id = 'recovered', model = `models/${id}.gguf`): PerformanceBenchmarkRecord {
  const saved = servingBenchmark();
  saved.id = saved.request.run_id = saved.result.run_id = id;
  saved.model = model;
  saved.result.status = 'partial';
  saved.result.rows = [];
  saved.result.message = 'Recovered interrupted run';
  saved.result.provenance!.recorded_model_label = `${id}.gguf`;
  return saved;
}
const recovered = historyRecord();
const store = { cfg: testConfig, status: { state: 'stopped' }, busy: false, refreshStatus: vi.fn(), stop: vi.fn() } as unknown as AppStore;
const renderPanel = (selectedStore = store) => render(<I18nProvider initialLocale="en"><BenchPanel store={selectedStore} /></I18nProvider>);

const externalSnapshot = `/synthetic/external/snapshots/${'a'.repeat(40)}`;
const declaredLabel = (name: string): SnapshotDisplayName => ({ name, selected: false });

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  vi.mocked(snapshotModelName).mockReset();
  for (const task of getTaskSnapshot()) removeTask(task.id);
  vi.mocked(repository.initializeBenchmarkHistory).mockResolvedValue({ records: [recovered], total: 1, next_offset: null });
  vi.mocked(exportBenchmarkResults).mockResolvedValue('saved');
  vi.mocked(repository.deleteBenchmarkHistoryRecord).mockResolvedValue(undefined);
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe('native benchmark history UI', () => {

  it('uses the frozen snapshot label in history, result and deletion while exporting the original record', async () => {
    const saved = historyRecord('recovered', externalSnapshot);
    saved.result.provenance!.recorded_model_label = 'Frozen snapshot model';
    vi.mocked(repository.initializeBenchmarkHistory).mockResolvedValue({ records: [saved], total: 1, next_offset: null });
    renderPanel();
    fireEvent.click(await screen.findByRole('combobox', { name: 'Result history' }));
    const option = await screen.findByRole('option', { name: /Frozen snapshot model/ });
    expect(option).not.toHaveTextContent('a'.repeat(40));
    fireEvent.click(option);
    expect(screen.getByRole('combobox', { name: 'Result history' })).toHaveTextContent('Frozen snapshot model');
    expect(await screen.findByText('Frozen snapshot model', { selector: '.performance-result-model' })).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Export result' }));
    await screen.findByText('File saved.');
    expect(exportBenchmarkResults).toHaveBeenCalledExactlyOnceWith([saved], 'selected', 'xlsx', 'en');
    fireEvent.click(screen.getByRole('button', { name: 'Delete result' }));
    const dialog = screen.getByRole('dialog', { name: 'Delete this result?' });
    expect(dialog).toHaveTextContent('Frozen snapshot model');
    expect(dialog).not.toHaveTextContent('a'.repeat(40));
    expect(repository.deleteBenchmarkHistoryRecord).not.toHaveBeenCalled();
    expect(saved.model).toBe(externalSnapshot);
  });

  it('runs the selected model while its display name is pending and records the original path', async () => {
    let finish!: (value: SnapshotDisplayName | null) => void;
    vi.mocked(snapshotModelName).mockReturnValue(new Promise(resolve => { finish = resolve; }));
    const api = await import('@/shared/api/index');
    vi.mocked(api.runPerformanceBench).mockImplementation(async (_config, request) => ({
      run_id: request.run_id, rows: [], status: 'complete', args: [],
    }));
    vi.mocked(repository.rememberBenchmarkResult).mockResolvedValue({ records: [], total: 0, next_offset: null });
    const selectedStore = { ...store, cfg: { ...testConfig, active_provider: 'vllm' as const, active_runtime: 'synthetic-runtime', active_model: externalSnapshot } };
    saveBenchmarkTargetSelection({
      runtime: { active_provider: 'vllm', active_runtime: 'synthetic-runtime' },
      application: { provider: 'vllm', model: externalSnapshot, settings: {}, system_prompt: '' },
      temporary: false,
    });
    try {
      renderPanel(selectedStore);
      await waitFor(() => expect(snapshotModelName).toHaveBeenCalledWith(externalSnapshot));
      const run = screen.getByRole('button', { name: 'Run benchmark' });
      await waitFor(() => expect(run).toBeEnabled());
      expect(screen.getByTitle(externalSnapshot)).toHaveTextContent('a'.repeat(40));
      fireEvent.click(run);
      await waitFor(() => expect(repository.rememberBenchmarkResult).toHaveBeenCalledOnce());
      expect(api.runPerformanceBench).toHaveBeenCalledWith(expect.objectContaining({ active_model: externalSnapshot }), expect.anything());
      expect(repository.rememberBenchmarkResult).toHaveBeenCalledWith(expect.objectContaining({ model: externalSnapshot }));
      expect(selectedStore.cfg.active_model).toBe(externalSnapshot);
    } finally {
      await act(async () => { finish(declaredLabel('converted-model-4bit')); });
    }
    await waitFor(() => expect(screen.getByTitle(externalSnapshot)).toHaveTextContent('converted-model-4bit'));
  });

  it('waits for confirmed native deletion and refreshes the history cursor without losing older results', async () => {
    const older = historyRecord('older');
    vi.mocked(repository.initializeBenchmarkHistory).mockResolvedValue({ records: [recovered], total: 2, next_offset: 1 });
    vi.mocked(repository.loadBenchmarkHistoryPage).mockResolvedValue({ records: [older], total: 1, next_offset: null });
    let finish!: () => void;
    vi.mocked(repository.deleteBenchmarkHistoryRecord).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    renderPanel();
    fireEvent.click(await screen.findByRole('combobox', { name: 'Result history' }));
    fireEvent.click(screen.getByRole('option', { name: /recovered.gguf/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete result' }));
    expect(repository.deleteBenchmarkHistoryRecord).not.toHaveBeenCalled();
    const dialog = screen.getByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete result' }));
    expect(repository.deleteBenchmarkHistoryRecord).toHaveBeenCalledExactlyOnceWith('recovered');
    expect(within(dialog).getAllByRole('button').every(button => button.hasAttribute('disabled'))).toBe(true);
    expect(screen.getByRole('combobox', { name: 'Result history' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Export result' })).toBeDisabled();
    finish();
    await screen.findByText('Result deleted.');
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Result history' })).toHaveTextContent('older.gguf'));
    expect(repository.loadBenchmarkHistoryPage).toHaveBeenCalledExactlyOnceWith();
    expect(screen.queryByRole('button', { name: 'Load older results' })).not.toBeInTheDocument();
    expect(screen.queryByText('Recovered interrupted run')).toBeInTheDocument();
  });

  it('keeps the selected record and offers retry when native deletion fails', async () => {
    vi.mocked(repository.deleteBenchmarkHistoryRecord).mockRejectedValueOnce(new Error('history locked'));
    renderPanel();
    fireEvent.click(await screen.findByRole('combobox', { name: 'Result history' }));
    fireEvent.click(screen.getByRole('option', { name: /recovered.gguf/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete result' }));
    const dialog = screen.getByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete result' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('Could not delete the result. Try again.');
    expect(within(dialog).getByRole('button', { name: 'Delete result' })).toBeEnabled();
    expect(screen.queryByText('Result deleted.')).not.toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(screen.getByRole('combobox', { name: 'Result history' })).toHaveTextContent('recovered.gguf');
  });

  it('keeps successful deletion applied when the subsequent history refresh fails', async () => {
    vi.mocked(repository.initializeBenchmarkHistory).mockResolvedValue({ records: [recovered], total: 2, next_offset: 1 });
    vi.mocked(repository.loadBenchmarkHistoryPage).mockRejectedValueOnce(new Error('read failed'));
    renderPanel();
    fireEvent.click(await screen.findByRole('combobox', { name: 'Result history' }));
    fireEvent.click(screen.getByRole('option', { name: /recovered.gguf/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete result' }));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Delete result' }));
    await screen.findByText('Result deleted.');
    await screen.findByText(/History could not be loaded/);
    expect(screen.queryByText('Recovered interrupted run')).not.toBeInTheDocument();
    vi.mocked(repository.loadBenchmarkHistoryPage).mockResolvedValueOnce({ records: [historyRecord('older')], total: 1, next_offset: null });
    fireEvent.click(screen.getByRole('button', { name: 'Load older results' }));
    await waitFor(() => expect(repository.loadBenchmarkHistoryPage).toHaveBeenLastCalledWith(0));
    expect(await screen.findByRole('combobox', { name: 'Result history' })).toBeEnabled();
  });

  it('loads recovered partial results asynchronously and surfaces unreadable-file warnings', async () => {
    vi.mocked(repository.initializeBenchmarkHistory).mockResolvedValue({ records: [recovered], total: 2, next_offset: null, warnings: ['Stored file could not be read'] });
    renderPanel();
    const history = await screen.findByRole('combobox', { name: 'Result history' });
    fireEvent.click(history);
    fireEvent.click(screen.getByRole('option', { name: /recovered.gguf/ }));
    expect(screen.getByText('Recovered interrupted run')).toBeInTheDocument();
    expect(screen.getByText(/Some records could not be read/)).toBeInTheDocument();
    expect(screen.getByText('Share result')).toBeInTheDocument();
  });

  it('loads older pages using the native cursor and keeps recovered records selectable', async () => {
    vi.mocked(repository.initializeBenchmarkHistory).mockResolvedValue({ records: [recovered], total: 2, next_offset: 1 });
    const older = historyRecord('older');
    vi.mocked(repository.loadBenchmarkHistoryPage).mockResolvedValue({ records: [older], total: 2, next_offset: null });
    renderPanel();
    fireEvent.click(await screen.findByRole('button', { name: 'Load older results' }));
    await waitFor(() => expect(repository.loadBenchmarkHistoryPage).toHaveBeenCalledWith(1));
    fireEvent.click(await screen.findByRole('combobox', { name: 'Result history' }));
    expect(await screen.findByRole('option', { name: /older.gguf/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Load older results' })).not.toBeInTheDocument();
  });

  it('distinguishes a website-owned result from an unacknowledged local copy', async () => {
    vi.mocked(repository.initializeBenchmarkHistory).mockResolvedValue({ records: [{ ...recovered, localState: 'cached' }], total: 1, next_offset: null });
    renderPanel();
    fireEvent.click(await screen.findByRole('combobox', { name: 'Result history' }));
    fireEvent.click(screen.getByRole('option', { name: /recovered.gguf/ }));
    expect(screen.getByText("Saved on website · copy on this device")).toBeInTheDocument();
    expect(screen.getByText(/along with existing and unuploaded records/)).toBeInTheDocument();
    expect(screen.queryByText('Stored on this device')).not.toBeInTheDocument();
  });

  it('offers retry after native history failure without replacing history with browser defaults', async () => {
    vi.mocked(repository.initializeBenchmarkHistory).mockRejectedValueOnce(new Error('disk unavailable'));
    renderPanel();
    expect(await screen.findByRole('alert')).toHaveTextContent('History could not be loaded');
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('combobox', { name: 'Result history' })).toBeInTheDocument();
    expect(repository.initializeBenchmarkHistory).toHaveBeenCalledTimes(2);
  });

  it('exports the selected record and all saved records through the save dialog', async () => {
    const older = historyRecord('older');
    vi.mocked(repository.initializeBenchmarkHistory).mockResolvedValue({ records: [recovered], total: 2, next_offset: 1 });
    vi.mocked(repository.loadAllBenchmarkHistory).mockResolvedValue([recovered, older]);
    renderPanel();
    fireEvent.click(await screen.findByRole('combobox', { name: 'Result history' }));
    fireEvent.click(screen.getByRole('option', { name: /recovered.gguf/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Export result' }));
    expect(await screen.findByText('File saved.')).toBeVisible();
    expect(exportBenchmarkResults).toHaveBeenNthCalledWith(1, [recovered], 'selected', 'xlsx', 'en');
    expect(repository.loadAllBenchmarkHistory).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Export all history' }));
    await waitFor(() => expect(exportBenchmarkResults).toHaveBeenNthCalledWith(2, [recovered, older], 'all', 'xlsx', 'en'));
    expect(repository.loadAllBenchmarkHistory).toHaveBeenCalledOnce();
  });

  it('disables export while a save dialog is open and treats cancellation quietly', async () => {
    let finish!: (outcome: Awaited<ReturnType<typeof exportBenchmarkResults>>) => void;
    vi.mocked(exportBenchmarkResults).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    renderPanel();
    fireEvent.click(await screen.findByRole('combobox', { name: 'Result history' }));
    fireEvent.click(screen.getByRole('option', { name: /recovered.gguf/ }));
    const button = screen.getByRole('button', { name: 'Export result' });
    fireEvent.click(button);
    expect(button).toBeDisabled();
    fireEvent.click(button);
    expect(exportBenchmarkResults).toHaveBeenCalledOnce();
    finish('cancelled');
    await waitFor(() => expect(button).toBeEnabled());
    expect(screen.queryByText('File saved.')).not.toBeInTheDocument();
    expect(screen.queryByText(/Could not export the file/)).not.toBeInTheDocument();
  });

  it('reports a write error without claiming the history could not be loaded', async () => {
    vi.mocked(exportBenchmarkResults).mockRejectedValueOnce('Permission denied');
    renderPanel();
    fireEvent.click(await screen.findByRole('combobox', { name: 'Result history' }));
    fireEvent.click(screen.getByRole('option', { name: /recovered.gguf/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Export result' }));
    expect((await screen.findByText('Could not export the file. Permission denied')).closest('[role="alert"]')).toBeVisible();
    expect(screen.queryByText(/History could not be loaded/)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Export result' })).toBeEnabled();
  });
});
