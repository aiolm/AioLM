import { lazy,Suspense,useCallback,useEffect,useMemo,useRef,useState,type ReactNode } from 'react';
import * as api from '@/shared/api/index';
import { providerOf } from '@/shared/api/providers';
import { executionConfig,executionSettings,REQUEST_KEYS } from '@/shared/config/executionSettings';
import { applyDefaultProfile, resolveProfileApplicationOrDefault } from '@/shared/config/profiles/profileAssignments';
import { mergeProviderRequestSettings } from '@/shared/config/server-options/providerRequestSettings';
import { ensureProfileLibrary,profileSettingsSnapshot,profileTargetKey,settingsEqual,type ProfileApplication } from '@/shared/config/profiles/settingsProfiles';
import { useSessionPolling } from '@/shared/hooks/useSessionPolling';
import { useI18n } from '@/shared/i18n/i18n';
import { errorMessage } from '@/shared/api/errors';
import { normalizeDisplayText } from '@/shared/lib/displayPaths';
import { loadedModelPath } from '@/shared/runtime/loadedModel';
import { newSessionDefinition, notifySessionStatusChanged, sessionConfig } from '@/shared/runtime/sessionUtils';
import { cancelSessionActivity, hasPendingSessionActivityRelease, waitSessionActivityRelease } from '@/shared/state/sessionActivity';
import { lastModelLaunchRequest } from '@/shared/state/lastModelLaunch';
import type { AppStore } from '@/shared/state/store';
import FeedbackBanner from '@/shared/components/feedback/FeedbackBanner';
import { modelSettingsContext as Context,MANAGE_MODEL_RUNTIMES,type ModelProfile,type ModelSettingsRequest } from '@/shared/state/modelSettingsContext';
import { assignedTarget,createProfilePersistence,type LaunchCancellation,type ProfilePersistenceOptions,type SettingsEditor } from './lib/modelSettingsPersistence';
import { appliedProfile,profileLibrary,requestProfileFromApplication,type ProfileEditorResult } from '@/shared/config/profiles/profileEditor';

export { MANAGE_MODEL_RUNTIMES,useModelSettings } from '@/shared/state/modelSettingsContext';
export type { ExecutionTarget,ModelSettingsContext,ModelSettingsRequest } from '@/shared/state/modelSettingsContext';

const ModelSettingsDialog = lazy(() => import('./components/ModelSettingsDialog'));
// Only these session fields reach the editor. Poll deliveries that differ in
// usage telemetry alone must not re-render the provider and every reader below
// it. Compare every session so switching targets cannot surface a value that
// was never committed while the editor was open on another one.
function sessionRefreshKey(list: api.SessionStatus[]): string {
  // Object fields keep a native null PID distinct from an omitted one: the
  // live-profile cache compares process identities with strict equality.
  return JSON.stringify(list.map(({ id, state, pid, model, execution }) => ({ id, state, pid, model, execution })));
}
const messages = {
  en: { default: 'Default execution', session: 'Session', benchmark: 'Benchmark target', busy: 'Wait for the current model operation to finish.', activity: 'Stop the current response before changing its model.', conflict: 'These settings changed elsewhere. Close and reopen settings to review the latest values: ', loading: 'Loading model settings…', live: 'Saving server settings keeps the current model running. Reload to use the new settings.', resume: 'Return to model settings', missing: 'The selected session was removed. Reopen settings to choose a session.' },
  ko: { default: '기본 실행', session: '세션', benchmark: '벤치마크 대상', busy: '진행 중인 모델 작업이 끝날 때까지 기다려 주세요.', activity: '모델을 변경하기 전에 현재 응답을 중지해 주세요.', conflict: '다른 곳에서 설정이 변경되었습니다. 창을 다시 열어 최신 값을 확인해 주세요: ', loading: '모델 설정 불러오는 중…', live: '서버 설정을 저장해도 현재 모델은 계속 실행됩니다. 새 설정은 다시 실행할 때 적용됩니다.', resume: '모델 설정으로 돌아가기', missing: '선택한 세션이 삭제되었습니다. 설정을 다시 열어 세션을 선택해 주세요.' },
  ja: { default: '既定の実行', session: 'セッション', benchmark: 'ベンチマーク対象', busy: '現在のモデル操作が完了するまでお待ちください。', activity: 'モデルを変更する前に現在の応答を停止してください。', conflict: '設定が別の場所で変更されました。設定を開き直してください: ', loading: 'モデル設定を読み込み中…', live: '設定の保存後も現在のモデルは動作します。再起動すると新しい設定が適用されます。', resume: 'モデル設定に戻る', missing: '選択したセッションは削除されました。設定を開き直してください。' },
  zh: { default: '默认运行', session: '会话', benchmark: '基准测试模型', busy: '请等待当前模型操作完成。', activity: '更改模型前请停止当前回复。', conflict: '设置已在其他位置更改。请重新打开设置：', loading: '正在加载模型设置…', live: '保存设置不会停止当前模型。重新启动后应用新设置。', resume: '返回模型设置', missing: '所选会话已删除。请重新打开设置。' },
};

export function ModelSettingsProvider({ store, children }: { store: AppStore; children: ReactNode }) {
  const { locale, t } = useI18n();
  const copy = messages[locale];
  const latest = useRef(store); latest.current = store;
  const counter = useRef(0);
  const [editor, setEditor] = useState<SettingsEditor | null>(null);
  const [suspended, setSuspended] = useState(false);
  const resume = useCallback(() => setSuspended(false), []);
  const [busy, setBusy] = useState(false);
  const [launching, setLaunching] = useState<LaunchCancellation | null>(null);
  const [preflightState, setPreflightState] = useState<'preparing' | 'saving' | 'checking' | 'loading' | 'cancelling' | null>(null);
  const [error, setError] = useState('');
  const [sessions, setSessions] = useState<api.SessionStatus[]>([]);
  const lastSessionsKey = useRef<string | null>(null);
  const stoppingTargetRef = useRef<string | null>(null);
  const applySessionData = useCallback((next: api.SessionStatus[]) => {
    const key = sessionRefreshKey(next);
    if (key === lastSessionsKey.current) return;
    lastSessionsKey.current = key;
    // A delivery may reuse its array after updating a session in place.
    setSessions([...next]);
  }, []);
  const lock = useRef(false);
  const persistOwner = useRef<number | null>(null);
  const startInFlight = useRef(false);
  const liveProfiles = useRef<ProfilePersistenceOptions['liveProfiles']['current']>(new Map());
  const deletedProfileFallbacks = useRef(new Map<string, ProfileApplication>());
  const runningProfile = useRef<{ key: string; application?: ProfileApplication }>(undefined);
  const requestFallback = useCallback((id: string, model: string) => {
    const key = profileTargetKey(model, id, providerOf(latest.current.getConfig() ?? {}));
    const fallback = deletedProfileFallbacks.current.get(key);
    if (!fallback || profileTargetKey(fallback.model) !== profileTargetKey(model)) return undefined;
    const current = latest.current.getConfig()?.settings_profiles?.applied[key];
    if (!current || current.profile_id !== fallback.profile_id || !settingsEqual(current.settings, fallback.settings) || current.system_prompt !== fallback.system_prompt) {
      deletedProfileFallbacks.current.delete(key); return undefined;
    }
    return current;
  }, []);
  const open = useCallback((request: ModelSettingsRequest) => {
    if (lock.current) { setError(copy.busy); return; }
    const cfg = latest.current.getConfig();
    if (!cfg) return;
    const target = request.target;
    const definition = target.kind === 'session' ? cfg.sessions?.find(item => item.id === target.sessionId) ?? request.definition : undefined;
    if (request.target.kind === 'session' && !definition) { setError(copy.missing); return; }
    let base = definition ? sessionConfig(cfg, definition) : request.target.kind === 'default' ? cfg : request.config ? executionConfig(cfg, executionSettings(request.config)) : cfg;
    const status = latest.current.status;
    const loadedModel = loadedModelPath(status);
    const cached = target.kind === 'default' && status.state === 'running' ? liveProfiles.current.get('default') : undefined;
    const runningDraft = cached?.launchOnce && cached.model === loadedModel && cached.pid === status.pid ? cached.application : undefined;
    let initial = request.config ? executionConfig(cfg, executionSettings(request.config)) : (target.kind === 'default' && status.state === 'running' && (loadedModel !== cfg.active_model || runningDraft)
      ? { ...executionConfig(cfg, status.execution ?? {}), active_model: loadedModel }
      : base);
    const id = target.kind === 'session' ? target.sessionId : 'default';
    const external = target.kind === 'benchmark';
    let reference = request.application;
    if (request.freshSelection && !(request.config && reference)) {
      const freshBase: api.AppConfig = { ...initial, active_provider: 'llama.cpp', active_runtime: '', active_backend: '', active_build: '' };
      const library = cfg.settings_profiles ? ensureProfileLibrary(cfg.settings_profiles, 'llama.cpp') : profileLibrary(cfg);
      const fallback = applyDefaultProfile(freshBase, library);
      initial = { ...executionConfig(freshBase, fallback.application.settings), settings_profiles: fallback.library };
      reference = fallback.application;
    } else if (!reference) {
      if (!request.config && runningDraft) reference = runningDraft;
      else if (external && request.config) reference = { model: initial.active_model, settings: profileSettingsSnapshot(initial), system_prompt: request.systemPrompt ?? '' };
      else if (target.kind === 'default' && providerOf(initial) !== providerOf(cfg)) {
        // Look up the saved target before repairing assignments from the draft:
        // a new provider without an assignment starts from its designated default.
        const library = cfg.settings_profiles ? ensureProfileLibrary(cfg.settings_profiles, providerOf(initial)) : profileLibrary(cfg);
        const application = library.applied[profileTargetKey(initial.active_model, id, providerOf(initial))];
        reference = application && profileTargetKey(application.model) === profileTargetKey(initial.active_model)
          ? application : applyDefaultProfile(initial, library).application;
      } else reference = appliedProfile({ ...cfg, active_model: initial.active_model }, id);
    }
    const reviewingLaunch = request.freshSelection && request.config && reference;
    const working = reviewingLaunch || (!request.config && runningDraft)
      ? resolveProfileApplicationOrDefault(initial, profileLibrary(initial), reference) : undefined;
    const assigned = working
      ? { config: { ...initial, settings_profiles: working.library }, application: working.application }
      : assignedTarget(initial, reference, id);
    if (target.kind === 'benchmark' && request.temporary) {
      base = assigned.config;
      initial = { ...executionConfig(assigned.config, executionSettings(initial)), settings_profiles: assigned.config.settings_profiles };
    } else {
      initial = assigned.config;
      if (target.kind === 'default') {
        const library = initial.settings_profiles!;
        const key = profileTargetKey(initial.active_model, id, providerOf(initial));
        // Keep the resolved identity and prompt when the editor repairs this new
        // target, rather than creating an anonymous recovery profile alongside it.
        if (!library.applied[key]) initial = { ...initial, settings_profiles: { ...library, applied: { ...library.applied, [key]: assigned.application } } };
      }
      if (external) base = assigned.config;
    }
    request = { ...request, application: assigned.application, systemPrompt: assigned.application.system_prompt };
    setEditor({ request, base: structuredClone(base), baseDefinition: definition ? structuredClone(definition) : undefined, initial: structuredClone(initial), key: ++counter.current,
      existingSession: !!definition && !!cfg.sessions?.some(item => item.id === definition.id) });
    setSuspended(false); setError('');
  }, [copy.busy, copy.missing]);
  const pollingActive = editor !== null && !suspended && api.isNativeRuntimeAvailable();
  useSessionPolling({
    active: pollingActive,
    details: true,
    onData: applySessionData,
    intervalMs: 1500,
  });
  useEffect(() => {
    // The poller unsubscribes before this effect, so a pending IPC cannot
    // repopulate the extra fingerprint while this editor is inactive.
    if (!pollingActive) lastSessionsKey.current = null;
  }, [pollingActive]);
  const getRequestConfig = useCallback((id: string, fallback: api.AppConfig, status?: api.ServerStatus | api.SessionStatus) => {
    const cached = liveProfiles.current.get(id);
    if (cached && status?.pid !== undefined && cached.pid !== status.pid) liveProfiles.current.delete(id);
    const live = status?.execution;
    const cfg = executionConfig(fallback, live ?? {});
    cfg.active_model = loadedModelPath(status, cfg.active_model);
    if (status?.mmproj !== undefined) cfg.mmproj = status.mmproj;
    const replacement = requestFallback(id, cfg.active_model);
    if (replacement && (replacement.provider ?? 'llama.cpp') === providerOf(cfg)) {
      cfg.provider_options = mergeProviderRequestSettings(cfg, replacement.settings.provider_options, status?.engine?.request_option_keys);
      Object.assign(cfg, Object.fromEntries(REQUEST_KEYS.filter(key => replacement.settings[key] !== undefined).map(key => [key, structuredClone(replacement.settings[key])])));
      const requestKeys: readonly string[] = REQUEST_KEYS;
      cfg.runtime_defaults = [...(cfg.runtime_defaults ?? []).filter(key => !requestKeys.includes(key)), ...(replacement.settings.runtime_defaults ?? []).filter(key => requestKeys.includes(key))];
    }
    return cfg;
  }, [requestFallback]);
  const getRequestProfile = useCallback((id: string, cfg: api.AppConfig): ModelProfile | null => {
    const replacement = requestFallback(id, cfg.active_model);
    if (replacement) return requestProfileFromApplication(replacement);
    const live = liveProfiles.current.get(id);
    const application = live?.model === cfg.active_model ? live.application : appliedProfile(cfg, id);
    return requestProfileFromApplication(application ? { ...application, settings: profileSettingsSnapshot(cfg) } : undefined);
  }, [requestFallback]);
  const target = editor?.request.target;
  const id = target?.kind === 'session' ? target.sessionId : 'default';
  const liveStatus = target?.kind === 'session' ? sessions.find(item => item.id === id) : target?.kind === 'default' ? store.status : undefined;
  const liveState = liveStatus?.state ?? (target?.kind === 'session' ? 'stopped' : undefined);
  const cachedApplication = liveProfiles.current.get(id);
  const liveModel = loadedModelPath(liveStatus);
  // Relevant session changes refresh an open editor after polling. Resolving the saved
  // profile copies and serializes the whole library, so the result is reused
  // while the configuration content is unchanged. Content, not the reference,
  // is the key because a configuration can be updated in place. A library
  // migrated from browser storage is resolved again on every render. The entry
  // is kept only by a render that resolves a stored library, so a closed editor,
  // a live cache hit or a migrated library releases the copied configuration.
  const previousRunningProfile = runningProfile.current;
  runningProfile.current = undefined;
  const savedRunningProfile = (cfg: api.AppConfig, sessionId: string) => {
    if (!cfg.settings_profiles) return appliedProfile(cfg, sessionId);
    const key = JSON.stringify([sessionId, cfg]);
    runningProfile.current = previousRunningProfile?.key === key ? previousRunningProfile : { key, application: appliedProfile(cfg, sessionId) };
    return runningProfile.current.application;
  };
  const liveApplication = cachedApplication && cachedApplication.pid === liveStatus?.pid && cachedApplication.model === liveModel
    ? cachedApplication.application : store.cfg && liveModel ? savedRunningProfile({ ...store.cfg, active_model: liveModel }, id) : undefined;
  const sessionLabel = (sessionId: string, unsaved: boolean) => `${copy.session}: ${store.cfg?.sessions?.find(item => item.id === sessionId)?.name || (unsaved ? t('ui.newSession') : sessionId)}`;
  const targetLabel = target ? target.kind === 'session' ? sessionLabel(id, !editor?.existingSession) : copy[target.kind] : '';
  const persistence = { latest, editor, lock, persistOwner, startInFlight, liveProfiles, deletedProfileFallbacks, setEditor, setBusy, setLaunching, setPreflightState, copy, locale, targetLabel, open };
  const { apply, commitProfile, reloadProfile } = createProfilePersistence(persistence);
  // Sessions always load alongside each other. A live target cannot launch
  // again in place, so its draft starts as a new saved session instead and the
  // running model keeps serving.
  const startNewSession = async (draft: api.AppConfig, profile: ProfileEditorResult) => {
    const current = latest.current.getConfig();
    if (!editor || !current) throw new Error(copy.loading);
    const definition = newSessionDefinition(draft);
    const { section, application, systemPrompt } = editor.request;
    const retargeted = { ...editor, existingSession: false, base: sessionConfig(current, definition), baseDefinition: structuredClone(definition),
      request: { target: { kind: 'session' as const, sessionId: definition.id }, definition, section, application, systemPrompt } };
    await createProfilePersistence({ ...persistence, editor: retargeted, targetLabel: sessionLabel(definition.id, true) }).apply(draft, 'start', profile);
  };
  // The header Start and the monitor's form run a launch through the same
  // checks, progress task and failure review as the editor's Load model, and
  // like it leave the startup model setup alone.
  const startRef = useRef<(request: ModelSettingsRequest | null) => Promise<boolean>>(async () => false);
  startRef.current = async (request) => {
    const cfg = latest.current.getConfig();
    if (!cfg || !request?.config || !request.application) return false;
    const launched: SettingsEditor = { request, base: structuredClone(cfg), initial: structuredClone(request.config), key: ++counter.current, existingSession: false };
    const library = profileLibrary(cfg);
    try {
      await createProfilePersistence({ ...persistence, editor: launched, targetLabel: copy.default })
        .apply(request.config, 'start', { library, baseRevision: library.revision, application: request.application });
    } catch (cause) { setError(errorMessage(cause)); }
    return true;
  };
  const start = useCallback((request: ModelSettingsRequest) => startRef.current(request), []);
  const startLast = useCallback(() => {
    const cfg = latest.current.getConfig();
    return startRef.current(cfg ? lastModelLaunchRequest(cfg) : null);
  }, []);
  const canStartNew = (target?.kind === 'default' || target?.kind === 'session') && ['running', 'starting', 'stopping'].includes(liveState ?? '');
  // Stopping this target, whether it is still loading or already serving. The
  // dialog offers it in place of a launch while the model is up, so there is
  // somewhere to stop from without closing the settings first.
  const stopTarget = () => {
    if (stoppingTargetRef.current !== null) return;
    stoppingTargetRef.current = id;
    cancelSessionActivity(id);
    void (id === 'default'
      ? latest.current.stop()
      : hasPendingSessionActivityRelease(id)
        ? waitSessionActivityRelease(id).then(() => api.sessionStop(id))
        : api.sessionStop(id))
      .then(() => { notifySessionStatusChanged(); })
      .catch(cause => setError(errorMessage(cause)))
      .finally(() => { stoppingTargetRef.current = null; });
  };
  const contextValue = useMemo(() => ({ open, suspended, resume, getRequestConfig, getRequestProfile, startLast, start }),
    [open, suspended, resume, getRequestConfig, getRequestProfile, startLast, start]);
  return <Context.Provider value={contextValue}>
    {children}
    {error && <div className="fixed inset-x-4 bottom-4 z-[60] mx-auto max-w-xl"><FeedbackBanner tone="error" onDismiss={() => setError('')}>{normalizeDisplayText(error)}</FeedbackBanner></div>}
    {editor && <Suspense fallback={<div className="fixed inset-0 z-50 flex items-center justify-center bg-[var(--color-overlay)]" role="status"><div className="app-card">{copy.loading}</div></div>}><ModelSettingsDialog key={editor.key} open={!suspended} initialConfig={editor.initial} baselineConfig={editor.request.target.kind === 'benchmark' && editor.request.temporary ? editor.base : undefined} targetLabel={targetLabel} mode={editor.request.target.kind}
      requireModelSelection={editor.request.target.kind === 'default' && !editor.request.config && !editor.initial.active_model.trim() && !['running', 'starting', 'stopping'].includes(store.status.state)}
      initialSection={editor.request.section} freshSelection={editor.request.freshSelection} busy={busy} startPending={busy && startInFlight.current} liveState={liveState} liveConfig={store.cfg && liveStatus?.execution ? executionConfig(store.cfg, liveStatus.execution) : undefined} onApply={apply} onClose={() => {
        if (lock.current) return;
        setEditor(current => current?.key === editor.key ? null : current);
      }}
      onProfileCommit={commitProfile} onReloadProfile={reloadProfile}
      sessionId={id} initialApplication={editor.request.application ?? (editor.request.target.kind === 'benchmark'
        ? assignedTarget(editor.initial, { model: editor.initial.active_model, settings: profileSettingsSnapshot(editor.initial), system_prompt: editor.request.systemPrompt ?? '' }).application : appliedProfile(editor.initial, id))}
      liveApplication={liveApplication}
      onStartNew={canStartNew ? startNewSession : undefined}
      preflightState={preflightState ?? undefined}
      onCancelStart={launching?.editorKey === editor.key ? () => { void launching.cancel().catch((cause: unknown) => setError(errorMessage(cause))); } : undefined} onStop={stopTarget}
      onManageRuntimes={() => {
        if (lock.current) return;
        const event = new Event(MANAGE_MODEL_RUNTIMES, { cancelable: true });
        if (window.dispatchEvent(event)) setSuspended(true);
      }} /></Suspense>}
  </Context.Provider>;
}
