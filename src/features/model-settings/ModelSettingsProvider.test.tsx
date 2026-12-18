import { Component, StrictMode, type ReactNode } from 'react';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestStore as createBaseTestStore } from '@/testing/appStore';
import { defined } from '@/testing/assertDefined';
import type { AppConfig, SessionDefinition, SessionStatus } from '@/shared/api/types';
import type { preflightLaunch } from '@/shared/api';
import type { AppStore } from '@/shared/state/store';
import { executionConfig, executionSettings, settingsForSession } from '@/shared/config/executionSettings';
import { sessionConfig, notifySessionStatusChanged, SESSION_STATUS_CHANGED_EVENT } from '@/shared/runtime/sessionUtils';
import { registerSessionActivityCancel, setSessionActivity } from '@/shared/state/sessionActivity';
import type { ModelSettingsDialogProps } from './components/ModelSettingsDialog';
import { ModelSettingsProvider, useModelSettings, type ModelSettingsContext, type ModelSettingsRequest } from './ModelSettingsProvider';
import { applySettingsProfile, captureProfile, defaultSettingsProfile, deleteSettingsProfile, emptyProfileLibrary, ensureProfileLibrary, materializeProfileApplication, profileSettingsSnapshot, profileTargetKey, setDefaultSettingsProfile } from '@/shared/config/profiles/settingsProfiles';
import { profileLibraryConfigPatch, requestProfileFromApplication, SettingsDeliveryError, type ProfileCommitResult, type ProfileEditorResult } from '@/shared/config/profiles/profileEditor';
import { createConfigSaveQueue } from '@/shared/state/configSaveQueue';
import { getTaskSnapshot, registerTask, removeTask } from '@/shared/state/taskRegistry';
import { lastModelLaunchRequest, readLastModelLaunch } from '@/shared/state/lastModelLaunch';
import TaskStrip from '@/shared/components/tasks/TaskStrip';

const mocks = vi.hoisted(() => ({
  dialog: null as ModelSettingsDialogProps | null, native: false, renders: 0, locale: 'en',
  sessionList: vi.fn(), serverStatus: vi.fn(), preflightLaunch: vi.fn<typeof preflightLaunch>(), cancelLaunchPreflight: vi.fn(async () => undefined), cancelLaunch: vi.fn(),
  sessionStart: vi.fn(), sessionStop: vi.fn(), applyRequestSettings: vi.fn(),
}));

vi.mock('./components/ModelSettingsDialog', () => ({ default: (props: ModelSettingsDialogProps) => {
  mocks.dialog = props;
  mocks.renders += 1;
  return <div data-testid="settings-dialog" />;
} }));
vi.mock('@/shared/i18n/i18n', () => ({ useI18n: () => ({ locale: mocks.locale, t: (key: string) => key }) }));
vi.mock('@/shared/api/index', () => ({
  isNativeRuntimeAvailable: () => mocks.native,
  sessionList: mocks.sessionList, serverStatus: mocks.serverStatus,
  normalizeSessionList: (value: SessionStatus[]) => value,
  preflightLaunch: mocks.preflightLaunch, cancelLaunchPreflight: mocks.cancelLaunchPreflight, cancelLaunch: mocks.cancelLaunch, sessionStart: mocks.sessionStart,
  sessionStop: mocks.sessionStop, applyRequestSettings: mocks.applyRequestSettings,
}));
let context: ModelSettingsContext;
function Consumer() { context = useModelSettings()!; return <TaskStrip launchesOnly />; }

function createTestStore(overrides: Partial<AppConfig> = {}): AppStore {
  const store = createBaseTestStore(overrides);
  const cfg = store.cfg!;
  const oldProfile = { ...captureProfile(cfg, 'Old', 'global', 'Old prompt'), id: 'profile-old' };
  const newProfile = { ...captureProfile(cfg, 'New', 'global', 'New prompt'), id: 'profile-new' };
  cfg.settings_profiles ??= { ...emptyProfileLibrary(), revision: 1, legacy_imported: true, entries: [oldProfile, newProfile], applied: {
    [profileTargetKey(cfg.active_model, 'default', cfg.active_provider)]: materializeProfileApplication(cfg, 'Old prompt', oldProfile),
    ...Object.fromEntries((cfg.sessions ?? []).map(definition => {
      const target = sessionConfig(cfg, definition);
      return [profileTargetKey(target.active_model, definition.id, target.active_provider), materializeProfileApplication(target, 'Old prompt', oldProfile)];
    })),
  } };
  return store;
}

function editorResult(dialog: ModelSettingsDialogProps, cfg: AppConfig, profileId = 'profile-old'): ProfileEditorResult {
  const library = structuredClone(dialog.initialConfig.settings_profiles!);
  const profile = defined(library.entries.find(entry => entry.id === profileId) ?? library.entries[0]);
  return { baseRevision: library.revision, library, application: materializeProfileApplication(cfg, profile?.system_prompt ?? '', profile) };
}

function apply(dialog: ModelSettingsDialogProps, cfg: AppConfig, intent: 'save' | 'start' | 'apply', profileId = 'profile-old') {
  return dialog.onApply(cfg, intent, editorResult(dialog, cfg, profileId));
}

function namedSession(): SessionDefinition {
  return { id: 'work', name: 'Work', enabled: true, model_profile_id: 'profile-old',
    models: { primary_model: 'work.gguf', mmproj: '', draft_model: '' },
    gpu: { gpu_ids: [], main_gpu: null, split_mode: 'none', tensor_split: [], draft_gpu_id: null },
  };
}
async function open(store: AppStore, request: ModelSettingsRequest) {
  render(<ModelSettingsProvider store={store}><Consumer /></ModelSettingsProvider>);
  act(() => context.open(request));
  await waitFor(() => expect(mocks.dialog).not.toBeNull());
  return mocks.dialog!;
}
function running(cfg: AppConfig, id = 'default'): SessionStatus {
  return { id, name: id, state: 'running', model: cfg.active_model, active_requests: 0, idle_seconds: 0,
    execution: executionSettings(cfg), pid: 1234 };
}
async function pollSessions() {
  const calls = mocks.sessionList.mock.calls.length;
  await act(async () => {
    notifySessionStatusChanged();
    await vi.waitFor(() => expect(mocks.sessionList.mock.calls.length).toBeGreaterThan(calls));
    await new Promise(resolve => setTimeout(resolve, 0));
  });
}
async function initialPoll() {
  await waitFor(() => expect(mocks.sessionList).toHaveBeenCalled());
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
}

beforeEach(() => {
  vi.resetAllMocks(); localStorage.clear(); mocks.dialog = null; mocks.native = false; mocks.renders = 0; mocks.locale = 'en';
  mocks.sessionList.mockResolvedValue([]);
  mocks.serverStatus.mockResolvedValue({ state: 'stopped' });
  mocks.preflightLaunch.mockImplementation(async (cfg: AppConfig) => structuredClone(cfg));
  mocks.cancelLaunch.mockResolvedValue(undefined);
  mocks.sessionStart.mockResolvedValue(undefined);
  mocks.sessionStop.mockResolvedValue(undefined);
  mocks.applyRequestSettings.mockImplementation(async (cfg: AppConfig) => executionSettings(cfg));
});
afterEach(() => { cleanup(); setSessionActivity('work', false); setSessionActivity('default', false); for (const task of getTaskSnapshot()) removeTask(task.id); });

describe('model settings target application', () => {
  it('keeps the consumer context stable while opening and closing an editor', async () => {
    const store = createTestStore();
    render(<ModelSettingsProvider store={store}><Consumer /></ModelSettingsProvider>);
    const initial = context;
    act(() => context.open({ target: { kind: 'default' } }));
    await waitFor(() => expect(mocks.dialog).not.toBeNull());
    expect(context).toBe(initial);
    act(() => mocks.dialog!.onClose());
    expect(context).toBe(initial);
  });

  it('saves an external candidate before checking it but never launches a rejected model', async () => {
    const store = createTestStore({ active_provider: 'custom.example', active_runtime: 'specific-build', active_model: 'deployment.json' });
    const dialog = await open(store, { target: { kind: 'default' } });
    mocks.preflightLaunch.mockRejectedValueOnce(new Error('Selected runtime rejected this model'));
    await act(async () => { await apply(dialog, dialog.initialConfig, 'start'); });
    // Naming the target lets the backend report it as loading during the check.
    expect(mocks.preflightLaunch).toHaveBeenCalledWith(expect.objectContaining({ active_provider: 'custom.example', active_runtime: 'specific-build', active_model: 'deployment.json' }), expect.any(String), 'default');
    expect(store.updateConfig).toHaveBeenCalledOnce();
    expect(screen.queryByTestId('settings-dialog')).not.toBeInTheDocument();
    expect(await screen.findByText('Selected runtime rejected this model')).toBeInTheDocument();
    expect(store.start).not.toHaveBeenCalled();
    expect(mocks.sessionStart).not.toHaveBeenCalled();
  });
  it('cancels pending preflight without saving its late normalization or stopping another target, then retries with a new owner', async () => {
    const store = createTestStore({ sessions: [namedSession()] });
    const dialog = await open(store, { target: { kind: 'default' } });
    let finish!: (cfg: AppConfig) => void;
    mocks.preflightLaunch.mockImplementationOnce(() => new Promise<AppConfig>(resolve => { finish = resolve; }));
    await act(async () => { await apply(dialog, dialog.initialConfig, 'start'); });
    await waitFor(() => expect(mocks.preflightLaunch).toHaveBeenCalledOnce());
    const task = getTaskSnapshot().find(item => item.state === 'running')!;
    const owner = defined(mocks.preflightLaunch.mock.calls[0])[1];
    await act(async () => { await task.cancel!(); });
    expect(mocks.cancelLaunch).toHaveBeenCalledWith(owner, 'default');
    await act(async () => { finish({ ...dialog.initialConfig, ctx_size: 512 }); });
    expect(getTaskSnapshot().find(item => item.id === task.id)?.state).toBe('cancelled');
    expect(store.cfg?.ctx_size).toBe(dialog.initialConfig.ctx_size);
    expect(store.updateConfig).toHaveBeenCalledOnce();
    expect(store.start).not.toHaveBeenCalled();
    expect(store.stop).not.toHaveBeenCalled();
    expect(mocks.sessionStart).not.toHaveBeenCalled();
    expect(mocks.sessionStop).not.toHaveBeenCalled();
    act(() => context.open({ target: { kind: 'default' } }));
    await act(async () => { await apply(mocks.dialog!, mocks.dialog!.initialConfig, 'start'); });
    expect(mocks.preflightLaunch).toHaveBeenCalledTimes(2);
    expect(defined(mocks.preflightLaunch.mock.calls[1])[1]).not.toBe(owner);
    await waitFor(() => expect(store.start).toHaveBeenCalledTimes(1));
    expect(mocks.cancelLaunch).toHaveBeenCalledTimes(1);
  });
  it('opens and saves a loaded snapshot without replacing its path with the public engine alias', async () => {
    const path = '/synthetic/cache/models--community--Qwen-model/snapshots/' + 'a'.repeat(40);
    const store = createTestStore({ active_model: path, active_provider: 'vllm', active_runtime: 'synthetic-runtime' });
    const library = store.cfg!.settings_profiles!;
    library.applied = Object.fromEntries(Object.values(library.applied).map(application => [profileTargetKey(application.model, 'default', 'vllm'), application]));
    store.status = { ...running(store.cfg!), model: 'served-alias' };
    mocks.serverStatus.mockResolvedValue(store.status);
    const dialog = await open(store, { target: { kind: 'default' } });
    expect(dialog.initialConfig.active_model).toBe(path);
    expect(context.getRequestConfig('default', { ...store.cfg!, active_model: '/synthetic/next-model' }, store.status).active_model).toBe(path);
    await act(async () => { await apply(dialog, { ...dialog.initialConfig, temperature: 0.2 }, 'save'); });
    expect(store.cfg?.active_model).toBe(path);
    expect(mocks.preflightLaunch).not.toHaveBeenCalled();
    expect(store.status.model).toBe('served-alias');
  });
  it('reopens a saved stopped model with its selected profile and prompt', async () => {
    const store = createTestStore();
    const dialog = await open(store, { target: { kind: 'default' } });
    expect(dialog.requireModelSelection).toBe(false);
    expect(dialog.initialConfig.active_model).toBe('model.gguf');
    expect(dialog.initialApplication).toMatchObject({ profile_id: 'profile-old', system_prompt: 'Old prompt' });
    act(() => dialog.onClose());
    act(() => context.open({ target: { kind: 'default' } }));
    await waitFor(() => expect(mocks.dialog!.requireModelSelection).toBe(false));
    expect(mocks.dialog!.initialApplication).toMatchObject({ profile_id: 'profile-old', system_prompt: 'Old prompt' });
    expect(store.updateConfig).not.toHaveBeenCalled();
  });

  it('opens and cancels without configuration, profile, or lifecycle writes', async () => {
    const store = createTestStore();
    const dialog = await open(store, { target: { kind: 'default' } });
    act(() => dialog.onClose());
    expect(store.updateConfig).not.toHaveBeenCalled();
    expect(store.start).not.toHaveBeenCalled(); expect(store.stop).not.toHaveBeenCalled();
    expect(mocks.preflightLaunch).not.toHaveBeenCalled();
  });

  it('preserves settings saved for the next run when reopening the loaded model', async () => {
    const store = createTestStore({ ctx_size: 8192 });
    store.status = running({ ...store.cfg!, ctx_size: 4096 });
    mocks.serverStatus.mockResolvedValue(store.status);
    const dialog = await open(store, { target: { kind: 'default' } });
    expect(dialog.initialConfig.ctx_size).toBe(8192);
    await act(async () => { await apply(dialog, { ...dialog.initialConfig, temperature: 0.2 }, 'save'); });
    expect(store.cfg).toMatchObject({ ctx_size: 8192, temperature: 0.2 });
    expect(store.start).not.toHaveBeenCalled();
  });

  it('saves the selected profile before delivering benchmark settings without changing other targets', async () => {
    const store = createTestStore();
    const previous = structuredClone(store.cfg!.settings_profiles!.applied);
    const onApply = vi.fn();
    const dialog = await open(store, { target: { kind: 'benchmark', id: 'target' }, onApply });
    await act(async () => { await apply(dialog, { ...dialog.initialConfig, active_model: 'chosen.gguf', ctx_size: 8192, ngl: 7 }, 'save'); });
    expect(onApply).toHaveBeenCalledWith(expect.objectContaining({ active_model: 'chosen.gguf', ctx_size: 8192, ngl: 7 }), expect.objectContaining({ model: 'chosen.gguf', profile_id: 'profile-old', system_prompt: 'Old prompt' }));
    expect(store.cfg?.active_model).toBe('model.gguf');
    expect(store.cfg?.settings_profiles?.entries.filter(profile => (profile.provider ?? 'llama.cpp') === 'llama.cpp')).toHaveLength(2);
    expect(store.cfg?.settings_profiles?.entries.filter(profile => (profile.provider ?? 'llama.cpp') === 'llama.cpp')[0]).toMatchObject({ id: 'profile-old', settings: { ngl: 7, ctx_size: 8192 } });
    expect(store.cfg?.settings_profiles?.applied).toEqual(previous);
    expect(store.updateConfig).toHaveBeenCalledOnce(); expect(store.start).not.toHaveBeenCalled();
    expect(mocks.sessionStart).not.toHaveBeenCalled(); expect(mocks.preflightLaunch).not.toHaveBeenCalled();
  });

  it('saves named execution settings without changing the default target or shared profile assignment', async () => {
    const store = createTestStore({ sessions: [namedSession()] });
    const dialog = await open(store, { target: { kind: 'session', sessionId: 'work' } });
    await act(async () => { await apply(dialog, { ...dialog.initialConfig, temperature: 0.2, ctx_size: 8192 }, 'save', 'profile-new'); });
    expect(store.cfg).toMatchObject({ active_model: 'model.gguf', temperature: 0.8, ctx_size: 4096 });
    expect(store.cfg?.sessions?.[0]).toMatchObject({ id: 'work', execution: { temperature: 0.2, ctx_size: 8192 } });
    expect(store.cfg?.sessions?.[0]).not.toHaveProperty('model_profile_id');
    expect(store.cfg?.settings_profiles?.applied['session:work']).toMatchObject({ profile_id: 'profile-new', system_prompt: 'New prompt' });
    expect(defined(store.cfg?.settings_profiles?.applied[profileTargetKey('model.gguf')]).system_prompt).toBe('Old prompt');
    expect(mocks.sessionStart).not.toHaveBeenCalled();
  });

  it('rechecks session removal at the serialized save boundary', async () => {
    const store = createTestStore({ sessions: [namedSession()] });
    const save = store.updateConfig;
    store.updateConfig = vi.fn(async (patch: Parameters<AppStore['updateConfig']>[0]) => { store.cfg!.sessions = []; return save(patch); });
    const dialog = await open(store, { target: { kind: 'session', sessionId: 'work' } });
    await act(async () => { await expect(apply(dialog, { ...dialog.initialConfig, temperature: 0.2 }, 'save')).rejects.toThrow('removed'); });
    expect(store.cfg?.sessions).toEqual([]);
    expect(mocks.sessionStart).not.toHaveBeenCalled();
  });

  it('preserves a concurrent session rename and rejects overlapping tuning changes', async () => {
    const store = createTestStore({ sessions: [namedSession()] });
    const save = store.updateConfig;
    store.updateConfig = vi.fn(async (patch: Parameters<AppStore['updateConfig']>[0]) => {
      store.cfg!.sessions = [{ ...defined(store.cfg!.sessions![0]), name: 'Renamed elsewhere', execution: { temperature: 0.4 } }];
      return save(patch);
    });
    const dialog = await open(store, { target: { kind: 'session', sessionId: 'work' } });
    await act(async () => { await expect(apply(dialog, { ...dialog.initialConfig, temperature: 0.2 }, 'save')).rejects.toThrow('temperature'); });
    expect(store.cfg?.sessions?.[0]).toMatchObject({ name: 'Renamed elsewhere', execution: { temperature: 0.4 } });
  });

  it('merges a tuning edit with unrelated session metadata changed while saving', async () => {
    const store = createTestStore({ sessions: [namedSession()] });
    const save = store.updateConfig;
    store.updateConfig = vi.fn(async (patch: Parameters<AppStore['updateConfig']>[0]) => {
      store.cfg!.sessions = [{ ...defined(store.cfg!.sessions![0]), name: 'Renamed elsewhere', enabled: false }];
      return save(patch);
    });
    const dialog = await open(store, { target: { kind: 'session', sessionId: 'work' } });
    await act(async () => { await apply(dialog, { ...dialog.initialConfig, temperature: 0.2 }, 'save'); });
    expect(store.cfg?.sessions?.[0]).toMatchObject({ name: 'Renamed elsewhere', enabled: false, execution: { temperature: 0.2 } });
  });

  it('rejects a stale profile revision at the serialized save boundary without saving execution changes', async () => {
    const store = createTestStore();
    const save = store.updateConfig;
    store.updateConfig = vi.fn(async (patch: Parameters<AppStore['updateConfig']>[0]) => {
      store.cfg!.settings_profiles = { ...store.cfg!.settings_profiles!, revision: 2 };
      return save(patch);
    });
    const dialog = await open(store, { target: { kind: 'default' } });
    await act(async () => { await expect(apply(dialog, { ...dialog.initialConfig, temperature: 0.2 }, 'save')).rejects.toThrow('Profiles changed elsewhere'); });
    expect(store.cfg?.temperature).toBe(0.8);
    expect(store.cfg?.settings_profiles?.revision).toBe(2);
    expect(store.start).not.toHaveBeenCalled();
  });

  it('does not deliver benchmark options when the profile save fails', async () => {
    const store = createTestStore();
    const previous = structuredClone(store.cfg);
    vi.mocked(store.updateConfig).mockRejectedValueOnce(new Error('profile save failed'));
    const onApply = vi.fn();
    const dialog = await open(store, { target: { kind: 'benchmark', id: 'target' }, onApply });
    await act(async () => {
      await expect(apply(dialog, { ...dialog.initialConfig, ngl: 7 }, 'save')).rejects.toThrow('profile save failed');
    });
    expect(store.cfg).toEqual(previous);
    expect(onApply).not.toHaveBeenCalled();
    expect(store.start).not.toHaveBeenCalled();
    expect(screen.getByTestId('settings-dialog')).toBeInTheDocument();
  });

  it('selects saved profile values without publishing model-only draft options', async () => {
    const store = createTestStore();
    const dialog = await open(store, { target: { kind: 'default' } });
    const draft = { ...dialog.initialConfig, temperature: 0.2 };
    const edit = editorResult(dialog, draft, 'profile-new');
    edit.application.system_prompt = 'Unsaved prompt';
    await act(async () => { await dialog.onProfileCommit(draft, edit, true); });
    expect(store.cfg?.temperature).toBe(0.8);
    expect(store.cfg?.settings_profiles?.applied[profileTargetKey('model.gguf')]).toMatchObject({
      profile_id: 'profile-new', settings: { temperature: 0.8 }, system_prompt: 'New prompt',
    });
    expect(store.cfg?.settings_profiles?.entries.filter(profile => (profile.provider ?? 'llama.cpp') === 'llama.cpp')).toHaveLength(2);
    expect(store.cfg?.settings_profiles?.entries.filter(profile => (profile.provider ?? 'llama.cpp') === 'llama.cpp')[1]).toMatchObject({ settings: { temperature: 0.8 }, system_prompt: 'New prompt' });
  });

  it('opens full saved settings for another model using the same selected profile', async () => {
    const store = createTestStore();
    const profile = defined(store.cfg!.settings_profiles!.entries[0]);
    store.cfg!.settings_profiles!.applied[profileTargetKey('other.gguf')] = materializeProfileApplication({ ...store.cfg!, active_model: 'other.gguf' }, 'Old prompt', profile);
    const dialog = await open(store, { target: { kind: 'default' } });
    const draft = { ...dialog.initialConfig, active_backend: 'cuda', active_build: 'b456', ngl: 7 };
    const edit = editorResult(dialog, draft);
    edit.application.system_prompt = 'Saved shared prompt';
    await act(async () => { await dialog.onApply(draft, 'save', edit); });
    act(() => context.open({ target: { kind: 'default' }, config: { ...store.cfg!, active_model: 'other.gguf' } }));
    expect(mocks.dialog!.initialConfig).toMatchObject({ active_model: 'other.gguf', active_backend: 'cuda', active_build: 'b456', ngl: 7 });
    expect(mocks.dialog!.initialApplication).toMatchObject({ profile_id: 'profile-old', system_prompt: 'Saved shared prompt' });
    expect(store.cfg?.settings_profiles?.entries.filter(profile => (profile.provider ?? 'llama.cpp') === 'llama.cpp')).toHaveLength(2);
    expect(store.cfg?.settings_profiles?.applied[profileTargetKey('other.gguf')]).toMatchObject({ settings: { ngl: 0 }, system_prompt: 'Old prompt' });
  });
});

describe('profile actions within an open editor', () => {
  it.each((['default', 'session', 'benchmark'] as const).flatMap(kind =>
    (['llama.cpp', 'vllm'] as const).map(provider => ({ kind, provider }))))(
    'keeps the selected $provider runtime through metadata and restore actions for $kind', async ({ kind, provider }) => {
      const store = createTestStore({ sessions: [namedSession()] });
      const selected = { ...store.cfg!, active_provider: provider, active_runtime: provider === 'vllm' ? 'selected-vllm' : '',
        active_backend: 'cpu', active_build: 'selected-build', active_model: 'selected-model.gguf', temperature: 0.3,
        provider_options: { vllm: { temperature: 0.3 } } };
      const own = { ...captureProfile(selected, 'Selected options', 'global', 'Selected prompt'), id: 'selected-options' };
      const fallback = { ...captureProfile({ ...selected, temperature: 0.6, provider_options: { vllm: { temperature: 0.6 } } }, 'Replacement options', 'global', 'Replacement prompt'), id: 'replacement-options' };
      const library = store.cfg!.settings_profiles!;
      library.entries.push(own, fallback);
      library.provider_defaults = { ...library.provider_defaults, [provider]: fallback.id };
      if (provider === 'llama.cpp') library.default_profile_id = fallback.id;
      library.applied[profileTargetKey(selected.active_model, 'default', provider)] = materializeProfileApplication(selected, 'Selected prompt', own);
      const target = kind === 'session' ? { kind, sessionId: 'work' } : kind === 'default' ? { kind } : { kind, id: 'target' };
      const onApply = vi.fn();
      const dialog = await open(store, { target, onApply });
      const draft = { ...dialog.initialConfig, ...executionSettings(selected), temperature: 1.1, provider_options: { vllm: { temperature: 1.1 } } };
      const renamed = editorResult(dialog, draft);
      renamed.library.entries.find(entry => entry.id === own.id)!.name = 'Renamed options';
      let restored!: ProfileCommitResult;
      await act(async () => { restored = await dialog.onProfileCommit(draft, renamed, false); });
      expect(restored.config).toMatchObject({ active_provider: provider, active_runtime: selected.active_runtime,
        active_backend: 'cpu', active_build: 'selected-build', active_model: selected.active_model });
      expect(provider === 'llama.cpp' ? restored.config.temperature : restored.config.provider_options?.vllm?.temperature).toBe(0.3);
      expect(restored.application).toMatchObject({ profile_id: own.id, profile_name: 'Renamed options', system_prompt: 'Selected prompt' });
      expect(store.cfg).toMatchObject({ active_model: 'model.gguf', active_build: dialog.initialConfig.active_build });
      await act(async () => { restored = await mocks.dialog!.onReloadProfile(draft); });
      expect(restored.config).toMatchObject({ active_provider: provider, active_runtime: selected.active_runtime,
        active_build: 'selected-build', active_model: selected.active_model });
      expect(provider === 'llama.cpp' ? restored.config.temperature : restored.config.provider_options?.vllm?.temperature).toBe(0.3);
      const removed = { baseRevision: restored.config.settings_profiles!.revision,
        library: deleteSettingsProfile(restored.config.settings_profiles!, own.id), application: restored.application };
      await act(async () => { restored = await mocks.dialog!.onProfileCommit(draft, removed, false); });
      expect(restored.config).toMatchObject({ active_provider: provider, active_runtime: selected.active_runtime,
        active_build: 'selected-build', active_model: selected.active_model });
      expect(provider === 'llama.cpp' ? restored.config.temperature : restored.config.provider_options?.vllm?.temperature).toBe(0.6);
      expect(restored.application).toMatchObject({ profile_id: fallback.id, system_prompt: 'Replacement prompt' });
      expect(onApply).not.toHaveBeenCalled();
      expect(store.start).not.toHaveBeenCalled(); expect(mocks.sessionStart).not.toHaveBeenCalled();
      expect(mocks.serverStatus).not.toHaveBeenCalled(); expect(mocks.sessionList).not.toHaveBeenCalled();
    });

  it('designates a default without saving or applying unsaved execution values', async () => {
    const store = createTestStore();
    const dialog = await open(store, { target: { kind: 'default' } });
    const draft = { ...dialog.initialConfig, temperature: 1.2 };
    const edit = editorResult(dialog, draft);
    edit.library = setDefaultSettingsProfile(edit.library, 'profile-new');
    await act(async () => { await dialog.onProfileCommit(draft, edit, false); });
    expect(store.cfg?.settings_profiles?.default_profile_id).toBe('profile-new');
    expect(store.cfg?.temperature).toBe(0.8);
    expect(defined(store.cfg?.settings_profiles?.applied[profileTargetKey('model.gguf')]).profile_id).toBe('profile-old');
    expect(defined(store.cfg?.settings_profiles?.entries.filter(profile => (profile.provider ?? 'llama.cpp') === 'llama.cpp')[1]).settings.temperature).toBe(0.8);
    expect(mocks.applyRequestSettings).not.toHaveBeenCalled();
  });

  it('deletes a used profile and moves active and saved session settings to the default without restarting', async () => {
    const store = createTestStore({ sessions: [namedSession()] });
    const library = store.cfg!.settings_profiles!;
    library.default_profile_id = 'profile-new';
    defined(library.entries[1]).settings.temperature = 0.25;
    const live = running(store.cfg!); store.status = live;
    const dialog = await open(store, { target: { kind: 'default' } });
    const edit = editorResult(dialog, dialog.initialConfig);
    edit.library = deleteSettingsProfile(edit.library, 'profile-old');
    await act(async () => {
      const saved = await dialog.onProfileCommit(dialog.initialConfig, edit, false);
      expect(saved.application).toMatchObject({ profile_id: 'profile-new', system_prompt: 'New prompt', settings: { temperature: 0.25 } });
    });
    expect(store.cfg?.temperature).toBe(0.25);
    expect(store.cfg?.sessions?.[0]).toMatchObject({ id: 'work', name: 'Work', enabled: true, execution: { temperature: 0.25 } });
    expect(store.cfg?.settings_profiles?.applied['session:work']).toMatchObject({ profile_id: 'profile-new', system_prompt: 'New prompt' });
    const requestConfig = context.getRequestConfig('default', store.cfg!, live);
    expect(requestConfig).toMatchObject({ temperature: 0.25, ctx_size: live.execution!.ctx_size });
    expect(context.getRequestProfile('default', requestConfig)).toMatchObject({ id: 'profile-new', temperature: 0.25, system_prompt: 'New prompt' });
    expect(store.start).not.toHaveBeenCalled(); expect(mocks.sessionStart).not.toHaveBeenCalled();
    expect(mocks.applyRequestSettings).not.toHaveBeenCalled();
    act(() => dialog.onClose());
    act(() => context.open({ target: { kind: 'session', sessionId: 'work' } }));
    expect(mocks.dialog?.initialConfig.temperature).toBe(0.25);
    expect(mocks.dialog?.initialApplication?.profile_id).toBe('profile-new');
  });

  it('opens a benchmark target with a deleted profile using default values and prompt', async () => {
    const store = createTestStore();
    const removed = { ...materializeProfileApplication({ ...store.cfg!, temperature: 1.2 }, 'Deleted prompt', defined(store.cfg!.settings_profiles!.entries[1])), profile_id: 'removed' };
    const dialog = await open(store, { target: { kind: 'benchmark', id: 'benchmark' }, config: { ...store.cfg!, temperature: 1.2 }, application: removed });
    expect(dialog.initialConfig.temperature).toBe(0.8);
    expect(dialog.initialApplication).toMatchObject({ profile_id: 'profile-old', system_prompt: 'Old prompt' });
    expect(dialog.initialConfig.settings_profiles?.entries.filter(profile => (profile.provider ?? 'llama.cpp') === 'llama.cpp')).toHaveLength(2);
    expect(store.updateConfig).not.toHaveBeenCalled();
  });

  it('delivers default replacement to a benchmark editor when its profile is deleted', async () => {
    const store = createTestStore();
    store.cfg!.settings_profiles!.default_profile_id = 'profile-new';
    defined(store.cfg!.settings_profiles!.entries[1]).settings.temperature = 0.25;
    const target = { ...store.cfg!, active_model: 'target.gguf', temperature: 1.2 };
    const application = materializeProfileApplication(target, 'Old prompt', defined(store.cfg!.settings_profiles!.entries[0]));
    const onApply = vi.fn();
    const dialog = await open(store, { target: { kind: 'benchmark', id: 'target' }, config: target, application, onApply });
    const edit = editorResult(dialog, dialog.initialConfig);
    edit.library = deleteSettingsProfile(edit.library, 'profile-old');
    await act(async () => { await dialog.onProfileCommit(dialog.initialConfig, edit, false); });
    expect(onApply).toHaveBeenCalledWith(expect.objectContaining({ active_model: 'target.gguf', temperature: 0.25 }), expect.objectContaining({ profile_id: 'profile-new', system_prompt: 'New prompt' }));
    expect(store.cfg?.settings_profiles?.entries.filter(profile => (profile.provider ?? 'llama.cpp') === 'llama.cpp').map(entry => entry.id)).toEqual(['profile-new']);
    expect(mocks.dialog?.initialConfig.active_model).toBe('target.gguf');
    const reloaded = await mocks.dialog!.onReloadProfile({ ...mocks.dialog!.initialConfig, active_model: 'target.gguf' });
    expect(reloaded.config.settings_profiles?.entries.filter(profile => (profile.provider ?? 'llama.cpp') === 'llama.cpp').map(entry => entry.id)).toEqual(['profile-new']);
    expect(reloaded.application.profile_id).toBe('profile-new');
    expect(store.start).not.toHaveBeenCalled();
  });

  it('persists and applies a profile without closing the editor or restarting the model', async () => {
    const store = createTestStore();
    defined(store.cfg!.settings_profiles!.entries[1]).settings.temperature = 0.2;
    const live = running(store.cfg!); store.status = live;
    mocks.serverStatus.mockResolvedValue(live);
    const dialog = await open(store, { target: { kind: 'default' } });
    const draft = { ...dialog.initialConfig, temperature: 0.2 };
    let saved: Awaited<ReturnType<ModelSettingsDialogProps['onProfileCommit']>> | undefined;
    await act(async () => { saved = await dialog.onProfileCommit(draft, editorResult(dialog, draft, 'profile-new'), true); });
    expect(saved?.config.temperature).toBe(0.2);
    expect(saved?.application.profile_id).toBe('profile-new');
    expect(store.cfg?.settings_profiles?.revision).toBe(2);
    expect(mocks.applyRequestSettings).toHaveBeenCalledOnce();
    expect(context.getRequestProfile('default', store.cfg!)?.system_prompt).toBe('New prompt');
    expect(screen.getByTestId('settings-dialog')).toBeInTheDocument();
    expect(store.start).not.toHaveBeenCalled();
    expect(mocks.preflightLaunch).not.toHaveBeenCalled();
  });

  it('saves library changes without publishing unsaved editor values or profile selection', async () => {
    const store = createTestStore();
    const dialog = await open(store, { target: { kind: 'default' } });
    const draft = { ...dialog.initialConfig, temperature: 0.1, ctx_size: 32768 };
    const edit = editorResult(dialog, draft, 'profile-new');
    defined(edit.library.entries[1]).name = 'Renamed';
    let saved: Awaited<ReturnType<ModelSettingsDialogProps['onProfileCommit']>> | undefined;
    await act(async () => { saved = await dialog.onProfileCommit(draft, edit, false); });
    expect(store.cfg).toMatchObject({ temperature: 0.8, ctx_size: 4096 });
    expect(saved?.config).toMatchObject({ temperature: 0.8, ctx_size: 4096 });
    expect(saved?.application.profile_id).toBe('profile-old');
    expect(defined(store.cfg?.settings_profiles?.entries.filter(profile => (profile.provider ?? 'llama.cpp') === 'llama.cpp')[1]).name).toBe('Renamed');
    expect(mocks.sessionList).not.toHaveBeenCalled();
    expect(mocks.applyRequestSettings).not.toHaveBeenCalled();
    act(() => mocks.dialog!.onClose());
    expect(defined(store.cfg?.settings_profiles?.entries.filter(profile => (profile.provider ?? 'llama.cpp') === 'llama.cpp')[1]).name).toBe('Renamed');
  });

  it('reloads the latest saved profile without rewriting the previous target snapshot', async () => {
    const store = createTestStore();
    const dialog = await open(store, { target: { kind: 'default' } });
    defined(store.cfg!.settings_profiles!.entries[0]).settings.temperature = 1.4;
    defined(store.cfg!.settings_profiles!.entries[0]).system_prompt = 'Changed reusable prompt';
    let result!: Awaited<ReturnType<ModelSettingsDialogProps['onReloadProfile']>>;
    await act(async () => { result = await dialog.onReloadProfile(dialog.initialConfig); });
    expect(result.config.temperature).toBe(1.4);
    expect(result.application.system_prompt).toBe('Changed reusable prompt');
    expect(store.cfg?.settings_profiles?.applied[profileTargetKey('model.gguf')]).toMatchObject({ settings: { temperature: 0.8 }, system_prompt: 'Old prompt' });
    expect(store.updateConfig).not.toHaveBeenCalled();
    expect(screen.getByTestId('settings-dialog')).toBeInTheDocument();
  });

  it('reloads another model using its assigned profile instead of stale target options', async () => {
    const store = createTestStore();
    const other = { ...store.cfg!, active_model: 'other.gguf', ctx_size: 16384, temperature: 0.3 };
    store.cfg!.settings_profiles!.applied[profileTargetKey(other.active_model)] = materializeProfileApplication(other, 'Other model prompt', defined(store.cfg!.settings_profiles!.entries[0]));
    const dialog = await open(store, { target: { kind: 'default' } });
    let result!: Awaited<ReturnType<ModelSettingsDialogProps['onReloadProfile']>>;
    await act(async () => { result = await dialog.onReloadProfile({ ...dialog.initialConfig, active_model: 'other.gguf' }); });
    expect(result.config).toMatchObject({ active_model: 'other.gguf', ctx_size: 4096, temperature: 0.8 });
    expect(result.application).toMatchObject({ profile_id: 'profile-old', system_prompt: 'Old prompt' });
    expect(defined(store.cfg?.settings_profiles?.applied[profileTargetKey(other.active_model)]).settings.ctx_size).toBe(16384);
    expect(store.cfg?.active_model).toBe('model.gguf');
    expect(store.updateConfig).not.toHaveBeenCalled();
  });

  it('keeps the selected model when applying after its saved settings are reloaded', async () => {
    const store = createTestStore();
    const other = { ...store.cfg!, active_model: 'other.gguf', ctx_size: 16384, temperature: 0.3 };
    store.cfg!.settings_profiles!.applied[profileTargetKey(other.active_model)] = materializeProfileApplication(other, 'Other model prompt', defined(store.cfg!.settings_profiles!.entries[0]));
    const dialog = await open(store, { target: { kind: 'default' } });
    let result: Awaited<ReturnType<ModelSettingsDialogProps['onReloadProfile']>> | undefined;
    await act(async () => { result = await dialog.onReloadProfile({ ...dialog.initialConfig, active_model: 'other.gguf' }); });
    const saved = result!;
    const edit = { baseRevision: saved.config.settings_profiles!.revision, library: structuredClone(saved.config.settings_profiles!), application: saved.application };
    await act(async () => { await mocks.dialog!.onProfileCommit(saved.config, edit, true); });
    expect(store.cfg).toMatchObject({ active_model: 'other.gguf', ctx_size: 4096, temperature: 0.8 });
    expect(store.cfg?.settings_profiles?.applied[profileTargetKey('other.gguf')]).toMatchObject({ profile_id: 'profile-old', system_prompt: 'Old prompt' });
  });

  it('defers benchmark target delivery during profile saves and deletions when no benchmark target is chosen yet', async () => {
    const store = createTestStore();
    const onApply = vi.fn();
    const unselectedBenchmark: AppConfig = {
      ...store.cfg!,
      active_model: '',
      active_runtime: '',
      active_backend: '',
      active_build: '',
    };
    const dialog = await open(store, { target: { kind: 'benchmark', id: 'target' }, config: unselectedBenchmark, onApply });
    const draft = { ...dialog.initialConfig, active_backend: 'cpu', active_build: 'b123', ngl: 7 };
    const edit = editorResult(dialog, draft, 'profile-new');
    edit.saveMode = 'benchmark';
    defined(edit.library.entries[1]).name = 'Changed';
    await act(async () => { await dialog.onProfileCommit(draft, edit, true); });
    expect(onApply).not.toHaveBeenCalled();
    expect(store.cfg).toMatchObject({ active_model: 'model.gguf', ctx_size: 4096 });
    expect(defined(store.cfg?.settings_profiles?.entries.filter(profile => (profile.provider ?? 'llama.cpp') === 'llama.cpp')[1]).name).toBe('Changed');
    expect(screen.getByTestId('settings-dialog')).toBeInTheDocument();
    let reloaded!: Awaited<ReturnType<ModelSettingsDialogProps['onReloadProfile']>>;
    await act(async () => { reloaded = await mocks.dialog!.onReloadProfile(draft); });
    expect(reloaded.config).toMatchObject({ active_backend: 'cpu', active_build: 'b123', ngl: 7 });
    expect(reloaded.application.profile_name).toBe('Changed');

    const deleteEdit: ProfileEditorResult = {
      baseRevision: reloaded.config.settings_profiles!.revision,
      library: deleteSettingsProfile(reloaded.config.settings_profiles!, 'profile-new'),
      application: reloaded.application,
    };
    await act(async () => { await mocks.dialog!.onProfileCommit(draft, deleteEdit, false); });
    expect(onApply).not.toHaveBeenCalled();

    const finalLibrary = store.cfg!.settings_profiles!;
    const finalProfile = finalLibrary.entries.find(entry => entry.id === 'profile-old')!;
    const finalDraft = applySettingsProfile({ ...reloaded.config, active_model: 'bench.gguf' }, finalProfile);
    const finalEdit: ProfileEditorResult = {
      baseRevision: finalLibrary.revision,
      library: structuredClone(finalLibrary),
      application: materializeProfileApplication(finalDraft, finalProfile.system_prompt ?? '', finalProfile),
    };
    await act(async () => { await mocks.dialog!.onApply(finalDraft, 'apply', finalEdit); });
    expect(onApply).toHaveBeenCalledWith(expect.objectContaining({ active_model: 'bench.gguf' }), expect.objectContaining({ profile_id: 'profile-old' }), { temporary: false });
    expect(mocks.applyRequestSettings).not.toHaveBeenCalled();
  });

  it('retains a successful immediate save when request delivery fails and retries from that revision', async () => {
    const store = createTestStore();
    const live = running(store.cfg!); store.status = live;
    mocks.serverStatus.mockResolvedValue(live);
    mocks.applyRequestSettings.mockRejectedValueOnce(new Error('request delivery failed'));
    const dialog = await open(store, { target: { kind: 'default' } });
    const draft = { ...dialog.initialConfig, temperature: 0.2 };
    let failure: unknown;
    await act(async () => { try { await dialog.onProfileCommit(draft, { ...editorResult(dialog, draft, 'profile-new'), saveMode: 'all' }, true); } catch (cause) { failure = cause; } });
    expect(failure).toBeInstanceOf(SettingsDeliveryError);
    const saved = failure as SettingsDeliveryError;
    expect(store.cfg?.temperature).toBe(0.2);
    expect(context.getRequestProfile('default', dialog.initialConfig)?.system_prompt).toBe('Old prompt');
    const edit = { baseRevision: saved.saved.settings_profiles!.revision, library: structuredClone(saved.saved.settings_profiles!), application: saved.application };
    await act(async () => { await mocks.dialog!.onProfileCommit(saved.saved, edit, true); });
    expect(store.cfg?.settings_profiles?.revision).toBe(3);
    expect(store.cfg?.settings_profiles?.entries.filter(profile => (profile.provider ?? 'llama.cpp') === 'llama.cpp')).toHaveLength(2);
    expect(context.getRequestProfile('default', store.cfg!)?.system_prompt).toBe('New prompt');
    expect(screen.getByTestId('settings-dialog')).toBeInTheDocument();
  });
});

describe('model launch preparation', () => {
  // The app's ES2020 TypeScript target does not include Promise.withResolvers.
  function deferred<T>() {
    let resolve!: (value: T | PromiseLike<T>) => void;
    let reject!: (cause: unknown) => void;
    const promise = new Promise<T>((finish, fail) => { resolve = finish; reject = fail; });
    return { promise, resolve, reject };
  }

  it('closes after saving before preflight settles and keeps the launch visible until readiness', async () => {
    const store = createTestStore();
    const preflight = deferred<AppConfig>();
    const launch = deferred<string>();
    mocks.preflightLaunch.mockReturnValueOnce(preflight.promise);
    vi.mocked(store.start).mockReturnValueOnce(launch.promise);
    const dialog = await open(store, { target: { kind: 'default' } });
    let result!: Promise<void>;
    act(() => { result = apply(dialog, dialog.initialConfig, 'start'); });
    await waitFor(() => expect(mocks.preflightLaunch).toHaveBeenCalledOnce());
    await act(async () => { await result; });
    expect(screen.queryByTestId('settings-dialog')).not.toBeInTheDocument();
    expect(mocks.cancelLaunch).not.toHaveBeenCalled();
    const task = getTaskSnapshot().find(item => item.state === 'running')!;
    expect(task).toMatchObject({ kind: 'model-launch', targetId: 'default', interruptible: true });
    expect(task.phase).toBe('Checking the selected engine and model…');
    expect(store.updateConfig).toHaveBeenCalledOnce();
    act(() => context.open({ target: { kind: 'session', sessionId: 'missing' } }));
    expect(screen.queryByTestId('settings-dialog')).not.toBeInTheDocument();
    await act(async () => { preflight.resolve(structuredClone(defined(mocks.preflightLaunch.mock.calls[0])[0])); });
    await waitFor(() => expect(store.start).toHaveBeenCalledOnce());
    expect(store.stop).not.toHaveBeenCalled();
    expect(getTaskSnapshot().find(item => item.id === task.id)).toMatchObject({ state: 'running', interruptible: true });
    await act(async () => { launch.resolve(''); });
    await waitFor(() => expect(getTaskSnapshot().find(item => item.id === task.id)?.state).toBe('completed'));
    act(() => context.open({ target: { kind: 'default' } }));
    expect(screen.getByTestId('settings-dialog')).toBeInTheDocument();
  });

  it('reports a failed preflight globally after closing its editor', async () => {
    const store = createTestStore();
    const preflight = deferred<AppConfig>();
    mocks.preflightLaunch.mockReturnValueOnce(preflight.promise);
    const dialog = await open(store, { target: { kind: 'default' } });
    let result!: Promise<unknown>;
    act(() => { result = apply(dialog, dialog.initialConfig, 'start').catch((cause: unknown) => cause); });
    await waitFor(() => expect(mocks.preflightLaunch).toHaveBeenCalledOnce());
    await act(async () => { await result; });
    await act(async () => { preflight.reject(new Error('Selected runtime rejected this model')); await result; });
    expect(screen.queryByTestId('settings-dialog')).not.toBeInTheDocument();
    expect(await screen.findByText('Selected runtime rejected this model')).toBeInTheDocument();
    expect(getTaskSnapshot()).toEqual(expect.arrayContaining([expect.objectContaining({
      kind: 'model-launch', state: 'failed', detail: 'Selected runtime rejected this model',
    })]));
    expect(store.start).not.toHaveBeenCalled();
    expect(mocks.cancelLaunch).not.toHaveBeenCalled();
  });

  it('replaces the previous failed launch row when the same target is launched again', async () => {
    const store = createTestStore();
    const launch = async (message: string) => {
      const preflight = deferred<AppConfig>();
      mocks.preflightLaunch.mockReturnValueOnce(preflight.promise);
      const dialog = await open(store, { target: { kind: 'default' } });
      let result!: Promise<unknown>;
      act(() => { result = apply(dialog, dialog.initialConfig, 'start').catch((cause: unknown) => cause); });
      await act(async () => { await result; });
      await act(async () => { preflight.reject(new Error(message)); await result; });
      await waitFor(() => expect(getTaskSnapshot().some(task => task.detail === message)).toBe(true));
    };
    await launch('First synthetic launch failure');
    await launch('Second synthetic launch failure');
    expect(getTaskSnapshot().filter(task => task.kind === 'model-launch')).toEqual([expect.objectContaining({
      targetId: 'default', state: 'failed', detail: 'Second synthetic launch failure',
    })]);
    expect(screen.queryByText('First synthetic launch failure')).not.toBeInTheDocument();
  });

  it('keeps a closed preflight cancellable from the global task', async () => {
    const store = createTestStore();
    const preflight = deferred<AppConfig>();
    mocks.preflightLaunch.mockReturnValueOnce(preflight.promise);
    const dialog = await open(store, { target: { kind: 'default' } });
    let result!: Promise<unknown>;
    act(() => { result = apply(dialog, dialog.initialConfig, 'start').catch((cause: unknown) => cause); });
    await waitFor(() => expect(mocks.preflightLaunch).toHaveBeenCalledOnce());
    await act(async () => { await result; });
    const task = getTaskSnapshot().find(item => item.state === 'running')!;
    act(() => { void task.cancel!(); });
    expect(mocks.cancelLaunch).toHaveBeenCalledWith(defined(mocks.preflightLaunch.mock.calls[0])[1], 'default');
    await act(async () => { preflight.resolve(dialog.initialConfig); await result; });
    expect(getTaskSnapshot().find(item => item.id === task.id)?.state).toBe('cancelled');
    expect(screen.queryByText('server start cancelled')).not.toBeInTheDocument();
    expect(store.start).not.toHaveBeenCalled();
  });

  it('still prevents closing during an actual save', async () => {
    const store = createTestStore();
    const gate = deferred<void>();
    const save = vi.mocked(store.updateConfig).getMockImplementation()!;
    vi.mocked(store.updateConfig).mockImplementationOnce(async patch => {
      await gate.promise;
      return save(patch);
    });
    const dialog = await open(store, { target: { kind: 'default' } });
    let result!: Promise<void>;
    act(() => { result = apply(dialog, dialog.initialConfig, 'save'); });
    await waitFor(() => expect(store.updateConfig).toHaveBeenCalledOnce());
    act(() => mocks.dialog!.onClose());
    expect(screen.getByTestId('settings-dialog')).toBeInTheDocument();
    await act(async () => { gate.resolve(); await result; });
  });

  it('reports a session load failure after its settings dialog has closed', async () => {
    const store = createTestStore({ sessions: [namedSession()] });
    const launch = deferred<SessionStatus>();
    mocks.sessionStart.mockReturnValueOnce(launch.promise);
    const dialog = await open(store, { target: { kind: 'session', sessionId: 'work' } });
    await act(async () => { await apply(dialog, dialog.initialConfig, 'start'); });
    expect(screen.queryByTestId('settings-dialog')).not.toBeInTheDocument();
    await waitFor(() => expect(mocks.sessionStart).toHaveBeenCalledOnce());
    await act(async () => { launch.reject(new Error('Session engine failed to load the model')); });
    expect(await screen.findByText('Session engine failed to load the model')).toBeInTheDocument();
    expect(getTaskSnapshot()).toEqual(expect.arrayContaining([expect.objectContaining({
      kind: 'model-launch', state: 'failed', detail: 'Session engine failed to load the model',
    })]));
  });

  it('keeps the running model intact and retains newly saved settings when preflight fails', async () => {
    const store = createTestStore();
    const live = running(store.cfg!); store.status = live;
    mocks.serverStatus.mockResolvedValue(live);
    mocks.preflightLaunch.mockRejectedValueOnce(new Error('missing model shard'));
    const dialog = await open(store, { target: { kind: 'default' } });
    await act(async () => { await apply(dialog, { ...dialog.initialConfig, active_model: 'replacement.gguf' }, 'start'); });
    expect(store.updateConfig).toHaveBeenCalledOnce(); expect(store.stop).not.toHaveBeenCalled(); expect(store.start).not.toHaveBeenCalled();
    expect(store.cfg?.active_model).toBe('replacement.gguf');
  });

  it('launches the captured snapshot without repersisting over newer settings saved during preflight', async () => {
    const store = createTestStore();
    const preflight = deferred<AppConfig>();
    const readiness = deferred<string>();
    mocks.preflightLaunch.mockReturnValueOnce(preflight.promise);
    vi.mocked(store.start).mockReturnValueOnce(readiness.promise);
    const original = await open(store, { target: { kind: 'default' } });
    try {
      await act(async () => { await apply(original, original.initialConfig, 'start'); });
      await waitFor(() => expect(mocks.preflightLaunch).toHaveBeenCalledOnce());
      const captured = structuredClone(defined(mocks.preflightLaunch.mock.calls[0])[0]);
      const operationId = defined(mocks.preflightLaunch.mock.calls[0])[1];
      act(() => context.open({ target: { kind: 'default' } }));
      const newer = mocks.dialog!;
      await act(async () => { await apply(newer, { ...newer.initialConfig, active_model: 'next.gguf', ctx_size: 8192 }, 'save', 'profile-new'); });
      expect(store.cfg).toMatchObject({ active_model: 'next.gguf', ctx_size: 8192 });
      await act(async () => preflight.resolve(captured));
      await waitFor(() => expect(store.start).toHaveBeenCalledWith(expect.objectContaining({ active_model: original.initialConfig.active_model, ctx_size: original.initialConfig.ctx_size }), false, { persist: false, operationId }));
      expect(store.updateConfig).toHaveBeenCalledTimes(2);
      expect(store.cfg).toMatchObject({ active_model: 'next.gguf', ctx_size: 8192 });
      await act(async () => readiness.resolve('http://localhost:8080/v1'));
      expect(store.cfg).toMatchObject({ active_model: 'next.gguf', ctx_size: 8192 });
    } finally {
      await act(async () => { preflight.resolve(original.initialConfig); readiness.resolve('http://localhost:8080/v1'); });
    }
  });

  it('does not issue target-wide cleanup when a cancelled named launch returns late readiness', async () => {
    const store = createTestStore({ sessions: [namedSession()] });
    const readiness = deferred<SessionStatus>();
    mocks.sessionStart.mockReturnValueOnce(readiness.promise);
    const dialog = await open(store, { target: { kind: 'session', sessionId: 'work' } });
    try {
      await act(async () => { await apply(dialog, dialog.initialConfig, 'start'); });
      await waitFor(() => expect(mocks.sessionStart).toHaveBeenCalledOnce());
      const task = getTaskSnapshot().find(item => item.state === 'running')!;
      expect(mocks.sessionStart).toHaveBeenCalledWith('work', expect.objectContaining({ active_model: 'work.gguf' }), { persist: false, operationId: task.id });
      await act(async () => { await task.cancel!(); });
      expect(mocks.cancelLaunch).toHaveBeenCalledExactlyOnceWith(task.id, 'work');
      await act(async () => readiness.resolve(running(dialog.initialConfig, 'work')));
      await waitFor(() => expect(getTaskSnapshot().find(item => item.id === task.id)?.state).toBe('cancelled'));
      expect(mocks.sessionStop).not.toHaveBeenCalled();
      expect(store.stop).not.toHaveBeenCalled();
    } finally {
      await act(async () => readiness.resolve(running(dialog.initialConfig, 'work')));
    }
  });

  it('keeps cancellation pending through late readiness and retains a scoped cancellation failure', async () => {
    const store = createTestStore({ sessions: [namedSession()] });
    const readiness = deferred<SessionStatus>();
    const cancellation = deferred<void>();
    mocks.sessionStart.mockReturnValueOnce(readiness.promise);
    mocks.cancelLaunch.mockReturnValueOnce(cancellation.promise);
    const dialog = await open(store, { target: { kind: 'session', sessionId: 'work' } });
    let cancel!: Promise<void>;
    try {
      await act(async () => { await apply(dialog, dialog.initialConfig, 'start'); });
      await waitFor(() => expect(mocks.sessionStart).toHaveBeenCalledOnce());
      const task = getTaskSnapshot().find(item => item.state === 'running')!;
      act(() => { cancel = Promise.resolve(task.cancel!()); });
      await act(async () => readiness.resolve(running(dialog.initialConfig, 'work')));
      expect(getTaskSnapshot().find(item => item.id === task.id)?.state).toBe('cancelling');
      await act(async () => { cancellation.reject(new Error('Cannot cancel while a response is active')); await cancel; });
      expect(await screen.findByText('Cannot cancel while a response is active')).toBeInTheDocument();
      expect(getTaskSnapshot().find(item => item.id === task.id)?.state).toBe('failed');
      expect(mocks.sessionStop).not.toHaveBeenCalled();
      expect(store.updateConfig).toHaveBeenCalledOnce();
    } finally {
      await act(async () => { cancellation.resolve(); readiness.resolve(running(dialog.initialConfig, 'work')); await cancel; });
    }
  });

  it('launches normalized settings through native replacement without stopping first', async () => {
    const store = createTestStore();
    const live = running(store.cfg!); store.status = live;
    mocks.serverStatus.mockResolvedValue(live);
    mocks.preflightLaunch.mockImplementationOnce(async (cfg: AppConfig) => ({ ...cfg, ctx_size: 512 }));
    const dialog = await open(store, { target: { kind: 'default' } });
    await act(async () => { await apply(dialog, { ...dialog.initialConfig, ctx_size: 200 }, 'start'); });
    expect(store.cfg?.ctx_size).toBe(512);
    expect(store.cfg?.settings_profiles?.entries.filter(profile => (profile.provider ?? 'llama.cpp') === 'llama.cpp')).toHaveLength(2);
    expect(store.cfg?.settings_profiles?.entries.filter(profile => (profile.provider ?? 'llama.cpp') === 'llama.cpp')[0]).toMatchObject({ id: 'profile-old', settings: { ctx_size: 512 } });
    expect(store.start).toHaveBeenCalledWith(expect.objectContaining({ ctx_size: 512 }), true, { persist: false, operationId: defined(mocks.preflightLaunch.mock.calls[0])[1] });
    expect(store.stop).not.toHaveBeenCalled();
  });

  it.each(['default', 'session'] as const)('completes a normalized %s launch while another session is responding', async kind => {
    const store = createTestStore({ sessions: [namedSession()] });
    const preflight = deferred<AppConfig>();
    mocks.preflightLaunch.mockReturnValueOnce(preflight.promise);
    const target: ModelSettingsRequest['target'] = kind === 'default' ? { kind } : { kind, sessionId: 'work' };
    const dialog = await open(store, { target });
    await act(async () => { await apply(dialog, dialog.initialConfig, 'start'); });
    await waitFor(() => expect(mocks.preflightLaunch).toHaveBeenCalledOnce());
    const captured = structuredClone(defined(mocks.preflightLaunch.mock.calls[0])[0]);
    const operationId = defined(mocks.preflightLaunch.mock.calls[0])[1];
    setSessionActivity(kind === 'default' ? 'work' : 'default', true);
    await act(async () => { preflight.resolve({ ...captured, ctx_size: 8192 }); });
    await waitFor(() => expect(getTaskSnapshot().find(task => task.id === operationId)?.state).toBe('completed'));
    const saved = store.getConfig()!;
    const savedTarget = kind === 'session' ? sessionConfig(saved, saved.sessions!.find(session => session.id === 'work')!) : saved;
    expect(savedTarget.ctx_size).toBe(8192);
  });

  it('blocks a default launch only for a response on the default target itself', async () => {
    const store = createTestStore();
    const dialog = await open(store, { target: { kind: 'default' } });
    setSessionActivity('default', true);
    await act(async () => { await expect(apply(dialog, dialog.initialConfig, 'start')).rejects.toThrow('current response'); });
    expect(mocks.preflightLaunch).not.toHaveBeenCalled(); expect(store.start).not.toHaveBeenCalled();
    setSessionActivity('default', false);
    setSessionActivity('work', true);
    await act(async () => { await apply(dialog, dialog.initialConfig, 'start'); });
    await waitFor(() => expect(store.start).toHaveBeenCalledOnce());
  });

  it('starts a live default draft as a new saved session beside it', async () => {
    const store = createTestStore();
    const live = running(store.cfg!); store.status = live;
    mocks.serverStatus.mockResolvedValue(live);
    const dialog = await open(store, { target: { kind: 'default' } });
    expect(dialog.onStartNew).toBeDefined();
    const draft = { ...dialog.initialConfig, active_model: 'models/second.gguf', ctx_size: 4096 };
    await act(async () => { await dialog.onStartNew!(draft, editorResult(dialog, draft)); });
    await waitFor(() => expect(mocks.sessionStart).toHaveBeenCalledOnce());
    const created = defined(store.cfg!.sessions?.find(session => session.models.primary_model === 'models/second.gguf'));
    expect(created.id).not.toBe('default');
    expect(created.name).toBe('second.gguf');
    expect(sessionConfig(store.cfg!, created).ctx_size).toBe(4096);
    expect(mocks.sessionStart).toHaveBeenCalledWith(created.id, expect.objectContaining({ active_model: 'models/second.gguf', ctx_size: 4096 }), expect.objectContaining({ persist: false }));
    // The running default keeps its model and settings.
    expect(store.cfg!.active_model).toBe(live.model);
    expect(store.stop).not.toHaveBeenCalled(); expect(store.start).not.toHaveBeenCalled(); expect(mocks.sessionStop).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByTestId('settings-dialog')).not.toBeInTheDocument());
  });

  it('syncs auto-generated session names across GGUF and non-GGUF model switches while preserving custom names', async () => {
    const revision = 'a'.repeat(40);
    const snapshotDir = `/lib/hf/org/Qwen3-4B-MLX/snapshots/${revision}`;
    const autoGguf: SessionDefinition = {
      id: 'auto-gguf', name: 'Qwen4-35B-A3B-Q8_0.gguf', enabled: true,
      models: { primary_model: 'models/Qwen4-35B-A3B-Q8_0.gguf', mmproj: '', draft_model: '' },
      gpu: { gpu_ids: [], main_gpu: null, split_mode: 'none', tensor_split: [], draft_gpu_id: null },
    };
    const autoSafetensors: SessionDefinition = {
      id: 'auto-safe', name: 'model.safetensors', enabled: true,
      models: { primary_model: '/models/model-00001-of-00002.safetensors', mmproj: '', draft_model: '' },
      gpu: { gpu_ids: [], main_gpu: null, split_mode: 'none', tensor_split: [], draft_gpu_id: null },
    };
    const customSession: SessionDefinition = { ...namedSession(), id: 'custom', name: 'Vision workspace' };
    const workSession = namedSession(); // name: 'Work', primary_model: 'work.gguf'
    const store = createTestStore({ sessions: [autoGguf, autoSafetensors, customSession, workSession] });

    // 1. GGUF auto-named session switches to another GGUF -> name follows.
    let dialog = await open(store, { target: { kind: 'session', sessionId: 'auto-gguf' } });
    await act(async () => { await apply(dialog, { ...dialog.initialConfig, active_model: 'models/Inkling-2-Mini-UD-Q4_K_XL.gguf' }, 'save'); });
    expect(store.cfg!.sessions!.find(item => item.id === 'auto-gguf')?.name).toBe('Inkling-2-Mini-UD-Q4_K_XL.gguf');

    // 2. Non-GGUF safetensors shard auto-named session switches to HF snapshot dir -> name follows.
    dialog = await open(store, { target: { kind: 'session', sessionId: 'auto-safe' } });
    await act(async () => { await apply(dialog, { ...dialog.initialConfig, active_model: snapshotDir }, 'save'); });
    expect(store.cfg!.sessions!.find(item => item.id === 'auto-safe')?.name).toBe('Qwen3-4B-MLX');

    // 3. Switching from HF snapshot dir to repo ID -> name follows.
    dialog = await open(store, { target: { kind: 'session', sessionId: 'auto-safe' } });
    await act(async () => { await apply(dialog, { ...dialog.initialConfig, active_model: 'acme/gemma-3-4b' }, 'save'); });
    expect(store.cfg!.sessions!.find(item => item.id === 'auto-safe')?.name).toBe('gemma-3-4b');

    // 4. First-time unnamed draft saved via onProfileCommit, then model changed in the same dialog -> final name wins.
    const freshDraft: SessionDefinition = {
      id: 'fresh-draft', name: '', enabled: true,
      models: { primary_model: 'models/first.gguf', mmproj: '', draft_model: '' },
      gpu: { gpu_ids: [], main_gpu: null, split_mode: 'none', tensor_split: [], draft_gpu_id: null },
    };
    dialog = await open(store, { target: { kind: 'session', sessionId: 'fresh-draft' }, definition: freshDraft });
    const firstConfig = { ...dialog.initialConfig, active_model: 'models/first.gguf' };
    let committed!: ProfileCommitResult;
    await act(async () => { committed = await dialog.onProfileCommit(firstConfig, editorResult(dialog, firstConfig), true); });
    expect(store.cfg!.sessions!.find(item => item.id === 'fresh-draft')?.name).toBe('first.gguf');
    const secondConfig = { ...committed.config, active_model: snapshotDir };
    await act(async () => {
      await mocks.dialog!.onApply(secondConfig, 'save', {
        baseRevision: committed.config.settings_profiles!.revision,
        library: structuredClone(committed.config.settings_profiles!),
        application: committed.application,
      });
    });
    expect(store.cfg!.sessions!.find(item => item.id === 'fresh-draft')?.name).toBe('Qwen3-4B-MLX');

    // 5. Custom-named sessions keep their names (including 'Work' on 'work.gguf').
    dialog = await open(store, { target: { kind: 'session', sessionId: 'work' } });
    await act(async () => { await apply(dialog, { ...dialog.initialConfig, active_model: 'models/other.gguf' }, 'save'); });
    expect(store.cfg!.sessions!.find(item => item.id === 'work')?.name).toBe('Work');

    dialog = await open(store, { target: { kind: 'session', sessionId: 'custom' } });
    await act(async () => { await apply(dialog, { ...dialog.initialConfig, active_model: snapshotDir }, 'save'); });
    expect(store.cfg!.sessions!.find(item => item.id === 'custom')?.name).toBe('Vision workspace');
  });

  it('stops the default target from inside the dialog', async () => {
    const store = createTestStore();
    const dialog = await open(store, { target: { kind: 'default' } });
    act(() => dialog.onStop!());
    expect(store.stop).toHaveBeenCalledOnce();
  });

  it('stops a session target from inside the dialog', async () => {
    const store = createTestStore({ sessions: [namedSession()] });
    const dialog = await open(store, { target: { kind: 'session', sessionId: 'work' } });
    act(() => dialog.onStop!());
    expect(mocks.sessionStop).toHaveBeenCalledWith('work');
    expect(store.stop).not.toHaveBeenCalled();
  });

  it('keeps settings savable mid-transition and defers only the launch', async () => {
    const store = createTestStore();
    mocks.serverStatus.mockResolvedValue({ state: 'starting' });
    const dialog = await open(store, { target: { kind: 'default' } });
    // Two overlapping launches would race over the same process...
    await act(async () => { await expect(apply(dialog, dialog.initialConfig, 'start')).rejects.toThrow('Wait for the current model operation'); });
    expect(store.start).not.toHaveBeenCalled();
    // ...but writing settings for the next load does not, and refusing that is
    // what made the dialog useless for the length of a VRAM load.
    await act(async () => { await apply(dialog, { ...dialog.initialConfig, temperature: 0.2 }, 'save'); });
    expect(store.cfg?.temperature).toBe(0.2);
  });

  it('starts a named session while the default slot loads and unrelated runtime work runs', async () => {
    const store = createTestStore({ sessions: [namedSession()] });
    store.busy = true; store.status = { state: 'starting', model: store.cfg!.active_model };
    mocks.serverStatus.mockResolvedValue({ state: 'starting' });
    registerTask({ id: 'runtime-other', kind: 'runtime', label: 'Install engine', interruptible: true });
    const dialog = await open(store, { target: { kind: 'session', sessionId: 'work' } });
    await act(async () => { await apply(dialog, dialog.initialConfig, 'start'); });
    await waitFor(() => expect(mocks.sessionStart).toHaveBeenCalledWith('work', expect.anything(), expect.anything()));
    expect(store.start).not.toHaveBeenCalled();
  });

  it('defers a default launch while the default slot itself is busy', async () => {
    const store = createTestStore();
    store.busy = true;
    const dialog = await open(store, { target: { kind: 'default' } });
    await act(async () => { await expect(apply(dialog, dialog.initialConfig, 'start')).rejects.toThrow('Wait for the current model operation'); });
    expect(store.start).not.toHaveBeenCalled();
  });

  it('refuses a named session launch while a benchmark measures', async () => {
    const store = createTestStore({ sessions: [namedSession()] });
    registerTask({ id: 'benchmark-run', kind: 'benchmark', label: 'Benchmark', interruptible: false });
    const dialog = await open(store, { target: { kind: 'session', sessionId: 'work' } });
    await act(async () => { await expect(apply(dialog, dialog.initialConfig, 'start')).rejects.toThrow('Wait for the current model operation'); });
    expect(mocks.sessionStart).not.toHaveBeenCalled();
  });

  it('closes as soon as a launch is issued, leaving the load to finish on its own', async () => {
    // Reading a model into VRAM takes minutes, and this dialog is modal: waiting
    // for the load here put an unusable overlay over the whole app for that long.
    const store = createTestStore();
    let resolveStart = () => {};
    vi.mocked(store.start).mockReturnValueOnce(new Promise<string>(resolve => { resolveStart = () => resolve(''); }));
    const dialog = await open(store, { target: { kind: 'default' } });
    await act(async () => { await apply(dialog, { ...dialog.initialConfig, active_model: 'replacement.gguf' }, 'start'); });
    expect(store.start).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.queryByTestId('settings-dialog')).not.toBeInTheDocument());
    await act(async () => { resolveStart(); });
  });

  it('retains a successful save if starting the selected model fails', async () => {
    const store = createTestStore();
    vi.mocked(store.start).mockRejectedValueOnce(new Error('runtime failed'));
    const dialog = await open(store, { target: { kind: 'default' } });
    // The launch is reported by the store's own status and error banner, so the
    // failure no longer has to keep a dialog open to be seen.
    await act(async () => { await apply(dialog, { ...dialog.initialConfig, active_model: 'replacement.gguf' }, 'start'); });
    expect(store.cfg?.active_model).toBe('replacement.gguf');
    expect(store.stop).not.toHaveBeenCalled();
  });

  it('retries a failed launch from the committed profile revision without duplicate profiles', async () => {
    const store = createTestStore();
    vi.mocked(store.start).mockRejectedValueOnce(new Error('runtime failed'));
    const dialog = await open(store, { target: { kind: 'default' } });
    const draft = { ...dialog.initialConfig, active_model: 'replacement.gguf', ctx_size: 8192 };
    await act(async () => { await apply(dialog, draft, 'start', 'profile-new'); });
    expect(store.cfg?.settings_profiles?.revision).toBe(2);
    await waitFor(() => expect(screen.queryByTestId('settings-dialog')).not.toBeInTheDocument());

    // Reopening reads the library the first attempt committed, so the retry edits
    // that profile instead of saving a second copy of it.
    act(() => context.open({ target: { kind: 'default' } }));
    await waitFor(() => expect(screen.getByTestId('settings-dialog')).toBeInTheDocument());
    const reopened = mocks.dialog!;
    expect(reopened.initialApplication?.system_prompt).toBe('New prompt');
    await act(async () => { await apply(reopened, reopened.initialConfig, 'start', 'profile-new'); });
    expect(store.start).toHaveBeenCalledTimes(2);
    expect(store.cfg?.settings_profiles?.entries.filter(profile => (profile.provider ?? 'llama.cpp') === 'llama.cpp')).toHaveLength(2);
    expect(defined(store.cfg?.settings_profiles?.applied[profileTargetKey('replacement.gguf')]).system_prompt).toBe('New prompt');
    expect(store.stop).not.toHaveBeenCalled();
  });

  it('keeps live request settings and profile when changes are saved for the next run', async () => {
    const store = createTestStore({ sessions: [namedSession()] });
    const liveConfig = sessionConfig(store.cfg!, defined(store.cfg!.sessions![0]));
    const live = running(liveConfig, 'work');
    mocks.sessionList.mockResolvedValue([live]);
    const dialog = await open(store, { target: { kind: 'session', sessionId: 'work' } });
    await act(async () => { await apply(dialog, { ...dialog.initialConfig, ctx_size: 8192, temperature: 0.2 }, 'save', 'profile-new'); });
    const saved = sessionConfig(store.cfg!, defined(store.cfg!.sessions![0]));
    expect(saved).toMatchObject({ ctx_size: 8192, temperature: 0.2 });
    expect(context.getRequestConfig('work', saved, live)).toMatchObject({ ctx_size: 4096, temperature: 0.8 });
    expect(context.getRequestProfile('work', liveConfig)?.system_prompt).toBe('Old prompt');
    expect(store.cfg?.settings_profiles?.applied['session:work']).toMatchObject({ profile_id: 'profile-new', system_prompt: 'New prompt' });
    expect(mocks.applyRequestSettings).not.toHaveBeenCalled(); expect(mocks.sessionStart).not.toHaveBeenCalled();
  });

  it('applies request-only edits to the running target without restarting its process', async () => {
    const store = createTestStore({ sessions: [namedSession()] });
    const liveConfig = sessionConfig(store.cfg!, defined(store.cfg!.sessions![0]));
    mocks.sessionList.mockResolvedValue([running(liveConfig, 'work')]);
    const dialog = await open(store, { target: { kind: 'session', sessionId: 'work' } });
    await act(async () => { await apply(dialog, { ...dialog.initialConfig, temperature: 0.2 }, 'save'); });
    expect(mocks.applyRequestSettings).toHaveBeenCalledWith(expect.objectContaining({ active_model: 'work.gguf', temperature: 0.2 }), 'work');
    expect(mocks.sessionStart).not.toHaveBeenCalled(); expect(store.start).not.toHaveBeenCalled();
    expect(store.stop).not.toHaveBeenCalled(); expect(mocks.preflightLaunch).not.toHaveBeenCalled();
    expect(store.cfg?.temperature).toBe(0.8);
  });

  it('applies a prompt-only edit to the next request without restarting a running model', async () => {
    const store = createTestStore();
    const live = running(store.cfg!); store.status = live;
    mocks.serverStatus.mockResolvedValue(live);
    const dialog = await open(store, { target: { kind: 'default' } });
    const edit = editorResult(dialog, dialog.initialConfig);
    edit.application.system_prompt = 'Only the prompt changed';
    await act(async () => { await dialog.onApply(dialog.initialConfig, 'save', edit); });
    expect(mocks.applyRequestSettings).toHaveBeenCalledOnce();
    expect(context.getRequestProfile('default', store.cfg!)?.system_prompt).toBe('Only the prompt changed');
    expect(store.start).not.toHaveBeenCalled();
    expect(defined(store.cfg?.settings_profiles?.entries.filter(profile => (profile.provider ?? 'llama.cpp') === 'llama.cpp')[0]).system_prompt).toBe('Only the prompt changed');
  });

  it('uses the saved profile after another entry point restarts the same model', async () => {
    const store = createTestStore({ sessions: [namedSession()] });
    const liveConfig = sessionConfig(store.cfg!, defined(store.cfg!.sessions![0]));
    const live = running(liveConfig, 'work');
    mocks.sessionList.mockResolvedValue([live]);
    const dialog = await open(store, { target: { kind: 'session', sessionId: 'work' } });
    await act(async () => { await apply(dialog, { ...dialog.initialConfig, ctx_size: 8192 }, 'save', 'profile-new'); });
    expect(context.getRequestProfile('work', liveConfig)?.system_prompt).toBe('Old prompt');
    const restarted = sessionConfig(store.cfg!, defined(store.cfg!.sessions![0]));
    context.getRequestConfig('work', restarted, { ...running(restarted, 'work'), pid: 5678 });
    expect(context.getRequestProfile('work', restarted)?.system_prompt).toBe('New prompt');
  });

  it('shows the new running profile after an external restart without visiting chat', async () => {
    const store = createTestStore();
    const live = running(store.cfg!); store.status = live;
    mocks.serverStatus.mockResolvedValue(live);
    const dialog = await open(store, { target: { kind: 'default' } });
    await act(async () => { await apply(dialog, { ...dialog.initialConfig, ctx_size: 8192 }, 'save', 'profile-new'); });
    store.status = { ...running(store.cfg!), pid: 5678 };
    act(() => context.open({ target: { kind: 'default' } }));
    expect(mocks.dialog?.liveApplication?.system_prompt).toBe('New prompt');
    expect(mocks.dialog?.liveApplication?.profile_id).toBe('profile-new');
  });
});

describe('session polling', () => {
  it('skips editor renders when a poll only changes usage counters and delivers lifecycle changes', async () => {
    const store = createTestStore({ sessions: [namedSession()] });
    const cfg = sessionConfig(store.cfg!, defined(store.cfg!.sessions![0]));
    mocks.native = true;
    let idle = 0;
    const nextStatus = () => ({ ...running(cfg, 'work'), idle_seconds: ++idle, active_requests: idle % 2 });
    let finishInitial!: (value: SessionStatus[]) => void;
    const firstResult = new Promise<SessionStatus[]>(resolve => { finishInitial = resolve; });
    mocks.sessionList.mockImplementation(async () => [nextStatus()]).mockReturnValueOnce(firstResult);
    const initialDialog = await open(store, { target: { kind: 'session', sessionId: 'work' } });
    await initialPoll();
    expect(initialDialog.liveState).toBe('stopped');
    await act(async () => { finishInitial([nextStatus()]); });
    await waitFor(() => expect(mocks.dialog?.liveState).toBe('running'));
    // The first render can precede the initial IPC result. Measure usage-only
    // polls from the delivered props, not that immutable first-render snapshot.
    const dialog = mocks.dialog!;
    const renders = mocks.renders;
    const props = mocks.dialog;
    await pollSessions();
    await pollSessions();
    await pollSessions();
    expect(mocks.renders).toBe(renders);
    expect(mocks.dialog).toBe(props);
    expect(dialog.liveState).toBe('running');

    mocks.sessionList.mockResolvedValue([{ ...running({ ...cfg, temperature: 0.4 }, 'work'), state: 'starting' }]);
    await pollSessions();
    expect(mocks.renders).toBe(renders + 1);
    expect(mocks.dialog?.liveState).toBe('starting');
    expect(mocks.dialog?.liveConfig?.temperature).toBe(0.4);
  });

  it('keeps another target current for a later session editor opened after the poll', async () => {
    const store = createTestStore({ sessions: [namedSession()] });
    const cfg = sessionConfig(store.cfg!, defined(store.cfg!.sessions![0]));
    mocks.native = true;
    mocks.sessionList.mockResolvedValue([running(cfg, 'work')]);
    await open(store, { target: { kind: 'default' } });
    await initialPoll();

    mocks.sessionList.mockResolvedValue([{ ...running({ ...cfg, temperature: 0.3 }, 'work'), state: 'starting', pid: 5678 }]);
    await pollSessions();
    act(() => context.open({ target: { kind: 'session', sessionId: 'work' } }));
    await waitFor(() => expect(mocks.dialog?.liveState).toBe('starting'));
    expect(mocks.dialog?.liveConfig?.temperature).toBe(0.3);
  });

  it('delivers nested execution changes when the same session object is reused in StrictMode', async () => {
    const store = createTestStore({ sessions: [namedSession()] });
    const cfg = sessionConfig(store.cfg!, defined(store.cfg!.sessions![0]));
    const status = running(cfg, 'work');
    mocks.native = true;
    mocks.sessionList.mockResolvedValue([status]);
    render(<StrictMode><ModelSettingsProvider store={store}><Consumer /></ModelSettingsProvider></StrictMode>);
    act(() => context.open({ target: { kind: 'session', sessionId: 'work' } }));
    await waitFor(() => expect(mocks.dialog?.liveConfig?.temperature).toBe(cfg.temperature));

    status.execution!.temperature = 0.35;
    status.execution!.gpu = { ...cfg.gpu!, gpu_ids: ['gpu-2'] };
    await pollSessions();
    expect(mocks.dialog?.liveConfig).toMatchObject({ temperature: 0.35, gpu: { gpu_ids: ['gpu-2'] } });
    status.execution!.gpu.gpu_ids[0] = 'gpu-3';
    await pollSessions();
    expect(mocks.dialog?.liveConfig?.gpu?.gpu_ids).toEqual(['gpu-3']);

    status.state = 'stopping';
    await pollSessions();
    expect(mocks.dialog?.liveState).toBe('stopping');
    status.model = 'replacement.gguf';
    status.execution!.active_model = 'replacement.gguf';
    await pollSessions();
    expect(mocks.dialog?.liveConfig?.active_model).toBe('replacement.gguf');
    // An unassigned replacement must not keep the previous model's profile.
    expect(mocks.dialog?.liveApplication).toBeUndefined();
  });

  it.each([
    { name: 'omitted to native null', initialPid: undefined, nextPid: null },
    { name: 'native null to omitted', initialPid: null, nextPid: undefined },
  ])('refreshes the displayed profile when only the PID changes from $name', async ({ initialPid, nextPid }) => {
    const store = createTestStore({ sessions: [namedSession()] });
    const cfg = sessionConfig(store.cfg!, defined(store.cfg!.sessions![0]));
    // Native Option<u32> serializes as null; optional frontend status fields
    // may be absent. Both wire shapes must retain their process identity.
    const wireStatus = (pid: number | null | undefined): SessionStatus => JSON.parse(JSON.stringify({ ...running(cfg, 'work'), pid })) as SessionStatus;
    let status = wireStatus(initialPid);
    mocks.native = true;
    mocks.sessionList.mockImplementation(async () => [status]);
    await open(store, { target: { kind: 'session', sessionId: 'work' } });
    await initialPoll();
    const dialog = mocks.dialog!;
    const draft = { ...dialog.initialConfig, ctx_size: 8192 };
    await act(async () => { await dialog.onProfileCommit(draft, { ...editorResult(dialog, draft, 'profile-new'), saveMode: 'all' }, true); });
    expect(mocks.dialog?.liveApplication?.system_prompt).toBe('Old prompt');

    status = wireStatus(nextPid);
    await pollSessions();
    expect(mocks.dialog?.liveApplication?.system_prompt).toBe('New prompt');
    status = wireStatus(initialPid);
    await pollSessions();
    expect(mocks.dialog?.liveApplication?.system_prompt).toBe('Old prompt');
  });

  it('offers a new-session launch only while its own session is live', async () => {
    const store = createTestStore({ sessions: [namedSession()] });
    const cfg = sessionConfig(store.cfg!, defined(store.cfg!.sessions![0]));
    const selected = running(cfg, 'work');
    let statuses = [selected];
    mocks.native = true;
    mocks.sessionList.mockImplementation(async () => statuses);
    await open(store, { target: { kind: 'session', sessionId: 'work' } });
    await initialPoll();
    expect(mocks.dialog?.onStartNew).toBeDefined();

    // Other sessions coming and going never change what this target offers.
    statuses = [selected, { ...running(cfg, 'other'), state: 'starting' }];
    await pollSessions();
    expect(mocks.dialog?.onStartNew).toBeDefined();
    statuses = [{ ...running(cfg, 'other'), state: 'running' }];
    await pollSessions();
    expect(mocks.dialog?.liveState).toBe('stopped');
    expect(mocks.dialog?.liveConfig).toBeUndefined();
    expect(mocks.dialog?.onStartNew).toBeUndefined();
  });

  it('refreshes the editor label and missing-session feedback when the locale changes between polls', async () => {
    const store = createTestStore({ sessions: [namedSession()] });
    mocks.native = true;
    mocks.sessionList.mockResolvedValue([running(sessionConfig(store.cfg!, defined(store.cfg!.sessions![0])), 'work')]);
    const view = render(<ModelSettingsProvider store={store}><Consumer /></ModelSettingsProvider>);
    act(() => context.open({ target: { kind: 'session', sessionId: 'work' } }));
    await initialPoll();
    expect(mocks.dialog?.targetLabel).toBe('Session: Work');
    mocks.locale = 'ko';
    view.rerender(<ModelSettingsProvider store={store}><Consumer /></ModelSettingsProvider>);
    expect(mocks.dialog?.targetLabel).toBe('세션: Work');
    act(() => context.open({ target: { kind: 'session', sessionId: 'removed' } }));
    expect(screen.getByRole('alert')).toHaveTextContent('선택한 세션이 삭제되었습니다. 설정을 다시 열어 세션을 선택해 주세요.');
  });

  it('reopens with a fresh first result after a pending poll completes while closed', async () => {
    const store = createTestStore({ sessions: [namedSession()] });
    const cfg = sessionConfig(store.cfg!, defined(store.cfg!.sessions![0]));
    mocks.native = true;
    mocks.sessionList.mockImplementation(async () => [running(cfg, 'work')]);
    await open(store, { target: { kind: 'session', sessionId: 'work' } });
    await initialPoll();
    expect(mocks.dialog?.liveState).toBe('running');
    let finish!: (value: SessionStatus[]) => void;
    mocks.sessionList.mockImplementationOnce(() => new Promise<SessionStatus[]>(resolve => { finish = resolve; }));
    const calls = mocks.sessionList.mock.calls.length;
    act(() => notifySessionStatusChanged());
    await vi.waitFor(() => expect(mocks.sessionList.mock.calls.length).toBeGreaterThan(calls));
    act(() => mocks.dialog!.onClose());
    await act(async () => { finish([{ ...running(cfg, 'work'), state: 'failed' }]); });
    expect(screen.queryByTestId('settings-dialog')).not.toBeInTheDocument();

    mocks.sessionList.mockImplementation(async () => [{ ...running({ ...cfg, temperature: 0.25 }, 'work'), state: 'starting' }]);
    act(() => context.open({ target: { kind: 'session', sessionId: 'work' } }));
    await waitFor(() => expect(mocks.dialog?.liveState).toBe('starting'));
    expect(mocks.dialog?.liveConfig?.temperature).toBe(0.25);
  });
});

describe('running profile without a live cache', () => {
  class Failure extends Component<{ children: ReactNode }, { error?: Error }> {
    override state: { error?: Error } = {};
    static getDerivedStateFromError(error: Error) { return { error }; }
    override render() { return this.state.error ? <p role="alert">{this.state.error.message}</p> : this.props.children; }
  }
  // Each re-render stands in for a session poll: the provider renders again
  // with whatever the store holds at that moment.
  async function openView(store: AppStore, request: ModelSettingsRequest) {
    const tree = () => <Failure><ModelSettingsProvider store={store}><Consumer /></ModelSettingsProvider></Failure>;
    const view = render(tree());
    act(() => context.open(request));
    await waitFor(() => expect(mocks.dialog).not.toBeNull());
    return () => view.rerender(tree());
  }
  const live = () => mocks.dialog?.liveApplication;
  const key = profileTargetKey('model.gguf');

  it('follows saved and in-place configuration changes, the loaded model and the engine of the default target', async () => {
    const store = createTestStore();
    const cfg = store.cfg!;
    store.status = running(cfg);
    const rerender = await openView(store, { target: { kind: 'default' } });
    expect(live()).toMatchObject({ model: 'model.gguf', profile_id: 'profile-old', profile_name: 'Old', system_prompt: 'Old prompt' });

    // The test store assigns each saved patch onto the same configuration object.
    await store.updateConfig(current => ({ settings_profiles: { ...current.settings_profiles!,
      entries: current.settings_profiles!.entries.map(entry => entry.id === 'profile-old' ? { ...entry, name: 'Renamed' } : entry) } }));
    rerender();
    expect(store.cfg).toBe(cfg);
    expect(live()).toMatchObject({ profile_id: 'profile-old', profile_name: 'Renamed', system_prompt: 'Old prompt' });

    await store.updateConfig(current => ({ settings_profiles: { ...current.settings_profiles!, applied: { ...current.settings_profiles!.applied,
      [key]: { ...defined(current.settings_profiles!.applied[key]), system_prompt: 'Saved prompt' } } } }));
    rerender();
    expect(live()).toMatchObject({ profile_id: 'profile-old', system_prompt: 'Saved prompt' });

    defined(cfg.settings_profiles!.applied[key]).profile_id = 'profile-new';
    rerender();
    expect(live()).toMatchObject({ profile_id: 'profile-new', profile_name: 'New', system_prompt: 'Saved prompt' });

    await store.updateConfig(current => ({ settings_profiles: setDefaultSettingsProfile(current.settings_profiles!, 'profile-old') }));
    rerender();
    expect(cfg.settings_profiles!.default_profile_id).toBe('profile-old');
    expect(live()).toMatchObject({ profile_id: 'profile-new', profile_name: 'New', system_prompt: 'Saved prompt' });

    // Without a saved snapshot, the running target is recovered from the execution values.
    await store.updateConfig(current => ({ settings_profiles: { ...current.settings_profiles!,
      applied: Object.fromEntries(Object.entries(current.settings_profiles!.applied).filter(([target]) => target !== key)) } }));
    rerender();
    expect(live()).toMatchObject({ model: 'model.gguf', settings: { temperature: 0.8 } });
    await store.updateConfig({ temperature: 0.3 });
    rerender();
    expect(live()).toMatchObject({ model: 'model.gguf', settings: { temperature: 0.3 } });

    const other = { ...cfg, active_model: 'other.gguf', temperature: 0.6 };
    await store.updateConfig(current => ({ settings_profiles: { ...current.settings_profiles!, applied: { ...current.settings_profiles!.applied,
      [profileTargetKey('other.gguf')]: materializeProfileApplication(other, 'Other prompt', defined(current.settings_profiles!.entries[1])) } } }));
    rerender();
    expect(live()).toMatchObject({ model: 'model.gguf', settings: { temperature: 0.3 } });
    store.status = running(other);
    rerender();
    expect(live()).toMatchObject({ model: 'other.gguf', profile_id: 'profile-new', system_prompt: 'Other prompt', settings: { temperature: 0.6 } });
    const shown = structuredClone(live());
    store.status = { ...running(other), pid: 5678 };
    rerender();
    expect(live()).toEqual(shown);

    await store.updateConfig({ active_provider: 'vllm' });
    rerender();
    expect(live()).toMatchObject({ provider: 'vllm', model: 'other.gguf' });
    expect(store.updateConfig).toHaveBeenCalledTimes(7);
    expect(store.start).not.toHaveBeenCalled();
  });

  it('prefers the live cache of the same process and returns to it after another process was shown', async () => {
    const store = createTestStore();
    const status = running(store.cfg!); store.status = status;
    mocks.serverStatus.mockResolvedValue(status);
    const rerender = await openView(store, { target: { kind: 'default' } });
    const edit = editorResult(mocks.dialog!, mocks.dialog!.initialConfig);
    edit.application.system_prompt = 'Delivered prompt';
    await act(async () => { await mocks.dialog!.onProfileCommit(mocks.dialog!.initialConfig, { ...edit, saveMode: 'all' }, true); });
    expect(mocks.applyRequestSettings).toHaveBeenCalledOnce();
    expect(live()?.system_prompt).toBe('Delivered prompt');

    await store.updateConfig(current => ({ settings_profiles: { ...current.settings_profiles!, applied: { ...current.settings_profiles!.applied,
      [key]: { ...defined(current.settings_profiles!.applied[key]), system_prompt: 'Later saved prompt' } } } }));
    rerender();
    expect(live()?.system_prompt).toBe('Delivered prompt');
    store.status = { ...status, pid: 5678 };
    rerender();
    expect(live()?.system_prompt).toBe('Later saved prompt');
    store.status = status;
    rerender();
    expect(live()?.system_prompt).toBe('Delivered prompt');
  });

  it('shows the saved profile of each running session target', async () => {
    mocks.native = true;
    const work = namedSession();
    const play = { ...namedSession(), id: 'play', name: 'Play', models: { ...work.models, primary_model: 'play.gguf' } };
    const store = createTestStore({ sessions: [work, play] });
    const cfg = store.cfg!;
    cfg.settings_profiles!.applied['session:play'] = materializeProfileApplication(sessionConfig(cfg, play), 'Play prompt', defined(cfg.settings_profiles!.entries[1]));
    mocks.sessionList.mockImplementation(async () => [running(sessionConfig(cfg, work), 'work'), running(sessionConfig(cfg, play), 'play')]);
    await openView(store, { target: { kind: 'session', sessionId: 'work' } });
    await waitFor(() => expect(live()).toMatchObject({ model: 'work.gguf', profile_id: 'profile-old', system_prompt: 'Old prompt' }));
    act(() => context.open({ target: { kind: 'session', sessionId: 'play' } }));
    await waitFor(() => expect(live()).toMatchObject({ model: 'play.gguf', profile_id: 'profile-new', system_prompt: 'Play prompt' }));
    act(() => context.open({ target: { kind: 'session', sessionId: 'work' } }));
    await waitFor(() => expect(live()).toMatchObject({ model: 'work.gguf', profile_id: 'profile-old', system_prompt: 'Old prompt' }));
  });

  it('reads a target without a stored library from browser storage on every render and reports invalid storage', async () => {
    const legacy = (prompt: string) => JSON.stringify({ version: 4, server: [], model: [{ id: 'old', name: 'Old', system_prompt: prompt }] });
    localStorage.setItem('aiolm-model-profiles', legacy('Legacy prompt'));
    const store = createBaseTestStore();
    store.status = running(store.cfg!);
    const rerender = await openView(store, { target: { kind: 'default' } });
    expect(store.cfg).not.toHaveProperty('settings_profiles');
    expect(live()).toMatchObject({ model: 'model.gguf', system_prompt: 'Legacy prompt' });
    localStorage.setItem('aiolm-model-profiles', legacy('Changed legacy prompt'));
    rerender();
    expect(live()).toMatchObject({ model: 'model.gguf', system_prompt: 'Changed legacy prompt' });
    localStorage.setItem('aiolm-model-profiles', '{invalid');
    rerender();
    expect(screen.getByRole('alert')).toHaveTextContent('Cannot import saved profiles: invalid aiolm-model-profiles. The original data has been preserved.');
    expect(localStorage.getItem('aiolm-model-profiles')).toBe('{invalid');
    expect(store.updateConfig).not.toHaveBeenCalled();
  });

  it('reports a stored library error on the next render instead of the earlier running profile', async () => {
    const store = createTestStore();
    store.status = running(store.cfg!);
    const rerender = await openView(store, { target: { kind: 'default' } });
    expect(live()?.system_prompt).toBe('Old prompt');
    const posix = '/Models/Example.gguf';
    const saved = { ...defined(store.cfg!.settings_profiles!.applied[key]), model: posix };
    await store.updateConfig(current => ({ settings_profiles: { ...current.settings_profiles!, applied: { ...current.settings_profiles!.applied,
      'model:/models/example.gguf': saved, [profileTargetKey(posix)]: { ...saved, system_prompt: 'Different prompt' } } } }));
    rerender();
    expect(screen.getByRole('alert')).toHaveTextContent(/^Conflicting saved settings for the same model path\.$/);
  });
});

describe('post-save profile removal snapshots', () => {
  function removalStore(removedId = 'profile-old', retainedId = 'profile-new') {
    const store = createTestStore({ runtime_defaults: [], sessions: [namedSession()],
      chat_options: { stop: ['old request'] }, provider_options: { 'llama.cpp': { synthetic: { order: ['old'] } } } });
    const library = store.cfg!.settings_profiles!;
    defined(library.entries[0]).id = removedId;
    defined(library.entries[1]).id = retainedId;
    defined(library.entries[1]).settings = { ...defined(library.entries[1]).settings, temperature: 0.25, ctx_size: 32768,
      chat_options: { stop: [' retained ', '\n'], synthetic: { order: ['second', 'first'] } } };
    defined(library.entries[1]).system_prompt = '  Replacement prompt\n';
    for (const application of Object.values(library.applied)) application.profile_id = removedId;
    defined(store.cfg!.sessions![0]).model_profile_id = removedId;
    library.default_profile_id = retainedId;
    store.cfg!.settings_profiles = ensureProfileLibrary(library);
    return store;
  }

  function expectedTarget(saved: AppConfig, initial: AppConfig, kind: 'default' | 'session' | 'benchmark', retainedId: string) {
    const target = kind === 'session' ? sessionConfig(saved, saved.sessions!.find(item => item.id === 'work')!)
      : kind === 'default' ? saved : executionConfig(saved, executionSettings(initial));
    const profile = saved.settings_profiles!.entries.find(entry => entry.id === retainedId)!;
    const application = materializeProfileApplication(applySettingsProfile(target, profile), profile.system_prompt ?? '', profile);
    return { config: { ...executionConfig(target, application.settings), settings_profiles: saved.settings_profiles }, application };
  }

  it.each([
    { kind: 'default', removedId: '\u00e9', retainedId: 'e\u0301' },
    { kind: 'session', removedId: 'Exact', retainedId: 'exact' },
    { kind: 'benchmark', removedId: '__proto__', retainedId: 'constructor' },
    { kind: 'benchmark', removedId: 'constructor', retainedId: '__proto__' },
  ] as const)('uses the returned queued-save snapshot for $kind and literal id $removedId', async ({ kind, removedId, retainedId }) => {
    const store = removalStore(removedId, retainedId);
    const liveBase = structuredClone(store.cfg!);
    const live = running(liveBase); store.status = live;
    mocks.serverStatus.mockResolvedValue(live);
    const prime = await open(store, { target: { kind: 'default' } });
    await act(async () => { await apply(prime, { ...prime.initialConfig, ctx_size: 8192 }, 'save', removedId); });
    expect(context.getRequestProfile('default', liveBase)?.id).toBe(removedId);

    const onApply = vi.fn();
    const targetConfig = { ...store.cfg!, active_model: 'target.gguf' };
    const request: ModelSettingsRequest = kind === 'default' ? { target: { kind }, onApply }
      : kind === 'session' ? { target: { kind, sessionId: 'work' }, onApply }
      : { target: { kind, id: 'target' }, config: targetConfig,
        application: materializeProfileApplication(targetConfig, 'Old prompt', store.cfg!.settings_profiles!.entries.find(entry => entry.id === removedId)!), onApply };
    act(() => context.open(request));
    const dialog = mocks.dialog!;
    const edit = editorResult(dialog, dialog.initialConfig, removedId);
    edit.baseLibrary = structuredClone(edit.library);
    edit.library.entries.find(entry => entry.id === retainedId)!.name = 'Retained after save';
    const editBefore = structuredClone(edit);
    const previousLibrary = store.cfg!.settings_profiles!;
    const previousBefore = structuredClone(previousLibrary);
    const baseRevision = previousLibrary.revision;

    // A real save queue holds an unrelated write, then a background deletion,
    // then the provider's metadata-only edit. Its patch is resolved against the
    // latest configuration, while the provider captured the earlier library.
    let current = store.cfg!;
    let release!: () => void;
    let persistenceCalls = 0;
    const queue = createConfigSaveQueue<AppConfig>(() => current, value => { current = value; store.cfg = value; }, async value => {
      if (++persistenceCalls === 1) await new Promise<void>(resolve => { release = resolve; });
      return structuredClone(value);
    }, () => undefined);
    store.getConfig = () => current;
    store.updateConfig = vi.fn(queue);
    let blocker!: Promise<AppConfig>;
    await act(async () => { blocker = queue({}); await waitFor(() => expect(release).toBeTypeOf('function')); });
    const background = queue(latestCfg => {
      const library = deleteSettingsProfile(latestCfg.settings_profiles!, removedId);
      return profileLibraryConfigPatch(latestCfg, { baseRevision: latestCfg.settings_profiles!.revision, library,
        application: structuredClone(defined(library.applied[profileTargetKey(latestCfg.active_model)])) });
    });
    let pending!: ReturnType<ModelSettingsDialogProps['onProfileCommit']>;
    act(() => { pending = dialog.onProfileCommit(dialog.initialConfig, edit, false); });
    expect(onApply).not.toHaveBeenCalled();
    expect(store.updateConfig).toHaveBeenCalledOnce();
    let backgroundSaved!: AppConfig;
    let result!: Awaited<typeof pending>;
    await act(async () => { release(); await blocker; backgroundSaved = await background; result = await pending; });
    expect(edit.library.entries.some(entry => entry.id === removedId)).toBe(true);
    expect(backgroundSaved.settings_profiles!.entries.some(entry => entry.id === removedId)).toBe(false);
    const expectedSaved: AppConfig = { ...structuredClone(backgroundSaved), settings_profiles: {
      ...structuredClone(backgroundSaved.settings_profiles!), revision: baseRevision + 2,
      entries: backgroundSaved.settings_profiles!.entries.map(entry => entry.id === retainedId ? { ...structuredClone(entry), name: 'Retained after save' } : structuredClone(entry)),
      applied: Object.fromEntries(Object.entries(backgroundSaved.settings_profiles!.applied).map(([key, application]) => [key,
        application.profile_id === retainedId ? { ...structuredClone(application), profile_name: 'Retained after save' } : structuredClone(application)])),
    } };
    const expected = expectedTarget(expectedSaved, dialog.initialConfig, kind, retainedId);
    expect(store.cfg).toEqual(expectedSaved);
    expect(result).toEqual(expected);
    expect(previousLibrary).toEqual(previousBefore);
    expect(edit).toEqual(editBefore);
    expect(result.config).not.toBe(store.cfg);
    expect(result.config.settings_profiles).not.toBe(store.cfg!.settings_profiles);
    expect(result.application.settings).not.toBe(edit.application.settings);
    expect(result.application.settings.chat_options).not.toBe(store.cfg!.settings_profiles!.entries.find(entry => entry.id === retainedId)!.settings.chat_options);
    if (kind === 'default' || kind === 'session') expect(result.application.settings).not.toBe(defined(store.cfg!.settings_profiles!.applied[profileTargetKey(result.config.active_model, kind === 'session' ? 'work' : 'default')]).settings);
    if (kind === 'benchmark') expect(onApply.mock.calls).toEqual([[expected.config, expected.application]]);
    else expect(onApply).not.toHaveBeenCalled();

    const activeKey = profileTargetKey(expectedSaved.active_model);
    const activeApplication = defined(expectedSaved.settings_profiles!.applied[activeKey]);
    const requestConfig = context.getRequestConfig('default', store.cfg!, live);
    expect(requestConfig).toEqual({ ...executionConfig(expectedSaved, live.execution!),
      temperature: 0.25, top_p: activeApplication.settings.top_p, top_k: activeApplication.settings.top_k,
      reasoning_effort: activeApplication.settings.reasoning_effort, chat_options: structuredClone(activeApplication.settings.chat_options), runtime_defaults: [] });
    expect(context.getRequestProfile('default', requestConfig)).toEqual(requestProfileFromApplication(activeApplication));
    const work = sessionConfig(expectedSaved, defined(expectedSaved.sessions![0]));
    const workRequest = context.getRequestConfig('work', work, running(sessionConfig(liveBase, defined(liveBase.sessions![0])), 'work'));
    expect(context.getRequestProfile('work', workRequest)).toEqual(requestProfileFromApplication(expectedSaved.settings_profiles!.applied['session:work']));

    const freshEdit: ProfileEditorResult = { baseRevision: expectedSaved.settings_profiles!.revision,
      baseLibrary: structuredClone(expectedSaved.settings_profiles!), library: structuredClone(expectedSaved.settings_profiles!), application: structuredClone(result.application) };
    freshEdit.library.entries.find(entry => entry.id === retainedId)!.name = 'Fresh retained';
    let fresh!: Awaited<typeof pending>;
    await act(async () => { fresh = await mocks.dialog!.onProfileCommit(result.config, freshEdit, false); });
    const freshLibrary = { ...structuredClone(expectedSaved.settings_profiles!), revision: baseRevision + 3,
      entries: expectedSaved.settings_profiles!.entries.map(entry => entry.id === retainedId ? { ...structuredClone(entry), name: 'Fresh retained' } : structuredClone(entry)),
      applied: Object.fromEntries(Object.entries(expectedSaved.settings_profiles!.applied).map(([key, application]) => [key,
        application.profile_id === retainedId ? { ...structuredClone(application), profile_name: 'Fresh retained' } : structuredClone(application)])) };
    const freshSaved = { ...expectedSaved, settings_profiles: freshLibrary };
    expect(store.cfg).toEqual(freshSaved);
    expect(fresh).toEqual(expectedTarget(freshSaved, expected.config, kind, retainedId));
    expect(onApply).toHaveBeenCalledTimes(kind === 'benchmark' ? 1 : 0);
    expect(store.start).not.toHaveBeenCalled(); expect(store.stop).not.toHaveBeenCalled();
    expect(mocks.sessionStart).not.toHaveBeenCalled(); expect(mocks.applyRequestSettings).not.toHaveBeenCalled();
    expect(mocks.preflightLaunch).not.toHaveBeenCalled();
    expect(screen.getByTestId('settings-dialog')).toBeInTheDocument();

    (result.application.settings.chat_options!.stop as string[]).push('output only');
    defined(result.config.settings_profiles!.entries[0]).name = 'Output only';
    expect(store.cfg).toEqual(freshSaved);
    expect(edit).toEqual(editBefore);
    if (kind === 'benchmark') expect(onApply.mock.calls).toEqual([[expected.config, expected.application]]);

    // Invalidate the deletion fallback. The live cache must also have dropped
    // the deleted ID, so request-profile resolution now uses the saved identity.
    defined(store.cfg!.settings_profiles!.applied[activeKey]).system_prompt = 'Later saved prompt';
    const incoming = executionConfig(store.cfg!, live.execution!);
    expect(context.getRequestProfile('default', incoming)).toEqual(requestProfileFromApplication({
      ...defined(store.cfg!.settings_profiles!.applied[activeKey]), settings: profileSettingsSnapshot(incoming),
    }));
  });

  it('retains the successful metadata save when benchmark deletion delivery rejects, then retries without redelivery', async () => {
    const store = removalStore();
    const onApply = vi.fn().mockRejectedValueOnce(new Error('replacement delivery failed'));
    const target = { ...store.cfg!, active_model: 'target.gguf' };
    const dialog = await open(store, { target: { kind: 'benchmark', id: 'target' }, config: target,
      application: materializeProfileApplication(target, 'Old prompt', defined(store.cfg!.settings_profiles!.entries[0])), onApply });
    const before = structuredClone(store.cfg!);
    const edit = editorResult(dialog, dialog.initialConfig);
    edit.library = deleteSettingsProfile(edit.library, 'profile-old');
    const editBefore = structuredClone(edit);
    let failure: unknown;
    await act(async () => { try { await dialog.onProfileCommit(dialog.initialConfig, edit, false); } catch (cause) { failure = cause; } });
    const expectedSaved = { ...executionConfig(before, defined(edit.library.applied[profileTargetKey(before.active_model)]).settings),
      settings_profiles: { ...structuredClone(edit.library), revision: before.settings_profiles!.revision + 1, legacy_imported: true } };
    expect(before).not.toHaveProperty('gpu');
    expect(expectedSaved.gpu).toEqual({ gpu_ids: [], main_gpu: null, split_mode: 'none', tensor_split: [], draft_gpu_id: null });
    // Equivalent empty placement is not a saved change from an absent GPU.
    delete expectedSaved.gpu;
    // No named-session replacement is omitted from this full expected config.
    const definition = defined(before.sessions![0]);
    const replacement = defined(edit.library.applied['session:work']);
    const expectedWork = settingsForSession(definition, executionConfig(sessionConfig(before, definition), replacement.settings));
    delete expectedWork.model_profile_id;
    expectedSaved.sessions = [expectedWork];
    const expected = expectedTarget(expectedSaved, dialog.initialConfig, 'benchmark', 'profile-new');
    expect(store.cfg).toEqual(expectedSaved);
    expect(failure).toBeInstanceOf(SettingsDeliveryError);
    expect((failure as SettingsDeliveryError).saved).toEqual(expected.config);
    expect((failure as SettingsDeliveryError).application).toEqual(expected.application);
    expect(onApply.mock.calls).toEqual([[expected.config, expected.application]]);
    expect(edit).toEqual(editBefore);
    const retry: ProfileEditorResult = { baseRevision: expectedSaved.settings_profiles.revision,
      library: structuredClone(expectedSaved.settings_profiles), application: structuredClone(expected.application) };
    let retried!: Awaited<ReturnType<ModelSettingsDialogProps['onProfileCommit']>>;
    await act(async () => { retried = await mocks.dialog!.onProfileCommit(expected.config, retry, false); });
    const retriedSaved = { ...expectedSaved, settings_profiles: { ...expectedSaved.settings_profiles, revision: expectedSaved.settings_profiles.revision + 1 } };
    expect(store.cfg).toEqual(retriedSaved);
    expect(retried).toEqual(expectedTarget(retriedSaved, expected.config, 'benchmark', 'profile-new'));
    expect(onApply).toHaveBeenCalledOnce();
    expect(store.start).not.toHaveBeenCalled(); expect(mocks.applyRequestSettings).not.toHaveBeenCalled();
    expect(screen.getByTestId('settings-dialog')).toBeInTheDocument();
  });

  it('applies temporary benchmark overrides across built-in and external engines without mutating saved profiles', async () => {
    const store = createTestStore({ ctx_size: 4096 });
    const previous = structuredClone(store.cfg!.settings_profiles);
    const onApply = vi.fn<NonNullable<ModelSettingsRequest['onApply']>>();
    const dialog = await open(store, { target: { kind: 'benchmark', id: 'perf' }, onApply });
    const tempBuiltIn = { ...dialog.initialConfig, ctx_size: 32768, ngl: 12 };
    await act(async () => { await apply(dialog, tempBuiltIn, 'apply'); });

    expect(store.updateConfig).not.toHaveBeenCalled();
    expect(store.cfg?.ctx_size).toBe(4096);
    expect(store.cfg?.settings_profiles).toEqual(previous);
    const firstCall = defined(onApply.mock.calls[0]);
    expect(firstCall[0]).toMatchObject({ ctx_size: 32768, ngl: 12 });
    expect(firstCall[1]).toMatchObject({ profile_id: 'profile-old', settings: { ctx_size: 32768, ngl: 12 } });
    expect(firstCall[2]).toEqual({ temporary: true });
    expect(screen.queryByTestId('settings-dialog')).not.toBeInTheDocument();

    const reopened = await open(store, {
      target: { kind: 'benchmark', id: 'perf' },
      config: firstCall[0],
      application: firstCall[1],
      temporary: true,
      onApply,
    });
    expect(reopened.initialConfig).toMatchObject({ ctx_size: 32768, ngl: 12 });
    expect(reopened.baselineConfig).toMatchObject({ ctx_size: 4096 });

    const tempExternal: AppConfig = {
      ...reopened.initialConfig,
      active_provider: 'vllm',
      active_runtime: 'vllm-rt',
      active_model: 'Qwen/Qwen2.5-7B',
      provider_options: { vllm: { max_model_len: 16384 } },
    };
    const externalProfile = ensureProfileLibrary(store.cfg!.settings_profiles!, 'vllm').entries.find(entry => entry.provider === 'vllm')!;
    await act(async () => {
      await reopened.onApply(tempExternal, 'apply', {
        baseRevision: store.cfg!.settings_profiles!.revision,
        library: ensureProfileLibrary(store.cfg!.settings_profiles!, 'vllm'),
        application: materializeProfileApplication(tempExternal, '', externalProfile),
      });
    });
    expect(store.updateConfig).not.toHaveBeenCalled();
    expect(store.cfg?.settings_profiles).toEqual(previous);
    const secondCall = defined(onApply.mock.calls[1]);
    expect(secondCall[0]).toMatchObject({ active_provider: 'vllm', active_runtime: 'vllm-rt', provider_options: { vllm: { max_model_len: 16384 } } });
    expect(secondCall[1]).toMatchObject({ provider: 'vllm', settings: { provider_options: { vllm: { max_model_len: 16384 } } } });
    expect(secondCall[2]).toEqual({ temporary: true });
  });

  it('leaves metadata, callbacks and request state unchanged when the library save rejects, then releases the lock', async () => {
    const store = removalStore();
    const onApply = vi.fn();
    const dialog = await open(store, { target: { kind: 'default' }, onApply });
    const edit = editorResult(dialog, dialog.initialConfig);
    edit.library = deleteSettingsProfile(edit.library, 'profile-old');
    const before = structuredClone({ cfg: store.cfg, edit });
    const originalError = new Error('profile library save failed');
    vi.mocked(store.updateConfig).mockRejectedValueOnce(originalError);
    let failure: unknown;
    await act(async () => { try { await dialog.onProfileCommit(dialog.initialConfig, edit, false); } catch (cause) { failure = cause; } });
    expect(failure).toBe(originalError);
    expect({ cfg: store.cfg, edit }).toEqual(before);
    expect(onApply).not.toHaveBeenCalled();
    expect(context.getRequestProfile('default', store.cfg!)?.id).toBe('profile-old');
    await act(async () => { await mocks.dialog!.onProfileCommit(dialog.initialConfig, edit, false); });
    expect(store.cfg!.settings_profiles!.revision).toBe(before.cfg!.settings_profiles!.revision + 1);
    expect(context.getRequestProfile('default', store.cfg!)?.id).toBe('profile-new');
    expect(store.start).not.toHaveBeenCalled(); expect(mocks.applyRequestSettings).not.toHaveBeenCalled();
  });

  it('cancels an active response on onStop, deduplicates concurrent stops, emits status refresh, and formats errorMessage', async () => {
    const store = createTestStore({ sessions: [namedSession()] });
    const events: Event[] = [];
    const listener = (event: Event) => events.push(event);
    window.addEventListener(SESSION_STATUS_CHANGED_EVENT, listener);
    const cancelTurn = vi.fn(() => setSessionActivity('work', false));
    const unregister = registerSessionActivityCancel('work', cancelTurn);
    try {
      setSessionActivity('work', true);
      const sessionDialog = await open(store, { target: { kind: 'session', sessionId: 'work' } });
      let finishStop!: () => void;
      mocks.sessionStop.mockImplementationOnce(() => new Promise<void>(resolve => { finishStop = resolve; }));
      act(() => {
        sessionDialog.onStop!();
        sessionDialog.onStop!();
      });
      expect(cancelTurn).toHaveBeenCalledTimes(1);
      expect(mocks.sessionStop).toHaveBeenCalledTimes(1);
      expect(mocks.sessionStop).toHaveBeenCalledWith('work');
      await act(async () => finishStop());
      expect(events).toHaveLength(1);

      cleanup();
      vi.mocked(store.stop).mockRejectedValueOnce(new Error('Synthetic stop failure'));
      const defaultDialog = await open(store, { target: { kind: 'default' } });
      await act(async () => { defaultDialog.onStop!(); });
      const alert = await screen.findByRole('alert');
      expect(alert).toHaveTextContent('Synthetic stop failure');
      expect(alert).not.toHaveTextContent('Error: Synthetic stop failure');
    } finally {
      unregister();
      setSessionActivity('work', false);
      window.removeEventListener(SESSION_STATUS_CHANGED_EVENT, listener);
    }
  });

  it.each(['ready', 'rejected'] as const)('uses a fresh default launch for a %s model without saving its selection', async outcome => {
    const customProfile = captureProfile({ ...createTestStore().cfg!, temperature: 0.2 }, 'Custom', 'global', 'Custom prompt');
    const def = defaultSettingsProfile();
    const store = createTestStore({
      active_provider: 'vllm',
      active_runtime: 'vllm-rt',
      active_backend: 'cpu',
      active_build: 'b123',
      active_model: 'model.gguf',
      temperature: 0.2,
    });
    store.cfg!.settings_profiles = {
      ...emptyProfileLibrary(),
      revision: 1,
      legacy_imported: true,
      entries: [def, customProfile],
      default_profile_id: def.id,
      applied: { [profileTargetKey('model.gguf', 'default', 'vllm')]: materializeProfileApplication({ ...store.cfg!, active_provider: 'vllm' }, 'Custom prompt', customProfile) },
    };
    const before = structuredClone(store.cfg);

    const dialog = await open(store, { target: { kind: 'default' }, section: 'runtime', freshSelection: true });
    expect(dialog.freshSelection).toBe(true);
    expect(dialog.initialSection).toBe('runtime');
    expect(dialog.initialConfig).toMatchObject({
      active_provider: 'llama.cpp',
      active_runtime: '',
      active_backend: '',
      active_build: '',
      active_model: 'model.gguf',
    });
    expect(dialog.initialApplication?.profile_id).toBe(def.id);
    expect(store.cfg).toEqual(before);
    expect(store.updateConfig).not.toHaveBeenCalled();

    const launched = {
      ...dialog.initialConfig,
      active_provider: 'llama.cpp' as const,
      active_backend: 'vulkan',
      active_build: 'b456',
      active_model: 'models/new.gguf',
      ctx_size: 1234,
    };
    const prepared = { ...launched, ctx_size: 1024 };
    if (outcome === 'ready') mocks.preflightLaunch.mockResolvedValueOnce(prepared);
    else mocks.preflightLaunch.mockRejectedValueOnce(new Error('Synthetic launch validation failure'));
    await act(async () => {
      await apply(dialog, launched, 'start', customProfile.id);
    });
    const operationId = defined(mocks.preflightLaunch.mock.calls[0])[1];
    await waitFor(() => expect(getTaskSnapshot().find(task => task.id === operationId)?.state).toBe(outcome === 'ready' ? 'completed' : 'failed'));
    expect(store.updateConfig).not.toHaveBeenCalled();
    expect(store.cfg).toEqual(before);
    if (outcome === 'ready') {
      expect(store.start).toHaveBeenCalledWith(prepared, false, { persist: false, operationId });
      expect(context.getRequestProfile('default', prepared)).toMatchObject({ id: customProfile.id, system_prompt: 'Custom prompt' });
    } else expect(store.start).not.toHaveBeenCalled();

    const review = defined(getTaskSnapshot().find(task => task.id === operationId)?.action);
    act(() => review.onClick());
    await waitFor(() => expect(mocks.dialog?.initialConfig).toMatchObject({
      active_backend: 'vulkan', active_build: 'b456', active_model: 'models/new.gguf',
      ctx_size: outcome === 'ready' ? 1024 : 1234,
    }));
  });

  it('remembers the last ready launch, reopens it at its options and starts it again as it ran', async () => {
    const store = createTestStore({ active_model: 'models/startup.gguf' });
    const before = structuredClone(store.cfg);
    const dialog = await open(store, { target: { kind: 'default' }, section: 'runtime', freshSelection: true });
    const launched = { ...dialog.initialConfig, active_backend: 'vulkan', active_build: 'b456', active_model: 'models/recent.gguf', ctx_size: 1234 };
    const prepared = { ...launched, ctx_size: 1024 };
    mocks.preflightLaunch.mockResolvedValueOnce(prepared);
    await act(async () => { await apply(dialog, launched, 'start', 'profile-new'); });
    const firstLaunch = defined(mocks.preflightLaunch.mock.calls[0])[1];
    await waitFor(() => expect(getTaskSnapshot().find(task => task.id === firstLaunch)?.state).toBe('completed'));
    const remembered = defined(readLastModelLaunch());
    expect(remembered.settings).toMatchObject({ active_backend: 'vulkan', active_build: 'b456', active_model: 'models/recent.gguf', ctx_size: 1024 });
    expect(remembered.application).toMatchObject({ profile_id: 'profile-new', system_prompt: 'New prompt' });

    // Load model with nothing loaded: the remembered launch at its options.
    act(() => context.open(defined(lastModelLaunchRequest(store.cfg!))));
    await waitFor(() => expect(mocks.dialog?.initialSection).toBe('tuning'));
    expect(mocks.dialog?.freshSelection).toBe(true);
    expect(mocks.dialog?.initialConfig).toMatchObject({ active_backend: 'vulkan', active_model: 'models/recent.gguf', ctx_size: 1024 });
    expect(mocks.dialog?.initialApplication).toMatchObject({ profile_id: 'profile-new', system_prompt: 'New prompt' });
    act(() => mocks.dialog?.onClose());

    // The header Start: the same launch, with the startup model setup untouched.
    vi.mocked(store.start).mockClear();
    let started = false;
    await act(async () => { started = await context.startLast!(); });
    expect(started).toBe(true);
    const secondLaunch = defined(mocks.preflightLaunch.mock.calls[1])[1];
    await waitFor(() => expect(getTaskSnapshot().find(task => task.id === secondLaunch)?.state).toBe('completed'));
    expect(mocks.preflightLaunch.mock.calls[1]?.[0]).toMatchObject({ active_backend: 'vulkan', active_model: 'models/recent.gguf', ctx_size: 1024 });
    expect(store.start).toHaveBeenCalledWith(expect.objectContaining({ active_model: 'models/recent.gguf', ctx_size: 1024 }), false, { persist: false, operationId: secondLaunch });
    expect(context.getRequestProfile('default', { ...store.cfg!, active_model: 'models/recent.gguf' })).toMatchObject({ id: 'profile-new', system_prompt: 'New prompt' });
    expect(store.updateConfig).not.toHaveBeenCalled();
    expect(store.cfg).toEqual(before);

    // A failed launch keeps the last one that worked.
    mocks.preflightLaunch.mockRejectedValueOnce(new Error('Synthetic launch validation failure'));
    await act(async () => { await context.startLast!(); });
    const failedLaunch = defined(mocks.preflightLaunch.mock.calls[2])[1];
    await waitFor(() => expect(getTaskSnapshot().find(task => task.id === failedLaunch)?.state).toBe('failed'));
    expect(readLastModelLaunch()).toEqual(remembered);

    localStorage.clear();
    await act(async () => { started = await context.startLast!(); });
    expect(started).toBe(false);
    expect(mocks.preflightLaunch).toHaveBeenCalledTimes(3);
  });
});
