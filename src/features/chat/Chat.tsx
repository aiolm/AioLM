import "./chat.css";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import ConfirmDialog from "../../shared/ui/ConfirmDialog";
import { CustomSelect } from '../../shared/ui/CustomSelect';
import ChatSidebar from "./sidebar/ChatSidebar";
import { useSidebarState } from "./sidebar/sidebarState";
import { useChatSidebarActions } from "./sidebar/useChatSidebarActions";
import RowMenu from "./sidebar/RowMenu";
import ChatStatusBar from "./ChatStatusBar";
import { chatSidebarCopy, fillSidebarCopy } from "./copy/chatSidebarCopy";
import ChatConversationHeader from "./ChatConversationHeader";
import ChatMessageLog from "./ChatMessageLog";
import ChatComposer from "./ChatComposer";
import { providerCopy } from '../../shared/i18n/providerCopy';
import { modelSettingsCopy } from "../../shared/i18n/modelSettingsCopy";
import { formatModelLabel, isModelFilePath, normalizeDisplayPath } from "../../shared/lib/displayPaths";
import { chatRetryCopy, chatRetryToolsCopy } from "./copy/chatRetryCopy";
import { dismissPersonalizationWarnings, useVisiblePersonalizationWarnings } from "./context/personalizationWarningDismissal";
import { embeddingSessionLabel, embeddingSessionPath } from './context/embeddingTarget';
import { embeddingTargetCopy } from './copy/embeddingTargetCopy';
import { mediaPreparationCopy } from './copy/mediaPreparationCopy';
import FeedbackBanner from '../../shared/ui/FeedbackBanner';
import PanelFeedback from '../../shared/ui/PanelFeedback';
import { displayChatTitle } from './history/chatThreadTitle';
import { chatPersistenceCopy } from './copy/chatPersistenceCopy';
import { LocalTaskCancelButton } from '../../shared/ui/TaskCancellation';
import { chatTurnOwnerCopy } from './copy/chatTurnOwnerCopy';
import { useChatPanelController, type ChatPanelProps } from './useChatPanelController';
import { isNativeRuntimeAvailable } from '../../shared/api/transport';
import ChatAddMenu from './tools/ChatAddMenu';
import { ChatFileBaseContext } from './markdown/FileReference';

export default function ChatPanel({ store, preferences, onPreferencesChange, onOpenModels, onDiscoverModels, active = true, preferredSessionId, threadRequest = null }: ChatPanelProps) {
  const {
    t, locale, ct, pt, modelSettings, phase, input, setInput, copied, composerDropRef, composerTextareaRef, isDragOver,
    session: {
      selectedSessionId, selectedStatus, sessionOptions,
      embeddingSelection, setEmbeddingSelection, availableEmbeddingSessions,
      audioSessionId, setAudioSessionId, videoFrames, setVideoFrames, speechSessions,
      serverOn, visionReady, configuredModel, model,
    },
    sessionLoad: { startingSession, sessionLoadNotice, openModelSettings, startSelectedSession, cancelSelectedSessionLoad },
    attachmentState: { attachments, documents, attachmentStatus, addAttachment, attachTypedPath, addPastedImages, removeAttachment, removeDocument },
    mcp: { mcpCatalog, mcpCatalogLoaded, selectedMcpTools, loadingMcpTools, mcpError, dismissMcpError, refreshMcpTools, toggleMcpTool, selectAllMcpTools, clearMcpTools, mcpDefinitions },
    skills,
    threads: {
      workspace, activeThread, liveThread, msgs, viewMessages, viewingLiveThread, saveFailed, retrySave,
      threadQuery, setThreadQuery, threadPanelOpen, setThreadPanelOpen, pendingDelete, setPendingDelete,
      visibleThreads, selectThread, deleteThread, performDeleteThread, updateActiveThread, updateThread, releaseProject,
    },
    msgsThreadId,
    turn: {
      contextWarning, personalizationWarnings, contextSources, aborting, pendingToolCall, toolCallInProgress, streamingDraftStore,
      canRetry, retryUnavailable, setError, send, approvePendingTool, rejectPendingTool,
    },
    scroll: { scrollRef, onDraftRendered, onScrollAtBottomChange, showScrollToBottom, scrollToBottom }, webSearch, toolWorkspace, projects, startChat, showNotice,
    retry: { retryTools, restoreRetryTools },
    visiblePhase, visibleError, uiError, setUiError, requireIdle, incompatibleMedia, chatSupported, generates,
    chatUnavailable, canSend, canEditMessages, canRegenerate, disabled, loadingModel, closeThreadPanel, startNewThread,
    copyMessage, editUserMessage, regenerateLast, continueLast, sendMessage, selectChatSession,
    settingsOpenRevision, openConversationSettings, composerNotice, copyConversation, compactConversation,
    canRegenerateLast, canContinueLast, canCompact,
    enterToSend, onKeyDown, lastMessage, responseState, recoverable, queueState,
  } = useChatPanelController({ store, preferences, onOpenModels, active, preferredSessionId, threadRequest });
  // The file and web tools run natively; the browser build never offers them.
  const nativeTools = isNativeRuntimeAvailable();
  const sideCopy = chatSidebarCopy[locale];
  const sidebarLayout = useSidebarState();
  const [sidebarError, setSidebarError] = useState<string | null>(null);
  const fallbackTitle = ct('newConversation');
  const sidebar = useChatSidebarActions({
    locale, fallbackTitle, threads: workspace.threads, liveThreadId: msgsThreadId, liveMessages: msgs, projects,
    onSelect: selectThread, onDelete: deleteThread, onUpdateThread: updateThread, onReleaseProject: releaseProject,
    onNewChat: startChat, notify: showNotice, fail: setSidebarError,
  });
  const activeProject = activeThread?.projectId ? projects.projects?.find((project) => project.id === activeThread.projectId) : undefined;
  // The sidebar docks beside the chat from the same width the styles use;
  // below it, it opens over the chat instead.
  const pageRef = useRef<HTMLDivElement>(null);
  const [docked, setDocked] = useState(false);
  useEffect(() => {
    const page = pageRef.current;
    if (!page || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => setDocked(page.clientWidth >= 680));
    observer.observe(page);
    return () => observer.disconnect();
  }, []);
  const sidebarShown = docked ? !sidebarLayout.state.collapsed : threadPanelOpen;
  const toggleSidebar = () => {
    if (docked) sidebarLayout.toggleCollapsed();
    else setThreadPanelOpen((value) => !value);
  };
  const activeMenu = activeThread && <RowMenu label={fillSidebarCopy(sideCopy.threadMenu, { title: displayChatTitle(activeThread.title, fallbackTitle) })} items={[
    { id: 'pin', label: activeThread.pinned ? sideCopy.unpin : sideCopy.pin, onSelect: () => sidebar.threadActions.onTogglePin(activeThread) },
    { id: 'copy', label: sideCopy.copyMarkdown, disabled: viewMessages.length === 0, onSelect: () => sidebar.threadActions.onCopyMarkdown(activeThread) },
    ...(nativeTools ? [{ id: 'export', label: sideCopy.exportMarkdown, disabled: viewMessages.length === 0, onSelect: () => sidebar.threadActions.onExportMarkdown(activeThread) }] : []),
    { kind: 'separator' as const, id: 's1' },
    { id: 'delete', label: sideCopy.delete, danger: true, onSelect: () => deleteThread(activeThread) },
  ]} />;
  const embeddingCopy = embeddingTargetCopy[locale];
  const mediaCopy = mediaPreparationCopy[locale];
  const ownerCopy = chatTurnOwnerCopy[locale];
  const pickerWarnings = useVisiblePersonalizationWarnings(skills.warnings);
  const turnWarnings = useVisiblePersonalizationWarnings(personalizationWarnings);
  const handleStartSelectedSession = useCallback(() => {
    void startSelectedSession();
  }, [startSelectedSession]);
  const handleDismissError = useMemo(
    () => (viewingLiveThread ? () => setError(null) : undefined),
    [viewingLiveThread, setError],
  );
  const handleRetry = useCallback(() => {
    if (viewingLiveThread && recoverable && canRetry) void send(true);
  }, [viewingLiveThread, recoverable, canRetry, send]);
  const handleRestoreRetryTools = useCallback(() => {
    void restoreRetryTools();
  }, [restoreRetryTools]);
  const canGenerate = chatSupported && generates;
  const openModelsHandler = modelSettings || onOpenModels ? openModelSettings : undefined;
  const discoverModelsHandler = selectedSessionId === "default" && !configuredModel ? onDiscoverModels : undefined;
  const modelSettingsTitle = modelSettings ? modelSettingsCopy[locale].title : undefined;
  const startingSelectedSession = store.busy || startingSession;
  const retryToolsAction = useMemo(
    () =>
      viewingLiveThread && retryTools
        ? {
            notice: chatRetryToolsCopy[locale][retryTools.state].replace(
              '{tools}',
              retryTools.tools.map((tool) => `${tool.serverName} · ${tool.toolName}`).join(', '),
            ),
            label: chatRetryToolsCopy[locale].reload,
            onClick: handleRestoreRetryTools,
            disabled: loadingMcpTools,
          }
        : null,
    [viewingLiveThread, retryTools, locale, handleRestoreRetryTools, loadingMcpTools],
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
      onOpenModels: openModelsHandler,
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
      openModelsHandler,
      discoverModelsHandler,
      modelSettingsTitle,
    ],
  );
  const logMessages = useMemo(
    () => ({
      items: viewMessages,
      streamingDraftStore: viewingLiveThread ? streamingDraftStore : null,
      onDraftRendered,
      phase: visiblePhase,
      copiedIndex: copied,
      compact: preferences?.chat.compactMessages ?? false,
      expandReasoning: preferences?.chat.expandReasoning ?? false,
    }),
    [
      viewMessages,
      viewingLiveThread,
      streamingDraftStore,
      onDraftRendered,
      visiblePhase,
      copied,
      preferences?.chat.compactMessages,
      preferences?.chat.expandReasoning,
    ],
  );
  const logActions = useMemo(
    () => ({
      onCopy: copyMessage,
      onEditMessage: viewingLiveThread ? editUserMessage : undefined,
      editDisabled: !canEditMessages,
      onRegenerate: viewingLiveThread ? regenerateLast : undefined,
      onContinue: viewingLiveThread ? continueLast : undefined,
      regenerateDisabled: !canRegenerate,
    }),
    [
      copyMessage,
      viewingLiveThread,
      editUserMessage,
      canEditMessages,
      regenerateLast,
      continueLast,
      canRegenerate,
    ],
  );
  const logRecovery = useMemo(
    () => ({
      error: visibleError,
      onDismissError: handleDismissError,
      canRetry: viewingLiveThread && canRetry,
      recoverable,
      retryNotice: viewingLiveThread && retryUnavailable ? chatRetryCopy[locale][retryUnavailable] : null,
      retryToolsAction,
      onRetry: handleRetry,
    }),
    [
      visibleError,
      handleDismissError,
      viewingLiveThread,
      canRetry,
      recoverable,
      retryUnavailable,
      locale,
      retryToolsAction,
      handleRetry,
    ],
  );

  return (
    <div ref={pageRef} className="app-page-scroll chat-page">

      <div className={`chat-layout${sidebarLayout.state.collapsed ? ' is-sidebar-collapsed' : ''}`}>
        {threadPanelOpen && <div className="chat-thread-backdrop" aria-hidden="true" onClick={closeThreadPanel} />}
        <ChatSidebar
          locale={locale}
          label={ct('conversations')}
          clearLabel={ct('clearAll')}
          open={threadPanelOpen}
          active={active}
          onClose={closeThreadPanel}
          threads={visibleThreads}
          query={threadQuery}
          setQuery={setThreadQuery}
          projects={nativeTools ? projects.projects ?? [] : null}
          selectedId={workspace.activeThreadId}
          fallbackTitle={fallbackTitle}
          live={{
            liveThreadId: msgsThreadId,
            liveState: pendingToolCall !== null ? 'approval' : phase !== 'idle' ? 'generating' : null,
            liveLabels: { generating: ct('generating'), approval: ct('mcpApprovalRequired') },
          }}
          layout={sidebarLayout}
          onNewPlainChat={() => startChat()}
          onReorderProjects={(ids) => void projects.reorder(ids)}
          onAddProject={nativeTools ? () => void projects.add().then((project) => { if (project) sidebarLayout.openProject(project.id); }) : undefined}
          projectActions={sidebar.projectActions}
          threadActions={sidebar.threadActions}
          onCollapse={sidebarLayout.toggleCollapsed}
        />

        <div className="chat-conversation">
          <ChatConversationHeader
            threadPanelOpen={sidebarShown}
            setThreadPanelOpen={setThreadPanelOpen}
            onToggleSidebar={toggleSidebar}
            toggleLabel={sidebarShown ? sideCopy.collapse : sideCopy.expand}
            project={activeProject ? { name: activeProject.name, path: normalizeDisplayPath(activeProject.path) } : undefined}
            onRename={(title) => { if (activeThread) updateThread(activeThread.id, { title }); }}
            renameLabel={sideCopy.rename}
            menu={activeMenu}
            activeThread={activeThread}
            phase={phase}
            targetBusy={pendingToolCall !== null || startingSession}
            threadFieldsLocked={viewingLiveThread && (phase !== 'idle' || pendingToolCall !== null)}
            openSettingsRevision={settingsOpenRevision}
            onUpdateThread={updateActiveThread}
            embedding={(serverOn && selectedStatus.engine) || availableEmbeddingSessions.length ? {
              label: embeddingCopy.label, hint: embeddingCopy.hint, value: embeddingSelection,
              options: [{ value: 'auto', label: embeddingCopy.auto }, { value: 'lexical', label: embeddingCopy.lexical },
                ...availableEmbeddingSessions.map(session => ({ value: session.id, label: embeddingSessionLabel(session), description: embeddingSessionPath(session) })),
                ...(!['auto', 'lexical'].includes(embeddingSelection) && !availableEmbeddingSessions.some(session => session.id === embeddingSelection)
                  ? [{ value: embeddingSelection, label: `${embeddingCopy.unavailable} · ${embeddingSelection}` }] : [])],
              onChange: value => { if (requireIdle()) setEmbeddingSelection(value); },
            } : undefined}
            ct={ct}
            mediaControls={
              <fieldset className="chat-media-controls" aria-describedby="chat-media-preprocessing-hint">
                <legend>{mediaCopy.label}</legend>
                <p id="chat-media-preprocessing-hint" className="text-xs ui-color-muted">{mediaCopy.hint}</p>
                <label className="chat-media-target text-xs ui-color-muted">
                  {mediaCopy.audio}
                  <CustomSelect value={audioSessionId} disabled={phase !== 'idle' || pendingToolCall !== null}
                    onChange={setAudioSessionId} ariaLabel={mediaCopy.audio}
                    options={[{ value: '', label: mediaCopy.native },
                      ...speechSessions.map(session => {
                        const rawModel = session.model ?? '';
                        const shortened = isModelFilePath(rawModel);
                        const modelLabel = formatModelLabel(rawModel) || rawModel;
                        return {
                          value: session.id,
                          label: `${session.name || session.id} · ${modelLabel}`,
                          description: shortened ? normalizeDisplayPath(rawModel) : undefined,
                          title: shortened ? normalizeDisplayPath(rawModel) : undefined,
                        };
                      }),
                      ...(audioSessionId && !speechSessions.some(session => session.id === audioSessionId)
                        ? [{ value: audioSessionId, label: `${audioSessionId} · ${t('ui.sessionStopped')}`, disabled: true }] : [])]} />
                </label>
                <label className="chat-media-video flex items-center gap-2 text-xs ui-color-ink">
                  <input type="checkbox" checked={videoFrames} disabled={!visionReady || phase !== 'idle' || pendingToolCall !== null}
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
          <ChatFileBaseContext.Provider value={viewingLiveThread ? toolWorkspace.info?.path : undefined}>
          <ChatMessageLog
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
            emptyHeading={activeProject ? {
              title: fillSidebarCopy(sideCopy.emptyInProject, { name: activeProject.name }),
              description: normalizeDisplayPath(activeProject.path),
            } : undefined}
          />
          </ChatFileBaseContext.Provider>

          <PanelFeedback>
            {saveFailed && <FeedbackBanner tone="error" action={{ label: chatPersistenceCopy[locale].retry, onClick: retrySave }}>{chatPersistenceCopy[locale].failed}</FeedbackBanner>}
            {sidebarError && <FeedbackBanner tone="error" onDismiss={() => setSidebarError(null)}>{sidebarError}</FeedbackBanner>}
            {projects.error && <FeedbackBanner tone="error" onDismiss={projects.clearError}>{projects.error}</FeedbackBanner>}
            {uiError && <FeedbackBanner tone="error" onDismiss={() => setUiError(null)}>{uiError}</FeedbackBanner>}
            {mcpError && <FeedbackBanner tone="error" onDismiss={dismissMcpError}>{mcpError}</FeedbackBanner>}
          </PanelFeedback>
          {!viewingLiveThread && liveThread && <div className="chat-owner-banner">
            <button type="button" className="app-button app-button--secondary" onClick={() => selectThread(liveThread)}>{ownerCopy.returnTo}</button>
          </div>}
          {/* The composer and its approval/context state belong to the live buffer,
              not the conversation being browsed. Keep that buffer intact on return. */}
          {viewingLiveThread && <ChatComposer
            addMenu={nativeTools ? (attach) => <ChatAddMenu locale={locale} attach={attach} web={webSearch.settings ? webSearch : undefined}
              skills={preferences && onPreferencesChange ? {
                on: preferences.personalization.autoSkills,
                onToggle: (autoSkills) => onPreferencesChange({ personalization: { ...preferences.personalization, autoSkills } }),
              } : undefined} /> : undefined}
            dropTargetRef={composerDropRef}
            isDragOver={isDragOver}
            textareaRef={composerTextareaRef}
            onPasteImages={(files) => void addPastedImages(files)}
            locale={locale}
            contextWarning={[contextWarning, incompatibleMedia ? providerCopy[locale].blocked : null, chatUnavailable].filter(Boolean).join(' ') || null}
            personalizationWarning={turnWarnings.length > 0 ? pt("instructionWarnings", { warnings: turnWarnings.join(" ") }) : null}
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
            toolCallInProgress={toolCallInProgress}
            onApproveTool={(keep) => { if (viewingLiveThread) void approvePendingTool(keep); }}
            onRejectTool={() => { if (viewingLiveThread) rejectPendingTool(); }}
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
            canSend={canSend}
            msgsLength={viewMessages.length}
            responseState={responseState}
            responseWithoutOutput={lastMessage?.role === 'assistant' && !lastMessage.content && !lastMessage.reasoning}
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
            skillsLocked={phase !== "idle" || pendingToolCall !== null}
            selectedSkillsLabel={pt("selectedSkills")}
            removeSkillLabel={pt("removeSkill")}
            onAttachPath={isNativeRuntimeAvailable() ? (path) => void attachTypedPath(path) : undefined}
            commands={{
              onNewThread: startNewThread,
              onRetry: handleRetry,
              canRetry: viewingLiveThread && recoverable && canRetry,
              onRegenerate: regenerateLast,
              canRegenerate: canRegenerateLast,
              onContinue: continueLast,
              canContinue: canContinueLast,
              onOpenSettings: openConversationSettings,
              onCopyConversation: () => void copyConversation(),
              canCopyConversation: viewMessages.length > 0,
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
          />}
          {viewingLiveThread && nativeTools && <ChatStatusBar locale={locale} workspace={toolWorkspace} />}
        </div>
      </div>

      <ConfirmDialog
        open={sidebar.removal !== null}
        title={sideCopy.removeTitle}
        description={sidebar.removal && <>
          <p>{fillSidebarCopy(sideCopy.removeBody, { name: sidebar.removal.project.name })}</p>
          {sidebar.removal.count > 0 && <>
            <p>{sideCopy.removeKeepNote}</p>
            <label className="chat-remove-option">
              <input type="checkbox" checked={sidebar.removal.deleteThreads}
                onChange={(event) => { const deleteThreads = event.target.checked; sidebar.setRemoval((current) => current && { ...current, deleteThreads }); }} />
              {fillSidebarCopy(sideCopy.removeAlsoDelete, { count: sidebar.removal.count })}
            </label>
          </>}
        </>}
        confirmLabel={sideCopy.removeConfirm}
        onConfirm={() => void sidebar.confirmRemoval()}
        onCancel={() => sidebar.setRemoval(null)}
      />
      <ConfirmDialog
        open={pendingDelete !== null}
        title={t("chat.deleteTitle")}
        description={t("chat.deleteBody", { title: displayChatTitle(pendingDelete?.title, ct('newConversation')) })}
        confirmLabel={t("chat.deleteConfirm")}
        onConfirm={() => { if (pendingDelete) performDeleteThread(pendingDelete); }}
        onCancel={() => setPendingDelete(null)}
      />
    </div>
  );
}
