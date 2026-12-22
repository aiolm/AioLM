import { useCallback, useEffect, useRef, useState, type RefObject, type SetStateAction } from 'react';
import { errorMessage } from '@/shared/api/errors';
import type { AppStore } from '@/shared/state/store';
import type { AppPreferences } from '@/shared/config/preferences';
import type { ChatHistoryMessage, ChatThread, ChatWorkspaceClearDetail } from '@/shared/api/types/conversations';
import { useI18n } from '@/shared/i18n/i18n';
import type { ChatTextKey } from '@/shared/i18n/chatI18n';
import { chatPersonalizationText, type ChatPersonalizationTextKey } from '../../copy/chatPersonalizationCopy';
import { useFlashMessage } from '@/shared/hooks/useFlashMessage';
import { useModelSettings } from '@/shared/state/modelSettingsContext';
import { useChatAttachments } from '../composer/useChatAttachments';
import { useNativeAttachmentDrop } from '../composer/useNativeAttachmentDrop';
import type { useChatMcpTools } from './useChatMcpTools';
import { useChatSend } from '../send/useChatSend';
import type { ChatWebState } from '../tools/useChatWebSettings';
import { useChatWorkspace } from '../tools/useChatWorkspace';
import { isNativeRuntimeAvailable } from '@/shared/api/transport';
import { canContinueChatResponse, type ChatPhase, type QueuedChatMessage } from '../../lib/send/chatSendTypes';
import type { ChatBusySubmit } from '@/shared/config/preferences';
import { chatQueueCopy } from '../../copy/chatQueueCopy';
import { titleFromMessage, type ChatBranchAction, type ChatBranchRequest } from '../../lib/history/chatWorkspace';
import { CHAT_WORKSPACE_CLEAR_EVENT } from '../../lib/history/chatHistory';
import { unfinishedReply } from '../../lib/send/chatRetrySnapshot';
import { useChatSkills, type ChatSkillCatalog } from './useChatSkills';
import { useChatUndo } from './useChatUndo';
import { useChatContextLimit } from './useChatContextLimit';
import { conversationContext } from '../../lib/context/contextUsage';
import { canPrepareAttachment } from '../../lib/composer/mediaPreprocessing';
import { chatTemplateCopy } from '../../copy/chatTemplateCopy';
import { chatTaskCopy } from '../../copy/chatTaskCopy';
import { displayChatTitle, isGeneratedChatTitle } from '../../lib/history/chatThreadTitle';
import { shouldAutoTitleThread, type ChatTitleTarget } from '../../lib/history/chatTitleGeneration';
import { useChatSession, type ChatSessionList } from './useChatSession';
import { useChatSessionLoad } from './useChatSessionLoad';
import { useChatScroll } from './useChatScroll';
import { useChatRetryTools } from '../send/useChatRetryTools';
import { formatConversationMarkdown } from '../../lib/history/chatMarkdownExport';
import { chatComposerPaletteCopy } from '../../copy/chatComposerPaletteCopy';
import type { ChatThreadLive, ChatThreadPatch } from './useChatThreads';

type Msg = ChatHistoryMessage;

export interface ChatPanelProps {
  store: AppStore;
  preferences?: AppPreferences;
  /** Saves a preference changed from the chat, such as automatic skills. */
  onPreferencesChange?: (patch: Partial<AppPreferences>) => void;
  onOpenModels?: () => void;
  onOpenRuntimes?: () => void;
  onOpenApi?: () => void;
  onDiscoverModels?: () => void;
  active?: boolean;
  preferredSessionId?: string;
  threadRequest?: { id: string; revision: number } | null;
}

/** What every conversation open in the panel uses from the panel itself. */
export interface ChatConversationShared {
  store: AppStore;
  preferences?: AppPreferences;
  onOpenModels?: () => void;
  onOpenRuntimes?: () => void;
  onOpenApi?: () => void;
  /** The chat page is the one on screen. */
  active: boolean;
  preferredSessionId?: string;
  sessionList: ChatSessionList;
  mcp: ReturnType<typeof useChatMcpTools>;
  skillCatalog: ChatSkillCatalog;
  webSearch: ChatWebState;
  clearingWorkspace: boolean;
  commitMessages: (threadId: string, messages: Msg[]) => void;
  updateThread: (id: string, patch: ChatThreadPatch, touch?: boolean) => void;
  branchConversation: (source: ChatThread, action: ChatBranchAction) => void;
  pendingBranchAction: ChatBranchRequest | null;
  clearPendingBranchAction: () => void;
  /** The composer on screen; only the conversation being read renders one. */
  composerTextareaRef: RefObject<HTMLTextAreaElement | null>;
  composerNotice: string | null;
  showNotice: (message: string) => void;
  /** Reports this conversation's turn to the panel, and `null` once it closes. */
  onLive: (threadId: string, live: ChatThreadLive | null) => void;
  /** Lets the panel ask this conversation to explain why it cannot change now. */
  registerRequireIdle: (threadId: string, requireIdle: ((elsewhere: (message: string) => void) => boolean) | null) => void;
  /** Panel-managed background title generation and cancellation. */
  autoTitle: {
    namingIds: ReadonlySet<string>;
    generateAuto: (threadId: string, messages: readonly Msg[], target: ChatTitleTarget) => void;
    cancel: (threadId: string) => void;
  };
}

/**
 * One conversation: its composer, queue, turn, approval and the messages a
 * turn keeps ahead of the workspace. The panel keeps a conversation open
 * while it holds a turn, so several conversations can answer at once while
 * the reader moves between them; `visible` says whether it is the one shown.
 */
export function useChatConversationController({ thread, visible, shared }: { thread: ChatThread; visible: boolean; shared: ChatConversationShared }) {
  const {
    store, preferences, onOpenModels, active, preferredSessionId, mcp, webSearch, clearingWorkspace, commitMessages, updateThread,
    composerTextareaRef, composerNotice, showNotice: showComposerNotice, onLive, registerRequireIdle, autoTitle,
    branchConversation, pendingBranchAction, clearPendingBranchAction,
  } = shared;
  const { namingIds: autoTitleNamingIds, generateAuto: generateAutoTitle, cancel: cancelAutoTitle } = autoTitle;
  const shown = active && visible;
  const { t, locale } = useI18n();
  const modelSettings = useModelSettings();
  const ct = useCallback((key: ChatTextKey) => t(`chat.${key}`), [t]);
  const pt = useCallback((key: ChatPersonalizationTextKey, vars?: Record<string, string | number>) => chatPersonalizationText(locale, key, vars), [locale]);
  const [phase, setPhase] = useState<ChatPhase>('idle');
  const [input, setInput] = useState('');
  const [uiError, setUiError] = useState<string | null>(null);
  // Messages written while a turn could not start yet. They belong to this
  // conversation; `steering` goes first and interrupts whatever is running.
  const [queue, setQueue] = useState<QueuedChatMessage[]>([]);
  const [steering, setSteering] = useState<QueuedChatMessage | null>(null);
  // Why the queue waits for the user: a stopped or failed turn, or a model
  // that is neither loaded nor loading.
  const [queuePauseReason, setQueuePauseReason] = useState<'turn' | 'model' | null>(null);
  const queuePaused = queuePauseReason !== null;
  const setQueuePaused = (paused: boolean) => setQueuePauseReason(paused ? 'turn' : null);
  const hasQueued = queue.length > 0 || steering !== null;
  const hasQueuedRef = useRef(hasQueued);
  hasQueuedRef.current = hasQueued;
  const pendingAutoTitleRef = useRef<ChatTitleTarget | null>(null);
  const queueCopy = chatQueueCopy[locale];
  const [copiedMessage, showCopied] = useFlashMessage(1800);
  const copied = copiedMessage === null ? null : Number(copiedMessage);
  const [settingsOpenRevision, setSettingsOpenRevision] = useState(0);
  const openConversationSettings = useCallback(() => setSettingsOpenRevision((revision) => revision + 1), []);
  const session = useChatSession({ store, sessionList: shared.sessionList, modelSettings, preferredSessionId, initialSessionId: thread.sessionId, t, locale });
  const {
    selectedSessionId, setSelectedSessionId, autoSelectSessionId, resolveThreadSessionId, selectedStatus, embeddingSelection, embeddingChoice,
    mediaOptions, serverOn, modalities, visionReady, baseUrl, apiKey, model, effectiveConfig,
  } = session;
  const composerDropRef = useRef<HTMLDivElement>(null);
  const atBottomRef = useRef(true);
  const threadRef = useRef(thread);
  threadRef.current = thread;
  const visibleRef = useRef(visible);
  visibleRef.current = visible;

  const attachmentState = useChatAttachments({ visionReady, modalities, locale,
    audioPreprocessAvailable: !!mediaOptions.audioSessionId, videoPreprocessAvailable: session.videoFrames && visionReady,
    setError: setUiError });
  const { attachments, documents, attachmentStatus, setAttachments, setDocuments, addDroppedAttachments, clearComposerAttachments } = attachmentState;
  const { mcpCatalog, mcpCatalogLoaded, selectedMcpTools, setSelectedMcpTools, mcpSelectionRevision, refreshMcpTools, mcpEntryByFunctionName, mcpDefinitions } = mcp;
  const skills = useChatSkills(shared.skillCatalog, thread.projectId ? thread.id : undefined);

  /** `elsewhere` reports the reason while another conversation is on screen. */
  const requireIdle = (elsewhere?: (message: string) => void) => {
    if (phase === 'idle' && !pendingToolCall && !toolCheckpoint && !hasQueued) return true;
    const queued = phase === 'idle' && !pendingToolCall && !toolCheckpoint;
    const message = queued ? queueCopy.clearQueueFirst : ct('stopCurrentResponseFirst');
    if (elsewhere && !visible) elsewhere(message);
    // Not a turn failure: waiting messages must not pause the queue asked about.
    else if (queued) setUiError(message);
    else setError(message);
    return false;
  };

  // Only uncommitted turn messages live outside the persisted workspace.
  const [buffer, setBuffer] = useState<Msg[] | null>(null);
  const msgs = buffer ?? thread.messages;
  const measuredContextValue = conversationContext(msgs, serverOn && model ? model : undefined);
  const engineInstance = serverOn ? String(selectedStatus.pid ?? '') : '';
  // Read for the meter while the engine runs; unloaded sessions show only the used tokens.
  const contextLimit = useChatContextLimit(
    serverOn && baseUrl
      ? { baseUrl, apiKey, model, config: effectiveConfig, engine: selectedStatus.engine, instance: engineInstance }
      : null,
    engineInstance,
  );
  const setMsgs = useCallback((action: SetStateAction<Msg[]>) => {
    setBuffer((current) => {
      const messages = current ?? threadRef.current.messages;
      const next = typeof action === 'function' ? action(messages) : action;
      return next === messages ? current : next;
    });
  }, []);
  useEffect(() => {
    if (phase !== 'idle') cancelAutoTitle(thread.id);
  }, [phase, cancelAutoTitle, thread.id]);
  useEffect(() => {
    if (phase !== 'idle' || clearingWorkspace || buffer === null) return;
    const committed = buffer;
    const titleTarget = pendingAutoTitleRef.current;
    pendingAutoTitleRef.current = null;
    commitMessages(thread.id, committed);
    setBuffer(null);
    if (titleTarget && preferences?.chat.autoTitle !== false && !hasQueuedRef.current && shouldAutoTitleThread(threadRef.current, committed)) {
      generateAutoTitle(thread.id, committed, titleTarget);
    }
  }, [buffer, phase, clearingWorkspace, commitMessages, thread.id, preferences?.chat.autoTitle, generateAutoTitle]);
  // A finished turn's messages are still on their way into the workspace.
  // A turn started now would rebuild its history from the older copy.
  const writeBackPending = buffer !== null && phase === 'idle';

  // Read once the conversation opens; the browser build has no web tools.
  const nativeTools = isNativeRuntimeAvailable();
  // The conversation works in its own folder, if it has one; the file and
  // command tools are offered only then.
  const toolWorkspace = useChatWorkspace(thread.id, nativeTools, thread.projectId);
  const turn = useChatSend({
    store, effectiveConfig, engine: selectedStatus.engine, engineInstance, mediaPreprocessing: mediaOptions,
    embeddingTarget: embeddingChoice ? { model: embeddingChoice.engine!.embedding_model!, baseUrl: embeddingChoice.url!, apiKey: embeddingChoice.api_key ?? '',
      namespace: embeddingChoice.engine!.embedding_namespace ?? `${embeddingChoice.engine!.provider}:${embeddingChoice.model}` }
      : selectedStatus.engine || embeddingSelection !== 'auto' ? { model: '', baseUrl: '', apiKey: '', namespace: '' } : undefined,
    sessionId: selectedSessionId, preferences, webTools: webSearch.settings?.enabled ?? false, fileTools: toolWorkspace.info !== null, baseUrl, apiKey, model, activeThread: thread, msgs, setMsgs,
    modelProfile: effectiveConfig ? modelSettings?.getRequestProfile(selectedSessionId, effectiveConfig) : undefined,
    input, setInput, attachments, documents, setAttachments, setDocuments,
    mcpEntryByFunctionName, mcpDefinitions, atBottomRef, phase, setPhase,
    selectedSkillIds: skills.selectedSkillIds, onSkillsAccepted: skills.clearSelectedSkills, locale,
    onQueuedNotSent: (message) => restoreUnsentRef.current(message),
    onTurnCompleted: (target) => {
      if (preferences?.chat.autoTitle !== false) pendingAutoTitleRef.current = target;
    },
  });
  const {
    setError, error, aborting, pendingToolCall, toolCheckpoint, toolCallInProgress, retryToolsMissing, sendQueued, regenerate, continueResponse, compact, stop, rejectPendingTool, dismissToolCheckpoint, resetChatState,
  } = turn;

  // Erasing every conversation ends this one's turn, queue and draft too.
  const resetComposerRef = useRef(() => undefined as void);
  resetComposerRef.current = () => {
    pendingAutoTitleRef.current = null;
    setUiError(null);
    setInput('');
    clearComposerAttachments();
    skills.clearSelectedSkills();
    setQueue([]);
    setSteering(null);
    setQueuePaused(false);
    resetChatState();
  };
  useEffect(() => {
    const onClear = (event: Event) => {
      if ((event as CustomEvent<ChatWorkspaceClearDetail>).detail.state !== 'clearing') return;
      setBuffer(null);
      resetComposerRef.current();
    };
    window.addEventListener(CHAT_WORKSPACE_CLEAR_EVENT, onClear);
    return () => window.removeEventListener(CHAT_WORKSPACE_CLEAR_EVENT, onClear);
  }, []);

  const sessionLoad = useChatSessionLoad({
    store, modelSettings, t, selectedSessionId, selectedSession: session.selectedSession,
    selectedDefinition: session.selectedDefinition, targetConfig: session.targetConfig,
    onOpenModels, requireIdle, setError, ct,
  });
  const { startingSession } = sessionLoad;

  // Keep background conversations with an unseen turn error mounted until
  // the user switches back to see or clear it.
  const errorNoticeRef = useRef<{ error: string | null; unseen: boolean }>({ error: null, unseen: false });
  if (error !== errorNoticeRef.current.error) {
    errorNoticeRef.current = { error, unseen: error !== null && !visible };
  } else if (visible && errorNoticeRef.current.unseen) {
    errorNoticeRef.current = { error, unseen: false };
  }
  const unseenError = errorNoticeRef.current.unseen;

  // The panel shows this conversation's turn in the sidebar, and keeps the
  // conversation open while it holds work that must outlive the reader leaving.
  const liveState = pendingToolCall !== null ? 'approval' : toolCheckpoint !== null ? 'paused' : phase !== 'idle' ? 'generating' : null;
  const keepAlive = phase !== 'idle' || pendingToolCall !== null || toolCheckpoint !== null || toolCallInProgress || aborting || hasQueued || buffer !== null || startingSession || unseenError;
  useEffect(() => {
    onLive(thread.id, { state: liveState, keepAlive, messages: buffer });
  }, [onLive, thread.id, liveState, keepAlive, buffer]);
  useEffect(() => () => onLive(thread.id, null), [onLive, thread.id]);
  const requireIdleRef = useRef(requireIdle);
  requireIdleRef.current = requireIdle;
  useEffect(() => {
    registerRequireIdle(thread.id, (elsewhere) => requireIdleRef.current(elsewhere));
    return () => registerRequireIdle(thread.id, null);
  }, [registerRequireIdle, thread.id]);

  const sessionSelectionLocked = phase !== 'idle' || pendingToolCall !== null || toolCheckpoint !== null || startingSession;
  const restoredForThreadRef = useRef<{ threadId: string; sessionId: string | undefined } | null>(null);
  const rememberThreadSession = (sessionId: string) => {
    const normalized = sessionId.trim();
    if (!normalized) return;
    restoredForThreadRef.current = { threadId: thread.id, sessionId: normalized };
    if (threadRef.current.sessionId !== normalized) updateThread(thread.id, { sessionId: normalized });
  };
  const selectChatSession = (id: string) => {
    if (startingSession || !requireIdle()) return;
    restoredForThreadRef.current = { threadId: thread.id, sessionId: id };
    setSelectedSessionId(id);
    skills.clearSelectedSkills();
    rememberThreadSession(id);
  };
  const threadSessionId = thread.sessionId;
  useEffect(() => {
    if (sessionSelectionLocked) return;
    const previous = restoredForThreadRef.current;
    if (previous && previous.threadId === thread.id && previous.sessionId === threadSessionId) return;
    restoredForThreadRef.current = { threadId: thread.id, sessionId: threadSessionId };
    if (!threadSessionId) return;
    const nextSessionId = resolveThreadSessionId(threadSessionId);
    if (nextSessionId !== selectedSessionId) setSelectedSessionId(nextSessionId);
  }, [sessionSelectionLocked, thread.id, threadSessionId, resolveThreadSessionId, selectedSessionId, setSelectedSessionId]);
  useEffect(() => {
    if (!sessionSelectionLocked && autoSelectSessionId && autoSelectSessionId !== selectedSessionId) {
      setSelectedSessionId(autoSelectSessionId);
    }
  }, [sessionSelectionLocked, autoSelectSessionId, selectedSessionId, setSelectedSessionId]);

  const incompatibleMedia = attachments.some(attachment => {
    return !canPrepareAttachment(attachment, modalities ?? { text: true, image: visionReady, audio: false, video: false }, mediaOptions);
  });
  const chatSupported = selectedStatus.engine?.chat_supported !== false;
  const generates = selectedStatus.engine?.tasks?.includes('generate') ?? true;
  // A session that serves only other tasks (embeddings, transcription) is explained by those tasks, not as a missing chat template.
  const chatUnavailable = !serverOn ? null : !generates ? chatTaskCopy(locale, selectedStatus.engine?.tasks ?? []) : !chatSupported ? chatTemplateCopy[locale] : null;
  // The store's busy flag is the default slot's own start or stop; a named
  // session answers and loads independently of it.
  const defaultSlotBusy = selectedSessionId === 'default' && store.busy;
  // Whether this conversation can start a turn now, whether or not it is on screen.
  const turnReady = serverOn && chatSupported && !startingSession && !clearingWorkspace && generates && !!apiKey && !!model && phase === 'idle' && !pendingToolCall && !toolCheckpoint && !aborting && !defaultSlotBusy;
  const composerReady = !incompatibleMedia && attachmentStatus !== 'reading' && (!!input.trim() || attachments.length > 0 || documents.length > 0);
  const canSend = visible && turnReady && composerReady;
  const loadingModel = !serverOn && selectedStatus.state !== 'failed' && selectedStatus.state !== 'crashed' && (selectedStatus.state === 'starting' || defaultSlotBusy || startingSession);
  // No model is loaded and none is on its way, so nothing would ever start the queue.
  const modelUnavailable = !serverOn && !loadingModel;
  // A message can wait for a reply, an approval or a model load, but not for a
  // session that cannot chat at all or for a model nobody is loading: it would
  // never leave the queue. An instruction typed on an approval card steers past
  // it under the same conditions; only the queue needs a composer draft.
  const canInstruct = visible && !clearingWorkspace && !chatUnavailable && !modelUnavailable;
  const canQueue = canInstruct && composerReady;
  const turnBusy = phase !== 'idle' || pendingToolCall !== null || toolCheckpoint !== null;
  const busySubmit: ChatBusySubmit = preferences?.chat.busySubmit ?? 'queue';
  const canEditMessages = visible && !clearingWorkspace && phase === 'idle' && !pendingToolCall && !toolCheckpoint && !toolCallInProgress && !aborting;
  // Files go back only while no reply of this conversation can write them.
  const undo = useChatUndo({
    threadId: thread.id, msgs, setMsgs, canUndo: canEditMessages && !hasQueued && !writeBackPending, locale, notify: showComposerNotice,
  });
  const canRegenerate = visible && serverOn && chatSupported && !startingSession && !clearingWorkspace && generates && !!apiKey && !!model && phase === 'idle' && !pendingToolCall && !toolCheckpoint && !toolCallInProgress && !aborting && !defaultSlotBusy;
  const disabled = !serverOn || !model || !apiKey;
  const { isDragOver } = useNativeAttachmentDrop({ targetRef: composerDropRef, active: shown,
    enabled: shown && phase === 'idle' && pendingToolCall === null && toolCheckpoint === null && attachmentStatus !== 'reading',
    onDrop: addDroppedAttachments, setError: setUiError, locale });

  // The log mounts again whenever the conversation is shown again.
  const scroll = useChatScroll(msgs, phase, atBottomRef, visible ? thread.id : '');

  useEffect(() => {
    if (!shown) return;
    const onGlobalKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      if (document.querySelector('dialog[open], details[open], [role="listbox"]')) return;
      if (phase === 'idle' || aborting) return;
      event.preventDefault();
      stopRef.current();
    };
    window.addEventListener('keydown', onGlobalKeyDown);
    return () => window.removeEventListener('keydown', onGlobalKeyDown);
  }, [shown, phase, aborting]);

  const updateActiveThread = (patch: Partial<Pick<ChatThread, 'title' | 'systemPrompt' | 'useDefaultSystemPrompt' | 'mediaBeforeText'>>) => {
    if (!requireIdle()) return;
    if ('title' in patch) {
      pendingAutoTitleRef.current = null;
      autoTitle.cancel(thread.id);
      updateThread(thread.id, {
        ...patch,
        titleSource: patch.title?.trim() ? 'user' : undefined,
      }, true);
      return;
    }
    updateThread(thread.id, patch, true);
  };

  // Editing truncates the branched copy, so a title request on that copy must
  // not land after it. Kept in the ref so the stable callback identity of
  // editUserMessageInPlace does not depend on the thread; editing into a new
  // branch leaves the source conversation and its title run untouched.
  const stopTitleRun = () => { pendingAutoTitleRef.current = null; cancelAutoTitle(thread.id); };
  const bubbleActionRef = useRef({
    canEditMessages, canRegenerate, msgs, setMsgs, setInput, setAttachments, setDocuments,
    resetChatState, setUiError, regenerate, continueResponse, stopTitleRun, branchConversation,
  });
  bubbleActionRef.current = {
    canEditMessages, canRegenerate, msgs, setMsgs, setInput, setAttachments, setDocuments,
    resetChatState, setUiError, regenerate, continueResponse, stopTitleRun, branchConversation,
  };

  // Stable identity (not the inline `ct` closure) so MessageBubble's memo bailout
  // survives streaming re-renders of ChatPanel; see MessageBubble.tsx's doc comment.
  const copyMessage = useCallback((index: number, text: string) => {
    void (async () => {
      try {
        await navigator.clipboard.writeText(text);
        showCopied(String(index));
      } catch (caught) {
        setUiError(`${t('chat.requestFailed')}: ${errorMessage(caught)}`);
      }
    })();
  }, [t, showCopied]);

  const editUserMessageInPlace = useCallback((index: number) => {
    const state = bubbleActionRef.current;
    if (!state.canEditMessages) return;
    const target = state.msgs[index];
    if (!target || target.role !== 'user') return;
    state.resetChatState();
    state.setUiError(null);
    state.stopTitleRun();
    state.setMsgs((current) => current.slice(0, index));
    state.setInput(target.content);
    state.setAttachments(target.images ?? []);
    state.setDocuments(target.documents ?? []);
    window.requestAnimationFrame(() => composerTextareaRef.current?.focus());
  }, [composerTextareaRef]);

  const editUserMessage = useCallback((index: number) => {
    const state = bubbleActionRef.current;
    if (!state.canEditMessages) return;
    const target = state.msgs[index];
    if (!target || target.role !== 'user') return;
    state.branchConversation({ ...threadRef.current, messages: state.msgs }, { type: 'edit', index });
  }, []);

  const regenerateLastInPlace = useCallback(() => {
    const state = bubbleActionRef.current;
    if (!state.canRegenerate) return;
    state.setUiError(null);
    void state.regenerate();
  }, []);

  const regenerateLast = useCallback(() => {
    const state = bubbleActionRef.current;
    const last = state.msgs.at(-1);
    if (!state.canRegenerate || state.msgs.length < 2 || last?.role !== 'assistant') return;
    state.branchConversation({ ...threadRef.current, messages: state.msgs }, { type: 'regenerate' });
  }, []);

  const branchFromMessage = useCallback((index: number) => {
    const state = bubbleActionRef.current;
    if (!state.canEditMessages || !state.msgs[index]) return;
    state.branchConversation({ ...threadRef.current, messages: state.msgs }, { type: 'branch', through: index + 1 });
  }, []);

  const continueLast = useCallback(() => {
    const state = bubbleActionRef.current;
    if (!state.canRegenerate || !canContinueChatResponse(state.msgs.at(-1))) return;
    state.setUiError(null);
    void state.continueResponse();
  }, []);

  const workspaceReady = toolWorkspace.ready !== false;
  const expectedSessionId = threadSessionId ? resolveThreadSessionId(threadSessionId) : null;
  const sessionListReady = shared.sessionList.loaded || (selectedSessionId === 'default' && serverOn);
  const branchSessionReady = sessionListReady
    && (!expectedSessionId || selectedSessionId === expectedSessionId)
    && (!autoSelectSessionId || autoSelectSessionId === selectedSessionId);
  const handledBranchActionRef = useRef<ChatBranchRequest | null>(null);
  useEffect(() => {
    const request = pendingBranchAction;
    if (!visible || !request || request.threadId !== thread.id || handledBranchActionRef.current === request) return;
    if (request.action.type === 'branch') {
      handledBranchActionRef.current = request;
      clearPendingBranchAction();
      return;
    }
    if (request.action.type === 'edit') {
      handledBranchActionRef.current = request;
      clearPendingBranchAction();
      if (canEditMessages) editUserMessageInPlace(request.action.index);
      return;
    }
    if (!workspaceReady || !branchSessionReady) return;
    handledBranchActionRef.current = request;
    clearPendingBranchAction();
    if (toolWorkspace.loadError) {
      setUiError(toolWorkspace.loadError);
      return;
    }
    if (!canRegenerate) {
      if (!clearingWorkspace) setUiError(chatUnavailable ?? ct('offline'));
      return;
    }
    regenerateLastInPlace();
  }, [
    visible, pendingBranchAction, thread.id, canEditMessages, canRegenerate,
    workspaceReady, branchSessionReady, toolWorkspace.loadError, clearingWorkspace,
    chatUnavailable, ct, clearPendingBranchAction, editUserMessageInPlace, regenerateLastInPlace,
  ]);

  // Resolve the full automatic title with the user's action, before retrieval
  // or generation can finish and resize the conversation heading later. Queued
  // messages may start while the reader is elsewhere; the title is still this
  // conversation's.
  const retitleThread = (text: string) => {
    if (preferences?.chat.autoTitle !== false || !text.trim() || !isGeneratedChatTitle(threadRef.current.title)) return;
    const nextTitle = titleFromMessage(text);
    updateThread(thread.id, {
      title: nextTitle,
      ...(nextTitle !== 'New conversation' ? { titleSource: 'fallback' as const } : {}),
    }, true);
  };

  // The draft leaves the composer as soon as it is sent, so the composer is
  // free for the next message while this one is still being prepared.
  const sendMessage = () => {
    if (!canSend) return;
    scroll.followLatest();
    setUiError(null);
    pendingAutoTitleRef.current = null;
    autoTitle.cancel(thread.id);
    retitleThread(input);
    rememberThreadSession(selectedSessionId);
    void sendQueued(takeComposer());
  };

  const takeComposer = (): QueuedChatMessage => {
    const item = { id: crypto.randomUUID(), text: input, images: attachments, documents, skillIds: skills.selectedSkillIds.slice() };
    setInput('');
    setAttachments([]);
    setDocuments([]);
    skills.clearSelectedSkills();
    return item;
  };

  /** Ends whatever holds the conversation so `item` starts as soon as it can. */
  const steerWith = (item: QueuedChatMessage) => {
    // An earlier message waiting to steer keeps its place right after this one.
    if (steering) setQueue((current) => [steering, ...current]);
    setSteering(item);
    // The declined call stays in the conversation so the message steering past it can refer to it.
    if (pendingToolCall) rejectPendingTool(true);
    else if (toolCheckpoint) dismissToolCheckpoint();
    else if (phase !== 'idle' && !aborting) stop();
  };

  const submitComposer = (mode: ChatBusySubmit) => {
    // With messages already waiting, a new one goes behind them unless the
    // queue was paused, which hands the next turn back to the user.
    if (canSend && (!hasQueued || queuePaused)) { sendMessage(); return; }
    if (!canQueue) return;
    scroll.followLatest();
    setUiError(null);
    const item = takeComposer();
    if (mode === 'steer') steerWith(item);
    else setQueue((current) => [...current, item]);
  };

  // A message whose request never went out returns to an empty composer as it
  // was; if a newer draft is already there, it waits at the head of a paused queue.
  const composerRef = useRef({ input, attachments, documents });
  composerRef.current = { input, attachments, documents };
  const restoreUnsentRef = useRef<(message: QueuedChatMessage) => void>(() => undefined);
  restoreUnsentRef.current = (message) => {
    const composer = composerRef.current;
    if (visibleRef.current && !composer.input.trim() && composer.attachments.length === 0 && composer.documents.length === 0) {
      composerRef.current = { input: message.text, attachments: message.images, documents: message.documents };
      setInput(message.text);
      setAttachments(message.images);
      setDocuments(message.documents);
      skills.setSelectedSkillIds(message.skillIds);
      return;
    }
    setQueue((current) => [message, ...current]);
    setQueuePaused(true);
  };

  /** Declines the call waiting on approval and sends `text` as the next message right away. */
  const rejectWithInstruction = (text: string) => {
    if (!pendingToolCall || !canInstruct || !text.trim()) return;
    scroll.followLatest();
    setUiError(null);
    steerWith({ id: crypto.randomUUID(), text: text.trim(), images: [], documents: [], skillIds: [] });
  };

  const steerQueued = (id: string) => {
    const item = queue.find((candidate) => candidate.id === id);
    if (!item) return;
    setQueue((current) => current.filter((candidate) => candidate.id !== id));
    steerWith(item);
  };
  const removeQueued = (id: string) => setQueue((current) => current.filter((candidate) => candidate.id !== id));
  const resumeQueue = () => {
    setError(null);
    setQueuePaused(false);
  };

  // A stop the user asked for, or a failed turn, must not be followed by the
  // next queued message on its own: the queue waits until it is resumed.
  const stopByUser = () => {
    if (hasQueued) setQueuePaused(true);
    stop();
  };
  const stopRef = useRef(stopByUser);
  stopRef.current = stopByUser;
  useEffect(() => {
    // Rejecting an approval to steer reports an error too; that one was asked for.
    if (error && queue.length > 0 && !steering) setQueuePaused(true);
  }, [error, queue.length, steering]);
  useEffect(() => {
    if (!hasQueued && queuePaused) setQueuePauseReason(null);
  }, [hasQueued, queuePaused]);
  // A model that was unloaded or failed to load stops the queue, steering
  // message included, until a model is running and the user resumes it.
  useEffect(() => {
    if (!modelUnavailable || !hasQueued) return;
    if (steering) {
      setQueue((current) => [steering, ...current]);
      setSteering(null);
    }
    if (queuePauseReason !== 'model') setQueuePauseReason('model');
  }, [modelUnavailable, hasQueued, steering, queuePauseReason]);

  const dispatchRef = useRef<() => void>(() => undefined);
  dispatchRef.current = () => {
    // A steering message runs past a pause or an error; the queue does not.
    const next = steering ?? (!queuePaused && !error ? queue[0] : undefined);
    if (!next) return;
    const modalitiesNow = modalities ?? { text: true, image: visionReady, audio: false, video: false };
    if (next.images.some(image => !canPrepareAttachment(image, modalitiesNow, mediaOptions))) {
      // Kept, not dropped: the user can remove it or switch to a capable session.
      if (steering) {
        setSteering(null);
        setQueue((current) => [next, ...current]);
      }
      setQueuePaused(true);
      setUiError(ct('unsupportedAttachment'));
      return;
    }
    if (steering) setSteering(null);
    else setQueue((current) => current.filter((candidate) => candidate.id !== next.id));
    setUiError(null);
    pendingAutoTitleRef.current = null;
    autoTitle.cancel(thread.id);
    retitleThread(next.text);
    rememberThreadSession(selectedSessionId);
    void sendQueued(next);
  };
  // Started only after the finished turn is written back: the next turn's
  // history is read from the workspace, not from the buffer being released.
  useEffect(() => {
    if (turnReady && !writeBackPending) dispatchRef.current();
  }, [turnReady, writeBackPending, steering, queue, queuePaused, error]);

  const enterToSend = preferences?.chat.enterToSend ?? true;
  const otherSubmit: ChatBusySubmit = busySubmit === 'queue' ? 'steer' : 'queue';
  const onKeyDown = (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
    // IME composition (including the keyCode 229 some engines report) must never send.
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
      event.preventDefault();
      submitComposer(busySubmit);
      return;
    }
    // Alt+Enter picks the other busy action, so both stay one keystroke away.
    if (event.key === 'Enter' && event.altKey && !event.shiftKey && !event.ctrlKey && !event.metaKey) {
      if (!turnBusy) return;
      event.preventDefault();
      submitComposer(otherSubmit);
      return;
    }
    if (event.key === 'Enter' && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey && enterToSend) {
      event.preventDefault();
      submitComposer(busySubmit);
    }
  };

  const lastMessage = msgs.at(-1);
  const canRegenerateLast = canRegenerate && msgs.length >= 2 && lastMessage?.role === 'assistant';
  const canContinueLast = canRegenerate && canContinueChatResponse(lastMessage);
  const canCompact = visible && turnReady && msgs.length >= 2;
  const copyConversation = useCallback(async () => {
    if (msgs.length === 0) return;
    try {
      const markdown = formatConversationMarkdown(displayChatTitle(thread.title, ct('newConversation')), msgs, locale);
      await navigator.clipboard.writeText(markdown);
      showComposerNotice(chatComposerPaletteCopy[locale].conversationCopied);
    } catch (caught) {
      setUiError(`${t('chat.requestFailed')}: ${errorMessage(caught)}`);
    }
  }, [thread.title, ct, locale, showComposerNotice, t, msgs]);
  const compactConversation = async (focus?: string) => {
    if (!visible || !turnReady || msgs.length < 2) return;
    setUiError(null);
    rememberThreadSession(selectedSessionId);
    const compactedCount = await compact(focus);
    if (compactedCount !== null) {
      showComposerNotice(chatComposerPaletteCopy[locale].compactedNotice.replace('{count}', String(compactedCount)));
    }
  };
  const responseState: 'failed' | 'interrupted' | 'tool-request' | 'complete' | 'none' = error || lastMessage?.failed ? 'failed'
    : lastMessage?.interrupted ? 'interrupted'
    : lastMessage?.finishReason === 'tool_calls' || lastMessage?.toolRound ? 'tool-request'
    : lastMessage?.role === 'assistant' ? 'complete' : 'none';
  // Retry belongs to this conversation, once nothing is running or awaiting approval.
  const recoverable = visible && phase === 'idle' && !pendingToolCall && !toolCheckpoint && !toolCallInProgress && unfinishedReply(lastMessage);
  const retry = useChatRetryTools({
    retryToolsMissing, mcpCatalog, selectedMcpTools, mcpCatalogLoaded,
    threadId: thread.id, reply: msgs.at(-1), viewingLiveThread: visible,
    requireIdle, setSelectedMcpTools, mcpSelectionRevision, refreshMcpTools,
  });

  return {
    t, locale, ct, pt, modelSettings, phase, input, setInput, copied, composerDropRef, isDragOver,
    session, sessionLoad, attachmentState, skills, msgs, turn, scroll, retry, toolWorkspace, nativeTools,
    uiError, setUiError, requireIdle, incompatibleMedia, chatSupported, generates,
    chatUnavailable, canSend, canEditMessages, canRegenerate, disabled, loadingModel,
    copyMessage, editUserMessage, branchFromMessage, regenerateLast, continueLast, sendMessage, selectChatSession, updateActiveThread,
    settingsOpenRevision, openConversationSettings, composerNotice, copyConversation, compactConversation,
    canRegenerateLast, canContinueLast, canCompact, undo,
    namingTitle: autoTitleNamingIds.has(thread.id),
    enterToSend, onKeyDown, lastMessage, responseState, recoverable,
    context: { ...contextLimit, measured: measuredContextValue },
    queueState: {
      queue, steering, queuePaused, queuePauseReason, modelUnavailable, canQueue, canInstruct, turnBusy, busySubmit,
      queueMessage: () => submitComposer('queue'), steerMessage: () => submitComposer('steer'),
      steerQueued, removeQueued, resumeQueue, stopByUser, rejectWithInstruction,
    },
  };
}
