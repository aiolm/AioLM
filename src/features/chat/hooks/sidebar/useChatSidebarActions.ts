import { useState } from "react";
import { chatExportJson, chatExportMarkdown, type ChatProject } from "@/shared/api/chatTools";
import type { ChatHistoryMessage, ChatThread } from "@/shared/api/types/conversations";
import { isIpcErrorKind } from "@/shared/api/ipcError";
import { errorMessage } from "@/shared/api/errors";
import { openPath } from "@/shared/api/openTargets";
import { isNativeRuntimeAvailable } from "@/shared/api/transport";
import type { Locale } from "@/shared/i18n/i18nCatalog";
import { normalizeDisplayPath } from "@/shared/lib/displayPaths";
import { chatInteractionCopy } from "../../copy/chatInteractionCopy";
import { chatSidebarCopy } from "../../copy/chatSidebarCopy";
import { formatConversationMarkdown } from "../../lib/history/chatMarkdownExport";
import { formatConversationJson } from "../../lib/history/chatJsonExport";
import { displayChatTitle } from "../../lib/history/chatThreadTitle";
import { hasDeletableThreads, isPlainChatThread, isProjectChatThread, summarizeBulkDeleteTargets } from "../../lib/sidebar/groupThreads";
import type { ProjectActions } from "../../components/sidebar/ProjectGroup";
import type { ThreadRowActions } from "../../components/sidebar/ThreadRow";
import type { ChatProjectsState } from "./useChatProjects";

export interface ProjectRemoval {
  project: ChatProject;
  count: number;
  deleteThreads: boolean;
}

export type BulkDeleteRequest =
  | { kind: "plain"; count: number; pinned: number; archived: number }
  | { kind: "project"; project: ChatProject; count: number; pinned: number; archived: number };

/**
 * What the sidebar's rows do. Kept out of the panel so the panel only lays
 * the chat out; every action here goes through the thread and project hooks.
 */
export function useChatSidebarActions({ locale, fallbackTitle, threads, liveMessages, projects, onSelect, onDelete,
  onUpdateThread, onCancelAutoTitle, onRegenerateTitle, canReleaseProject = () => true, onReleaseProject,
  knownProjectIds, isLiveThread = () => false, canDeleteThreads = () => true, onDeleteThreads,
  onNewChat, notify, fail }: {
  locale: Locale;
  fallbackTitle: string;
  threads: ChatThread[];
  /** A conversation's messages while a turn keeps them ahead of its saved copy. */
  liveMessages: (threadId: string) => readonly ChatHistoryMessage[] | null;
  projects: ChatProjectsState;
  onSelect: (thread: ChatThread) => void;
  onDelete: (thread: ChatThread) => void;
  onUpdateThread: (id: string, patch: Partial<Pick<ChatThread, "title" | "titleSource" | "pinned" | "archived" | "unread">>) => void;
  onCancelAutoTitle?: (threadId: string) => void;
  onRegenerateTitle?: (thread: ChatThread) => void;
  canReleaseProject?: (projectId: string) => boolean;
  onReleaseProject: (projectId: string, deleteThreads: boolean) => boolean;
  knownProjectIds?: ReadonlySet<string> | null;
  isLiveThread?: (threadId: string) => boolean;
  canDeleteThreads?: (predicate: (thread: ChatThread) => boolean) => boolean;
  onDeleteThreads?: (predicate: (thread: ChatThread) => boolean) => boolean;
  onNewChat: (projectId?: string) => void;
  notify: (message: string) => void;
  fail: (message: string) => void;
}) {
  const copy = chatSidebarCopy[locale];
  const [removal, setRemoval] = useState<ProjectRemoval | null>(null);
  const [bulkDelete, setBulkDelete] = useState<BulkDeleteRequest | null>(null);
  const resolvedKnownProjectIds = knownProjectIds !== undefined
    ? knownProjectIds
    : (projects.projects ? new Set(projects.projects.map((project) => project.id)) : null);
  const plainPredicate = (thread: ChatThread) => isPlainChatThread(thread, resolvedKnownProjectIds);
  const canDeletePlainChats = hasDeletableThreads(threads, threads.filter(plainPredicate), isLiveThread);

  const markdownOf = (thread: ChatThread) => formatConversationMarkdown(
    displayChatTitle(thread.title, fallbackTitle),
    liveMessages(thread.id) ?? thread.messages,
    locale,
  );

  const jsonOf = (thread: ChatThread) => formatConversationJson(
    thread,
    liveMessages(thread.id) ?? thread.messages,
  );

  const threadActions: ThreadRowActions = {
    onSelect,
    onDelete,
    onRename: (thread, title) => {
      onCancelAutoTitle?.(thread.id);
      onUpdateThread(thread.id, { title, titleSource: "user" });
    },
    ...(onRegenerateTitle ? { onRegenerateTitle } : {}),
    onTogglePin: (thread) => onUpdateThread(thread.id, { pinned: !thread.pinned }),
    onToggleArchive: (thread) => onUpdateThread(thread.id, { archived: !thread.archived }),
    onToggleUnread: (thread) => onUpdateThread(thread.id, { unread: !thread.unread }),
    onCopyMarkdown: (thread) => {
      void navigator.clipboard.writeText(markdownOf(thread)).then(() => notify(copy.copied), () => fail(copy.copyFailed));
    },
    ...(isNativeRuntimeAvailable() ? {
      onExportMarkdown: (thread: ChatThread) => {
        void chatExportMarkdown(markdownOf(thread), displayChatTitle(thread.title, fallbackTitle))
          .then((saved) => { if (saved) notify(copy.exported); }, (caught: unknown) => fail(caught instanceof Error ? caught.message : String(caught)));
      },
      onExportJson: (thread: ChatThread) => {
        let contents: string;
        try {
          contents = jsonOf(thread);
        } catch (caught) {
          fail(errorMessage(caught));
          return;
        }
        void chatExportJson(contents, displayChatTitle(thread.title, fallbackTitle))
          .then((saved) => { if (saved) notify(copy.exported); }, (caught: unknown) => fail(errorMessage(caught)));
      },
    } : {}),
  };

  const projectActions: ProjectActions = {
    onNewChat: (project) => onNewChat(project.id),
    onOpenFolder: (project) => {
      void openPath(project.path).catch((caught: unknown) => {
        if (isIpcErrorKind(caught, "denied")) return;
        fail(isIpcErrorKind(caught, "not_found") ? chatInteractionCopy[locale].fileNotFound : chatInteractionCopy[locale].fileOpenFailed);
      });
    },
    onCopyPath: (project) => {
      void navigator.clipboard.writeText(normalizeDisplayPath(project.path)).then(() => notify(copy.pathCopied), () => fail(copy.copyFailed));
    },
    onRename: (project, name) => { void projects.rename(project.id, name); },
    onSetDefaultMode: (project, mode) => { void projects.setDefaultMode(project.id, mode); },
    onSetInstructions: (project, enabled) => { void projects.setInstructions(project.id, enabled); },
    onDeleteAllChats: (project) => {
      const predicate = (thread: ChatThread) => isProjectChatThread(thread, project.id);
      const targets = threads.filter(predicate);
      if (!hasDeletableThreads(threads, targets, isLiveThread) || !canDeleteThreads(predicate)) return;
      setBulkDelete({ kind: "project", project, ...summarizeBulkDeleteTargets(targets) });
    },
    onRemove: (project) => {
      if (!canReleaseProject(project.id)) return;
      setRemoval({ project, count: threads.filter((thread) => thread.projectId === project.id).length, deleteThreads: false });
    },
  };

  const onDeleteAllPlainChats = () => {
    const targets = threads.filter(plainPredicate);
    if (!hasDeletableThreads(threads, targets, isLiveThread) || !canDeleteThreads(plainPredicate)) return;
    setBulkDelete({ kind: "plain", ...summarizeBulkDeleteTargets(targets) });
  };

  // Native first: a project that could not be removed keeps its conversations.
  const confirmRemoval = async () => {
    if (!removal) return;
    const { project, deleteThreads } = removal;
    if (!canReleaseProject(project.id)) {
      setRemoval(null);
      return;
    }
    setRemoval(null);
    if (await projects.remove(project.id)) onReleaseProject(project.id, deleteThreads);
  };

  const confirmBulkDelete = () => {
    if (!bulkDelete) return;
    const pending = bulkDelete;
    setBulkDelete(null);
    const predicate = pending.kind === "plain"
      ? (thread: ChatThread) => isPlainChatThread(thread, resolvedKnownProjectIds)
      : (thread: ChatThread) => isProjectChatThread(thread, pending.project.id);
    onDeleteThreads?.(predicate);
  };

  return {
    threadActions, projectActions, removal, setRemoval, confirmRemoval,
    bulkDelete, setBulkDelete, confirmBulkDelete, onDeleteAllPlainChats, canDeletePlainChats,
  };
}
