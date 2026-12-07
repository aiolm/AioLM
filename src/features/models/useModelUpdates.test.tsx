import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '../../shared/api/transport';
import { IpcError } from '../../shared/api/ipcError';
import type { ModelUpdateResult, ModelUpdateStatus } from '../../shared/api/models';
import { getTaskSnapshot, registerTask, removeTask } from '../../shared/state/taskRegistry';
import { MODEL_DOWNLOAD_TASK_ID } from '../../shared/state/modelDownloadTask';
import { MODEL_CATALOG_CHANGED } from '../model-settings/useModelCatalog';
import { useModelUpdates, type ModelUpdateCatalog } from './useModelUpdates';
import { defined } from '../../testing/assertDefined';

vi.mock('../../shared/api/transport', () => ({ invoke: vi.fn(), isNativeRuntimeAvailable: () => true }));
vi.mock('../../shared/lib/notifications', () => ({ notifyCompletion: vi.fn().mockResolvedValue(undefined) }));

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (cause: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

const catalog: ModelUpdateCatalog = { directory: '/synthetic/models', paths: ['/synthetic/models/model.gguf'] };
const modelPath = defined(catalog.paths[0]);
const available: ModelUpdateStatus = {
  path: modelPath, supported: true, repository: 'example/model', current_revision: 'a'.repeat(40),
  latest_revision: 'b'.repeat(40), update_available: true, changed_files: 1, removed_files: 0,
  download_bytes: 2048, reused_bytes: 4096,
};
const committed: ModelUpdateResult = {
  path: modelPath, revision: 'b'.repeat(40), downloaded_bytes: 2048, reused_bytes: 4096, updated_files: 1, removed_files: 0,
};
const initialProps = { active: true, directory: catalog.directory, catalog: catalog as ModelUpdateCatalog | null, isBlocked: () => false };

beforeEach(() => {
  vi.mocked(invoke).mockReset();
});
afterEach(() => {
  cleanup();
  for (const task of getTaskSnapshot()) removeTask(task.id);
});

describe('model update lifecycle', () => {
  it.each(['rescan', 'folder'])('discards a late lookup after a %s and hides status while inactive', async change => {
    const oldLookup = deferred<ModelUpdateStatus[]>();
    const nextLookup = deferred<ModelUpdateStatus[]>();
    vi.mocked(invoke).mockReturnValueOnce(oldLookup.promise).mockReturnValueOnce(nextLookup.promise);
    const { result, rerender } = renderHook(props => useModelUpdates(props), { initialProps });
    const replacement = change === 'folder'
      ? { directory: '/synthetic/other', paths: ['/synthetic/other/model.gguf'] }
      : { ...catalog, paths: [...catalog.paths] };
    rerender({ ...initialProps, directory: replacement.directory, catalog: replacement });
    await act(async () => oldLookup.resolve([available]));
    expect(result.current.statuses).toEqual({});
    expect(result.current.checking).toBe(true);
    const replacementPath = defined(replacement.paths[0]);
    await act(async () => nextLookup.resolve([{ ...available, path: replacementPath, update_available: false }]));
    expect(defined(result.current.statuses[replacementPath]).update_available).toBe(false);
    rerender({ ...initialProps, directory: replacement.directory, catalog: replacement, active: false });
    expect(result.current.statuses).toEqual({});
  });

  it('refreshes lookup failures and never starts an unconfirmed or blocked update', async () => {
    vi.mocked(invoke).mockRejectedValueOnce(new IpcError('unavailable', 'Network unavailable'))
      .mockResolvedValueOnce([{ ...available, update_available: false }])
      .mockResolvedValueOnce([available]);
    const { result, rerender } = renderHook(props => useModelUpdates(props), { initialProps });
    await waitFor(() => expect(result.current.lookupError).toBe('Network unavailable'));
    await act(async () => result.current.update(modelPath));
    act(() => result.current.refresh());
    await waitFor(() => expect(result.current.statuses[modelPath]?.update_available).toBe(false));
    await act(async () => result.current.update(modelPath));
    act(() => result.current.refresh());
    await waitFor(() => expect(result.current.statuses[modelPath]?.update_available).toBe(true));
    rerender({ ...initialProps, isBlocked: () => true });
    await act(async () => result.current.update(modelPath));
    expect(vi.mocked(invoke).mock.calls.every(([command]) => command === 'hf_check_model_updates')).toBe(true);
  });

  it('uses the confirmed revision, releases per-path updating after task removal, and refreshes only a committed model', async () => {
    const transfer = deferred<ModelUpdateResult>();
    vi.mocked(invoke).mockResolvedValueOnce([available]).mockReturnValueOnce(transfer.promise).mockResolvedValue([available]);
    const changed = vi.fn();
    window.addEventListener(MODEL_CATALOG_CHANGED, changed);
    try {
      const { result } = renderHook(() => useModelUpdates(initialProps));
      await waitFor(() => expect(result.current.checking).toBe(false));
      let updating!: Promise<void>;
      act(() => { updating = result.current.update(modelPath); });
      expect(result.current.isUpdating(modelPath)).toBe(true);
      const task = getTaskSnapshot()[0]!;
      expect(task.id.startsWith(`${MODEL_DOWNLOAD_TASK_ID}:`)).toBe(true);
      expect(task).toMatchObject({ label: 'model.gguf', received: 0, total: 2048, interruptible: true });
      const updateArgs = vi.mocked(invoke).mock.calls.find(([cmd]) => cmd === 'hf_update_model')?.[1];
      expect(updateArgs).toMatchObject({
        path: modelPath,
        modelsDir: catalog.directory,
        expectedRevision: 'b'.repeat(40),
      });
      expect(typeof updateArgs?.downloadId).toBe('string');
      act(() => removeTask(task.id));
      expect(result.current.isUpdating(modelPath)).toBe(true);
      await act(async () => { transfer.resolve(committed); await updating; });
      expect(result.current.isUpdating(modelPath)).toBe(false);
      expect(changed).toHaveBeenCalledTimes(1);
      expect(getTaskSnapshot()).toEqual([]);
    } finally { window.removeEventListener(MODEL_CATALOG_CHANGED, changed); }
  });

  it.each(['inactive', 'unmount'])('invalidates a committed model after %s without finishing a newer transfer', async exit => {
    const transfer = deferred<ModelUpdateResult>();
    vi.mocked(invoke).mockResolvedValueOnce([available]).mockReturnValueOnce(transfer.promise);
    const changed = vi.fn();
    window.addEventListener(MODEL_CATALOG_CHANGED, changed);
    try {
      const { result, unmount, rerender } = renderHook(props => useModelUpdates(props), { initialProps });
      await waitFor(() => expect(result.current.checking).toBe(false));
      let updating!: Promise<void>;
      act(() => { updating = result.current.update(modelPath); });
      const ownTaskId = getTaskSnapshot()[0]!.id;
      const cancelNew = vi.fn();
      await act(() => registerTask({ id: ownTaskId, kind: 'model-download', label: 'New transfer', interruptible: true, cancel: cancelNew }));
      if (exit === 'unmount') unmount();
      else rerender({ ...initialProps, active: false });
      await act(async () => { transfer.resolve(committed); await updating; });
      expect(changed).toHaveBeenCalledTimes(1);
      expect(getTaskSnapshot()[0]).toMatchObject({ label: 'New transfer', state: 'running', cancel: cancelNew });
    } finally { window.removeEventListener(MODEL_CATALOG_CHANGED, changed); }
  });

  it.each([
    { cause: new IpcError('internal', 'Checksum mismatch'), state: 'failed', error: 'Checksum mismatch' },
    { cause: new IpcError('cancelled', 'model download cancelled'), state: 'cancelled', error: undefined },
    { cause: new IpcError('cancelled', 'Transfer interrupted by request'), state: 'cancelled', error: undefined },
    { cause: new IpcError('internal', 'model download cancelled'), state: 'failed', error: 'model download cancelled' },
  ])('keeps catalog state intact after $state and allows checking again', async ({ cause, state, error }) => {
    const transfer = deferred<ModelUpdateResult>();
    vi.mocked(invoke).mockResolvedValueOnce([available]).mockReturnValueOnce(transfer.promise).mockResolvedValue([available]);
    const changed = vi.fn();
    window.addEventListener(MODEL_CATALOG_CHANGED, changed);
    try {
      const { result } = renderHook(() => useModelUpdates(initialProps));
      await waitFor(() => expect(result.current.checking).toBe(false));
      let updating!: Promise<void>;
      act(() => { updating = result.current.update(modelPath); });
      await act(async () => { transfer.reject(cause); await updating; });
      expect(result.current.updateErrorFor(modelPath)).toBe(error);
      expect(result.current.isUpdating(modelPath)).toBe(false);
      expect(changed).not.toHaveBeenCalled();
      expect(defined(getTaskSnapshot()[0]).state).toBe(state);
      act(() => result.current.refresh());
      expect(result.current.updateErrorFor(modelPath)).toBeUndefined();
      await waitFor(() => expect(result.current.checking).toBe(false));
    } finally { window.removeEventListener(MODEL_CATALOG_CHANGED, changed); }
  });

  it('retires stale update errors even when a replacement task is removed before React renders', async () => {
    const transfer = deferred<ModelUpdateResult>();
    vi.mocked(invoke).mockResolvedValueOnce([available]).mockReturnValueOnce(transfer.promise).mockResolvedValue([available]);
    const { result } = renderHook(() => useModelUpdates(initialProps));
    await waitFor(() => expect(result.current.checking).toBe(false));
    let updating!: Promise<void>;
    act(() => { updating = result.current.update(modelPath); });
    const ownTaskId = getTaskSnapshot()[0]!.id;
    act(() => {
      registerTask({ id: ownTaskId, kind: 'model-download', label: 'Replacement', interruptible: true, cancel: vi.fn() });
      removeTask(ownTaskId);
    });
    await act(async () => { transfer.reject(new IpcError('internal', 'Old transfer failed')); await updating; });
    expect(result.current.updateErrorFor(modelPath)).toBeUndefined();
    expect(result.current.isUpdating(modelPath)).toBe(false);
    expect(getTaskSnapshot()).toEqual([]);
  });

  it('uses the display name without local directories or part suffixes when updating split models', async () => {
    const splitPath = '/synthetic/models/Qwen-0001-of-0004.gguf';
    const splitCatalog: ModelUpdateCatalog = { directory: '/synthetic/models', paths: [splitPath] };
    const transfer = deferred<ModelUpdateResult>();
    vi.mocked(invoke)
      .mockResolvedValueOnce([{ ...available, path: splitPath }])
      .mockReturnValueOnce(transfer.promise)
      .mockResolvedValue([{ ...available, path: splitPath }]);
    const { result } = renderHook(() => useModelUpdates({ ...initialProps, catalog: splitCatalog }));
    await waitFor(() => expect(result.current.checking).toBe(false));
    let updating!: Promise<void>;
    act(() => { updating = result.current.update(splitPath); });
    expect(getTaskSnapshot()[0]).toMatchObject({ label: 'Qwen.gguf', filePath: splitPath });
    await act(async () => { transfer.resolve({ ...committed, path: splitPath }); await updating; });
  });

  it('updates two models concurrently and keeps a per-row failure across catalog rescans', async () => {
    const modelA = '/synthetic/models/alpha.gguf';
    const modelB = '/synthetic/models/beta.gguf';
    const twoCatalog: ModelUpdateCatalog = { directory: '/synthetic/models', paths: [modelA, modelB] };
    const transferA = deferred<ModelUpdateResult>();
    const transferB = deferred<ModelUpdateResult>();
    const statusA: ModelUpdateStatus = { ...available, path: modelA };
    const statusB: ModelUpdateStatus = { ...available, path: modelB };
    vi.mocked(invoke)
      .mockResolvedValueOnce([statusA, statusB])
      .mockReturnValueOnce(transferA.promise)
      .mockReturnValueOnce(transferB.promise)
      .mockResolvedValue([{ ...statusA, update_available: false }, statusB]);
    const { result, rerender } = renderHook(props => useModelUpdates(props), {
      initialProps: { ...initialProps, catalog: twoCatalog },
    });
    await waitFor(() => expect(result.current.checking).toBe(false));

    let updA!: Promise<void>;
    let updB!: Promise<void>;
    act(() => {
      updA = result.current.update(modelA);
      updB = result.current.update(modelB);
    });
    expect(result.current.isUpdating(modelA)).toBe(true);
    expect(result.current.isUpdating(modelB)).toBe(true);

    // Model A finishes and causes a rescan (new catalog object reference in the same folder).
    await act(async () => { transferA.resolve({ ...committed, path: modelA }); await updA; });
    rerender({ ...initialProps, catalog: { directory: '/synthetic/models', paths: [modelA, modelB] } });
    await waitFor(() => expect(result.current.checking).toBe(false));
    expect(result.current.isUpdating(modelA)).toBe(false);
    expect(result.current.isUpdating(modelB)).toBe(true);

    await act(async () => { transferB.reject(new IpcError('unavailable', 'Mirror offline')); await updB; });
    expect(result.current.isUpdating(modelB)).toBe(false);
    expect(result.current.updateErrorFor(modelA)).toBeUndefined();
    expect(result.current.updateErrorFor(modelB)).toBe('Mirror offline');

    act(() => result.current.dismissUpdateError(modelB));
    expect(result.current.updateErrorFor(modelB)).toBeUndefined();
  });

  it('keeps update lookups running while a new model download is active and normalizes Windows paths', async () => {
    vi.mocked(invoke).mockResolvedValueOnce([available]);
    act(() => {
      registerTask({
        id: 'model-download:dl-1',
        kind: 'model-download',
        downloadKind: 'gguf',
        filePath: '/synthetic/models/new.gguf',
        label: 'new.gguf',
        interruptible: true,
        cancel: vi.fn(),
      });
    });
    const { result } = renderHook(() => useModelUpdates(initialProps));
    await waitFor(() => expect(result.current.checking).toBe(false));
    expect(result.current.statuses[modelPath]?.update_available).toBe(true);
    expect(result.current.isUpdating(modelPath)).toBe(false);

    act(() => {
      registerTask({
        id: 'model-download:upd-win',
        kind: 'model-download',
        downloadKind: 'update',
        filePath: 'C:\\Models\\Example.gguf',
        label: 'Example.gguf',
        interruptible: true,
        cancel: vi.fn(),
      });
    });
    expect(result.current.isUpdating('c:/models/example.gguf')).toBe(true);
  });
});
