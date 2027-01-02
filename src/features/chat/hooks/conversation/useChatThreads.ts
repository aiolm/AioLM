import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { CHAT_WORKSPACE_CLEAR_EVENT, isChatWorkspaceClearing, loadChatWorkspace, loadChatWorkspaceAsync, saveChatWorkspaceAsync } from "../../lib/history/chatHistory";
import { branchChatThread, createChatThread, mergeHydratedWorkspace, threadMatchesQuery, titleFromMessage } from "../../lib/history/chatWorkspace";
import { isPristineThread } from "../../lib/history/chatHistorySchema";
import type { ChatHistoryMessage, ChatThread, ChatWorkspace, ChatWorkspaceClearDetail } from "@/shared/api/types/conversations";
import { removeDocumentVectorsForPaths } from "../../lib/context/documentIndex";
import { chatWorkspaceForget, chatWorkspaceUse } from "@/shared/api/chatTools";
import { isNativeRuntimeAvailable } from "@/shared/api/transport";
import { trackInitialRead } from "@/shared/api/initialLayout";
import { displayChatTitle, isGeneratedChatTitle } from '../../lib/history/chatThreadTitle';
import { hasDeletableThreads } from '../../lib/sidebar/groupThreads';

type Msg = ChatHistoryMessage;

/** What a conversation that is open in the panel reports about its own turn. */
export interface ChatThreadLive {
  /** Shown beside the conversation in the sidebar while it takes a turn. */
  state: "generating" | "approval" | "paused" | null;
  /**
   * The conversation holds work that must outlive the reader leaving it: a
   * turn, an approval, queued messages, or a reply not yet written back.
   */
  keepAlive: boolean;
  /** The turn's messages while they are ahead of the stored conversation. */
  messages: Msg[] | null;
}

export type ChatThreadPatch = Partial<Pick<ChatThread, "title" | "titleSource" | "pinned" | "archived" | "unread" | "systemPrompt" | "useDefaultSystemPrompt" | "mediaBeforeText" | "autoSkills" | "sessionId">>;

interface UseChatThreadsOptions {
  defaultThreadTitle?: string;
  /** Fall back to naming an untitled conversation after its first user message. */
  titleFromFirstMessage?: boolean;
  /** Read when needed: the conversations open in the panel, by thread id. */
  liveThreads?: () => ReadonlyMap<string, ChatThreadLive>;
  /**
   * True when `threadId` may be deleted or moved now; otherwise its own
   * conversation explains why and the action is not taken.
   */
  requireIdle?: (threadId: string) => boolean;
}

/** Document paths these threads used that no remaining thread still needs. */
function orphanedDocumentPaths(removed: readonly ChatThread[], remaining: readonly ChatThread[]): string[] {
  const pathsOf = (threads: readonly ChatThread[]) => new Set(
    threads.flatMap((item) => item.messages.flatMap((message) => (message.documents ?? []).map((document) => document.path))),
  );
  const kept = pathsOf(remaining);
  return [...pathsOf(removed)].filter((path) => !kept.has(path));
}

/** A finished turn's messages, optionally named from its first user message. */
function withMessages(thread: ChatThread, messages: Msg[], titleFromFirstMessage: boolean): ChatThread {
  const firstUser = titleFromFirstMessage ? messages.find((message) => message.role === "user") : undefined;
  const isGenerated = isGeneratedChatTitle(thread.title);
  const title = isGenerated && firstUser ? titleFromMessage(firstUser.content) : thread.title;
  const titleSource = isGenerated && firstUser && title !== "New conversation" ? "fallback" : thread.titleSource;
  return {
    ...thread,
    messages,
    title,
    ...(titleSource ? { titleSource } : {}),
    updatedAt: thread.messages === messages ? thread.updatedAt : Date.now(),
  };
}

const noLiveThreads = () => new Map<string, ChatThreadLive>();

/**
 * The conversations and which one is being read. Each conversation open in
 * the panel takes its own turns and keeps its uncommitted messages itself;
 * they reach the workspace through `commitMessages` once a turn settles.
 */
export function useChatThreads({ liveThreads = noLiveThreads, requireIdle = () => true, defaultThreadTitle = 'New conversation', titleFromFirstMessage = true }: UseChatThreadsOptions = {}) {
  const [workspace, setWorkspace] = useState<ChatWorkspace>(() => loadChatWorkspace());
  const activeThread = workspace.threads.find((thread) => thread.id === workspace.activeThreadId) ?? workspace.threads[0];
  const [threadQuery, setThreadQuery] = useState("");
  const [threadPanelOpen, setThreadPanelOpen] = useState(false);
  const [pendingDelete, setPendingDelete] = useState<ChatThread | null>(null);
  const [clearingWorkspace, setClearingWorkspace] = useState(isChatWorkspaceClearing);
  const [saveFailed, setSaveFailed] = useState(false);
  const [saveAttempt, setSaveAttempt] = useState(0);
  // Counts the reader's own moves to another conversation. Hydration can
  // replace the conversation on screen without the reader moving, and that
  // must not discard what they started typing.
  const [switchRevision, setSwitchRevision] = useState(0);
  const switched = () => setSwitchRevision((revision) => revision + 1);
  const hydratedRef = useRef(false);
  const [hydrated, setHydrated] = useState(false);
  const initialWorkspaceRef = useRef(workspace);
  const branchingRef = useRef(false);
  const clearEpochRef = useRef(0);
  const navEpochRef = useRef(0);
  const currentRef = useRef({ workspace, liveThreads, titleFromFirstMessage });
  currentRef.current = { workspace, liveThreads, titleFromFirstMessage };
  const isLive = (id: string) => liveThreads().get(id)?.keepAlive === true;

  useEffect(() => {
    let cancelled = false;
    let hydrationRevision = 0;
    const hydrate = () => {
      const revision = ++hydrationRevision;
      void trackInitialRead(loadChatWorkspaceAsync).then((persisted) => {
        if (cancelled || revision !== hydrationRevision || isChatWorkspaceClearing()) return;
        const snapshot = currentRef.current;
        const current = snapshot.workspace;
        let merged = mergeHydratedWorkspace(persisted, current, initialWorkspaceRef.current);
        // Disk hydration must not move a reply into another conversation, or
        // discard a conversation still preparing its first request.
        for (const [id, live] of snapshot.liveThreads()) {
          const owner = live.keepAlive ? current.threads.find((thread) => thread.id === id) : undefined;
          if (!owner) continue;
          const buffered = withMessages(owner, live.messages ?? owner.messages, snapshot.titleFromFirstMessage);
          merged = {
            activeThreadId: current.activeThreadId === owner.id ? owner.id : merged.activeThreadId,
            threads: merged.threads.some((thread) => thread.id === owner.id)
              ? merged.threads.map((thread) => thread.id === owner.id ? buffered : thread)
              : [...merged.threads, buffered],
          };
        }
        hydratedRef.current = true;
        setHydrated(true);
        setWorkspace(merged);
      });
    };
    const onClear = (event: Event) => {
      const detail = (event as CustomEvent<ChatWorkspaceClearDetail>).detail;
      if (detail.state === "clearing") {
        hydrationRevision += 1;
        clearEpochRef.current += 1;
        navEpochRef.current += 1;
        hydratedRef.current = false;
        setHydrated(false);
        setClearingWorkspace(true);
      } else if (detail.state === "cleared") {
        const fresh = detail.workspace;
        clearEpochRef.current += 1;
        navEpochRef.current += 1;
        initialWorkspaceRef.current = fresh;
        currentRef.current = { ...currentRef.current, workspace: fresh };
        hydratedRef.current = true;
        setHydrated(true);
        setWorkspace(fresh);
        switched();
        setPendingDelete(null);
        setClearingWorkspace(false);
        setSaveFailed(false);
      } else {
        setClearingWorkspace(false);
        // A failed erase keeps any recoverable data visible and resumes reads.
        hydrate();
      }
    };
    window.addEventListener(CHAT_WORKSPACE_CLEAR_EVENT, onClear);
    if (!isChatWorkspaceClearing()) hydrate();
    return () => { cancelled = true; window.removeEventListener(CHAT_WORKSPACE_CLEAR_EVENT, onClear); };
  }, []);

  useEffect(() => {
    let cancelled = false;
    if (hydratedRef.current && !isChatWorkspaceClearing()) {
      void saveChatWorkspaceAsync(workspace).then(
        result => { if (!cancelled && !isChatWorkspaceClearing()) setSaveFailed(result === "unavailable"); },
        () => { if (!cancelled && !isChatWorkspaceClearing()) setSaveFailed(true); },
      );
    }
    return () => { cancelled = true; };
  }, [workspace, saveAttempt]);

  /**
   * Writes a settled turn back into its own conversation, wherever the reader
   * is. A reply that settles while another conversation is on screen marks
   * its own unread.
   */
  const commitMessages = useCallback((threadId: string, messages: Msg[]) => {
    if (isChatWorkspaceClearing()) return;
    setWorkspace((current) => {
      const thread = current.threads.find((item) => item.id === threadId);
      if (!thread || thread.messages === messages) return current;
      const last = messages.at(-1);
      const unseen = threadId !== current.activeThreadId && last?.role === "assistant" && last !== thread.messages.at(-1);
      const next = withMessages(thread, messages, currentRef.current.titleFromFirstMessage);
      return { ...current, threads: current.threads.map((item) => item.id === threadId ? (unseen ? { ...next, unread: true } : next) : item) };
    });
  }, []);

  // Unread is cleared when switching into a conversation (selectThread / delete
  // replacement), not on mount or hydration, so marking the open conversation
  // unread survives app restarts until the reader leaves and returns.

  // A search scans every message and attached document, so it must not rerun on
  // each composer keystroke or streaming tick, which leave the threads unchanged.
  const visibleThreads = useMemo(() => workspace.threads
    .filter((thread) => threadMatchesQuery(thread, threadQuery)
      || displayChatTitle(thread.title, defaultThreadTitle).toLowerCase().includes(threadQuery.trim().toLowerCase()))
    .sort((left, right) => right.updatedAt - left.updatedAt), [workspace.threads, threadQuery, defaultThreadTitle]);

  // Untouched conversations the reader leaves are dropped, but never one that
  // is taking a turn or still holds one.
  const keeping = (keepId: string) => (item: ChatThread) => item.id === keepId || isLive(item.id) || !isPristineThread(item);

  // Forget native links for dropped untouched project threads outside React's
  // setState updater so StrictMode never invokes the IPC twice.
  const forgetDropped = (keep: (item: ChatThread) => boolean) => {
    if (!isNativeRuntimeAvailable()) return;
    for (const item of workspace.threads) {
      if (!keep(item) && item.projectId) void chatWorkspaceForget(item.id).catch(() => undefined);
    }
  };

  // Reading another conversation is always allowed: each one keeps its own
  // turn, so a reply still arriving stays with the conversation that asked.
  // Clear unread on explicit open rather than on mount/hydration so a thread
  // marked unread while open stays unread across restarts until revisited.
  const selectThread = (thread: ChatThread) => {
    setThreadPanelOpen(false);
    if (thread.id === workspace.activeThreadId) return;
    navEpochRef.current += 1;
    const keep = keeping(thread.id);
    forgetDropped(keep);
    setWorkspace((current) => ({
      activeThreadId: thread.id,
      threads: current.threads.filter(keep).map((item) => {
        if (item.id !== thread.id || !item.unread) return item;
        const { unread: _read, ...rest } = item;
        return rest;
      }),
    }));
    switched();
  };

  /** An untouched conversation in the same project, opened again instead of a copy. */
  const reusableThread = (projectId?: string) => workspace.threads.find((item) => isPristineThread(item)
    && item.projectId === projectId && !isLive(item.id));

  /** An id no conversation uses yet, for linking a new one natively first. */
  const nextThreadId = () => {
    const now = Date.now();
    let id = `thread-${now}`;
    let suffix = 1;
    while (workspace.threads.some((thread) => thread.id === id)) id = `thread-${now}-${suffix++}`;
    return id;
  };

  /** Branch without dropping or forgetting any existing conversation. */
  const branchThread = async (source: ChatThread, through?: number): Promise<string | null> => {
    if (branchingRef.current || isChatWorkspaceClearing() || !requireIdle(source.id)) return null;
    const clearEpoch = clearEpochRef.current;
    const navEpoch = navEpochRef.current;
    const id = nextThreadId();
    const projectId = isNativeRuntimeAvailable() ? source.projectId : undefined;
    let linked = false;
    branchingRef.current = true;
    try {
      if (projectId) {
        await chatWorkspaceUse(id, projectId);
        linked = true;
      }
      if (isChatWorkspaceClearing() || clearEpoch !== clearEpochRef.current || navEpoch !== navEpochRef.current) {
        if (linked) void chatWorkspaceForget(id).catch(() => undefined);
        return null;
      }
      const branch = branchChatThread(source, id, Date.now(), through);
      setWorkspace((current) => ({
        activeThreadId: id,
        threads: [branch, ...current.threads.filter((item) => item.id !== id)],
      }));
      switched();
      setThreadPanelOpen(false);
      return id;
    } catch (caught) {
      // Only the new id may be cleaned up; the source's links and undo records stay intact.
      if (linked) void chatWorkspaceForget(id).catch(() => undefined);
      throw caught;
    } finally {
      branchingRef.current = false;
    }
  };

  const newThread = ({ projectId, id }: { projectId?: string; id?: string } = {}) => {
    navEpochRef.current += 1;
    // An untouched conversation already is a new one; opening it again beats
    // creating a second copy that is indistinguishable from it.
    const reusable = id ? undefined : reusableThread(projectId);
    const now = Date.now();
    const created = createChatThread(now, id ?? nextThreadId());
    const thread = reusable ?? (projectId ? { ...created, projectId } : created);
    const keep = keeping(thread.id);
    forgetDropped(keep);
    setWorkspace((current) => {
      const kept = current.threads.filter(keep);
      return { activeThreadId: thread.id, threads: reusable ? kept : [thread, ...kept] };
    });
    switched();
    setThreadPanelOpen(false);
  };

  const deleteThread = (thread: ChatThread) => {
    if (!requireIdle(thread.id)) return;
    setPendingDelete(thread);
  };

  const removeThreadBatch = (targets: readonly ChatThread[]): string[] | null => {
    if (isChatWorkspaceClearing() || targets.length === 0) return null;
    if (!targets.every((thread) => requireIdle(thread.id))) return null;
    navEpochRef.current += 1;
    const removedIds = new Set(targets.map((thread) => thread.id));
    const remaining = workspace.threads.filter((item) => !removedIds.has(item.id));
    // The embedding cache is shared between conversations, so only drop vectors
    // for documents nothing else references any more.
    const orphaned = orphanedDocumentPaths(targets, remaining);
    if (orphaned.length > 0) void removeDocumentVectorsForPaths(orphaned).catch(() => undefined);
    // Their project links and modes go with them; folders themselves are never touched.
    if (isNativeRuntimeAvailable()) {
      for (const thread of targets) void chatWorkspaceForget(thread.id).catch(() => undefined);
    }
    setPendingDelete((current) => current && removedIds.has(current.id) ? null : current);
    if (!removedIds.has(workspace.activeThreadId)) {
      setWorkspace((current) => ({ ...current, threads: current.threads.filter((item) => !removedIds.has(item.id)) }));
      return [...removedIds];
    }
    const replacement = remaining.find((item) => !item.archived) ?? remaining[0] ?? createChatThread(Date.now(), nextThreadId());
    const nextThreads = (remaining.length ? remaining : [replacement]).map((item) => {
      if (item.id !== replacement.id || !item.unread) return item;
      const { unread: _read, ...rest } = item;
      return rest;
    });
    setWorkspace({ activeThreadId: replacement.id, threads: nextThreads });
    switched();
    return [...removedIds];
  };

  const performDeleteThread = (thread: ChatThread) => {
    setPendingDelete(null);
    removeThreadBatch([thread]);
  };

  /** True when every conversation matching `predicate` is idle and may be deleted. */
  const canDeleteThreads = (predicate: (thread: ChatThread) => boolean) =>
    workspace.threads.filter(predicate).every((thread) => requireIdle(thread.id));

  /** Deletes every matching conversation when deletable and idle; returns removed ids or null. */
  const deleteThreads = (predicate: (thread: ChatThread) => boolean): string[] | null => {
    const targets = workspace.threads.filter(predicate);
    if (!hasDeletableThreads(workspace.threads, targets, isLive)) return null;
    return removeThreadBatch(targets);
  };

  /** Changes any conversation's own fields, the ones taking turns included. */
  const updateThread = useCallback((id: string, patch: ChatThreadPatch, touch = false) => {
    setWorkspace((current) => {
      const target = current.threads.find((thread) => thread.id === id);
      if (!target) return current;
      const next = { ...target, ...patch, ...(touch ? { updatedAt: Date.now() } : {}) };
      if (patch.pinned === false) delete next.pinned;
      if (patch.archived === false) delete next.archived;
      if (patch.unread === false) delete next.unread;
      if ("autoSkills" in patch && patch.autoSkills === undefined) delete next.autoSkills;
      if ("titleSource" in patch && patch.titleSource === undefined) delete next.titleSource;
      return { ...current, threads: current.threads.map((thread) => thread.id === id ? next : thread) };
    });
  }, []);

  /** True when none of `projectId`'s conversations hold active or queued work. */
  const canReleaseProject = (projectId: string) =>
    workspace.threads
      .filter((thread) => thread.projectId === projectId)
      .every((thread) => requireIdle(thread.id));

  /**
   * A removed project's conversations become plain chats, or are deleted with
   * it. Returns false, changing nothing, while one of them is taking a turn.
   */
  const releaseProject = (projectId: string, removeThreads: boolean) => {
    const affected = workspace.threads.filter((thread) => thread.projectId === projectId);
    if (!removeThreads) {
      if (!affected.every((thread) => requireIdle(thread.id))) return false;
      navEpochRef.current += 1;
      setWorkspace((current) => ({
        ...current,
        threads: current.threads.map((thread) => {
          if (thread.projectId !== projectId) return thread;
          const { projectId: _removed, ...rest } = thread;
          return rest;
        }),
      }));
      return true;
    }
    if (affected.length === 0) return true;
    return removeThreadBatch(affected) !== null;
  };

  return {
    workspace, setWorkspace, hydrated, activeThread, clearingWorkspace, commitMessages, switchRevision,
    saveFailed, retrySave: () => setSaveAttempt(attempt => attempt + 1),
    threadQuery, setThreadQuery, threadPanelOpen, setThreadPanelOpen,
    pendingDelete, setPendingDelete, visibleThreads,
    selectThread, newThread, branchThread, reusableThread, nextThreadId, deleteThread, performDeleteThread,
    canDeleteThreads, deleteThreads,
    updateThread, canReleaseProject, releaseProject,
  };
}
