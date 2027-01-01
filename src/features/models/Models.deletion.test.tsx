import { useRef, useState } from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as api from '@/shared/api/index';
import { IpcError } from '@/shared/api/ipcError';
import type { AppConfig, ModelDeletionPlan } from '@/shared/api/types';
import type { AppStore } from '@/shared/state/store';
import { createConfigSaveQueue, type ConfigSaveOptions } from '@/shared/state/configSaveQueue';
import { I18nProvider } from '@/shared/i18n/i18n';
import { testConfig } from '@/testing/appStore';
import { getTaskSnapshot, registerTask, removeTask } from '@/shared/state/taskRegistry';
import { defined } from '@/testing/assertDefined';
import ModelsPanel from './Models';
import { findRowCommand, rowCommand } from '@/testing/modelRow';

vi.mock('@/shared/api/index', async importOriginal => ({
  ...await importOriginal<typeof import('@/shared/api/index')>(),
  isNativeRuntimeAvailable: vi.fn(() => true),
  listModels: vi.fn(), cancelModelScan: vi.fn(async () => undefined),
  sessionList: vi.fn(async () => []), deleteModel: vi.fn(), modelDeletionPlan: vi.fn(),
  beginModelDeletion: vi.fn(async () => 'journal-1'), finishModelDeletion: vi.fn(async () => undefined),
}));

const alpha = '/models/alpha.gguf';
const beta = '/models/beta.gguf';
const bindingRefusal = 'select another model/projector/draft before deleting the active file';
const translatedRefusal = 'This model is selected in your settings. Choose another model, projector or draft model before deleting it.';
const confirmLabel = /^(Delete model|Release and delete)$/;

/** The backend reads the saved file, so the plan is computed from what was last saved. */
function planFor(saved: AppConfig, path: string): ModelDeletionPlan {
  const bound = (value: string) => value === path ? value : null;
  return {
    active_model: bound(saved.active_model), mmproj: bound(saved.mmproj), spec_draft_model: bound(saved.spec_draft_model),
    api_listed_models: [], sessions: [], profile_applications: [], profile_settings: [], profile_entries: [],
  };
}
const catalog = [alpha, beta].map(path => ({ path, name: path.split('/').pop()!, size_mb: 1, is_vision: false }));

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(complete => { resolve = complete; });
  return { promise, resolve };
}

function fixture(activeModel = alpha, failure?: Error, pauseAfterGuard = false, extra: Partial<AppConfig> = {}) {
  const initial: AppConfig = { ...structuredClone(testConfig), models_dir: '/models', active_model: activeModel, ctx_size: 8192, temperature: 0.35, ...extra };
  let saved = structuredClone(initial);
  const writes: AppConfig[] = [];
  const guardReads: AppConfig[] = [];
  const removed = new Set<string>();
  const writesAtNativeCall: number[] = [];
  const entry = deferred();
  const guarded = deferred();
  const completion = deferred();
  let nextSaveResponse: { started: ReturnType<typeof deferred>; response: ReturnType<typeof deferred> } | undefined;
  let nextSaveFailure: Error | undefined;
  const saveOptions: (ConfigSaveOptions | undefined)[] = [];
  vi.mocked(api.listModels).mockImplementation(async () => ({ models: catalog.filter(model => !removed.has(model.path)), truncated: false }));
  vi.mocked(api.modelDeletionPlan).mockImplementation(async path => planFor(saved, path));
  vi.mocked(api.deleteModel).mockImplementation(async path => {
    writesAtNativeCall.push(writes.length);
    await entry.promise;
    const current = structuredClone(saved);
    guardReads.push(current);
    if ([current.active_model, current.mmproj, current.spec_draft_model].includes(path)) throw new Error(bindingRefusal);
    guarded.resolve();
    if (pauseAfterGuard) await completion.promise;
    if (failure) throw failure;
    removed.add(path);
  });

  function View() {
    const [cfg, setCfg] = useState(initial);
    const current = useRef(cfg);
    const [updateConfig] = useState(() => createConfigSaveQueue<AppConfig>(
      () => current.current,
      next => { current.current = next; setCfg(next); },
      async (next, options) => {
        const failure = nextSaveFailure;
        nextSaveFailure = undefined;
        if (failure) throw failure;
        saved = structuredClone(next);
        writes.push(structuredClone(next));
        saveOptions.push(options);
        const held = nextSaveResponse;
        nextSaveResponse = undefined;
        if (held) {
          held.started.resolve();
          await held.response.promise;
        }
        return structuredClone(next);
      },
      error => { throw error; },
    ));
    const store: AppStore = {
      cfg, status: { state: 'stopped' }, busy: false,
      bootState: 'ready', bootError: null, actionError: null, statusPollError: null,
      getConfig: () => current.current, getConfigRevision: () => writes.length + 1,
      updateConfig, loadConfig: async () => { const latest = structuredClone(saved); current.current = latest; setCfg(latest); }, refreshStatus: async () => undefined,
      start: async () => '', stop: async () => undefined,
      clearActionError: () => undefined, clearErrors: () => undefined,
    };
    return <I18nProvider initialLocale="en">
      <output data-testid="saved-model-config">{JSON.stringify(cfg)}</output>
      <ModelsPanel store={store} compact onSelectModel={async model => { await updateConfig({ active_model: model.path }); }} />
    </I18nProvider>;
  }

  return {
    initial, View, writes, saveOptions, writesAtNativeCall, guardReads, removed, saved: () => structuredClone(saved), release: entry.resolve,
    guarded: guarded.promise, complete: completion.resolve,
    holdNextSaveResponse() {
      const hold = { started: deferred(), response: deferred() };
      nextSaveResponse = hold;
      return { started: hold.started.promise, release: hold.response.resolve };
    },
    failNextSave(error: Error) { nextSaveFailure = error; },
    simulateExternalSave(patch: Partial<AppConfig>) { saved = { ...saved, ...patch }; },
  };
}

/** The first native deletion request, to wait for whatever it settles with. */
function firstDeletion(): Promise<void> {
  const result = defined(vi.mocked(api.deleteModel).mock.results[0]);
  if (result.type !== 'return') throw new Error('Expected deleteModel to return a promise');
  return result.value;
}

async function beginAlphaDeletion() {
  const remove = await findRowCommand('alpha.gguf', 'Delete');
  await waitFor(() => expect(remove).not.toHaveAttribute('aria-disabled'));
  fireEvent.click(remove);
  fireEvent.click(await screen.findByRole('button', { name: confirmLabel }));
  await waitFor(() => expect(api.deleteModel).toHaveBeenCalledOnce());
  await waitFor(() => expect(screen.queryByRole('button', { name: confirmLabel })).not.toBeInTheDocument());
}

async function selectBeta() {
  const select = screen.getByRole('button', { name: 'Load: beta.gguf' });
  expect(select).toBeEnabled();
  fireEvent.click(select);
  await waitFor(() => expect(JSON.parse(screen.getByTestId('saved-model-config').textContent)).toMatchObject({ active_model: beta }));
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  vi.mocked(api.isNativeRuntimeAvailable).mockReturnValue(true);
  vi.mocked(api.sessionList).mockResolvedValue([]);
});

describe('model deletion beside downloads', () => {
  const download = (filePath: string, downloadKind: 'gguf' | 'update') => registerTask({
    id: `model-download:`, kind: 'model-download', downloadKind, label: filePath, filePath,
    repoId: 'synthetic/repo', interruptible: true, pausable: true, cancel: () => undefined,
  });
  afterEach(() => { act(() => { for (const task of getTaskSnapshot()) removeTask(task.id); }); });

  it('deletes a library model while another model downloads', async () => {
    const f = fixture(beta);
    render(<f.View />);
    act(() => { download('synthetic/other.gguf', 'gguf'); });
    await beginAlphaDeletion();
    await act(async () => { f.release(); await f.guarded; });
    await waitFor(() => expect(f.removed).toEqual(new Set([alpha])));
  });

  it('blocks deletion only for the updating model while allowing other models to be deleted', async () => {
    const f = fixture(beta);
    render(<f.View />);
    act(() => { download(alpha, 'update'); });
    const updating = await findRowCommand('alpha.gguf', 'Delete');
    const sibling = rowCommand('beta.gguf', 'Delete');
    await waitFor(() => expect(updating).toHaveAttribute('aria-disabled', 'true'));
    expect(updating).toHaveAttribute('title', 'Wait for the model update to finish before deleting it.');
    expect(sibling).not.toHaveAttribute('aria-disabled');

    // Unrelated beta can be deleted while alpha is updating.
    fireEvent.click(sibling);
    fireEvent.click(await screen.findByRole('button', { name: confirmLabel }));
    await waitFor(() => expect(api.deleteModel).toHaveBeenCalledOnce());
    await act(async () => { f.release(); await f.guarded; });
    await waitFor(() => expect(f.removed).toEqual(new Set([beta])));

    act(() => { removeTask(`model-download:`); });
    await waitFor(() => expect(updating).not.toHaveAttribute('aria-disabled'));
  });

  it('allows deleting an unrelated model while the default server runs and blocks models used as primary or draft', async () => {
    const draft = '/models/draft.gguf';
    const extraCatalog = [...catalog, { path: draft, name: 'draft.gguf', size_mb: 1, is_vision: false }];
    const f = fixture(alpha);
    vi.mocked(api.listModels).mockResolvedValue({ models: extraCatalog, truncated: false });
    const store: AppStore = {
      cfg: { ...f.initial, active_model: alpha, spec_draft_model: draft },
      status: {
        state: 'running',
        model: alpha,
        execution: { active_model: alpha, spec_draft_model: draft },
      },
      busy: false,
      bootState: 'ready', bootError: null, actionError: null, statusPollError: null,
      getConfig: () => ({ ...f.initial, active_model: alpha, spec_draft_model: draft }),
      getConfigRevision: () => 1,
      updateConfig: async () => f.initial,
      loadConfig: async () => undefined,
      refreshStatus: async () => undefined,
      start: async () => '', stop: async () => undefined,
      clearActionError: () => undefined, clearErrors: () => undefined,
    };
    render(<I18nProvider initialLocale="en"><ModelsPanel store={store} compact /></I18nProvider>);

    const alphaDelete = await findRowCommand('alpha.gguf', 'Delete');
    const draftDelete = rowCommand('draft.gguf', 'Delete');
    const betaDelete = rowCommand('beta.gguf', 'Delete');
    expect(alphaDelete).toHaveAttribute('aria-disabled', 'true');
    expect(alphaDelete).toHaveAttribute('title', 'Unload the model before deleting a model.');
    expect(draftDelete).toHaveAttribute('aria-disabled', 'true');
    expect(draftDelete).toHaveAttribute('title', 'Unload the model before deleting a model.');
    expect(betaDelete).not.toHaveAttribute('aria-disabled');

    fireEvent.click(betaDelete);
    fireEvent.click(await screen.findByRole('button', { name: 'Delete model' }));
    await waitFor(() => expect(api.deleteModel).toHaveBeenCalledWith(beta, undefined, 'journal-1'));
    await act(async () => { f.release(); await firstDeletion(); });
  });

  it.each(['starting', 'stopping'] as const)('deletes an unrelated model while the default model is %s and keeps that model protected', async state => {
    const f = fixture(alpha);
    const store: AppStore = {
      cfg: f.initial, status: { state, model: alpha }, busy: true,
      bootState: 'ready', bootError: null, actionError: null, statusPollError: null,
      getConfig: () => f.initial, getConfigRevision: () => 1,
      updateConfig: async () => f.initial, loadConfig: async () => undefined, refreshStatus: async () => undefined,
      start: async () => '', stop: async () => undefined,
      clearActionError: () => undefined, clearErrors: () => undefined,
    };
    render(<I18nProvider initialLocale="en"><ModelsPanel store={store} compact /></I18nProvider>);
    const alphaDelete = await findRowCommand('alpha.gguf', 'Delete');
    const betaDelete = rowCommand('beta.gguf', 'Delete');
    await waitFor(() => expect(betaDelete).not.toHaveAttribute('aria-disabled'));
    expect(alphaDelete).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(betaDelete);
    fireEvent.click(await screen.findByRole('button', { name: 'Delete model' }));
    await waitFor(() => expect(api.deleteModel).toHaveBeenCalledWith(beta, undefined, 'journal-1'));
    await act(async () => { f.release(); await firstDeletion(); });
  });

  it('translates active update and download deletion refusals', async () => {
    const { deletionRefusal } = await import('./copy/modelDeletionCopy');
    expect(deletionRefusal('wait for the active model update to finish before deleting this model', 'en'))
      .toBe('Wait for the active model update to finish before deleting this model.');
    expect(deletionRefusal('wait for the active model update to finish before deleting this model', 'ko'))
      .toBe('진행 중인 모델 업데이트가 끝난 뒤 이 모델을 삭제하세요.');
    expect(deletionRefusal('stop or discard the active download before deleting this model', 'en'))
      .toBe('Stop or discard the active download before deleting this model.');
    expect(deletionRefusal('stop or discard the active download before deleting this model', 'ko'))
      .toBe('진행 중인 다운로드를 중지하거나 폐기한 뒤 이 모델을 삭제하세요.');
  });
});

describe('model deletion and current saved selection', () => {
  it('confirms what a release changes and saves it before the native deletion starts', async () => {
    const f = fixture(); render(<f.View />);
    const remove = await findRowCommand('alpha.gguf', 'Delete');
    await waitFor(() => expect(remove).not.toHaveAttribute('aria-disabled'));
    fireEvent.click(remove);
    const dialog = await screen.findByRole('dialog', { name: 'Release the selection and delete?' });
    await waitFor(() => expect(dialog).toBeVisible());
    expect(within(dialog).getByText('The default model selection is cleared.')).toBeVisible();
    expect(api.deleteModel).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Release and delete' }));
    await waitFor(() => expect(api.deleteModel).toHaveBeenCalledOnce());
    const released = { ...f.initial, active_model: '' };
    expect(f.writes).toEqual([released]);
    expect(f.writesAtNativeCall).toEqual([1]);
    await act(async () => { f.release(); await defined(vi.mocked(api.deleteModel).mock.results[0]).value; });
    await waitFor(() => expect(screen.queryByRole('button', { name: 'More actions: alpha.gguf' })).not.toBeInTheDocument());
    expect(f.guardReads).toEqual([released]);
    expect(f.removed).toEqual(new Set([alpha]));
    expect(f.saved()).toEqual(released);
    expect(f.writes).toEqual([released]);
  });

  it('preserves a newer saved selection when deferred native deletion enters after that selection', async () => {
    const f = fixture(); render(<f.View />);
    await beginAlphaDeletion();
    expect(f.guardReads).toEqual([]);
    await selectBeta();
    await waitFor(() => expect(f.writes).toHaveLength(2));
    const selected = f.saved();
    expect(selected).toEqual({ ...f.initial, active_model: beta });
    await act(async () => { f.release(); await defined(vi.mocked(api.deleteModel).mock.results[0]).value; });
    await waitFor(() => expect(screen.queryByRole('button', { name: 'More actions: alpha.gguf' })).not.toBeInTheDocument());
    expect(f.guardReads).toEqual([selected]);
    expect(f.removed.has(alpha)).toBe(true);
    expect(f.saved()).toEqual(selected);
    expect(f.writes).toEqual([{ ...f.initial, active_model: '' }, selected]);
    expect(JSON.parse(screen.getByTestId('saved-model-config').textContent)).toEqual(selected);
  });

  it('restores the released selection when the deletion fails before removing anything', async () => {
    const f = fixture(alpha, new IpcError('busy', 'Synthetic refusal')); render(<f.View />);
    await beginAlphaDeletion();
    await act(async () => { f.release(); await firstDeletion().catch(() => undefined); });
    expect(await screen.findByText(/Synthetic refusal/)).toBeVisible();
    await waitFor(() => expect(f.saved()).toEqual(f.initial));
    expect(f.writes).toEqual([{ ...f.initial, active_model: '' }, f.initial]);
    expect(f.removed.size).toBe(0);
  });

  it('keeps the selection released when the deletion failed after removing a file', async () => {
    const f = fixture(alpha, new IpcError('internal', 'Synthetic partial deletion', 'deletion_incomplete')); render(<f.View />);
    await beginAlphaDeletion();
    await act(async () => { f.release(); await firstDeletion().catch(() => undefined); });
    expect(await screen.findByText(/Synthetic partial deletion/)).toBeVisible();
    expect(f.writes).toEqual([{ ...f.initial, active_model: '' }]);
    expect(f.saved()).toEqual({ ...f.initial, active_model: '' });
  });

  it('preserves an already saved different selection when deleting an unbound model', async () => {
    const f = fixture(beta); render(<f.View />);
    await beginAlphaDeletion();
    await act(async () => { f.release(); await defined(vi.mocked(api.deleteModel).mock.results[0]).value; });
    await waitFor(() => expect(screen.queryByRole('button', { name: 'More actions: alpha.gguf' })).not.toBeInTheDocument());
    expect(f.guardReads).toEqual([f.initial]);
    expect(f.removed.has(alpha)).toBe(true);
    expect(f.writes).toEqual([]);
    expect(f.saved()).toEqual(f.initial);
  });

  it('keeps a newer saved selection instead of restoring the old one when the deletion fails', async () => {
    const f = fixture(alpha, new Error('Synthetic delete failed')); render(<f.View />);
    await beginAlphaDeletion();
    await selectBeta();
    await waitFor(() => expect(f.writes).toHaveLength(2));
    const selected = f.saved();
    await act(async () => { f.release(); await firstDeletion().catch(() => undefined); });
    expect(await screen.findByText(/Synthetic delete failed/)).toBeVisible();
    expect(f.guardReads).toEqual([selected]);
    expect(f.removed.size).toBe(0);
    expect(f.saved()).toEqual(selected);
    expect(f.writes).toEqual([{ ...f.initial, active_model: '' }, selected]);
  });

  it('preserves a choice queued before deletion cleanup reaches the save queue', async () => {
    const f = fixture(alpha, undefined, true); render(<f.View />);
    await beginAlphaDeletion();
    await selectBeta();
    await act(async () => { f.release(); await f.guarded; });
    expect(f.guardReads).toEqual([{ ...f.initial, active_model: beta }]);

    // Deletion has already accepted an unbound file. A separate config save
    // can commit while its native work/response remains outstanding.
    const held = f.holdNextSaveResponse();
    fireEvent.click(screen.getByRole('button', { name: 'Load: alpha.gguf' }));
    await act(async () => { await held.started; });
    expect(f.saved()).toEqual(f.initial);
    fireEvent.click(screen.getByRole('button', { name: 'Load: beta.gguf' }));
    expect(JSON.parse(screen.getByTestId('saved-model-config').textContent)).toMatchObject({ active_model: alpha });

    await act(async () => { f.complete(); await defined(vi.mocked(api.deleteModel).mock.results[0]).value; });
    expect(f.removed.has(alpha)).toBe(true);
    await act(async () => { held.release(); });
    await waitFor(() => expect(screen.queryByRole('button', { name: 'More actions: alpha.gguf' })).not.toBeInTheDocument());
    const selected = { ...f.initial, active_model: beta };
    await waitFor(() => expect(f.saved()).toEqual(selected));
    expect(JSON.parse(screen.getByTestId('saved-model-config').textContent)).toEqual(selected);
  });

  it('clears a selection made again while the deletion ran once the file is gone', async () => {
    const f = fixture(alpha, undefined, true); render(<f.View />);
    await beginAlphaDeletion();
    await selectBeta();
    await act(async () => { f.release(); await f.guarded; });
    expect(f.guardReads).toEqual([{ ...f.initial, active_model: beta }]);
    const held = f.holdNextSaveResponse();
    fireEvent.click(screen.getByRole('button', { name: 'Load: alpha.gguf' }));
    await act(async () => { await held.started; });
    expect(f.saved()).toEqual(f.initial);

    await act(async () => { f.complete(); await defined(vi.mocked(api.deleteModel).mock.results[0]).value; });
    await act(async () => { held.release(); });
    await waitFor(() => expect(screen.queryByRole('button', { name: 'More actions: alpha.gguf' })).not.toBeInTheDocument());
    await waitFor(() => expect(f.saved()).toEqual({ ...f.initial, active_model: '' }));
    expect(f.removed.has(alpha)).toBe(true);
  });
});

describe('confirming a deletion that only cleans references', () => {
  it('asks to delete and update settings without speaking of a released selection', async () => {
    const f = fixture(beta, undefined, false, { api_listed_models: [alpha] });
    vi.mocked(api.modelDeletionPlan).mockImplementationOnce(async path => ({ ...planFor(f.saved(), path), api_listed_models: [alpha] }));
    render(<f.View />);
    const remove = await findRowCommand('alpha.gguf', 'Delete');
    await waitFor(() => expect(remove).not.toHaveAttribute('aria-disabled'));
    fireEvent.click(remove);
    // The title is in the document before an effect opens the dialog.
    const title = await screen.findByText('Delete the model and update your settings?');
    await waitFor(() => expect(title).toBeVisible());
    expect(screen.getByText('It is removed from the models the external API lists.')).toBeVisible();
    expect(screen.getByText('The file is removed permanently.')).toBeVisible();
    expect(screen.queryByText(/selection is not restored/)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Release and delete' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Delete model' })).toBeVisible();
  });
});

describe('model deletion record', () => {
  async function confirmAlphaDeletion() {
    const remove = await findRowCommand('alpha.gguf', 'Delete');
    await waitFor(() => expect(remove).not.toHaveAttribute('aria-disabled'));
    fireEvent.click(remove);
    fireEvent.click(await screen.findByRole('button', { name: confirmLabel }));
  }

  it('records the deletion before the release, tags the release save with it and drops it after the cleanup', async () => {
    const f = fixture();
    const writesAtRecord: number[] = [];
    vi.mocked(api.beginModelDeletion).mockImplementationOnce(async () => { writesAtRecord.push(f.writes.length); return 'journal-1'; });
    render(<f.View />);
    await beginAlphaDeletion();
    expect(api.beginModelDeletion).toHaveBeenCalledWith(alpha, undefined, planFor(f.initial, alpha));
    expect(writesAtRecord).toEqual([0]);
    expect(f.writes).toEqual([{ ...f.initial, active_model: '' }]);
    expect(f.saveOptions).toEqual([{ deletionRecord: 'journal-1' }]);
    expect(api.deleteModel).toHaveBeenCalledWith(alpha, undefined, 'journal-1');
    expect(api.finishModelDeletion).not.toHaveBeenCalled();
    await act(async () => { f.release(); await firstDeletion(); });
    await waitFor(() => expect(api.finishModelDeletion).toHaveBeenCalledWith('journal-1'));
    // Only the release save speaks for the record.
    expect(f.saveOptions.slice(1).every(options => options === undefined)).toBe(true);
  });

  it('changes nothing when the deletion cannot be recorded', async () => {
    const f = fixture();
    vi.mocked(api.beginModelDeletion).mockRejectedValueOnce(new Error('Synthetic record failure'));
    render(<f.View />);
    await confirmAlphaDeletion();
    expect(await screen.findByText(/Synthetic record failure/)).toBeVisible();
    expect(f.writes).toEqual([]);
    expect(api.deleteModel).not.toHaveBeenCalled();
    expect(api.finishModelDeletion).not.toHaveBeenCalled();
  });

  it('keeps the record for the next start when the release save fails, and deletes nothing', async () => {
    const f = fixture();
    f.failNextSave(new Error('Synthetic release failure'));
    render(<f.View />);
    await confirmAlphaDeletion();
    expect(await screen.findByText(/Synthetic release failure/)).toBeVisible();
    expect(api.beginModelDeletion).toHaveBeenCalledOnce();
    expect(f.saved()).toEqual(f.initial);
    expect(api.deleteModel).not.toHaveBeenCalled();
    expect(api.finishModelDeletion).not.toHaveBeenCalled();
  });

  it('drops the record once a refused deletion has its selection back', async () => {
    const f = fixture(alpha, new IpcError('busy', 'Synthetic refusal')); render(<f.View />);
    await beginAlphaDeletion();
    await act(async () => { f.release(); await firstDeletion().catch(() => undefined); });
    await waitFor(() => expect(f.saved()).toEqual(f.initial));
    await waitFor(() => expect(api.finishModelDeletion).toHaveBeenCalledWith('journal-1'));
  });

  it('keeps the record for the next start when the selection cannot be put back', async () => {
    const f = fixture(alpha, new IpcError('busy', 'Synthetic refusal')); render(<f.View />);
    await beginAlphaDeletion();
    f.failNextSave(new Error('Synthetic save failure'));
    await act(async () => { f.release(); await firstDeletion().catch(() => undefined); });
    expect(await screen.findByText(/Synthetic refusal/)).toBeVisible();
    expect(f.saved()).toEqual({ ...f.initial, active_model: '' });
    expect(api.finishModelDeletion).not.toHaveBeenCalled();
  });

  it('drops the record of a deletion that stopped part way without restoring the selection', async () => {
    const f = fixture(alpha, new IpcError('internal', 'Synthetic partial deletion', 'deletion_incomplete')); render(<f.View />);
    await beginAlphaDeletion();
    await act(async () => { f.release(); await firstDeletion().catch(() => undefined); });
    await waitFor(() => expect(api.finishModelDeletion).toHaveBeenCalledWith('journal-1'));
    expect(f.writes).toEqual([{ ...f.initial, active_model: '' }]);
  });

  it('records a deletion with nothing to release and keeps it when the cleanup save fails', async () => {
    const f = fixture(beta, undefined, false, { api_listed_models: [alpha, beta] });
    vi.mocked(api.modelDeletionPlan).mockImplementationOnce(async path => ({ ...planFor(f.saved(), path), api_listed_models: [alpha] }));
    f.failNextSave(new Error('Synthetic save failure'));
    render(<f.View />);
    await beginAlphaDeletion();
    expect(api.beginModelDeletion).toHaveBeenCalledWith(alpha, undefined, expect.objectContaining({ api_listed_models: [alpha] }));
    await act(async () => { f.release(); await firstDeletion(); });
    expect(await screen.findByText(/AioLM tries again the next time it starts/)).toBeVisible();
    expect(f.removed.has(alpha)).toBe(true);
    expect(f.saved()).toEqual(f.initial);
    expect(api.finishModelDeletion).not.toHaveBeenCalled();
  });
});

type PendingDeleteOutcome = 'success' | 'failure' | 'disposed';
function pendingDeleteCompletion() {
  let resolve!: (outcome: PendingDeleteOutcome) => void;
  const promise = new Promise<PendingDeleteOutcome>(complete => { resolve = complete; });
  return { promise, resolve };
}

function pendingDeletionFixture() {
  const initial: AppConfig = { ...structuredClone(testConfig), models_dir: '/models', active_model: alpha, ctx_size: 8192, temperature: 0.35 };
  let saved = structuredClone(initial);
  let disposed = false;
  const writes: AppConfig[] = [];
  const removed = new Set<string>();
  const guardReads: Array<{ path: string; config: AppConfig }> = [];
  const requests: Array<{
    path: string; shards: string[] | undefined;
    entry: ReturnType<typeof deferred>;
    guarded: ReturnType<typeof deferred>;
    completion: ReturnType<typeof pendingDeleteCompletion>;
    native: Promise<void>;
  }> = [];

  vi.mocked(api.listModels).mockImplementation(async () => ({ models: catalog.filter(model => !removed.has(model.path)), truncated: false }));
  vi.mocked(api.modelDeletionPlan).mockImplementation(async path => planFor(saved, path));
  vi.mocked(api.deleteModel).mockImplementation((path, shards) => {
    // Every invocation owns a request; the boundary must expose duplicates.
    const entry = deferred();
    const guarded = deferred();
    const completion = pendingDeleteCompletion();
    const native = (async () => {
      try {
        await entry.promise;
        if (disposed) throw new Error('Synthetic pending deletion disposed');
        const current = structuredClone(saved);
        guardReads.push({ path, config: current });
        if ([current.active_model, current.mmproj, current.spec_draft_model].includes(path)) throw new Error(bindingRefusal);
        guarded.resolve();
        const outcome = await completion.promise;
        if (disposed || outcome === 'disposed') throw new Error('Synthetic pending deletion disposed');
        if (outcome === 'failure') throw new Error('Synthetic pending delete failed');
        removed.add(path);
      } finally {
        // Refusal/disposal also settles the handshake and unused completion.
        guarded.resolve();
        completion.resolve('disposed');
      }
    })();
    requests.push({ path, shards, entry, guarded, completion, native });
    // Attach a rejection observer immediately, including early-assertion cleanup.
    void native.catch(() => undefined);
    return native;
  });

  function View() {
    const [cfg, setCfg] = useState(initial);
    const current = useRef(cfg);
    const [updateConfig] = useState(() => createConfigSaveQueue<AppConfig>(
      () => current.current,
      next => { current.current = next; setCfg(next); },
      async next => { saved = structuredClone(next); writes.push(structuredClone(next)); return structuredClone(next); },
      error => { throw error; },
    ));
    const store: AppStore = {
      cfg, status: { state: 'stopped' }, busy: false,
      bootState: 'ready', bootError: null, actionError: null, statusPollError: null,
      getConfig: () => current.current, getConfigRevision: () => writes.length + 1,
      updateConfig, loadConfig: async () => { const latest = structuredClone(saved); current.current = latest; setCfg(latest); }, refreshStatus: async () => undefined,
      start: async () => '', stop: async () => undefined,
      clearActionError: () => undefined, clearErrors: () => undefined,
    };
    return <I18nProvider initialLocale="en">
      <output data-testid="saved-model-config">{JSON.stringify(cfg)}</output>
      <ModelsPanel store={store} compact onSelectModel={async model => { await updateConfig({ active_model: model.path }); }} />
    </I18nProvider>;
  }

  return {
    initial, View, requests, writes, removed, guardReads,
    saved: () => structuredClone(saved),
    async dispose() {
      disposed = true;
      for (const request of requests) { request.entry.resolve(); request.completion.resolve('disposed'); }
      await Promise.allSettled(requests.map(request => request.native));
    },
  };
}

async function withPendingDeletionFixture(run: (f: ReturnType<typeof pendingDeletionFixture>) => Promise<void>) {
  const f = pendingDeletionFixture();
  const view = render(<f.View />);
  try { await run(f); }
  finally {
    // Unmount cancels product scan/poll subscriptions before reaping every issued request.
    view.unmount();
    await act(async () => { await f.dispose(); });
  }
}

async function confirmPendingDeletion(path: string) {
  const name = path.split('/').pop()!;
  const remove = await findRowCommand(`${name}`, 'Delete');
  await waitFor(() => expect(remove).not.toHaveAttribute('aria-disabled'));
  fireEvent.click(remove);
  fireEvent.click(await screen.findByRole('button', { name: confirmLabel }));
  await waitFor(() => expect(screen.queryByRole('button', { name: confirmLabel })).not.toBeInTheDocument());
}

describe('model deletion request ownership', () => {
  it('issues one same-path request before native entry and preserves a newer saved selection', async () => {
    await withPendingDeletionFixture(async f => {
      await confirmPendingDeletion(alpha);
      await waitFor(() => expect(api.deleteModel).toHaveBeenCalledTimes(1));
      expect(f.requests).toHaveLength(1);
      expect(f.guardReads).toEqual([]);
      await confirmPendingDeletion(alpha);
      await confirmPendingDeletion(alpha);
      // These are actual repeated component confirmations, before any delivery.
      expect(api.deleteModel).toHaveBeenCalledTimes(1);
      expect(f.requests).toHaveLength(1);
      expect(f.guardReads).toEqual([]);
      await selectBeta();
      await waitFor(() => expect(f.writes).toHaveLength(2));
      const released = { ...f.initial, active_model: '' };
      const selected = { ...f.initial, active_model: beta };
      expect(f.saved()).toEqual(selected);
      const request = defined(f.requests[0]);
      await act(async () => { request.entry.resolve(); await request.guarded.promise; });
      expect(f.guardReads).toEqual([{ path: alpha, config: selected }]);
      await act(async () => { request.completion.resolve('success'); await request.native; });
      await waitFor(() => expect(screen.queryByRole('button', { name: 'More actions: alpha.gguf' })).not.toBeInTheDocument());
      expect(f.removed).toEqual(new Set([alpha]));
      expect(f.saved()).toEqual(selected);
      expect(JSON.parse(screen.getByTestId('saved-model-config').textContent)).toEqual(selected);
      expect(f.writes).toEqual([released, selected]);
    });
  });

  it('keeps ownership through accepted native work and allows another card selection', async () => {
    await withPendingDeletionFixture(async f => {
      await confirmPendingDeletion(alpha);
      await selectBeta();
      await waitFor(() => expect(f.requests).toHaveLength(1));
      const request = defined(f.requests[0]);
      await act(async () => { request.entry.resolve(); await request.guarded.promise; });
      await confirmPendingDeletion(alpha);
      expect(api.deleteModel).toHaveBeenCalledTimes(1);
      // The accepted deletion remains pending, but selection is still available.
      const select = screen.getByRole('button', { name: 'Load: beta.gguf' });
      expect(select).toBeEnabled();
      fireEvent.click(select);
      await waitFor(() => expect(f.writes).toHaveLength(3));
      const selected = { ...f.initial, active_model: beta };
      await act(async () => { request.completion.resolve('failure'); await request.native.catch(() => undefined); });
      expect(await screen.findByText(/Synthetic pending delete failed/)).toBeVisible();
      expect(f.saved()).toEqual(selected);
      // The newer selection is kept rather than the released one being restored.
      expect(f.writes).toEqual([{ ...f.initial, active_model: '' }, selected, selected]);
      expect(f.removed.size).toBe(0);
    });
  });

  it('allows a same-path retry after native failure without losing the saved selection', async () => {
    await withPendingDeletionFixture(async f => {
      await confirmPendingDeletion(alpha);
      await selectBeta();
      const selected = { ...f.initial, active_model: beta };
      await waitFor(() => expect(f.requests).toHaveLength(1));
      const first = defined(f.requests[0]);
      await act(async () => { first.entry.resolve(); await first.guarded.promise; });
      await act(async () => { first.completion.resolve('failure'); await first.native.catch(() => undefined); });
      expect(await screen.findByText(/Synthetic pending delete failed/)).toBeVisible();
      await confirmPendingDeletion(alpha);
      await waitFor(() => expect(api.deleteModel).toHaveBeenCalledTimes(2));
      expect(f.requests.map(request => request.path)).toEqual([alpha, alpha]);
      const retry = defined(f.requests[1]);
      await act(async () => { retry.entry.resolve(); await retry.guarded.promise; });
      await act(async () => { retry.completion.resolve('success'); await retry.native; });
      await waitFor(() => expect(screen.queryByRole('button', { name: 'More actions: alpha.gguf' })).not.toBeInTheDocument());
      expect(f.guardReads).toEqual([{ path: alpha, config: selected }, { path: alpha, config: selected }]);
      expect(f.saved()).toEqual(selected);
      expect(f.writes).toEqual([{ ...f.initial, active_model: '' }, selected]);
      expect(f.removed).toEqual(new Set([alpha]));
    });
  });

  it('refuses a target selected again after its release while another deletion finishes', async () => {
    await withPendingDeletionFixture(async f => {
      await confirmPendingDeletion(alpha);
      await selectBeta();
      await confirmPendingDeletion(beta);
      await waitFor(() => expect(api.deleteModel).toHaveBeenCalledTimes(2));
      expect(f.requests.map(request => request.path)).toEqual([alpha, beta]);
      // Beta was released, then chosen again before its deletion entered.
      await selectBeta();
      const released = { ...f.initial, active_model: '' };
      const selected = { ...f.initial, active_model: beta };
      await waitFor(() => expect(f.writes).toEqual([released, selected, released, selected]));
      const bound = defined(f.requests[1]);
      await act(async () => { bound.entry.resolve(); await bound.native.catch(() => undefined); });
      expect(await screen.findByText(new RegExp(translatedRefusal))).toBeVisible();
      expect(f.guardReads).toEqual([{ path: beta, config: selected }]);
      expect(f.removed.size).toBe(0);
      const first = defined(f.requests[0]);
      await act(async () => { first.entry.resolve(); await first.guarded.promise; });
      await act(async () => { first.completion.resolve('success'); await first.native; });
      await waitFor(() => expect(screen.queryByRole('button', { name: 'More actions: alpha.gguf' })).not.toBeInTheDocument());
      expect(rowCommand('beta.gguf', 'Delete')).not.toHaveAttribute('aria-disabled');
      expect(f.removed).toEqual(new Set([alpha]));
      expect(f.saved()).toEqual(selected);
      expect(f.writes).toEqual([released, selected, released, selected]);
    });
  });

  it('releases ownership after a refusal so a later retry can proceed', async () => {
    await withPendingDeletionFixture(async f => {
      await confirmPendingDeletion(alpha);
      await waitFor(() => expect(f.requests).toHaveLength(1));
      // Alpha is chosen again before its deletion enters, so the backend refuses.
      fireEvent.click(screen.getByRole('button', { name: 'Load: alpha.gguf' }));
      await waitFor(() => expect(f.writes).toHaveLength(2));
      const first = defined(f.requests[0]);
      await act(async () => { first.entry.resolve(); await first.native.catch(() => undefined); });
      expect(await screen.findByText(new RegExp(translatedRefusal))).toBeVisible();
      expect(f.guardReads).toEqual([{ path: alpha, config: f.initial }]);
      expect(f.removed.size).toBe(0);
      await selectBeta();
      await confirmPendingDeletion(alpha);
      await waitFor(() => expect(api.deleteModel).toHaveBeenCalledTimes(2));
      const retry = defined(f.requests[1]);
      await act(async () => { retry.entry.resolve(); await retry.guarded.promise; });
      await act(async () => { retry.completion.resolve('success'); await retry.native; });
      await waitFor(() => expect(screen.queryByRole('button', { name: 'More actions: alpha.gguf' })).not.toBeInTheDocument());
      const selected = { ...f.initial, active_model: beta };
      expect(f.saved()).toEqual(selected);
      expect(f.writes).toEqual([{ ...f.initial, active_model: '' }, f.initial, selected]);
      expect(f.removed).toEqual(new Set([alpha]));
    });
  });

  it('completes model deletion when clearing cached execution state fails and marks transitioning sessions busy', async () => {
    const setItemDescriptor: TypedPropertyDescriptor<Storage["setItem"]> | undefined = Object.getOwnPropertyDescriptor(Storage.prototype, 'setItem');
    const originalSetItem = setItemDescriptor?.value;
    if (!originalSetItem) throw new Error('The native storage implementation is unavailable');
    const storageSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key, value) {
      if (key === 'aiolm-model-execution') throw new DOMException('Synthetic quota full', 'QuotaExceededError');
      originalSetItem.call(this, key, value);
    });
    vi.mocked(api.sessionList).mockResolvedValue([
      { id: 'worker', name: 'Worker', state: 'stopping', model: beta, active_requests: 0, idle_seconds: 0, execution: {} },
    ]);
    try {
      await withPendingDeletionFixture(async f => {
        const betaDelete = await findRowCommand('beta.gguf', 'Delete');
        await waitFor(() => expect(betaDelete).toHaveAttribute('aria-disabled', 'true'));
        expect(betaDelete).toHaveAttribute('title', 'Unload the model before deleting a model.');

        await confirmPendingDeletion(alpha);
        // A busy model offers no load button, so it is chosen from its menu.
        fireEvent.click(rowCommand('beta.gguf', 'Model settings'));
        await waitFor(() => expect(f.writes).toHaveLength(2));

        await waitFor(() => expect(f.requests).toHaveLength(1));
        const request = defined(f.requests[0]);
        await act(async () => { request.entry.resolve(); await request.guarded.promise; });
        await act(async () => { request.completion.resolve('success'); await request.native; });
        await waitFor(() => expect(screen.queryByRole('button', { name: 'More actions: alpha.gguf' })).not.toBeInTheDocument());
        expect(f.removed.has(alpha)).toBe(true);
        expect(screen.queryByText(/Synthetic quota full|QuotaExceededError/i)).not.toBeInTheDocument();
      });
    } finally {
      storageSpy.mockRestore();
    }
  });

  it('reloads CLI-saved selection changes before releasing and deleting the target', async () => {
    const f = fixture('');
    render(<f.View />);
    f.simulateExternalSave({ active_model: alpha });
    await beginAlphaDeletion();
    await act(async () => { f.release(); await f.guarded; });
    expect(f.guardReads).toEqual([{ ...f.initial, active_model: '' }]);
    await waitFor(() => expect(f.removed.has(alpha)).toBe(true));
  });

  it('renders distinct confirmation rows when two sessions share the same display name', async () => {
    const f = fixture(beta);
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      vi.mocked(api.modelDeletionPlan).mockResolvedValueOnce({
        ...planFor(f.saved(), alpha),
        sessions: [
          { id: 's1', name: 'Shared', primary_model: alpha, mmproj: null, draft_model: null },
          { id: 's2', name: 'Shared', primary_model: null, mmproj: alpha, draft_model: null },
        ],
      });
      render(<f.View />);
      const remove = await findRowCommand('alpha.gguf', 'Delete');
      await waitFor(() => expect(remove).not.toHaveAttribute('aria-disabled'));
      fireEvent.click(remove);
      const items = await screen.findAllByRole('listitem');
      expect(items).toHaveLength(2);
      expect(consoleError).not.toHaveBeenCalledWith(expect.stringContaining('same key'), expect.anything(), expect.anything());
      expect(consoleError).not.toHaveBeenCalledWith(expect.stringContaining('same key'), expect.anything());
    } finally {
      consoleError.mockRestore();
    }
  });
});
