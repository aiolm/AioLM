import "./chat.css";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import ConfirmDialog from "@/shared/components/feedback/ConfirmDialog";
import ChatSidebar from "./components/sidebar/ChatSidebar";
import { useSidebarState } from "./hooks/sidebar/useSidebarState";
import { useChatSidebarActions } from "./hooks/sidebar/useChatSidebarActions";
import RowMenu from "./components/sidebar/RowMenu";
import { chatSidebarCopy, fillSidebarCopy } from "./copy/chatSidebarCopy";
import FeedbackBanner from '@/shared/components/feedback/FeedbackBanner';
import { displayChatTitle } from './lib/history/chatThreadTitle';
import { chatPersistenceCopy } from './copy/chatPersistenceCopy';
import { useI18n } from '@/shared/i18n/i18n';
import type { ChatTextKey } from '@/shared/i18n/chatI18n';
import { useFlashMessage } from '@/shared/hooks/useFlashMessage';
import { isNativeRuntimeAvailable } from '@/shared/api/transport';
import { chatWorkspaceUse } from '@/shared/api/chatTools';
import { errorMessage } from '@/shared/api/errors';
import type { ChatThread } from '@/shared/api/types/conversations';
import type { ChatBranchAction, ChatBranchRequest } from './lib/history/chatWorkspace';
import { useChatThreads, type ChatThreadLive } from './hooks/conversation/useChatThreads';
import { useChatMcpTools } from './hooks/conversation/useChatMcpTools';
import { useChatSkillCatalog } from './hooks/conversation/useChatSkills';
import { useChatWebSettings } from './hooks/tools/useChatWebSettings';
import { useChatProjects } from './hooks/sidebar/useChatProjects';
import { useChatSessionList } from './hooks/conversation/useChatSession';
import { useChatAutoTitle } from './hooks/conversation/useChatAutoTitle';
import { useModelSettings } from '@/shared/state/modelSettingsContext';
import type { ChatConversationShared, ChatPanelProps } from './hooks/conversation/useChatConversationController';
import { chatToolCopy } from './copy/chatToolCopy';
import ChatConversationPane from './components/conversation/ChatConversationPane';

export default function ChatPanel({ store, preferences, onPreferencesChange, onOpenModels, onOpenRuntimes, onOpenApi, onDiscoverModels, active = true, preferredSessionId, threadRequest = null }: ChatPanelProps) {
  const { t, locale } = useI18n();
  const ct = useCallback((key: ChatTextKey) => t(`chat.${key}`), [t]);
  // The file and web tools run natively; the browser build never offers them.
  const nativeTools = isNativeRuntimeAvailable();
  const sideCopy = chatSidebarCopy[locale];
  const fallbackTitle = ct('newConversation');

  // Each conversation open in the panel takes its own turns and reports them
  // here. One that holds a turn stays open while the reader is elsewhere, so
  // several conversations can be answered at the same time.
  const [panelError, setPanelError] = useState<string | null>(null);
  const [pendingBranchAction, setPendingBranchAction] = useState<ChatBranchRequest | null>(null);
  const liveRef = useRef<ReadonlyMap<string, ChatThreadLive>>(new Map());
  const [liveThreads, setLiveThreads] = useState<ReadonlyMap<string, ChatThreadLive>>(() => new Map());
  const onLive = useCallback((threadId: string, live: ChatThreadLive | null) => {
    const current = liveRef.current.get(threadId);
    if (live === null ? !current
      : current && current.state === live.state && current.keepAlive === live.keepAlive && current.messages === live.messages) return;
    const next = new Map(liveRef.current);
    if (live) next.set(threadId, live);
    else next.delete(threadId);
    liveRef.current = next;
    setLiveThreads(next);
  }, []);
  const paneKeysRef = useRef(new Map<string, string>());
  const idleChecks = useRef(new Map<string, (elsewhere: (message: string) => void) => boolean>());
  const registerRequireIdle = useCallback((threadId: string, check: ((elsewhere: (message: string) => void) => boolean) | null) => {
    if (check) idleChecks.current.set(threadId, check);
    else idleChecks.current.delete(threadId);
  }, []);
  // A conversation that is not open holds no turn, so it can always change.
  // One that is busy off screen explains itself in the conversation on screen.
  const requireThreadIdle = useCallback((threadId: string) => idleChecks.current.get(threadId)?.(setPanelError) ?? true, []);

  const threads = useChatThreads({
    liveThreads: () => liveRef.current,
    requireIdle: requireThreadIdle,
    defaultThreadTitle: fallbackTitle,
    titleFromFirstMessage: preferences?.chat.autoTitle === false,
  });
  const {
    workspace, activeThread, clearingWorkspace, commitMessages, switchRevision, updateThread, saveFailed, retrySave,
    threadQuery, setThreadQuery, threadPanelOpen, setThreadPanelOpen, pendingDelete, setPendingDelete,
    visibleThreads, selectThread, deleteThread, performDeleteThread, canDeleteThreads, deleteThreads, canReleaseProject, releaseProject,
  } = threads;
  const branchThreadRef = useRef(threads.branchThread);
  branchThreadRef.current = threads.branchThread;

  // Shared by every conversation: the sessions to answer with, the tools and
  // skills on offer, web search settings and project folders.
  const modelSettings = useModelSettings();
  const sessionList = useChatSessionList(active);
  const autoTitle = useChatAutoTitle({
    store,
    sessionList,
    modelSettings,
    preferredSessionId,
    threads: workspace.threads,
    updateThread,
    onManualError: () => setPanelError(sideCopy.regenerateTitleFailed),
  });
  const sharedAutoTitle = useMemo(() => ({
    namingIds: autoTitle.namingIds,
    generateAuto: autoTitle.generateAuto,
    cancel: autoTitle.cancel,
  }), [autoTitle.namingIds, autoTitle.generateAuto, autoTitle.cancel]);
  const mcp = useChatMcpTools();
  const skillCatalog = useChatSkillCatalog();
  // Read once the chat opens; the browser build has no web tools.
  const webSearch = useChatWebSettings(nativeTools);
  // Projects are read when the chat opens; the browser build has none.
  const projects = useChatProjects(nativeTools);
  const [composerNotice, showNotice] = useFlashMessage(2400);
  const composerTextareaRef = useRef<HTMLTextAreaElement>(null);
  const focusComposer = useCallback(() => {
    window.requestAnimationFrame(() => composerTextareaRef.current?.focus());
  }, []);
  const clearPendingBranchAction = useCallback(() => setPendingBranchAction(null), []);
  const branchConversation = useCallback((source: ChatThread, action: ChatBranchAction) => {
    setPendingBranchAction(null);
    const through = action.type === 'branch' ? action.through : undefined;
    void branchThreadRef.current(source, through).then((id) => {
      if (!id || action.type === 'branch') return;
      setPendingBranchAction({ threadId: id, action });
    }).catch((caught: unknown) => setPanelError(errorMessage(caught)));
  }, []);
  useEffect(() => {
    if (!pendingBranchAction) return;
    if (
      clearingWorkspace
      || workspace.activeThreadId !== pendingBranchAction.threadId
      || !workspace.threads.some((thread) => thread.id === pendingBranchAction.threadId)
    ) {
      setPendingBranchAction(null);
    }
  }, [pendingBranchAction, clearingWorkspace, workspace.activeThreadId, workspace.threads]);

  const handledThreadRequestRef = useRef(0);
  const selectThreadRef = useRef(selectThread);
  selectThreadRef.current = selectThread;
  useEffect(() => {
    if (!threadRequest || threadRequest.revision === handledThreadRequestRef.current) return;
    const match = workspace.threads.find((thread) => thread.id === threadRequest.id);
    if (!match) return;
    handledThreadRequestRef.current = threadRequest.revision;
    selectThreadRef.current(match);
    focusComposer();
  }, [threadRequest, workspace.threads, focusComposer]);

  /**
   * A new conversation, in a project or as a plain chat. One in a project is
   * linked natively before it exists, so it never appears without its folder.
   */
  const startChatRef = useRef<(projectId?: string) => Promise<void>>(async () => undefined);
  startChatRef.current = async (projectId) => {
    if (!projectId || threads.reusableThread(projectId)) {
      threads.newThread({ projectId });
      focusComposer();
      return;
    }
    const id = threads.nextThreadId();
    try {
      await chatWorkspaceUse(id, projectId);
    } catch (caught) {
      setPanelError(caught instanceof Error ? caught.message : String(caught));
      projects.refresh();
      return;
    }
    threads.newThread({ projectId, id });
    focusComposer();
  };
  const startChat = useCallback((projectId?: string) => { void startChatRef.current(projectId); }, []);
  // Ctrl+N and the sidebar's New chat stay in the project being read, if it still exists.
  const startNewThreadRef = useRef<() => void>(() => undefined);
  startNewThreadRef.current = () => {
    const projectId = activeThread?.projectId;
    const usable = projectId && projects.projects?.some((project) => project.id === projectId && project.exists);
    startChat(usable ? projectId : undefined);
  };
  const startNewThread = useCallback(() => startNewThreadRef.current(), []);
  useEffect(() => {
    if (!active) return;
    const onShortcutNewThread = () => startNewThreadRef.current();
    window.addEventListener('aiolm:chat-new-thread', onShortcutNewThread);
    return () => window.removeEventListener('aiolm:chat-new-thread', onShortcutNewThread);
  }, [active]);

  const knownProjectIds = useMemo<ReadonlySet<string> | null>(() => (
    !nativeTools
      ? new Set<string>()
      : projects.projects
        ? new Set(projects.projects.map((project) => project.id))
        : null
  ), [nativeTools, projects.projects]);
  const liveMessages = useCallback((threadId: string) => liveThreads.get(threadId)?.messages ?? null, [liveThreads]);
  const sidebarLayout = useSidebarState();
  const sidebar = useChatSidebarActions({
    locale, fallbackTitle, threads: workspace.threads, liveMessages, projects,
    onSelect: selectThread, onDelete: deleteThread, onUpdateThread: updateThread,
    onCancelAutoTitle: autoTitle.cancel,
    onRegenerateTitle: (thread) => {
      setPanelError(null);
      autoTitle.generateManual(thread, liveMessages(thread.id) ?? thread.messages);
    },
    canReleaseProject,
    // A removed project's threads lose their title requests only once the
    // release itself succeeded and they are being deleted with it; kept
    // conversations, a failed removal and a thread that turned busy in between
    // keep theirs.
    onReleaseProject: (projectId, deleteThreads) => {
      const affected = workspace.threads.filter((item) => item.projectId === projectId);
      const released = releaseProject(projectId, deleteThreads);
      if (released && deleteThreads) {
        for (const item of affected) autoTitle.cancel(item.id);
      }
      return released;
    },
    knownProjectIds,
    isLiveThread: (id) => liveRef.current.get(id)?.keepAlive === true,
    canDeleteThreads,
    onDeleteThreads: (predicate) => {
      const deletedIds = deleteThreads(predicate);
      if (deletedIds) {
        for (const id of deletedIds) autoTitle.cancel(id);
      }
      return deletedIds !== null;
    },
    onNewChat: startChat, notify: showNotice, fail: setPanelError,
  });
  const { setBulkDelete, setRemoval } = sidebar;
  useEffect(() => {
    if (!clearingWorkspace) return;
    setBulkDelete(null);
    setRemoval(null);
  }, [clearingWorkspace, setBulkDelete, setRemoval]);
  const sidebarLive = useMemo(() => {
    const states = new Map<string, 'generating' | 'approval' | 'paused'>();
    const buffered = new Set<string>();
    for (const [id, live] of liveThreads) {
      if (live.state) states.set(id, live.state);
      if (live.messages) buffered.add(id);
    }
    return {
      states,
      buffered,
      naming: autoTitle.namingIds,
      canRegenerateTitle: autoTitle.canRegenerateTitle,
      liveLabels: {
        generating: ct('generating'),
        approval: ct('mcpApprovalRequired'),
        paused: chatToolCopy[locale].checkpointStatus,
        naming: sideCopy.namingTitle,
      },
    };
  }, [liveThreads, autoTitle.namingIds, autoTitle.canRegenerateTitle, ct, locale, sideCopy.namingTitle]);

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
  const closeThreadPanel = useCallback(() => setThreadPanelOpen(false), [setThreadPanelOpen]);
  const activeMessages = activeThread ? liveMessages(activeThread.id) ?? activeThread.messages : [];
  const activeMenu = activeThread && <RowMenu label={fillSidebarCopy(sideCopy.threadMenu, { title: displayChatTitle(activeThread.title, fallbackTitle) })} items={[
    {
      id: 'regenerate-title',
      label: sideCopy.regenerateTitle,
      disabled: activeMessages.length === 0 || (liveThreads.get(activeThread.id)?.state ?? null) !== null || autoTitle.namingIds.has(activeThread.id) || !autoTitle.canRegenerateTitle,
      onSelect: () => sidebar.threadActions.onRegenerateTitle?.(activeThread),
    },
    { id: 'pin', label: activeThread.pinned ? sideCopy.unpin : sideCopy.pin, disabled: activeThread.archived === true, onSelect: () => sidebar.threadActions.onTogglePin(activeThread) },
    { id: 'unread', label: activeThread.unread ? sideCopy.markRead : sideCopy.markUnread, disabled: activeMessages.length === 0 && !activeThread.unread, onSelect: () => sidebar.threadActions.onToggleUnread(activeThread) },
    { id: 'archive', label: activeThread.archived ? sideCopy.unarchive : sideCopy.archive, disabled: activeMessages.length === 0 && !activeThread.archived, onSelect: () => sidebar.threadActions.onToggleArchive(activeThread) },
    { id: 'copy', label: sideCopy.copyMarkdown, disabled: activeMessages.length === 0, onSelect: () => sidebar.threadActions.onCopyMarkdown(activeThread) },
    ...(nativeTools ? [
      { id: 'export', label: sideCopy.exportMarkdown, disabled: activeMessages.length === 0, onSelect: () => sidebar.threadActions.onExportMarkdown?.(activeThread) },
      { id: 'export-json', label: sideCopy.exportJson, disabled: activeMessages.length === 0, onSelect: () => sidebar.threadActions.onExportJson?.(activeThread) },
    ] : []),
    { kind: 'separator' as const, id: 's1' },
    { id: 'delete', label: sideCopy.delete, danger: true, onSelect: () => deleteThread(activeThread) },
  ]} />;

  const shared: ChatConversationShared = {
    store, preferences, onOpenModels, onOpenRuntimes, onOpenApi, active, preferredSessionId, sessionList, mcp, skillCatalog, webSearch, clearingWorkspace,
    commitMessages, updateThread, composerTextareaRef, composerNotice, showNotice, onLive, registerRequireIdle,
    autoTitle: sharedAutoTitle, branchConversation, pendingBranchAction, clearPendingBranchAction,
  };
  // Banners about the panel itself, shown in the conversation on screen.
  const feedback = [
    saveFailed && <FeedbackBanner key="save" tone="error" action={{ label: chatPersistenceCopy[locale].retry, onClick: retrySave }}>{chatPersistenceCopy[locale].failed}</FeedbackBanner>,
    panelError && <FeedbackBanner key="panel" tone="error" onDismiss={() => setPanelError(null)}>{panelError}</FeedbackBanner>,
    projects.error && <FeedbackBanner key="projects" tone="error" onDismiss={projects.clearError}>{projects.error}</FeedbackBanner>,
    mcp.mcpError && <FeedbackBanner key="mcp" tone="error" onDismiss={mcp.dismissMcpError}>{mcp.mcpError}</FeedbackBanner>,
  ].filter(Boolean);
  // The conversation on screen, and every other one still holding a turn.
  const openThreads = workspace.threads.filter((thread) => thread.id === activeThread?.id || liveThreads.get(thread.id)?.keepAlive);
  // A conversation keeps its pane for as long as it stays open. The one on
  // screen starts a fresh pane only when the reader moves to it; when
  // hydration replaces it instead, its pane and draft carry over.
  const paneKeys = new Map<string, string>();
  for (const thread of openThreads) {
    const kept = paneKeysRef.current.get(thread.id);
    if (kept) paneKeys.set(thread.id, kept);
  }
  const viewKey = `view-${switchRevision}`;
  if (activeThread && !paneKeys.has(activeThread.id)) {
    paneKeys.set(activeThread.id, [...paneKeys.values()].includes(viewKey) ? `thread-${activeThread.id}` : viewKey);
  }
  paneKeysRef.current = paneKeys;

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
          allThreads={workspace.threads}
          projectsLoaded={!nativeTools || projects.projects !== null}
          query={threadQuery}
          setQuery={setThreadQuery}
          projects={nativeTools ? projects.projects ?? [] : null}
          selectedId={workspace.activeThreadId}
          fallbackTitle={fallbackTitle}
          live={sidebarLive}
          layout={sidebarLayout}
          onNewPlainChat={() => startChat()}
          onDeleteAllPlainChats={sidebar.onDeleteAllPlainChats}
          canDeletePlainChats={sidebar.canDeletePlainChats}
          onReorderProjects={(ids) => void projects.reorder(ids)}
          onAddProject={nativeTools ? () => void projects.add().then((project) => { if (project) sidebarLayout.openProject(project.id); }) : undefined}
          projectActions={sidebar.projectActions}
          threadActions={sidebar.threadActions}
          onCollapse={sidebarLayout.toggleCollapsed}
        />

        {openThreads.map((thread) => {
          const visible = thread.id === activeThread?.id;
          return <ChatConversationPane key={paneKeys.get(thread.id)} thread={thread} visible={visible} shared={shared}
            project={thread.projectId ? projects.projects?.find((project) => project.id === thread.projectId) : undefined}
            frame={{
              onPreferencesChange, onDiscoverModels, sidebarShown, setThreadPanelOpen, onToggleSidebar: toggleSidebar,
              onRename: (title) => { autoTitle.cancel(thread.id); updateThread(thread.id, { title, titleSource: 'user' }); },
              menu: visible ? activeMenu : undefined, onNewThread: startNewThread, feedback,
            }} />;
        })}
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
        onConfirm={() => {
          void sidebar.confirmRemoval();
        }}
        onCancel={() => sidebar.setRemoval(null)}
      />
      <ConfirmDialog
        open={sidebar.bulkDelete !== null}
        title={sidebar.bulkDelete?.kind === 'project'
          ? fillSidebarCopy(sideCopy.deleteProjectChatsTitle, { name: sidebar.bulkDelete.project.name })
          : sideCopy.deleteAllChatsTitle}
        description={sidebar.bulkDelete && <>
          <p>{sidebar.bulkDelete.kind === 'project'
            ? fillSidebarCopy(sideCopy.deleteProjectChatsBody, { name: sidebar.bulkDelete.project.name, count: sidebar.bulkDelete.count })
            : fillSidebarCopy(nativeTools ? sideCopy.deleteAllChatsBody : sideCopy.deleteAllChatsBodyBrowser, { count: sidebar.bulkDelete.count })}</p>
          {(sidebar.bulkDelete.pinned > 0 || sidebar.bulkDelete.archived > 0) && (
            <p>{sidebar.bulkDelete.pinned > 0 && sidebar.bulkDelete.archived > 0
              ? fillSidebarCopy(sideCopy.deleteAllIncludesPinnedArchived, { pinned: sidebar.bulkDelete.pinned, archived: sidebar.bulkDelete.archived })
              : sidebar.bulkDelete.pinned > 0
                ? fillSidebarCopy(sideCopy.deleteAllIncludesPinned, { pinned: sidebar.bulkDelete.pinned })
                : fillSidebarCopy(sideCopy.deleteAllIncludesArchived, { archived: sidebar.bulkDelete.archived })}</p>
          )}
        </>}
        confirmLabel={sideCopy.deleteAllChats}
        confirmIcon="delete"
        onConfirm={sidebar.confirmBulkDelete}
        onCancel={() => sidebar.setBulkDelete(null)}
      />
      <ConfirmDialog
        open={pendingDelete !== null}
        title={t("chat.deleteTitle")}
        description={t("chat.deleteBody", { title: displayChatTitle(pendingDelete?.title, ct('newConversation')) })}
        confirmLabel={t("chat.deleteConfirm")}
        onConfirm={() => {
          if (!pendingDelete) return;
          autoTitle.cancel(pendingDelete.id);
          performDeleteThread(pendingDelete);
        }}
        onCancel={() => setPendingDelete(null)}
      />
    </div>
  );
}
