import { useCallback, useMemo, useState } from 'react';
import type * as api from '@/shared/api/index';
import type { AppStore } from '@/shared/state/store';
import type { Locale, TranslationVars, UnifiedKey } from '@/shared/i18n/i18n';
import { executionText } from '@/shared/i18n/copy/executionCopy';
import { isServerRunning } from '@/shared/runtime/serverLifecycle';
import { modelDisplayName, normalizeDisplayPath, normalizeDisplayText } from '@/shared/lib/displayPaths';
import { isRedundantSessionName, sessionConfig, sessionDefinitionFromStatus, sessionPort } from '@/shared/runtime/sessionUtils';
import { loadedModelPath } from '@/shared/runtime/loadedModel';
import { useSessionPolling } from '@/shared/hooks/useSessionPolling';
import type { ModelSettingsContext } from '@/shared/state/modelSettingsContext';
import { useModelNames } from '@/shared/components/model/ModelName';
import { embeddingSessions, selectEmbeddingSession } from '../../lib/context/embeddingTarget';

export interface ChatSessionOption {
  id: string;
  label: string;
  description?: string;
  title?: string;
  model?: string;
  disabled?: boolean;
}

/** The sessions the chat can answer with, read once for every open conversation. */
export interface ChatSessionList {
  sessions: api.SessionStatus[];
  loaded: boolean;
}

/**
 * Polls the session list while the chat is open. The panel holds it, so a
 * conversation opened later starts from the list already read.
 */
export function useChatSessionList(active: boolean): ChatSessionList {
  const [sessions, setSessions] = useState<api.SessionStatus[]>([]);
  const [loaded, setLoaded] = useState(false);
  // The shared poller also refreshes on session status changes, and serves an
  // open model settings dialog from the same session_list request.
  useSessionPolling({
    active,
    details: true,
    onData: (items) => {
      setSessions(items.filter((item) => item.id !== 'default'));
      setLoaded(true);
    },
    onError: () => setLoaded(true),
  });
  return useMemo(() => ({ sessions, loaded }), [sessions, loaded]);
}

export interface ChatSessionOptions {
  store: AppStore;
  sessionList: ChatSessionList;
  modelSettings: ModelSettingsContext | null;
  preferredSessionId?: string;
  initialSessionId?: string;
  t: (key: UnifiedKey, vars?: TranslationVars) => string;
  locale: Locale;
}

const isLiveState = (state: api.SessionStatus['state']) =>
  state === 'running' || state === 'starting' || state === 'stopping';

const isErrorState = (state: api.SessionStatus['state']) =>
  state === 'failed' || state === 'crashed';

const isChatCapable = (status: Pick<api.SessionStatus, 'engine'>) =>
  status.engine?.chat_supported !== false && (status.engine?.tasks?.includes('generate') ?? true);

export function useChatSession({ store, sessionList, modelSettings, preferredSessionId, initialSessionId, t, locale }: ChatSessionOptions) {
  const { sessions, loaded: sessionsLoaded } = sessionList;
  const [selectedSessionId, setSelectedSessionId] = useState(() => initialSessionId?.trim() || preferredSessionId || 'default');
  const [embeddingSelection, setEmbeddingSelection] = useState('auto');
  const [audioSessionId, setAudioSessionId] = useState('');
  const [videoFrames, setVideoFrames] = useState(false);

  const savedSessions = store.cfg?.sessions;
  const namedSessions = useMemo(() => {
    const savedSessionNames = new Map((savedSessions ?? []).map(definition => [definition.id, definition.name?.trim()]));
    return sessions.map(session => {
      const name = savedSessionNames.get(session.id);
      return name && name !== session.name ? { ...session, name } : session;
    });
  }, [savedSessions, sessions]);
  const availableSessions = useMemo(() => [
    ...namedSessions,
    ...(savedSessions ?? []).filter((definition) => !sessions.some((session) => session.id === definition.id)).map((definition): api.SessionStatus => ({
      id: definition.id, name: definition.name, state: 'stopped', model: definition.models.primary_model,
      mmproj: definition.models.mmproj, draft_model: definition.models.draft_model,
    })),
  ], [namedSessions, savedSessions, sessions]);
  const defaultLive = isLiveState(store.status.state);
  const defaultErrored = isErrorState(store.status.state);
  const defaultModel = defaultLive || defaultErrored ? loadedModelPath(store.status, store.cfg?.active_model ?? '') : '';
  const modelPaths = useMemo(
    () => [defaultModel, ...availableSessions.map(session => loadedModelPath(session, session.model ?? ''))],
    [availableSessions, defaultModel],
  );
  const resolvedNames = useModelNames(modelPaths);

  const sessionOptions = useMemo<ChatSessionOption[]>(() => {
    const hasLiveSessions = defaultLive || namedSessions.some(session => isLiveState(session.state));
    const entries: Array<ChatSessionOption & { tag: string }> = [];

    if (!hasLiveSessions || defaultLive || defaultErrored || selectedSessionId === 'default') {
      const resolvedDefault = defaultModel ? (resolvedNames[0] || modelDisplayName(defaultModel)) : '';
      const defaultPort = sessionPort(store.status, store.cfg?.port ?? 0);
      const defaultStateLabel = executionText[locale][store.status.state] ?? store.status.state;
      const baseLabel = resolvedDefault || t('ui.defaultSession');
      const description = defaultModel
        ? [t('ui.defaultSession'), defaultPort ? String(defaultPort) : null, defaultStateLabel].filter(Boolean).join(' · ')
        : defaultLive || defaultErrored
          ? [defaultPort ? String(defaultPort) : null, defaultStateLabel].filter(Boolean).join(' · ') || undefined
          : undefined;
      entries.push({
        id: 'default',
        label: baseLabel,
        description,
        title: [baseLabel, description, defaultModel ? normalizeDisplayPath(defaultModel) : null].filter(Boolean).join('\n'),
        model: defaultModel || undefined,
        disabled: store.status.state === 'starting' || store.status.state === 'stopping',
        tag: t('ui.defaultSession'),
      });
    }

    availableSessions.forEach((session, index) => {
      if (hasLiveSessions && !isLiveState(session.state) && !isErrorState(session.state) && session.id !== selectedSessionId) {
        return;
      }
      const sessionModel = loadedModelPath(session, session.model ?? '').trim();
      const sessionName = normalizeDisplayText(session.name || session.id);
      const resolvedModelName = sessionModel ? (resolvedNames[index + 1] || modelDisplayName(sessionModel)) : '';
      const redundant = Boolean(sessionModel) && isRedundantSessionName(sessionName, sessionModel, resolvedModelName);
      const port = sessionPort(session);
      const stateLabel = executionText[locale][session.state] ?? session.state;
      const baseLabel = resolvedModelName || sessionName;
      const description = [redundant ? null : sessionName, port ? String(port) : '—', stateLabel].filter(Boolean).join(' · ');
      entries.push({
        id: session.id,
        label: baseLabel,
        description,
        title: [baseLabel, description, sessionModel ? normalizeDisplayPath(sessionModel) : null].filter(Boolean).join('\n'),
        model: sessionModel || undefined,
        disabled: session.state === 'starting' || session.state === 'stopping',
        tag: !redundant ? sessionName : (port ? String(port) : session.id),
      });
    });

    const counts = new Map<string, number>();
    for (const entry of entries) counts.set(entry.label, (counts.get(entry.label) ?? 0) + 1);
    return entries.map(({ tag, ...entry }) => ({
      ...entry,
      label: (counts.get(entry.label) ?? 0) > 1 && tag && tag !== entry.label ? `${entry.label} (${tag})` : entry.label,
    }));
  }, [availableSessions, defaultErrored, defaultLive, defaultModel, locale, namedSessions, resolvedNames, selectedSessionId, store.cfg?.port, store.status, t]);

  const selectedSession = selectedSessionId === 'default' ? null : availableSessions.find((session) => session.id === selectedSessionId) ?? null;
  const selectedDefinition = savedSessions?.find((definition) => definition.id === selectedSessionId)
    ?? (selectedSession && store.cfg ? sessionDefinitionFromStatus(selectedSession, store.cfg) : undefined);
  const selectedSessionAvailable = selectedSessionId === 'default' || selectedSession !== null;
  const selectedStatus = selectedSession ?? store.status;

  const fallbackChatSessionId = useMemo(() => {
    const running: Array<{ id: string; status: Pick<api.SessionStatus, 'engine'> }> = [
      ...(isServerRunning(store.status.state) ? [{ id: 'default', status: store.status }] : []),
      ...namedSessions.filter(session => isServerRunning(session.state)).map(session => ({ id: session.id, status: session })),
    ];
    const chatCandidates = running.filter(candidate => isChatCapable(candidate.status));
    if (chatCandidates.length === 0) return null;
    if (preferredSessionId && chatCandidates.some(candidate => candidate.id === preferredSessionId)) return preferredSessionId;
    if (chatCandidates.some(candidate => candidate.id === 'default')) return 'default';
    return chatCandidates[0]?.id ?? null;
  }, [namedSessions, preferredSessionId, store.status]);

  const autoSelectSessionId = useMemo(() => {
    if (!sessionsLoaded) return null;
    const needsFallback = !selectedSessionAvailable || selectedStatus.state === 'stopped';
    if (!needsFallback) return null;
    if (fallbackChatSessionId) return fallbackChatSessionId;
    if (!selectedSessionAvailable) return 'default';
    return null;
  }, [fallbackChatSessionId, selectedSessionAvailable, selectedStatus.state, sessionsLoaded]);

  const resolveThreadSessionId = useCallback((targetId: string): string => {
    if (!sessionsLoaded) return targetId;
    const targetSession = targetId === 'default' ? null : availableSessions.find((session) => session.id === targetId) ?? null;
    const targetAvailable = targetId === 'default' || targetSession !== null;
    const targetStatus = targetSession ?? store.status;
    if (targetAvailable && targetStatus.state !== 'stopped') return targetId;
    if (fallbackChatSessionId) return fallbackChatSessionId;
    return targetAvailable ? targetId : 'default';
  }, [availableSessions, fallbackChatSessionId, sessionsLoaded, store.status]);

  const embeddingCandidates = [{ ...store.status, id: 'default', name: t('ui.defaultSession') }, ...namedSessions];
  const availableEmbeddingSessions = embeddingSessions(embeddingCandidates);
  const embeddingChoice = selectEmbeddingSession(embeddingCandidates, selectedSessionId, embeddingSelection);
  const serverOn = isServerRunning(selectedStatus.state);
  const modalities = selectedStatus.engine?.modalities;
  const visionReady = serverOn && (modalities?.image ?? !!selectedStatus.mmproj);
  const speechSessions = embeddingCandidates.filter(session => isServerRunning(session.state)
    && session.engine?.tasks?.includes('transcription'));
  const mediaOptions = { audioSessionId: speechSessions.some(session => session.id === audioSessionId) ? audioSessionId : undefined, videoFrames };
  const baseUrl = serverOn && selectedStatus.url ? selectedStatus.url : null;
  const apiKey = serverOn ? selectedStatus.api_key ?? '' : '';
  const targetConfig = store.cfg && selectedDefinition ? sessionConfig(store.cfg, selectedDefinition) : store.cfg;
  const configuredModel = selectedDefinition?.models.primary_model ?? (selectedSessionId === 'default' ? store.cfg?.active_model ?? '' : selectedStatus.model ?? '');
  const model = serverOn ? loadedModelPath(selectedStatus, configuredModel) : selectedSessionId === 'default' ? '' : configuredModel;
  const effectiveConfig = targetConfig
    ? modelSettings?.getRequestConfig(selectedSessionId, targetConfig, selectedStatus)
      ?? { ...targetConfig, ...(serverOn ? selectedStatus.execution : {}), active_model: model }
    : null;

  return {
    selectedSessionId, setSelectedSessionId, autoSelectSessionId, resolveThreadSessionId, selectedSession, selectedDefinition, selectedStatus,
    sessionOptions, embeddingSelection, setEmbeddingSelection, availableEmbeddingSessions, embeddingChoice,
    audioSessionId, setAudioSessionId, videoFrames, setVideoFrames, speechSessions, mediaOptions,
    serverOn, modalities, visionReady, baseUrl, apiKey, targetConfig, configuredModel, model, effectiveConfig,
  };
}
