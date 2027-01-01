import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { I18nProvider } from '@/shared/i18n/i18n';
import { getTaskSnapshot, registerTask, removeTask } from '@/shared/state/taskRegistry';
import { createTestStore } from '@/testing/appStore';
import * as api from '@/shared/api/index';
import * as modelApi from '@/shared/api/models';
import { IpcError } from '@/shared/api/ipcError';
import ModelsPanel from './Models';
import { findRowCommand, rowCommand } from '@/testing/modelRow';

vi.mock('@/shared/state/modelSettingsContext', async (importOriginal) => ({ ...await importOriginal<typeof import('@/shared/state/modelSettingsContext')>(), useModelSettings: () => null }));
vi.mock('@/shared/api/index', async importOriginal => ({
  ...await importOriginal<typeof import('@/shared/api/index')>(),
  isNativeRuntimeAvailable: vi.fn(() => false),
  listModels: vi.fn(async () => ({ models: [{ name: 'next.gguf', path: 'models/next.gguf', size_mb: 1, is_vision: false }], truncated: false })),
  sessionList: vi.fn(async () => []),
}));

vi.mock('@/shared/api/models', async importOriginal => ({
  ...await importOriginal<typeof modelApi>(),
  hfCheckModelUpdates: vi.fn(async () => []),
}));

describe('model library replacement launches', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.mocked(api.isNativeRuntimeAvailable).mockReturnValue(false);
    vi.mocked(api.listModels).mockResolvedValue({ models: [{ name: 'next.gguf', path: 'models/next.gguf', size_mb: 1, is_vision: false }], truncated: false });
    vi.mocked(api.sessionList).mockResolvedValue([]);
    vi.mocked(modelApi.hfCheckModelUpdates).mockResolvedValue([]);
  });

  afterEach(() => {
    act(() => {
      for (const task of getTaskSnapshot()) removeTask(task.id);
    });
  });

  it.each(['save', 'preflight'] as const)('preserves the running process when replacement %s fails', async failure => {
    const store = createTestStore({ active_model: 'models/current.gguf', models_dir: 'models' });
    store.status = { state: 'running', model: 'models/current.gguf' };
    if (failure === 'save') vi.mocked(store.updateConfig).mockRejectedValueOnce(new Error('Synthetic save failure'));
    else vi.mocked(store.start).mockRejectedValueOnce(new Error('Synthetic preflight failure'));
    render(<I18nProvider initialLocale="en"><ModelsPanel store={store} /></I18nProvider>);
    fireEvent.click(await screen.findByRole('button', { name: 'Restart (switch model): next.gguf' }));
    const confirm = await screen.findByRole('dialog', { name: 'Unload and switch model?' });
    fireEvent.click(within(confirm).getByRole('button', { name: 'Unload and switch' }));
    await waitFor(() => expect(screen.getByText(new RegExp(`Synthetic ${failure} failure`))).toBeVisible());
    expect(store.stop).not.toHaveBeenCalled();
    if (failure === 'save') expect(store.start).not.toHaveBeenCalled();
    else expect(store.start).toHaveBeenCalledWith(expect.objectContaining({ active_model: 'models/next.gguf' }), true);
    expect(store.status).toMatchObject({ state: 'running', model: 'models/current.gguf' });
  });

  it.each([
    ['a failure naming cancellation in its path', new IpcError('not_found', 'model file does not exist or is unreadable: /synthetic/cancelled-runs/next.gguf (No such file or directory (os error 2))'), /^Start failed: model file does not exist/],
    ['a requested stop', new IpcError('cancelled', 'server start cancelled'), null],
    ['a requested stop with changed wording', new IpcError('cancelled', 'Launch interrupted by request'), null],
    ['a failure with cancellation wording', new IpcError('internal', 'server start cancelled'), /^Start failed: server start cancelled$/],
  ] as const)('reports %s from a model library load accordingly', async (_case, rejection, notice) => {
    const store = createTestStore({ active_model: 'models/current.gguf', models_dir: 'models' });
    vi.mocked(store.start).mockRejectedValueOnce(rejection);
    render(<I18nProvider initialLocale="en"><ModelsPanel store={store} /></I18nProvider>);
    fireEvent.click(await screen.findByRole('button', { name: 'Start: next.gguf' }));
    await waitFor(() => expect(store.start).toHaveBeenCalledOnce());
    // A stop the user requested is their own action: it raises no notice at all.
    if (notice) await waitFor(() => expect(screen.getByText(notice)).toBeVisible());
    else await act(async () => {});
    expect(screen.queryByText(/^Cancelled$/)).not.toBeInTheDocument();
    if (!notice) expect(screen.queryByText(/^Start failed/)).not.toBeInTheDocument();
  });

  it('explains why Delete is disabled when a model is running in a named session while the default server is stopped', async () => {
    vi.mocked(api.isNativeRuntimeAvailable).mockReturnValue(true);
    vi.mocked(api.sessionList).mockResolvedValueOnce([
      {
        id: 'secondary',
        name: 'Secondary',
        state: 'running',
        model: 'models/next.gguf',
      },
    ]);
    const store = createTestStore({ active_model: '', models_dir: 'models' });
    store.status = { state: 'stopped' };
    render(<I18nProvider initialLocale="en"><ModelsPanel store={store} /></I18nProvider>);
    const deleteBtn = await findRowCommand('next.gguf', 'Delete');
    await waitFor(() => expect(deleteBtn).toHaveAttribute('aria-disabled', 'true'));
    expect(deleteBtn).toHaveAttribute('title', 'Unload the model before deleting a model.');
  });

  it('keeps library interactions and update checks enabled while a new model downloads', async () => {
    const alpha = 'models/alpha.gguf';
    const beta = 'models/beta.gguf';
    vi.mocked(api.isNativeRuntimeAvailable).mockReturnValue(true);
    vi.mocked(api.listModels).mockResolvedValue({
      models: [
        { name: 'alpha.gguf', path: alpha, size_mb: 10, is_vision: false },
        { name: 'beta.gguf', path: beta, size_mb: 20, is_vision: false },
      ],
      truncated: false,
    });
    vi.mocked(modelApi.hfCheckModelUpdates).mockResolvedValue([
      { path: alpha, supported: true, repository: 'owner/alpha', current_revision: 'a'.repeat(40), latest_revision: 'b'.repeat(40), update_available: true, changed_files: 1, removed_files: 0, download_bytes: 1024, reused_bytes: 2048 },
      { path: beta, supported: true, repository: 'owner/beta', current_revision: 'a'.repeat(40), latest_revision: 'c'.repeat(40), update_available: true, changed_files: 1, removed_files: 0, download_bytes: 1024, reused_bytes: 2048 },
    ]);
    act(() => {
      registerTask({
        id: 'model-download:new-model',
        kind: 'model-download',
        downloadKind: 'gguf',
        repoId: 'owner/new',
        filePath: 'models/new.gguf',
        label: 'new.gguf',
        interruptible: true,
        cancel: () => undefined,
      });
    });

    const store = createTestStore({ active_model: '', models_dir: 'models' });
    render(<I18nProvider initialLocale="en"><ModelsPanel store={store} /></I18nProvider>);

    const alphaSelect = await screen.findByRole('button', { name: 'Select alpha.gguf' });
    const alphaRow = within(alphaSelect.closest<HTMLElement>('[role="listitem"]')!);
    await waitFor(() => expect(rowCommand('alpha.gguf', 'Update')).not.toHaveAttribute('aria-disabled'));
    expect(alphaRow.getByText('New version')).toBeVisible();
    fireEvent.click(rowCommand('alpha.gguf', 'Show details'));
    expect(alphaRow.getByText(/Update available/)).toBeVisible();
    expect(alphaSelect).toBeEnabled();
    expect(alphaRow.getByRole('button', { name: 'Start: alpha.gguf' })).toBeEnabled();
    expect(rowCommand('alpha.gguf', 'Delete')).not.toHaveAttribute('aria-disabled');
    expect(screen.getByRole('button', { name: 'Change folder' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Rescan' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Check for updates' })).toBeEnabled();

    fireEvent.click(alphaRow.getByRole('button', { name: 'Start: alpha.gguf' }));
    await waitFor(() => expect(store.start).toHaveBeenCalledWith(expect.objectContaining({ active_model: alpha }), false));
  });

  it('disables only the updating row while other rows stay interactive', async () => {
    const alpha = 'models/alpha.gguf';
    const beta = 'models/beta.gguf';
    vi.mocked(api.isNativeRuntimeAvailable).mockReturnValue(true);
    vi.mocked(api.listModels).mockResolvedValue({
      models: [
        { name: 'alpha.gguf', path: alpha, size_mb: 10, is_vision: false },
        { name: 'beta.gguf', path: beta, size_mb: 20, is_vision: false },
      ],
      truncated: false,
    });
    vi.mocked(modelApi.hfCheckModelUpdates).mockResolvedValue([
      { path: alpha, supported: true, repository: 'owner/alpha', current_revision: 'a'.repeat(40), latest_revision: 'b'.repeat(40), update_available: true, changed_files: 1, removed_files: 0, download_bytes: 1024, reused_bytes: 2048 },
      { path: beta, supported: true, repository: 'owner/beta', current_revision: 'a'.repeat(40), latest_revision: 'c'.repeat(40), update_available: true, changed_files: 1, removed_files: 0, download_bytes: 1024, reused_bytes: 2048 },
    ]);
    act(() => {
      registerTask({
        id: 'model-download:upd-alpha',
        kind: 'model-download',
        downloadKind: 'update',
        repoId: 'owner/alpha',
        filePath: alpha,
        label: 'alpha.gguf',
        interruptible: true,
        cancel: () => undefined,
      });
    });

    const store = createTestStore({ active_model: '', models_dir: 'models' });
    render(<I18nProvider initialLocale="en"><ModelsPanel store={store} /></I18nProvider>);

    const alphaSelect = await screen.findByRole('button', { name: 'Select alpha.gguf' });
    const betaSelect = screen.getByRole('button', { name: 'Select beta.gguf' });
    const alphaRow = within(alphaSelect.closest<HTMLElement>('[role="listitem"]')!);
    const betaRow = within(betaSelect.closest<HTMLElement>('[role="listitem"]')!);

    await waitFor(() => expect(rowCommand('beta.gguf', 'Update')).not.toHaveAttribute('aria-disabled'));
    expect(alphaSelect).toBeDisabled();
    expect(alphaRow.queryByRole('button', { name: 'Start: alpha.gguf' })).not.toBeInTheDocument();
    expect(rowCommand('alpha.gguf', 'Update')).toHaveAttribute('aria-disabled', 'true');
    expect(rowCommand('alpha.gguf', 'Delete')).toHaveAttribute('aria-disabled', 'true');
    expect(alphaRow.getByText('Updating…')).toBeVisible();

    expect(betaSelect).toBeEnabled();
    expect(betaRow.getByRole('button', { name: 'Start: beta.gguf' })).toBeEnabled();
    expect(rowCommand('beta.gguf', 'Delete')).not.toHaveAttribute('aria-disabled');
    expect(screen.getByRole('button', { name: 'Change folder' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Rescan' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Check for updates' })).toBeEnabled();
  });
});

describe('model library status explanations', () => {
  it.each(['failed', 'crashed'] as const)('shows the original diagnostic after the model is %s without offering unload', state => {
    const store = createTestStore({ models_dir: '' });
    store.status = { state, error: 'Synthetic engine startup diagnostic' };
    render(<I18nProvider initialLocale="ko"><ModelsPanel store={store} /></I18nProvider>);
    expect(screen.getByRole('alert')).toHaveTextContent('Synthetic engine startup diagnostic');
    expect(screen.getByRole('alert')).toHaveTextContent(state === 'failed' ? '모델 실패' : '모델 비정상 종료');
    expect(screen.queryByRole('button', { name: '모델 언로드' })).toBeNull();
    expect(store.start).not.toHaveBeenCalled();
    expect(store.stop).not.toHaveBeenCalled();
  });

  it('does not present unavailable estimates as zero memory while a different engine is running', () => {
    const store = createTestStore({ models_dir: '', active_provider: 'custom.synthetic' });
    store.status = { state: 'running', model: 'synthetic-deployment.json', memory: {
      model_mb: 2048, context_mb: 0, kv_mb: 0, projector_mb: 0, adapters_mb: 0, total_mb: 0, source: 'unknown',
    } };
    const before = structuredClone(store.status.memory);
    render(<I18nProvider initialLocale="ko"><ModelsPanel store={store} /></I18nProvider>);
    expect(screen.getByText('메모리 예상값을 확인할 수 없습니다.')).toBeVisible();
    expect(screen.queryByText(/예상 메모리: 0/)).toBeNull();
    expect(store.status.memory).toEqual(before);
  });

  it('keeps a valid zero estimate distinct from unavailable and explains automatic and disabled settings', () => {
    const store = createTestStore({ models_dir: '' });
    store.status = { state: 'running', model: 'synthetic.gguf', memory: {
      model_mb: 0, context_mb: 0, kv_mb: 0, projector_mb: 0, adapters_mb: 0, total_mb: 0, source: 'metadata',
    }, lifecycle: { parallel: 0, sleep_idle_seconds: -1, request_timeout_seconds: 60, auto_unload_due: false, active_requests: 0, idle_seconds: 0 } };
    render(<I18nProvider initialLocale="ko"><ModelsPanel store={store} /></I18nProvider>);
    expect(screen.getByText('예상 메모리: 0 B')).toBeVisible();
    expect(screen.getByText('모델 0 B')).toBeVisible();
    expect(screen.getByText('KV 0 B')).toBeVisible();
    expect(screen.getByText('모델 정보 기준 추정')).toBeVisible();
    expect(screen.queryByText('메모리 예상값을 확인할 수 없습니다.')).toBeNull();
    expect(screen.getByText('슬롯: 자동')).toBeVisible();
    expect(screen.getByText('유휴 절전: 사용 안 함')).toBeVisible();
  });
});
