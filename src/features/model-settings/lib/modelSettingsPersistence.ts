import type { Dispatch, RefObject, SetStateAction } from 'react';
import * as api from '@/shared/api/index';
import { IpcError } from '@/shared/api/ipcError';
import { providerOf } from '@/shared/api/providers';
import { executionConfig, ExecutionConflictError, executionSettings, mergeExecutionChanges, serverSettingsChanged } from '@/shared/config/executionSettings';
import { applyDefaultProfile, resolveProfileApplicationOrDefault, resolveProfileForExecution } from '@/shared/config/profiles/profileAssignments';
import { defaultSettingsProfileEntry, ensureProfileLibrary, materializeProfileApplication, profileSettingsSnapshot, profileTargetKey, RUNTIME_SELECTION_KEYS, settingsEqual, type ProfileApplication } from '@/shared/config/profiles/settingsProfiles';
import type { Locale } from '@/shared/i18n/i18n';
import { modelDisplayName, modelPathIdentity } from '@/shared/lib/displayPaths';
import { needsModelNameInspection, resolveModelDisplayName } from '@/shared/lib/modelNames';
import { isLifecycleCancellation } from '@/shared/runtime/serverLifecycle';
import { isAutoSessionName, notifySessionStatusChanged, sessionConfig } from '@/shared/runtime/sessionUtils';
import { sessionHasActivity } from '@/shared/state/sessionActivity';
import type { AppStore } from '@/shared/state/store';
import { finishTask, getTask, getTaskSnapshot, registerTask, removeTask, updateTask } from '@/shared/state/taskRegistry';
import { type ModelSettingsRequest } from '@/shared/state/modelSettingsContext';
import { modelSettingsLaunchCopy } from '@/shared/i18n/copy/modelSettingsLaunchCopy';
import { launchModelSettings } from './modelSettingsLaunch';
import { appliedProfile, mergeProfileEditor, profileLibrary, profileLibraryConfigPatch, profileTargetConfigPatch, SettingsDeliveryError, type ProfileCommitResult, type ProfileEditorResult } from '@/shared/config/profiles/profileEditor';
import { applyProfile } from '@/shared/config/profiles/profileWorkspaceState';
export interface LaunchCancellation {
  editorKey: number;
  id: string;
  cancelled: boolean;
  stage: 'preparing' | 'saving' | 'checking' | 'loading';
  cancellation?: Promise<void>;
  cancellationError?: string;
  cancel: () => Promise<void>;
}
export interface SettingsEditor {
  request: ModelSettingsRequest; base: api.AppConfig; baseDefinition?: api.SessionDefinition;
  initial: api.AppConfig; key: number; existingSession: boolean;
}
export interface ProfilePersistenceOptions {
  latest: RefObject<AppStore>; editor: SettingsEditor | null;
  lock: RefObject<boolean>; persistOwner: RefObject<number | null>; startInFlight: RefObject<boolean>;
  liveProfiles: RefObject<Map<string, { model: string; pid?: number; application: ProfileApplication; launchOnce?: boolean }>>;
  deletedProfileFallbacks: RefObject<Map<string, ProfileApplication>>;
  setEditor: Dispatch<SetStateAction<SettingsEditor | null>>; setBusy: Dispatch<SetStateAction<boolean>>;
  setLaunching: Dispatch<SetStateAction<LaunchCancellation | null>>;
  setPreflightState: Dispatch<SetStateAction<LaunchCancellation['stage'] | 'cancelling' | null>>;
  copy: { loading: string; missing: string; busy: string; conflict: string; activity: string };
  locale: Locale; targetLabel: string; open: (request: ModelSettingsRequest) => void;
}

const hasConfiguredTarget = (cfg: api.AppConfig) => Boolean(
  cfg.active_model.trim()
  || cfg.active_runtime?.trim()
  || cfg.active_backend?.trim()
  || cfg.active_build?.trim(),
);

export function assignedTarget(config: api.AppConfig, application?: ProfileApplication, sessionId = 'default'): ProfileCommitResult {
  const library = application?.profile_id && config.settings_profiles ? ensureProfileLibrary(config.settings_profiles) : profileLibrary(config);
  const resolved = resolveProfileForExecution(config, library, application, profileTargetKey(config.active_model, sessionId, providerOf(config)));
  return { config: { ...executionConfig(config, resolved.application.settings), settings_profiles: resolved.library }, application: resolved.application };
}
export function createProfilePersistence(options: ProfilePersistenceOptions) {
  const { latest, editor, lock, persistOwner, startInFlight, liveProfiles, deletedProfileFallbacks, setEditor, setBusy, setLaunching, setPreflightState, copy, locale, targetLabel, open } = options;
  const savedTarget = (current: api.AppConfig, draft: api.AppConfig, previousApplication?: ProfileApplication, preferredProfileId?: string): ProfileCommitResult => {
    if (!editor) throw new Error(copy.loading);
    const { target } = editor.request;
    const modelPath = draft.active_model;
    const provider = providerOf(draft);
    const selection = Object.fromEntries(RUNTIME_SELECTION_KEYS.map(key => [key, draft[key]]));
    const external = target.kind === 'benchmark';
    const id = target.kind === 'session' ? target.sessionId : 'default';
    const definition = target.kind === 'session' ? current.sessions?.find(item => item.id === id) ?? (!editor.existingSession ? editor.request.definition : undefined) : undefined;
    if (target.kind === 'session' && !definition) throw new Error(copy.missing);
    const base = external ? executionConfig(current, executionSettings(editor.base)) : definition ? sessionConfig(current, definition) : current;
    // Profiles restore options, never the execution context selected in this
    // editor. A metadata-only write must not put the store's runtime back.
    const config = { ...base, ...selection, active_model: modelPath };
    const previous = previousApplication ?? (external ? editor.request.application : undefined);
    if (previous && (previous.provider ?? 'llama.cpp') === provider && profileTargetKey(previous.model) === profileTargetKey(modelPath)) {
      return assignedTarget(config, previous, id);
    }
    const sameTarget = providerOf(base) === provider && profileTargetKey(base.active_model) === profileTargetKey(modelPath);
    const application = appliedProfile({ ...current, ...selection, active_model: modelPath }, sameTarget ? id : 'default');
    const library = profileLibrary(current);
    const preferred = preferredProfileId
      ? library.entries.find(entry => entry.id === preferredProfileId && (entry.provider ?? 'llama.cpp') === provider)
      : undefined;
    if (preferred) {
      const selected = application?.profile_id === preferred.id
        ? application
        : materializeProfileApplication(applyProfile(config, preferred), preferred.system_prompt ?? '', preferred);
      return assignedTarget(config, selected, id);
    }
    const fallback = applyDefaultProfile(config, library).application;
    return assignedTarget(config, application ?? fallback, id);
  };
  const rebase = (result: ProfileCommitResult, editorKey = editor?.key) => {
    setEditor(previous => {
      if (!previous || previous.key !== editorKey) return previous;
      const current = latest.current.getConfig() ?? result.config;
      const target = previous.request.target;
      const definition = target.kind === 'session' ? current.sessions?.find(item => item.id === target.sessionId) : undefined;
      const base = target.kind === 'default' ? current : definition ? sessionConfig(current, definition) : result.config;
      return { ...previous, base: structuredClone(base),
        request: { ...previous.request, application: structuredClone(result.application) },
        existingSession: previous.existingSession || !!definition };
    });
  };
  const reloadProfile = async (draft: api.AppConfig, profileId?: string): Promise<ProfileCommitResult> => {
    if (!editor || lock.current) throw new Error(copy.busy);
    const current = latest.current.getConfig();
    if (!current) throw new Error(copy.loading);
    const result = savedTarget(current, draft, undefined, profileId);
    const target = editor.request.target;
    rebase(target.kind === 'benchmark' ? savedTarget(current, editor.base, undefined, profileId) : result);
    return structuredClone(result);
  };
  const persist = async (draft: api.AppConfig, intent: 'save' | 'start' | 'apply', profile: ProfileEditorResult, close: boolean, applyTarget = true, profileId?: string): Promise<ProfileCommitResult> => {
    if (!editor || lock.current) throw new Error(copy.busy);
    draft = structuredClone(draft); profile = structuredClone(profile);
    const capturedEditor = editor;
    const { target } = capturedEditor.request;
    const id = target.kind === 'session' ? target.sessionId : 'default';
    const starting = intent === 'start' && (target.kind === 'default' || target.kind === 'session');
    const launchOnce = starting && target.kind === 'default' && capturedEditor.request.freshSelection === true;
    if (starting && getTaskSnapshot().some(task => task.kind === 'model-launch' && task.targetId === id && ['running', 'cancelling'].includes(task.state))) throw new Error(copy.busy);
    lock.current = true; persistOwner.current = capturedEditor.key; startInFlight.current = starting; setBusy(true);
    let persisted: api.AppConfig | undefined;
    let application = profile.application;
    let handedOff = false;
    let taskOutcome: 'completed' | 'cancelled' | 'failed' = 'completed';
    let taskDetail: string | undefined;
    const owner: LaunchCancellation | undefined = starting ? {
      editorKey: capturedEditor.key, id: crypto.randomUUID(), cancelled: false, stage: 'preparing',
      cancel: () => {
        if (!owner || owner.cancelled) return owner?.cancellation ?? Promise.resolve();
        owner.cancelled = true; owner.cancellationError = undefined;
        if (persistOwner.current === owner.editorKey) setPreflightState('cancelling');
        const previousPhase = getTask(owner.id)?.phase;
        updateTask(owner.id, { state: 'cancelling', phase: modelSettingsLaunchCopy[locale].launchCancelling });
        owner.cancellation = (async () => {
          try {
            if (target.kind === 'default' && owner.stage === 'loading') await latest.current.stop(owner.id);
            else await api.cancelLaunch(owner.id, id);
          } catch (cause) {
            owner.cancelled = false;
            owner.cancellationError = cause instanceof Error ? cause.message : String(cause);
            if (persistOwner.current === owner.editorKey) setPreflightState(owner.stage);
            updateTask(owner.id, { state: 'running', phase: previousPhase, detail: owner.cancellationError });
          }
        })();
        return owner.cancellation;
      },
    } : undefined;
    // A new launch replaces the settled result of the previous one for this
    // target, so repeated attempts do not stack rows above the workspace.
    if (owner) for (const task of getTaskSnapshot()) {
      if (task.kind === 'model-launch' && task.targetId === id && task.state !== 'running' && task.state !== 'cancelling') removeTask(task.id);
    }
    const taskId = owner ? registerTask({
      id: owner.id, kind: 'model-launch', targetId: id, model: draft.active_model,
      label: `${targetLabel} · ${modelDisplayName(draft.active_model)}`,
      phase: modelSettingsLaunchCopy[locale].preparing, interruptible: true, cancel: owner.cancel,
    }) : undefined;
    if (owner) { setLaunching(owner); setPreflightState('preparing'); }
    const stage = (value: LaunchCancellation['stage'], phase: string) => {
      if (!owner || owner.cancelled) return;
      owner.stage = value;
      if (persistOwner.current === owner.editorKey) setPreflightState(value);
      updateTask(owner.id, { phase });
    };
    const assertNotCancelled = () => { if (owner?.cancelled) throw new IpcError('cancelled', 'server start cancelled'); };
    try {
      const current = latest.current.getConfig();
      if (!current) throw new Error(copy.loading);
      if (!applyTarget) {
        const previousLibrary = current.settings_profiles;
        const externalApplication = target.kind === 'benchmark'
          ? savedTarget(current, capturedEditor.base).application : undefined;
        const saved = await latest.current.updateConfig(latestCfg => profileLibraryConfigPatch(latestCfg, { ...profile, saveMode: undefined }));
        const removed = new Set((previousLibrary?.entries ?? []).map(entry => entry.id));
        if (removed.size && saved.settings_profiles) {
          for (const entry of saved.settings_profiles.entries) {
            removed.delete(entry.id);
            if (!removed.size) break;
          }
        }
        for (const [key, previous] of Object.entries(previousLibrary?.applied ?? {})) {
          const replacement = saved.settings_profiles?.applied[key];
          if (previous.profile_id && removed.has(previous.profile_id) && replacement) deletedProfileFallbacks.current.set(key, structuredClone(replacement));
        }
        for (const [key, cached] of liveProfiles.current) if (cached.application.profile_id && removed.has(cached.application.profile_id)) liveProfiles.current.delete(key);
        const result = savedTarget(saved, draft, undefined, profileId);
        const externalResult = externalApplication ? savedTarget(saved, capturedEditor.base, externalApplication) : undefined;
        persisted = result.config; application = result.application;
        rebase(externalResult ?? result);
        if (
          externalResult
          && externalApplication?.profile_id
          && removed.has(externalApplication.profile_id)
          && target.kind === 'benchmark' && hasConfiguredTarget(capturedEditor.initial)
        ) {
          await capturedEditor.request.onApply?.(externalResult.config, externalResult.application);
        }
        return structuredClone(result);
      }
      if (intent === 'apply' && target.kind === 'benchmark') {
        const provider = providerOf(draft);
        const library = ensureProfileLibrary(profileLibrary(current), provider);
        const entry = library.entries.find(item => item.id === profile.application.profile_id && (item.provider ?? 'llama.cpp') === provider)
          ?? defaultSettingsProfileEntry(library, provider);
        const profileConfig = applyProfile(draft, entry);
        const temporary = !settingsEqual(profileSettingsSnapshot(draft), profileSettingsSnapshot(profileConfig));
        application = materializeProfileApplication(draft, entry.system_prompt ?? '', entry);
        const resultConfig = { ...executionConfig(current, executionSettings(draft)), settings_profiles: current.settings_profiles };
        const result = { config: resultConfig, application };
        await capturedEditor.request.onApply?.(resultConfig, application, { temporary });
        if (close) setEditor(currentEditor => currentEditor?.key === capturedEditor.key ? null : currentEditor);
        return structuredClone(result);
      }
      if (!profile.saveMode) {
        const selected = profile.library.entries.find(entry => entry.id === profile.application.profile_id);
        if (!selected) throw new Error('This profile is no longer available.');
        draft = applyProfile(draft, selected);
        application = materializeProfileApplication(draft, selected.system_prompt ?? profile.application.system_prompt, selected);
        profile = { ...profile, application };
      }
      if (target.kind === 'benchmark') {
        const libraryChanged = JSON.stringify(current.settings_profiles?.entries) !== JSON.stringify(profile.library.entries)
          || current.settings_profiles?.default_profile_id !== profile.library.default_profile_id || !current.settings_profiles?.legacy_imported || !!profile.saveMode;
        const saved = libraryChanged ? await latest.current.updateConfig(latestCfg => profileLibraryConfigPatch(latestCfg, {
          ...profile, application: { ...profile.application, model: draft.active_model, settings: profileSettingsSnapshot(draft) },
        })) : current;
        const entry = saved.settings_profiles?.entries.find(item => item.id === profile.application.profile_id);
        if (!entry) throw new Error('This profile is no longer available.');
        draft = applyProfile(draft, entry);
        application = materializeProfileApplication(draft, entry.system_prompt ?? '', entry);
        const result = { config: executionConfig(saved, executionSettings(draft)), application };
        if (libraryChanged) {
          persisted = result.config;
          setEditor(previous => previous ? { ...previous, base: { ...previous.base, settings_profiles: saved.settings_profiles } } : null);
        }
        if (close) {
          await editor.request.onApply?.(result.config, application);
        }
        rebase(result);
        if (close) setEditor(null);
        return structuredClone(result);
      }
      const list = api.normalizeSessionList(await api.sessionList());
      const status = id === 'default' ? await api.serverStatus() : list.find(item => item.id === id);
      // Only a launch has to wait for its own target to settle: two overlapping
      // transitions race over the same process. Other sessions loading or
      // unloading are independent, and runtime work that writes the runtime
      // this launch uses is refused by the backend with a typed busy error.
      // A benchmark run is an exclusive measurement, so it still blocks launches.
      // Saving is configuration on disk, so it stays available meanwhile.
      if (intent === 'start' && ((id === 'default' && latest.current.busy)
        || (status && ['starting', 'stopping'].includes(status.state))
        || getTaskSnapshot().some(task => task.kind === 'benchmark' && ['running', 'cancelling'].includes(task.state)))) throw new Error(copy.busy);
      const existing = target.kind === 'session' ? current.sessions?.find(item => item.id === id) : undefined;
      const definition = existing ?? editor.request.definition;
      if (target.kind === 'session' && (!definition || (editor.existingSession && !existing))) throw new Error(copy.missing);
      const baseCurrent = definition ? sessionConfig(current, definition) : current;
      let next: api.AppConfig;
      try { next = launchOnce ? executionConfig(current, executionSettings(draft)) : mergeExecutionChanges(editor.base, draft, baseCurrent); }
      catch (cause) { if (cause instanceof ExecutionConflictError) throw new Error(copy.conflict + cause.fields.join(', '), { cause }); throw cause; }
      const live = status?.execution ? executionConfig(current, status.execution) : editor.base;
      const cached = liveProfiles.current.get(id);
      if (cached && (cached.pid !== status?.pid || cached.model !== live.active_model)) liveProfiles.current.delete(id);
      const requestOnly = status?.state === 'running' && !serverSettingsChanged(live, next);
      if (intent === 'start' && (sessionHasActivity(id) || (status?.active_requests ?? 0) > 0)) throw new Error(copy.activity);
      if (status?.state === 'running' && !liveProfiles.current.has(id)) liveProfiles.current.set(id, { model: live.active_model, pid: status.pid,
        application: structuredClone(resolveProfileApplicationOrDefault(live, profileLibrary(live), appliedProfile(live, id), profileTargetKey(live.active_model, id, providerOf(live))).application) });
      const handoff = (config: api.AppConfig, selected: ProfileApplication) => {
        if (!owner) return;
        updateTask(owner.id, { action: {
          label: launchOnce ? modelSettingsLaunchCopy[locale].reviewLaunch : modelSettingsLaunchCopy[locale].recoverLaunch,
          onClick: () => open({ ...capturedEditor.request, config, application: selected, section: 'model' }),
        } });
        handedOff = true;
        void launchModelSettings({ ...options, owner, capturedEditor, saved: config, application: selected, target, id, status, stage, assertNotCancelled, launchOnce });
        if (close) setEditor(current => current?.key === capturedEditor.key ? null : current);
      };
      // The ordinary model picker leaves the default startup configuration alone.
      // Named sessions are saved so the library can reload them later.
      if (launchOnce) {
        assertNotCancelled();
        application = { ...profile.application, model: next.active_model, settings: profileSettingsSnapshot(next) };
        handoff(next, application);
        return { config: next, application };
      }
      const resolvedNextModelName = target.kind === 'session' && definition
        ? (needsModelNameInspection(next.active_model) ? await resolveModelDisplayName(next.active_model) : modelDisplayName(next.active_model))
        : '';
      const resolvedPreviousModelName = target.kind === 'session' && definition
        && definition.models.primary_model.trim()
        && modelPathIdentity(definition.models.primary_model) !== modelPathIdentity(next.active_model)
        ? (needsModelNameInspection(definition.models.primary_model) ? await resolveModelDisplayName(definition.models.primary_model) : modelDisplayName(definition.models.primary_model))
        : '';
      assertNotCancelled();
      stage('saving', modelSettingsLaunchCopy[locale].pending);
      application = { ...profile.application, model: next.active_model, settings: profileSettingsSnapshot(next) };
      const edit = { ...profile, application };
      let saved: api.AppConfig;
      if (target.kind === 'session' && definition) {
        const cfg = await latest.current.updateConfig(latestCfg => {
          const latestDefinition = latestCfg.sessions?.find(item => item.id === id);
          if (editor.existingSession && !latestDefinition) throw new Error(copy.missing);
          const source = latestDefinition ?? definition;
          const resolved = mergeExecutionChanges(editor.base, next, sessionConfig(latestCfg, source));
          const metadata = editor.request.definition;
          const original = editor.baseDefinition ?? definition;
          const metadataPatch: Partial<api.SessionDefinition> = {};
          for (const field of ['name'] as const) {
            if (!metadata || metadata[field] === original[field]) continue;
            if (source[field] !== original[field] && source[field] !== metadata[field]) throw new Error(copy.conflict + field);
            Object.assign(metadataPatch, { [field]: metadata[field] });
          }
          // A session saved for the first time without a name is named after
          // the model it was saved with, as the library names its sessions.
          // If the saved name was still auto-generated from the previous model,
          // keep it synced when switching models.
          const nextName = modelPathIdentity(resolved.active_model) === modelPathIdentity(next.active_model)
            ? resolvedNextModelName || modelDisplayName(resolved.active_model)
            : modelDisplayName(resolved.active_model);
          const currentName = (metadataPatch.name ?? source.name).trim();
          if (!latestDefinition && !currentName) {
            metadataPatch.name = nextName;
          } else if (
            latestDefinition
            && metadataPatch.name === undefined
            && resolved.active_model.trim()
            && modelPathIdentity(source.models.primary_model) !== modelPathIdentity(resolved.active_model)
            && isAutoSessionName(
              source.name,
              source.models.primary_model,
              modelPathIdentity(source.models.primary_model) === modelPathIdentity(definition.models.primary_model)
                ? resolvedPreviousModelName
                : '',
            )
          ) {
            metadataPatch.name = nextName;
          }
          application = { ...application, model: resolved.active_model, settings: profileSettingsSnapshot(resolved) };
          return profileTargetConfigPatch(latestCfg, resolved, mergeProfileEditor(latestCfg, { ...edit, application }, id), { ...source, ...metadataPatch });
        });
        saved = sessionConfig(cfg, cfg.sessions!.find(item => item.id === id)!);
      } else {
        saved = await latest.current.updateConfig(latestCfg => {
          const resolved = mergeExecutionChanges(editor.base, next, latestCfg);
          application = { ...application, model: resolved.active_model, settings: profileSettingsSnapshot(resolved) };
          return profileTargetConfigPatch(latestCfg, resolved, mergeProfileEditor(latestCfg, { ...edit, application }, id), null);
        });
      }
      // Capture before awaiting delivery: later edits must not mutate this launch.
      if (owner) saved = structuredClone(saved);
      application = appliedProfile(saved, id) ?? { ...application, settings: profileSettingsSnapshot(saved) };
      deletedProfileFallbacks.current.delete(profileTargetKey(saved.active_model, id, providerOf(saved)));
      persisted = saved;
      // A successful save is retained if a subsequent launch fails or is cancelled.
      const result = { config: saved, application };
      rebase(result, capturedEditor.key);
      if (owner) {
        handoff(saved, application);
        return structuredClone(result);
      } else if (requestOnly) {
        await api.applyRequestSettings(saved, id);
        liveProfiles.current.set(id, { model: saved.active_model, pid: status?.pid, application: structuredClone(application) });
      }
      await editor.request.onApply?.(saved, application);
      await latest.current.refreshStatus(); notifySessionStatusChanged();
      if (close) setEditor(current => current?.key === capturedEditor.key ? null : current);
      return structuredClone(result);
    } catch (cause) {
      await owner?.cancellation;
      const failure = owner?.cancellationError && isLifecycleCancellation(cause) ? new Error(owner.cancellationError) : cause;
      const cancelled = isLifecycleCancellation(failure);
      taskOutcome = cancelled ? 'cancelled' : 'failed';
      taskDetail = cancelled ? undefined : failure instanceof Error ? failure.message : String(failure);
      if (persisted) throw new SettingsDeliveryError(String(failure), persisted, application);
      throw failure;
    } finally {
      if (taskId && !handedOff) finishTask(taskId, taskOutcome, taskDetail);
      lock.current = false; persistOwner.current = null; startInFlight.current = false; setBusy(false); setPreflightState(null);
      if (owner && !handedOff) setLaunching(current => current?.id === owner.id ? null : current);
    }
  };
  const apply = async (draft: api.AppConfig, intent: 'save' | 'start' | 'apply', profile: ProfileEditorResult) => {
    await persist(draft, intent, intent === 'apply' ? profile : { ...profile, saveMode: editor?.request.target.kind === 'benchmark' ? 'benchmark' : 'all' }, true);
  };
  const commitProfile = (draft: api.AppConfig, profile: ProfileEditorResult, applyTarget: boolean, profileId?: string) => persist(draft, 'save', profile, false, applyTarget, profileId);
  return { apply, commitProfile, reloadProfile };
}
