import { useCallback, useMemo, type ReactNode } from "react";
import Icon from '@/shared/components/display/Icon';
import { CustomSelect } from '@/shared/components/controls/CustomSelect';
import ChatStatusBar from "./ChatStatusBar";
import UndoFileChangesDialog from "../message/UndoFileChangesDialog";
import ChatConversationHeader from "./ChatConversationHeader";
import ChatMessageLog from "./ChatMessageLog";
import ChatComposer from "../composer/ChatComposer";
import ContextMeter from "../composer/ContextMeter";
import { providerCopy } from '@/shared/i18n/copy/providerCopy';
import { modelSettingsCopy } from "@/shared/i18n/copy/modelSettingsCopy";
import { formatModelLabel, isModelFilePath, normalizeDisplayPath, normalizeDisplayText } from "@/shared/lib/displayPaths";
import { chatRetryCopy, chatRetryToolsCopy } from "../../copy/chatRetryCopy";
import { dismissPersonalizationWarnings } from "../../lib/context/personalizationWarningDismissal";
import { useVisiblePersonalizationWarnings } from "../../hooks/context/useVisiblePersonalizationWarnings";
import { embeddingSessionModel, embeddingSessionPath } from '../../lib/context/embeddingTarget';
import { embeddingTargetCopy } from '../../copy/embeddingTargetCopy';
import { mediaPreparationCopy } from '../../copy/mediaPreparationCopy';
import { fillSidebarCopy, chatSidebarCopy } from "../../copy/chatSidebarCopy";
import { chatScreenCopy } from "../../copy/chatScreenCopy";
import FeedbackBanner from '@/shared/components/feedback/FeedbackBanner';
import PanelFeedback from '@/shared/components/feedback/PanelFeedback';
import { LocalTaskCancelButton } from '@/shared/components/tasks/TaskCancellation';
import type { ChatThread } from "@/shared/api/types/conversations";
import type { ChatProject } from "@/shared/api/chatTools";
import type { AppPreferences } from "@/shared/config/preferences";
import { useChatConversationController, type ChatConversationShared } from '../../hooks/conversation/useChatConversationController';
import ChatAddMenu from '../tools/ChatAddMenu';
import { loadedModelPath } from '@/shared/runtime/loadedModel';
import { ChatFileBaseContext } from '../message/FileReference';

/** The panel's own parts of a conversation's column, shown around it. */
export interface ChatConversationFrame {
  onPreferencesChange?: (patch: Partial<AppPreferences>) => void;
  onDiscoverModels?: () => void;
  /** The conversation list stands beside the chat, so the title does not open it. */
  listDocked: boolean;
  threadPanelOpen: boolean;
  onToggleThreadPanel: () => void;
  onNewThread: () => void;
  /** Picks a project folder and starts a conversation in it. */
  onWorkInFolder?: () => void;
  /** Banners about the panel rather than this conversation. */
  feedback: ReactNode;
}

/**
 * One conversation. It stays mounted while it holds a turn so its reply
 * keeps arriving, and renders nothing while another conversation is shown.
 */
export default function ChatConversationPane({ thread, visible, project, shared, frame }: {
  thread: ChatThread;
  visible: boolean;
  project?: ChatProject;
  shared: ChatConversationShared;
  frame: ChatConversationFrame;
}) {
  const {
    t, locale, ct, pt, modelSettings, phase, input, setInput, copied, composerDropRef, isDragOver,
    session: {
      selectedSessionId, selectedStatus, sessionOptions,
      embeddingSelection, setEmbeddingSelection, availableEmbeddingSessions,
      audioSessionId, setAudioSessionId, videoFrames, setVideoFrames, speechSessions,
      serverOn, visionReady, configuredModel, model,
    },
    sessionLoad: { startingSession, sessionLoadNotice, openModelSettings, startSelectedSession, cancelSelectedSessionLoad },
    attachmentState: { attachments, documents, attachmentStatus, addAttachment, attachTypedPath, addPastedImages, removeAttachment, removeDocument },
    skills, msgs,
    turn: {
      contextWarning, personalizationWarnings, contextSources, error, errorIsRejection, aborting, replyInProgress, pendingToolCall, toolCheckpoint, toolCallInProgress, streamingDraftStore,
      canRetry, retryUnavailable, setError, send, approvePendingTool, rejectPendingTool,
      continueToolCheckpoint, wrapUpToolCheckpoint, dismissToolCheckpoint,
    },
    scroll: { scrollRef, onDraftRendered, onScrollAtBottomChange, showScrollToBottom, scrollToBottom },
    toolWorkspace, nativeTools,
    retry: { retryTools, restoreRetryTools },
    uiError, setUiError, requireIdle, incompatibleMedia, chatSupported, generates,
    chatUnavailable, canSend, canEditMessages, canRegenerate, disabled, loadingModel,
    copyMessage, editUserMessage, editing, cancelEdit, branchFromMessage, regenerateLast, continueLast, sendMessage, selectChatSession, updateActiveThread,
    settingsOpenRevision, openConversationSettings, composerNotice, copyConversation, compactConversation,
    canRegenerateLast, canContinueLast, canCompact, undo, namingTitle,
    enterToSend, onKeyDown, lastMessage, responseState, recoverable, queueState, context,
  } = useChatConversationController({ thread, visible, shared });
  const { store, preferences, mcp, webSearch, updateThread, composerTextareaRef } = shared;
  const { mcpCatalog, mcpCatalogLoaded, selectedMcpTools, loadingMcpTools, refreshMcpTools, toggleMcpTool, selectAllMcpTools, clearMcpTools, mcpDefinitions } = mcp;
  const sideCopy = chatSidebarCopy[locale];
  const screenCopy = chatScreenCopy[locale];
  const embeddingCopy = embeddingTargetCopy[locale];
  const mediaCopy = mediaPreparationCopy[locale];
  const pickerWarnings = useVisiblePersonalizationWarnings(skills.warnings);
  const turnWarnings = useVisiblePersonalizationWarnings(personalizationWarnings);
  const handleStartSelectedSession = useCallback(() => {
    void startSelectedSession();
  }, [startSelectedSession]);
  const handleRetryStartSelectedSession = useCallback(() => {
    void startSelectedSession(true);
  }, [startSelectedSession]);
  const handleDismissError = useCallback(() => setError(null), [setError]);
  const handleRetry = useCallback(() => {
    if (recoverable && canRetry) void send(true);
  }, [recoverable, canRetry, send]);
  const handleRestoreRetryTools = useCallback(() => {
    void restoreRetryTools();
  }, [restoreRetryTools]);
  const canGenerate = chatSupported && generates;
  const openModelsHandler = modelSettings || shared.onOpenModels ? openModelSettings : undefined;
  const discoverModelsHandler = selectedSessionId === "default" && !configuredModel ? frame.onDiscoverModels : undefined;
  const modelSettingsTitle = modelSettings ? modelSettingsCopy[locale].title : undefined;
  // The store's busy flag is the default slot's own start or stop.
  const startingSelectedSession = (selectedSessionId === "default" && store.busy) || startingSession;
  const retryToolsAction = useMemo(
    () =>
      retryTools
        ? {
            notice: chatRetryToolsCopy[locale][retryTools.state],
            tools: retryTools.tools,
            label: chatRetryToolsCopy[locale].reload,
            onClick: handleRestoreRetryTools,
            disabled: loadingMcpTools,
          }
        : null,
    [retryTools, locale, handleRestoreRetryTools, loadingMcpTools],
  );
  const logRuntime = useMemo(
    () => ({
      disabled,
      status: selectedStatus,
      model,
      serverOn,
      canGenerate,
      starting: startingSelectedSession,
      onStart: handleStartSelectedSession,
      onRetryStart: handleRetryStartSelectedSession,
      onOpenModels: openModelsHandler,
      onOpenRuntimes: shared.onOpenRuntimes,
      onOpenApi: shared.onOpenApi,
      onDiscoverModels: discoverModelsHandler,
      modelSettingsLabel: modelSettingsTitle,
    }),
    [
      disabled,
      selectedStatus,
      model,
      serverOn,
      canGenerate,
      startingSelectedSession,
      handleStartSelectedSession,
      handleRetryStartSelectedSession,
      openModelsHandler,
      shared.onOpenRuntimes,
      shared.onOpenApi,
      discoverModelsHandler,
      modelSettingsTitle,
    ],
  );
  const logMessages = useMemo(
    () => ({
      items: msgs,
      streamingDraftStore,
      onDraftRendered,
      phase,
      replyInProgress,
      copiedIndex: copied,
      expandReasoning: preferences?.chat.expandReasoning ?? false,
    }),
    [
      msgs,
      streamingDraftStore,
      onDraftRendered,
      phase,
      replyInProgress,
      copied,
      preferences?.chat.expandReasoning,
    ],
  );
  const logActions = useMemo(
    () => ({
      onCopy: copyMessage,
      onEditMessage: editUserMessage,
      editDisabled: !canEditMessages,
      onBranchMessage: branchFromMessage,
      branchDisabled: !canEditMessages,
      onRegenerate: regenerateLast,
      onContinue: canContinueLast ? continueLast : undefined,
      regenerateDisabled: !canRegenerate,
      // The browser build has no files to put back.
      onUndoFileChanges: nativeTools ? undo.open : undefined,
      undoDisabled: !canEditMessages,
    }),
    [copyMessage, editUserMessage, branchFromMessage, canEditMessages, regenerateLast, continueLast, canRegenerate, canContinueLast, nativeTools, undo.open],
  );
  const logRecovery = useMemo(
    () => ({
      error,
      errorIsRejection,
      onDismissError: handleDismissError,
      canRetry,
      recoverable,
      retryNotice: retryUnavailable ? chatRetryCopy[locale][retryUnavailable] : null,
      retryToolsAction,
      onRetry: handleRetry,
    }),
    [error, errorIsRejection, handleDismissError, canRetry, recoverable, retryUnavailable, locale, retryToolsAction, handleRetry],
  );

  if (!visible) return null;
  return (
    <div className="chat-conversation">
      <ChatConversationHeader
        listDocked={frame.listDocked}
        threadPanelOpen={frame.threadPanelOpen}
        onToggleThreadPanel={frame.onToggleThreadPanel}
        onNewThread={frame.listDocked ? undefined : frame.onNewThread}
        newThreadLabel={sideCopy.newChat}
        project={project ? { name: project.name, path: normalizeDisplayPath(project.path) } : undefined}
        namingTitle={namingTitle}
        namingTitleLabel={sideCopy.namingTitle}
        activeThread={thread}
        branchLabel={sideCopy.branched}
        archivedLabel={sideCopy.archived}
        phase={phase}
        targetBusy={pendingToolCall !== null || toolCheckpoint !== null || startingSession}
        threadFieldsLocked={phase !== 'idle' || pendingToolCall !== null || toolCheckpoint !== null}
        openSettingsRevision={settingsOpenRevision}
        onUpdateThread={updateActiveThread}
        embedding={(serverOn && selectedStatus.engine) || availableEmbeddingSessions.length ? {
          label: embeddingCopy.label, hint: embeddingCopy.hint, value: embeddingSelection,
          options: [{ value: 'auto', label: embeddingCopy.auto }, { value: 'lexical', label: embeddingCopy.lexical },
            ...availableEmbeddingSessions.map(session => {
              const sessionName = normalizeDisplayText(session.name || session.id);
              const modelName = formatModelLabel(embeddingSessionModel(session));
              const parts = [modelName, session.name && session.name !== session.id ? session.id : null].filter(Boolean);
              const pathHint = embeddingSessionPath(session);
              return {
                value: session.id,
                label: sessionName,
                description: [parts.join(' · '), pathHint].filter(Boolean).join('\n'),
              };
            }),
            ...(!['auto', 'lexical'].includes(embeddingSelection) && !availableEmbeddingSessions.some(session => session.id === embeddingSelection)
              ? [{ value: embeddingSelection, label: embeddingCopy.unavailable, description: embeddingSelection }] : [])],
          onChange: value => { if (requireIdle()) setEmbeddingSelection(value); },
        } : undefined}
        ct={ct}
        mediaControls={
          <fieldset className="chat-media-controls" aria-describedby="chat-media-preprocessing-hint">
            <legend>{mediaCopy.label}</legend>
            <p id="chat-media-preprocessing-hint" className="text-xs ui-color-muted">{mediaCopy.hint}</p>
            <label className="chat-media-target text-xs ui-color-muted">
              {mediaCopy.audio}
              <CustomSelect value={audioSessionId} disabled={phase !== 'idle' || pendingToolCall !== null || toolCheckpoint !== null}
                onChange={setAudioSessionId} ariaLabel={mediaCopy.audio}
                options={[{ value: '', label: mediaCopy.native },
                  ...speechSessions.map(session => {
                    const rawModel = loadedModelPath(session);
                    const shortened = isModelFilePath(rawModel);
                    const modelLabel = formatModelLabel(rawModel) || rawModel;
                    return {
                      value: session.id,
                      label: normalizeDisplayText(session.name || session.id),
                      description: shortened ? `${modelLabel}\n${normalizeDisplayPath(rawModel)}` : modelLabel,
                      title: shortened ? normalizeDisplayPath(rawModel) : undefined,
                    };
                  }),
                  ...(audioSessionId && !speechSessions.some(session => session.id === audioSessionId)
                    ? [{ value: audioSessionId, label: normalizeDisplayText(audioSessionId), description: t('ui.sessionStopped'), disabled: true }] : [])]} />
            </label>
            <label className="chat-media-video flex items-center gap-2 text-xs ui-color-ink">
              <input type="checkbox" checked={videoFrames} disabled={!visionReady || phase !== 'idle' || pendingToolCall !== null || toolCheckpoint !== null}
                onChange={event => setVideoFrames(event.target.checked)} />
              {mediaCopy.video}
            </label>
          </fieldset>
        }
      />
      {startingSession && <div className="chat-session-status flex items-center gap-2 text-xs ui-color-muted" role="status">
        <span>{t('ui.sessionStarting')}</span>
        <LocalTaskCancelButton taskId={`session-load-${selectedSessionId}`} onClick={() => void cancelSelectedSessionLoad()}>{t('common.cancel')}</LocalTaskCancelButton>
      </div>}
      {sessionLoadNotice && <p className="chat-session-status text-xs ui-color-muted" role="status">{t('ui.taskCancelled')}</p>}
      <ChatFileBaseContext.Provider value={toolWorkspace.info?.path}>
      <ChatMessageLog
        threadId={thread.id}
        scrollRef={scrollRef}
        onScrollAtBottomChange={onScrollAtBottomChange}
        showScrollToBottom={showScrollToBottom}
        onScrollToBottom={scrollToBottom}
        locale={locale}
        ct={ct}
        runtime={logRuntime}
        messages={logMessages}
        actions={logActions}
        recovery={logRecovery}
        emptyHeading={project ? {
          title: fillSidebarCopy(sideCopy.emptyInProject, { name: project.name }),
          description: normalizeDisplayPath(project.path),
        } : undefined}
      />
      </ChatFileBaseContext.Provider>

      <PanelFeedback>
        {frame.feedback}
        {uiError && <FeedbackBanner tone="error" onDismiss={() => setUiError(null)}>{uiError}</FeedbackBanner>}
      </PanelFeedback>
      <ChatComposer
        addMenu={nativeTools ? (attach) => <ChatAddMenu locale={locale} attach={attach} web={webSearch.settings ? webSearch : undefined}
          skills={{
            on: thread.autoSkills ?? (preferences?.personalization.autoSkills === true),
            onToggle: (autoSkills) => {
              const defaultOn = preferences?.personalization.autoSkills === true;
              updateThread(thread.id, {
                autoSkills: msgs.length === 0 && autoSkills === defaultOn ? undefined : autoSkills,
              });
            },
          }} /> : undefined}
        dropTargetRef={composerDropRef}
        isDragOver={isDragOver}
        textareaRef={composerTextareaRef}
        onPasteImages={(files) => void addPastedImages(files)}
        locale={locale}
        contextWarning={[contextWarning, incompatibleMedia ? providerCopy[locale].blocked : null, chatUnavailable].filter(Boolean).join('\n') || null}
        personalizationWarning={turnWarnings.length > 0 ? pt("instructionWarnings", { warnings: turnWarnings.join("\n") }) : null}
        onDismissPersonalizationWarning={() => dismissPersonalizationWarnings(personalizationWarnings)}
        contextSources={contextSources}
        mcpCatalog={mcpCatalog}
        mcpCatalogLoaded={mcpCatalogLoaded}
        selectedMcpTools={selectedMcpTools}
        toggleMcpTool={toggleMcpTool}
        onSelectAllMcpTools={selectAllMcpTools}
        onClearMcpTools={clearMcpTools}
        loadingMcpTools={loadingMcpTools}
        refreshMcpTools={() => void refreshMcpTools()}
        mcpDefinitions={mcpDefinitions}
        pendingToolCall={pendingToolCall}
        toolCheckpoint={toolCheckpoint}
        toolCallInProgress={toolCallInProgress}
        onApproveTool={(keep) => { void approvePendingTool(keep); }}
        onRejectTool={() => { rejectPendingTool(); }}
        onRejectToolWithInstruction={queueState.canInstruct ? queueState.rejectWithInstruction : undefined}
        onContinueToolCheckpoint={() => { void continueToolCheckpoint(); }}
        onWrapUpToolCheckpoint={() => { void wrapUpToolCheckpoint(); }}
        onDismissToolCheckpoint={() => { dismissToolCheckpoint(); }}
        attachments={attachments}
        onRemoveAttachment={removeAttachment}
        attachmentStatus={attachmentStatus}
        documents={documents}
        onRemoveDocument={removeDocument}
        input={input}
        setInput={setInput}
        onKeyDown={onKeyDown}
        enterToSend={enterToSend}
        disabled={disabled}
        phase={phase}
        loadingModel={loadingModel}
        onAddAttachment={() => addAttachment()}
        onStop={queueState.stopByUser}
        aborting={aborting}
        onSend={sendMessage}
        editing={editing}
        onCancelEdit={cancelEdit}
        canSend={canSend}
        msgsLength={msgs.length}
        contextMeter={<ContextMeter locale={locale} used={context.measured?.tokens ?? null} estimated={context.measured?.estimated === true} limit={context.limit}
          promptKey={context.targetKey ?? undefined} stale={serverOn && !!context.measured?.model && !!model && context.measured.model !== model}
          autoCompact={preferences?.chat.autoCompact !== false} onSetSize={context.setSize} />}
        responseState={responseState}
        responseWithoutOutput={lastMessage?.role === 'assistant' && !lastMessage.content && !lastMessage.reasoning
          && !lastMessage.tools?.some((row) => !!row.reasoning || !!row.note || row.status === "done" || row.status === "failed")}
        responseFinishReason={lastMessage?.finishReason}
        ct={ct}
        skills={{
          native: skills.native,
          catalog: skills.catalog,
          warnings: pickerWarnings,
          loadError: skills.loadError,
          loading: skills.loading,
          loaded: skills.loaded,
          selectedSkillIds: skills.selectedSkillIds,
          onToggleSkill: skills.toggleSkill,
          onRefresh: () => void skills.refreshSkills(),
          onDismissWarnings: () => dismissPersonalizationWarnings(skills.warnings),
          pt,
        }}
        selectedSkills={skills.selectedSkills}
        onRemoveSkill={skills.toggleSkill}
        skillsLocked={phase !== "idle" || pendingToolCall !== null || toolCheckpoint !== null}
        selectedSkillsLabel={pt("selectedSkills")}
        removeSkillLabel={pt("removeSkill")}
        onAttachPath={nativeTools ? (path) => void attachTypedPath(path) : undefined}
        commands={{
          onNewThread: frame.onNewThread,
          onRetry: handleRetry,
          canRetry: recoverable && canRetry,
          onRegenerate: regenerateLast,
          canRegenerate: canRegenerateLast,
          onContinue: continueLast,
          canContinue: canContinueLast,
          onOpenSettings: openConversationSettings,
          onCopyConversation: () => void copyConversation(),
          canCopyConversation: msgs.length > 0,
          onCompact: (focus) => void compactConversation(focus),
          canCompact,
        }}
        composerNotice={composerNotice}
        queue={queueState.queue}
        steering={queueState.steering}
        queuePaused={queueState.queuePaused}
        queuePauseReason={queueState.queuePauseReason}
        modelUnavailable={queueState.modelUnavailable}
        canQueue={queueState.canQueue}
        busySubmit={queueState.busySubmit}
        onQueue={queueState.queueMessage}
        onSteer={queueState.steerMessage}
        onSteerQueued={queueState.steerQueued}
        onRemoveQueued={queueState.removeQueued}
        onResumeQueue={queueState.resumeQueue}
        sessionTarget={{
          label: t("ui.sessionsTitle"),
          options: sessionOptions,
          value: selectedSessionId,
          disabled: startingSession,
          onChange: selectChatSession,
        }}
      />
      {!disabled && msgs.length === 0 && nativeTools && !project && <div className="chat-start-actions">
        <button type="button" className="app-button app-button--ghost" onClick={() => void addAttachment()}><Icon name="clip" size={16} />{ct("attachFile")}</button>
        {frame.onWorkInFolder && <button type="button" className="app-button app-button--ghost" onClick={frame.onWorkInFolder}><Icon name="folder" size={16} />{screenCopy.workInFolder}</button>}
        {webSearch.settings?.enabled === false && <button type="button" className="app-button app-button--ghost" disabled={webSearch.busy}
          onClick={() => void webSearch.update({ enabled: true })}><Icon name="globe" size={16} />{screenCopy.turnOnWeb}</button>}
      </div>}
      {nativeTools && <ChatStatusBar locale={locale} workspace={toolWorkspace} />}
      {nativeTools && <UndoFileChangesDialog locale={locale} undo={undo} />}
    </div>
  );
}
