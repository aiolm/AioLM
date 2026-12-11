import { describe, expect, it, vi, beforeEach, afterEach, type Mock } from 'vitest';
import { act, fireEvent, render, screen, waitFor, cleanup, within } from '@testing-library/react';
import { createElement } from 'react';
import ProviderEnvironments from './ProviderEnvironments';
import { I18nProvider, useI18n } from '../../../shared/i18n/i18n';
import * as api from '../../../shared/api/index';
import { notifyCompletion } from '../../../shared/lib/notifications';
import { getTaskSnapshot, removeTask } from '../../../shared/state/taskRegistry';
import TaskStrip from '../../../shared/ui/TaskStrip';
import { defaultPreferences, savePreferences } from '../../../shared/config/preferences';
import { testConfig } from '../../../testing/appStore';
import { IpcError } from '../../../shared/api/ipcError';

vi.mock('../../../shared/lib/notifications', () => ({ notifyCompletion: vi.fn(async () => undefined) }));

const progressListeners: Array<(progress: api.ProviderInstallProgress) => void> = [];

vi.mock('../../../shared/api/index', () => ({
  isNativeRuntimeAvailable: vi.fn(() => false),
  onProviderInstallProgress: vi.fn(),
  providerCatalog: vi.fn(),
  providerRuntimes: vi.fn(),
  providerInstall: vi.fn(),
  providerRegister: vi.fn(),
  providerRemove: vi.fn(),
  providerPortableExport: vi.fn(),
  providerPortableImport: vi.fn(),
  rtCancel: vi.fn(),
  runtimeLabel: (runtime: { version?: string; id: string }) => runtime.version ?? runtime.id,
}));

const mocked = api as unknown as Record<
  | 'isNativeRuntimeAvailable' | 'onProviderInstallProgress' | 'providerCatalog'
  | 'providerRuntimes' | 'providerInstall' | 'providerRegister' | 'providerRemove'
  | 'providerPortableExport' | 'providerPortableImport' | 'rtCancel',
  Mock
>;

const catalog = (overrides = {}) => ([
  {
    id: 'vllm', engine: 'vllm', server: 'vllm', managed_version: '0.31.0',
    managed_variant: null,
    availability: { supported: true, detail: '' },
    options: [],
    ...overrides,
  },
]);

const runtime = (overrides = {}) => ({
  provider: 'vllm', id: 'portable-0-31-0-synthetic', engine: 'vllm', server: 'vllm',
  version: '0.31.0', accelerator: 'cpu', installation: 'managed',
  location: '/synthetic/runtime', available: true, problems: [],
  ...overrides,
});

function renderPanel(resourcesInUse = false, onBusyChange?: (busy: boolean) => void, backgroundTasks = false) {
  const panel = createElement(ProviderEnvironments, { active: true, resourcesInUse, onBusyChange });
  return render(createElement(I18nProvider, {
    initialLocale: 'en',
    children: backgroundTasks ? createElement('div', null, createElement(TaskStrip), panel) : panel,
  }));
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  progressListeners.length = 0;
  mocked.isNativeRuntimeAvailable.mockReturnValue(false);
  mocked.onProviderInstallProgress.mockImplementation(async (handler: (progress: api.ProviderInstallProgress) => void) => {
    progressListeners.push(handler);
    return () => {
      const index = progressListeners.indexOf(handler);
      if (index >= 0) progressListeners.splice(index, 1);
    };
  });
  mocked.providerCatalog.mockResolvedValue(catalog());
  mocked.providerRuntimes.mockResolvedValue([runtime()]);
  mocked.rtCancel.mockResolvedValue(undefined);
});

afterEach(() => {
  cleanup();
  for (const task of getTaskSnapshot()) removeTask(task.id);
});

const exportButton = () => screen.findByRole('button', { name: 'Export Python runtime bundle' });
// Provider-scoped labels stay distinct from the llama panel's runtime bundle
// buttons, which keep the generic wording.
const importButton = () => screen.findByRole('button', { name: 'Import Python runtime bundle' });
const importButtonNow = () => screen.getByRole('button', { name: 'Import Python runtime bundle' });
const environmentTask = () => getTaskSnapshot().find(task => task.id === 'provider-environment-operation');

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => { resolve = resolvePromise; reject = rejectPromise; });
  return { promise, resolve, reject };
}

describe('provider runtime removal', () => {
  it('waits for approval, names managed file removal, and returns focus without deleting on Cancel', async () => {
    renderPanel();
    const remove = await screen.findByRole('button', { name: 'Remove' });
    remove.focus();
    fireEvent.click(remove);
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('portable-0-31-0-synthetic');
    expect(dialog).toHaveTextContent(/installation files.*removed/i);
    expect(mocked.providerRemove).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(mocked.providerRemove).not.toHaveBeenCalled();
    expect(remove).toHaveFocus();
    fireEvent.click(remove);
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(mocked.providerRemove).toHaveBeenCalledExactlyOnceWith('vllm', 'portable-0-31-0-synthetic'));
  });

  it('explains external registration-only removal and identifies exact saved references without clearing them', async () => {
    mocked.providerRuntimes.mockResolvedValue([runtime({ installation: 'external' })]);
    const cfg: api.AppConfig = { ...testConfig, active_provider: 'vllm', active_runtime: 'portable-0-31-0-synthetic',
      sessions: [{ id: 'worker', name: 'Translation worker', enabled: true,
        models: { primary_model: '/synthetic/chat', mmproj: '', draft_model: '' },
        gpu: { gpu_ids: [], split_mode: 'none', tensor_split: [] },
        execution: { active_provider: 'vllm', active_runtime: 'portable-0-31-0-synthetic' } }],
      settings_profiles: { version: 1, revision: 1, legacy_imported: false, entries: [
        { id: 'selected', provider: 'vllm', name: 'Selected runtime profile', scope: 'global', revision: 1, settings: { active_runtime: 'portable-0-31-0-synthetic' } },
        { id: 'other', provider: 'mlx-vlm', name: 'Other provider profile', scope: 'global', revision: 1, settings: { active_runtime: 'portable-0-31-0-synthetic' } },
      ], applied: {
        'session:worker': { provider: 'vllm', model: '/synthetic/chat', system_prompt: '', settings: { active_runtime: 'portable-0-31-0-synthetic' } },
        'provider:vllm:model:/synthetic/embedding': { provider: 'vllm', model: '/synthetic/embedding', system_prompt: '', settings: { active_runtime: 'portable-0-31-0-synthetic' } },
      } } };
    const before = structuredClone(cfg);
    render(<I18nProvider initialLocale="en"><ProviderEnvironments active cfg={cfg} /></I18nProvider>);
    fireEvent.click(await screen.findByRole('button', { name: 'Remove' }));
    const dialog = screen.getByRole('dialog');
    expect(dialog).toHaveTextContent(/only.*registration.*removed/i);
    expect(dialog).toHaveTextContent(/installation files.*not.*deleted/i);
    expect(dialog).toHaveTextContent('Translation worker');
    expect(within(dialog).getAllByText(/Translation worker/)).toHaveLength(1);
    expect(dialog).toHaveTextContent('Default execution');
    expect(dialog).toHaveTextContent('Selected runtime profile');
    expect(dialog).toHaveTextContent('embedding');
    expect(dialog).not.toHaveTextContent('Other provider profile');
    expect(dialog).toHaveTextContent(/Saved runtime selections are preserved but become unavailable/);
    expect(mocked.providerRemove).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(mocked.providerRemove).toHaveBeenCalledExactlyOnceWith('vllm', 'portable-0-31-0-synthetic'));
    expect(cfg).toEqual(before);
  });

  it('intentionally removes without a dialog when destructive confirmation is disabled', async () => {
    savePreferences({ ...defaultPreferences(), advanced: { confirmDestructiveActions: false } });
    renderPanel();
    fireEvent.click(await screen.findByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(mocked.providerRemove).toHaveBeenCalledExactlyOnceWith('vllm', 'portable-0-31-0-synthetic'));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('installs with AioLM\'s own Python by default and keeps a self-installed Python behind the advanced section', async () => {
    mocked.providerInstall.mockResolvedValue(runtime());
    renderPanel();
    expect(await screen.findByText(/AioLM sets up Python and the runtime in an isolated environment/)).toBeVisible();
    expect(screen.getByRole('textbox', { name: 'Python executable path' })).not.toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Install vLLM 0.31.0' }));
    await waitFor(() => expect(mocked.providerInstall).toHaveBeenCalledExactlyOnceWith('vllm'));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Install vLLM 0.31.0' })).toBeEnabled());

    fireEvent.click(screen.getByText('Use a Python I installed myself'));
    expect(screen.getByRole('button', { name: 'Install with this Python' })).toBeDisabled();
    fireEvent.change(screen.getByRole('textbox', { name: 'Python executable path' }), { target: { value: ' /synthetic/python3 ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Install with this Python' }));
    await waitFor(() => expect(mocked.providerInstall).toHaveBeenLastCalledWith('vllm', '/synthetic/python3'));
  });

  it('removes an installed runtime while a new environment downloads, but not during an export', async () => {
    savePreferences({ ...defaultPreferences(), advanced: { confirmDestructiveActions: false } });
    const install = deferred<api.PortableRuntimeManifest>();
    mocked.providerInstall.mockReturnValue(install.promise);
    renderPanel();
    fireEvent.click(await screen.findByRole('button', { name: 'Install vLLM 0.31.0' }));
    await waitFor(() => expect(mocked.providerInstall).toHaveBeenCalledOnce());
    const remove = screen.getByRole('button', { name: 'Remove' });
    expect(remove).toBeEnabled();
    fireEvent.click(remove);
    await waitFor(() => expect(mocked.providerRemove).toHaveBeenCalledExactlyOnceWith('vllm', 'portable-0-31-0-synthetic'));
    // The install keeps running and still owns its cancel.
    expect(environmentTask()?.state).toBe('running');
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeVisible();
    install.reject(new Error('stopped'));
    await waitFor(() => expect(environmentTask()?.state).toBe('failed'));

    const exported = deferred<api.PortableExportInfo>();
    mocked.providerPortableExport.mockReturnValue(exported.promise);
    fireEvent.click(await exportButton());
    await waitFor(() => expect(mocked.providerPortableExport).toHaveBeenCalledOnce());
    expect(screen.getByRole('button', { name: 'Remove' })).toBeDisabled();
    exported.reject(new Error('stopped'));
  });

  it('removes while another runtime downloads elsewhere, unless that work is exclusive', async () => {
    const panel = (removalBlocked: boolean) => <I18nProvider initialLocale="en"><ProviderEnvironments active operationBusy removalBlocked={removalBlocked} /></I18nProvider>;
    const view = render(panel(false));
    expect(await screen.findByRole('button', { name: 'Remove' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Import Python runtime bundle' })).toBeDisabled();
    view.rerender(panel(true));
    expect(screen.getByRole('button', { name: 'Remove' })).toBeDisabled();
  });

  it('does not remove after approval if a model session became busy while confirmation was open', async () => {
    const panel = (resourcesInUse: boolean) => <I18nProvider initialLocale="en"><ProviderEnvironments active resourcesInUse={resourcesInUse} /></I18nProvider>;
    const view = render(panel(false));
    fireEvent.click(await screen.findByRole('button', { name: 'Remove' }));
    view.rerender(panel(true));
    const confirm = within(screen.getByRole('dialog')).getByRole('button', { name: 'Remove' });
    expect(confirm).toBeDisabled();
    fireEvent.click(confirm);
    expect(mocked.providerRemove).not.toHaveBeenCalled();
  });
});

describe('provider portable import/export', () => {
  it('explains the model-session lock before submitting runtime changes or transfers', async () => {
    renderPanel(true);
    await screen.findByText('0.31.0 (portable-0-31-0-synthetic) · cpu · Installed by AioLM');
    fireEvent.click(screen.getByText('Use a Python I installed myself'));
    fireEvent.change(screen.getByRole('textbox', { name: 'Python executable path' }), { target: { value: '/synthetic/python' } });
    const actions = ['Install vLLM 0.31.0', 'Install with this Python', 'Register existing Python environment', 'Remove', 'Export Python runtime bundle', 'Import Python runtime bundle'];
    for (const name of actions) {
      const button = screen.getByRole('button', { name });
      expect(button).toBeDisabled();
      fireEvent.click(button);
    }
    expect(screen.getByText('Unload all model sessions before changing or transferring runtimes.')).toBeVisible();
    for (const command of ['providerInstall', 'providerRegister', 'providerRemove', 'providerPortableExport', 'providerPortableImport'] as const) {
      expect(mocked[command]).not.toHaveBeenCalled();
    }
  });

  it('exports through IPC and reports the archive path and digest', async () => {
    mocked.providerPortableExport.mockResolvedValue({
      path: '/synthetic/aiolm-vllm-portable.zip', provider: 'vllm',
      runtime_id: 'portable-0-31-0-synthetic', variant: 'standard', version: '0.31.0',
      archive_sha256: 'synthetic-digest', bytes: 128, wheels: 6,
    });
    renderPanel();
    const providerRuntimes = await screen.findByRole('group', { name: 'vLLM · Runtime' });
    expect(within(providerRuntimes).getByText('0.31.0 (portable-0-31-0-synthetic) · cpu · Installed by AioLM')).toBeVisible();
    fireEvent.click(within(providerRuntimes).getByRole('button', { name: 'Export Python runtime bundle' }));
    await waitFor(() => expect(mocked.providerPortableExport).toHaveBeenCalledWith('vllm', 'portable-0-31-0-synthetic'));
    await screen.findByTestId('portable-result');
    expect(screen.getByTestId('portable-result').textContent).toContain('/synthetic/aiolm-vllm-portable.zip');
    expect(screen.getByTestId('portable-result').textContent).toContain('synthetic-digest');
    expect(notifyCompletion).not.toHaveBeenCalled();
  });

  it('imports through IPC and refreshes the runtime list', async () => {
    mocked.providerPortableImport.mockResolvedValue({ provider: 'vllm', id: 'portable-0-31-0-new', kind: 'managed', python: '/synthetic/new' });
    mocked.providerRuntimes
      .mockResolvedValueOnce([runtime()])
      .mockResolvedValueOnce([runtime(), runtime({ id: 'portable-0-31-0-new', version: '0.31.0-new' })]);
    renderPanel();
    fireEvent.click(await importButton());
    await waitFor(() => expect(mocked.providerPortableImport).toHaveBeenCalled());
    await screen.findByTestId('portable-result');
    expect(screen.getByTestId('portable-result').textContent).toContain('portable-0-31-0-new');
    await waitFor(() => expect(mocked.providerRuntimes.mock.calls.length).toBeGreaterThanOrEqual(2));
    await screen.findByText('0.31.0-new (portable-0-31-0-new) · cpu · Installed by AioLM');
    expect(notifyCompletion).not.toHaveBeenCalled();
  });

  it('mounts export failures as an error banner without a result', async () => {
    mocked.providerPortableExport.mockRejectedValue(new Error('portable bundle was built for linux but this host is windows'));
    renderPanel();
    fireEvent.click(await exportButton());
    await waitFor(() => expect(mocked.providerPortableExport).toHaveBeenCalled());
    await screen.findByText(/was built for linux/);
    expect(screen.queryByTestId('portable-result')).toBeNull();
  });

  it('mounts import failures and keeps the existing list', async () => {
    mocked.providerPortableImport.mockRejectedValue(new Error('wheel synthetic.whl failed its SHA-256 check'));
    renderPanel();
    await screen.findByText('0.31.0 (portable-0-31-0-synthetic) · cpu · Installed by AioLM');
    fireEvent.click(await importButton());
    await waitFor(() => expect(mocked.providerPortableImport).toHaveBeenCalled());
    await screen.findByText(/SHA-256/);
    expect(screen.queryByTestId('portable-result')).toBeNull();
    expect(screen.getByText('0.31.0 (portable-0-31-0-synthetic) · cpu · Installed by AioLM')).toBeTruthy();
  });

  it('locks concurrent operations while one is in flight', async () => {
    let release!: (value: unknown) => void;
    mocked.providerPortableImport.mockImplementation(() => new Promise(resolve => { release = resolve; }));
    renderPanel();
    fireEvent.click(await importButton());
    await waitFor(() => expect(mocked.providerPortableImport).toHaveBeenCalledTimes(1));
    // Portable operations register task cancellation like installs do.
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeEnabled();
    fireEvent.click(importButtonNow());
    fireEvent.click(importButtonNow());
    expect(mocked.providerPortableImport).toHaveBeenCalledTimes(1);
    release({ provider: 'vllm', id: 'portable-0-31-0-new', kind: 'managed', python: '/synthetic/new' });
    await screen.findByTestId('portable-result');
  });

  it('disables repeated cancellation while the backend finishes cleanup and keeps runtime actions locked', async () => {
    const operation = deferred<unknown>();
    const cancellation = deferred<void>();
    const onBusyChange = vi.fn();
    mocked.providerPortableImport.mockReturnValue(operation.promise);
    mocked.rtCancel.mockReturnValue(cancellation.promise);
    renderPanel(false, onBusyChange);
    fireEvent.click(await importButton());
    const cancelButton = await screen.findByRole('button', { name: 'Cancel' });
    fireEvent.click(cancelButton);
    expect(environmentTask()?.state).toBe('cancelling');
    expect(screen.getByRole('button', { name: 'Cancelling' })).toBeDisabled();
    fireEvent.click(cancelButton);
    expect(mocked.rtCancel).toHaveBeenCalledTimes(1);
    await act(async () => cancellation.resolve());
    expect(screen.getByRole('button', { name: 'Cancelling' })).toBeDisabled();
    expect(importButtonNow()).toBeDisabled();
    expect(onBusyChange).toHaveBeenLastCalledWith(true);
    await act(async () => operation.reject(new IpcError('cancelled', 'portable runtime operation cancelled')));
    expect(environmentTask()?.state).toBe('cancelled');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(importButtonNow()).toBeEnabled();
    expect(onBusyChange).toHaveBeenLastCalledWith(false);
    expect(notifyCompletion).not.toHaveBeenCalled();
  });

  it.each([
    ['export', 'No archive destination selected'],
    ['import', 'No archive source selected'],
  ])('leaves a dismissed %s picker cancelled without an error banner', async (operation, message) => {
    mocked[operation === 'export' ? 'providerPortableExport' : 'providerPortableImport'].mockRejectedValue(new IpcError('cancelled', message));
    renderPanel();
    fireEvent.click(await (operation === 'export' ? exportButton() : importButton()));
    await waitFor(() => expect(environmentTask()?.state).toBe('cancelled'));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByTestId('portable-result')).toBeNull();
    expect(notifyCompletion).not.toHaveBeenCalled();
  });

  it.each([
    new IpcError('internal', 'wheel installation failed: dependency resolution cancelled by an upstream error'),
    new IpcError('internal', 'portable runtime import cancelled'),
    new Error('portable runtime import cancelled'),
  ])('keeps a real bundle failure visible regardless of cancellation wording: %s', async cause => {
    mocked.providerPortableImport.mockRejectedValue(cause);
    renderPanel();
    fireEvent.click(await importButton());
    expect(await screen.findByRole('alert')).toHaveTextContent(cause.message);
    expect(environmentTask()?.state).toBe('failed');
    expect(notifyCompletion).not.toHaveBeenCalled();
  });

  it('reports a cancellation request failure while keeping the active operation locked', async () => {
    const operation = deferred<unknown>();
    mocked.providerPortableImport.mockReturnValue(operation.promise);
    mocked.rtCancel.mockRejectedValueOnce('synthetic cancellation IPC unavailable');
    renderPanel();
    fireEvent.click(await importButton());
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('synthetic cancellation IPC unavailable');
    expect(importButtonNow()).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(mocked.rtCancel).toHaveBeenCalledTimes(2);
    await act(async () => operation.reject(new IpcError('cancelled', 'portable runtime operation cancelled')));
    expect(environmentTask()?.state).toBe('cancelled');
    expect(importButtonNow()).toBeEnabled();
  });

  it('does not apply a late cancellation request error to a later runtime operation', async () => {
    const firstOperation = deferred<unknown>();
    const nextOperation = deferred<unknown>();
    const cancellation = deferred<void>();
    mocked.providerPortableImport.mockReturnValueOnce(firstOperation.promise).mockReturnValueOnce(nextOperation.promise);
    mocked.rtCancel.mockReturnValue(cancellation.promise);
    renderPanel();
    fireEvent.click(await importButton());
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
    await act(async () => firstOperation.reject(new IpcError('cancelled', 'portable runtime operation cancelled')));
    fireEvent.click(importButtonNow());
    await act(async () => cancellation.reject('synthetic late cancellation IPC error'));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(environmentTask()?.state).toBe('running');
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeEnabled();
    expect(importButtonNow()).toBeDisabled();
    await act(async () => nextOperation.resolve({ provider: 'vllm', id: 'portable-0-31-0-next' }));
    expect(environmentTask()?.state).toBe('completed');
  });

  it('keeps globally cancelled work active and retryable after its cancellation request fails', async () => {
    const operation = deferred<unknown>();
    const onBusyChange = vi.fn();
    mocked.providerPortableImport.mockReturnValue(operation.promise);
    mocked.rtCancel.mockRejectedValueOnce('synthetic global cancellation IPC unavailable');
    renderPanel(false, onBusyChange, true);
    fireEvent.click(await importButton());
    const strip = within(screen.getByRole('complementary', { name: 'Background tasks' }));
    fireEvent.click(strip.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(environmentTask()?.state).toBe('running'));
    expect(strip.getByText(/synthetic global cancellation IPC unavailable/)).toBeVisible();
    expect(screen.getByRole('alert')).toHaveTextContent('synthetic global cancellation IPC unavailable');
    expect(importButtonNow()).toBeDisabled();
    expect(onBusyChange).toHaveBeenLastCalledWith(true);
    fireEvent.click(strip.getByRole('button', { name: 'Cancel' }));
    expect(mocked.rtCancel).toHaveBeenCalledTimes(2);
    await act(async () => undefined);
    expect(environmentTask()?.state).toBe('cancelling');
    expect(strip.getByRole('button', { name: 'Cancelling' })).toBeDisabled();
    expect(importButtonNow()).toBeDisabled();
    await act(async () => operation.reject(new IpcError('cancelled', 'portable runtime operation cancelled')));
    expect(environmentTask()?.state).toBe('cancelled');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(importButtonNow()).toBeEnabled();
    expect(onBusyChange).toHaveBeenLastCalledWith(false);
  });

  it('does not let a global cancellation rejection replace the next operation with a failed task', async () => {
    const firstOperation = deferred<unknown>();
    const nextOperation = deferred<unknown>();
    const cancellation = deferred<void>();
    mocked.providerPortableImport.mockReturnValueOnce(firstOperation.promise).mockReturnValueOnce(nextOperation.promise);
    mocked.rtCancel.mockReturnValue(cancellation.promise);
    renderPanel(false, undefined, true);
    fireEvent.click(await importButton());
    const strip = within(screen.getByRole('complementary', { name: 'Background tasks' }));
    fireEvent.click(strip.getByRole('button', { name: 'Cancel' }));
    await act(async () => firstOperation.reject(new IpcError('cancelled', 'portable runtime operation cancelled')));
    fireEvent.click(importButtonNow());
    await act(async () => cancellation.reject('synthetic previous cancellation IPC error'));
    expect(environmentTask()?.state).toBe('running');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(strip.getByRole('button', { name: 'Cancel' })).toBeEnabled();
    expect(importButtonNow()).toBeDisabled();
    expect(mocked.rtCancel).toHaveBeenCalledTimes(1);
    await act(async () => nextOperation.resolve({ provider: 'vllm', id: 'portable-0-31-0-next' }));
    expect(environmentTask()?.state).toBe('completed');
  });

  it('ignores a retained cancellation callback from an earlier operation without cancelling the new one', async () => {
    const firstOperation = deferred<unknown>();
    const nextOperation = deferred<unknown>();
    mocked.providerPortableImport.mockReturnValueOnce(firstOperation.promise).mockReturnValueOnce(nextOperation.promise);
    renderPanel(false, undefined, true);
    fireEvent.click(await importButton());
    const previousCancel = environmentTask()?.cancel;
    expect(previousCancel).toBeDefined();
    await act(async () => firstOperation.reject(new IpcError('cancelled', 'portable runtime operation cancelled')));
    fireEvent.click(importButtonNow());
    await act(async () => previousCancel?.());
    expect(mocked.rtCancel).not.toHaveBeenCalled();
    expect(environmentTask()?.state).toBe('running');
    const strip = within(screen.getByRole('complementary', { name: 'Background tasks' }));
    fireEvent.click(strip.getByRole('button', { name: 'Cancel' }));
    expect(mocked.rtCancel).toHaveBeenCalledTimes(1);
    expect(environmentTask()?.state).toBe('cancelling');
    await act(async () => previousCancel?.());
    expect(mocked.rtCancel).toHaveBeenCalledTimes(1);
    await act(async () => nextOperation.reject(new IpcError('cancelled', 'portable runtime operation cancelled')));
    expect(environmentTask()?.state).toBe('cancelled');
  });
});

describe('provider environment installation', () => {
  it('announces a completed installation as a download', async () => {
    mocked.providerInstall.mockResolvedValue(runtime());
    renderPanel();
    fireEvent.click(await screen.findByRole('button', { name: 'Install vLLM 0.31.0' }));
    await waitFor(() => expect(environmentTask()?.state).toBe('completed'));
    expect(vi.mocked(notifyCompletion).mock.calls).toEqual([['download']]);
  });

  it.each(['runtime installation cancelled', 'runtime probe cancelled', 'Installation stopped at your request'])('shows typed %s as cancellation without an error banner', async message => {
    mocked.providerInstall.mockRejectedValue(new IpcError('cancelled', message));
    renderPanel();
    fireEvent.click(await screen.findByRole('button', { name: 'Install vLLM 0.31.0' }));
    await waitFor(() => expect(environmentTask()?.state).toBe('cancelled'));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(notifyCompletion).not.toHaveBeenCalled();
  });

  it('translates provider-install-progress phases while keeping the raw progress line intact', async () => {
    mocked.isNativeRuntimeAvailable.mockReturnValue(true);
    const install = deferred<unknown>();
    mocked.providerInstall.mockReturnValue(install.promise);
    render(createElement(I18nProvider, { initialLocale: 'ko', children: createElement(ProviderEnvironments, { active: true }) }));
    fireEvent.click(await screen.findByRole('button', { name: 'vLLM 0.31.0 설치' }));
    await waitFor(() => expect(progressListeners.length).toBeGreaterThan(0));
    act(() => {
      for (const listener of progressListeners) listener({ provider: 'vllm', id: 'synthetic', phase: 'preparing', line: 'Creating isolated venv' });
    });
    expect(screen.getByRole('status')).toHaveTextContent('준비 중: Creating isolated venv');
    expect(environmentTask()).toMatchObject({ phase: '준비 중', detail: 'Creating isolated venv' });
    await act(async () => install.resolve(runtime()));
    expect(environmentTask()?.state).toBe('completed');
  });

  it('keeps the progress subscription across locale changes and translates subsequent progress in the current locale', async () => {
    function LocaleSwitch() {
      const { setLocale } = useI18n();
      return <button onClick={() => setLocale('ko')}>Switch locale</button>;
    }
    mocked.isNativeRuntimeAvailable.mockReturnValue(true);
    const install = deferred<unknown>();
    mocked.providerInstall.mockReturnValue(install.promise);
    render(<I18nProvider initialLocale="en"><LocaleSwitch /><ProviderEnvironments active /></I18nProvider>);
    fireEvent.click(await screen.findByRole('button', { name: 'Install vLLM 0.31.0' }));
    await waitFor(() => expect(progressListeners).toHaveLength(1));
    const subscriptions = mocked.onProviderInstallProgress.mock.calls.length;
    fireEvent.click(screen.getByRole('button', { name: 'Switch locale' }));
    expect(mocked.onProviderInstallProgress).toHaveBeenCalledTimes(subscriptions);
    act(() => {
      for (const listener of progressListeners) listener({ provider: 'vllm', id: 'synthetic', phase: 'preparing', line: 'Creating isolated venv' });
    });
    expect(screen.getByRole('status')).toHaveTextContent('준비 중: Creating isolated venv');
    await act(async () => install.resolve(runtime()));
  });

  it('ignores a listener rejection after the panel becomes inactive', async () => {
    mocked.isNativeRuntimeAvailable.mockReturnValue(true);
    const subscription = deferred<() => void>();
    mocked.onProviderInstallProgress.mockReturnValue(subscription.promise);
    const { rerender } = render(<I18nProvider initialLocale="en"><ProviderEnvironments active /></I18nProvider>);
    await waitFor(() => expect(mocked.onProviderInstallProgress).toHaveBeenCalledOnce());
    rerender(<I18nProvider initialLocale="en"><ProviderEnvironments active={false} /></I18nProvider>);
    await act(async () => subscription.reject({ message: 'Synthetic listener unavailable' }));
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('shows structured native installation failures as readable text', async () => {
    mocked.providerInstall.mockRejectedValue(new IpcError('internal', 'Synthetic installation failure'));
    renderPanel();
    fireEvent.click(await screen.findByRole('button', { name: 'Install vLLM 0.31.0' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Synthetic installation failure');
    expect(screen.getByRole('alert')).not.toHaveTextContent('[object Object]');
  });
});
