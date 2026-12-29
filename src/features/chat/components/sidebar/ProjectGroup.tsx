import { useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import type { ChatProject, ChatToolAccessMode } from "@/shared/api/chatTools";
import type { ChatThread } from "@/shared/api/types/conversations";
import type { Locale } from "@/shared/i18n/i18nCatalog";
import { normalizeDisplayPath } from "@/shared/lib/displayPaths";
import { chatSidebarCopy, fillSidebarCopy } from "../../copy/chatSidebarCopy";
import { chatToolCopy } from "../../copy/chatToolCopy";
import { chatProjectCopy } from "../../copy/chatProjectCopy";
import RowMenu, { type RowMenuHandle } from "./RowMenu";
import ThreadRow, { InlineRename, type ThreadRowActions, type ThreadRowLive } from "./ThreadRow";

/** Conversations a group shows before "Show N more". */
export const GROUP_PREVIEW = 5;

export interface ProjectActions {
  onNewChat: (project: ChatProject) => void;
  onOpenFolder: (project: ChatProject) => void;
  onCopyPath: (project: ChatProject) => void;
  onRename: (project: ChatProject, name: string) => void;
  onSetDefaultMode: (project: ChatProject, mode: ChatToolAccessMode) => void;
  /** Follow the folder's AGENTS.md (or CLAUDE.md) and `.agents/skills`, or stop. */
  onSetInstructions: (project: ChatProject, enabled: boolean) => void;
  onDeleteAllChats: (project: ChatProject) => void;
  onRemove: (project: ChatProject) => void;
}

export const PlusIcon = () => (
  <svg width="14" height="14" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true"><path d="M10 4.5v11M4.5 10h11" /></svg>
);

export const FolderIcon = ({ open = false }: { open?: boolean }) => (
  <svg width="15" height="15" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" aria-hidden="true">
    {open
      ? <path d="M2.8 6.2c0-.9.7-1.7 1.6-1.7h3.3l1.6 1.8h5.6c.9 0 1.6.7 1.6 1.6v.6H6.4L4 14.8H4.4c-.9 0-1.6-.7-1.6-1.6V6.2ZM4 14.8l2.4-6.3h11.1L15 14.8H4Z" />
      : <path d="M2.8 6.2c0-.9.7-1.7 1.6-1.7h3.3l1.6 1.8h6.3c.9 0 1.6.7 1.6 1.6v5.3c0 .9-.7 1.6-1.6 1.6H4.4c-.9 0-1.6-.7-1.6-1.6V6.2Z" />}
  </svg>
);

export function GroupList({ threads, expanded, onToggleExpanded, locale, render }: {
  threads: ChatThread[];
  expanded: boolean;
  onToggleExpanded: () => void;
  locale: Locale;
  render: (thread: ChatThread) => React.ReactNode;
}) {
  const copy = chatSidebarCopy[locale];
  const shown = expanded ? threads : threads.slice(0, GROUP_PREVIEW);
  return <>
    <ul className="chat-side-list">{shown.map(render)}</ul>
    {threads.length > GROUP_PREVIEW && (
      <button type="button" className="chat-side-more" onClick={onToggleExpanded} aria-expanded={expanded}>
        {expanded ? copy.showLess : fillSidebarCopy(copy.showMore, { count: threads.length - GROUP_PREVIEW })}
      </button>
    )}
  </>;
}

/** How a project row takes part in reordering; absent while searching. */
export interface ProjectOrder {
  index: number;
  count: number;
  dragging: boolean;
  /** A drop would land just above this row, or below it for the last one. */
  dropBefore: boolean;
  dropAfter: boolean;
  onPointerDown: (event: ReactPointerEvent<HTMLElement>) => void;
  onMove: (delta: -1 | 1) => void;
}

export default function ProjectGroup({ project, threads, totalThreadCount, locale, open, expanded, selectedId, onToggleOpen, onToggleExpanded,
  actions, threadActions, live, fallbackTitle, order }: {
  project: ChatProject;
  threads: ChatThread[];
  totalThreadCount?: number;
  locale: Locale;
  open: boolean;
  expanded: boolean;
  selectedId: string;
  onToggleOpen: () => void;
  onToggleExpanded: () => void;
  actions: ProjectActions;
  threadActions: ThreadRowActions;
  live: ThreadRowLive;
  fallbackTitle: string;
  order?: ProjectOrder;
}) {
  const copy = chatSidebarCopy[locale];
  const { modes, modeHints } = chatToolCopy[locale];
  const projectCopy = chatProjectCopy[locale];
  const [renaming, setRenaming] = useState(false);
  const menuRef = useRef<RowMenuHandle>(null);
  const listId = `chat-project-${project.id}`;
  const path = normalizeDisplayPath(project.path);

  return (
    <li className={`chat-side-project-group${order?.dragging ? " is-dragging" : ""}${order?.dropBefore ? " is-drop-before" : ""}${order?.dropAfter ? " is-drop-after" : ""}`}
      data-project-id={project.id}>
      <div className={`chat-side-row chat-side-project-row${project.exists ? "" : " is-missing"}`}
        onPointerDown={renaming ? undefined : order?.onPointerDown}
        onContextMenu={(event) => {
          if (renaming) return;
          event.preventDefault();
          const keyboard = event.clientX === 0 && event.clientY === 0;
          menuRef.current?.openAt(keyboard ? undefined : { x: event.clientX, y: event.clientY });
        }}>
        {renaming ? (
          <InlineRename value={project.name} label={copy.renameLabel} onDone={(next) => {
            setRenaming(false);
            if (next) actions.onRename(project, next);
          }} />
        ) : (
          <button type="button" className="chat-side-main" aria-expanded={open} aria-controls={listId}
            title={order && order.count > 1 ? `${path}\n${copy.reorderHint}` : path}
            aria-keyshortcuts={order && order.count > 1 ? "Alt+ArrowUp Alt+ArrowDown" : undefined}
            onClick={onToggleOpen}
            onKeyDown={(event) => {
              if (!order || !event.altKey || (event.key !== "ArrowUp" && event.key !== "ArrowDown")) return;
              event.preventDefault();
              const delta = event.key === "ArrowUp" ? -1 : 1;
              const target = order.index + delta;
              if (target < 0 || target >= order.count) return;
              order.onMove(delta);
              // The row is drawn again in its new place; keep the focus on it.
              const id = project.id;
              requestAnimationFrame(() => document.querySelector<HTMLElement>(`[data-project-id="${CSS.escape(id)}"] .chat-side-project-row .chat-side-main`)?.focus());
            }}>
            <span className="chat-side-main-top">
              <svg className={`chat-side-caret${open ? " is-open" : ""}`} width="10" height="10" viewBox="0 0 10 10" fill="currentColor" aria-hidden="true"><path d="M3 1.5 7 5 3 8.5z" /></svg>
              <FolderIcon open={open} />
              <span className="chat-side-title">{project.name}</span>
              {!project.exists && <span className="chat-side-warning" title={copy.folderMissing}>
                <svg width="12" height="12" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true"><path d="M10 2.5 18.5 17h-17L10 2.5Zm-.9 5v4.8h1.8V7.5H9.1Zm0 6.3v1.8h1.8v-1.8H9.1Z" /></svg>
                <span className="sr-only">{copy.folderMissing}</span>
              </span>}
            </span>
          </button>
        )}
        {!renaming && <div className="chat-side-actions">
          <button type="button" className="chat-row-action app-icon-button app-icon-button--sm" disabled={!project.exists}
            aria-label={fillSidebarCopy(copy.newChatIn, { name: project.name })} title={fillSidebarCopy(copy.newChatIn, { name: project.name })}
            onClick={() => actions.onNewChat(project)}>
            <PlusIcon />
          </button>
          <RowMenu ref={menuRef} label={fillSidebarCopy(copy.projectMenu, { name: project.name })} items={[
            { id: "new", label: copy.newChat, disabled: !project.exists, onSelect: () => actions.onNewChat(project) },
            { id: "open", label: copy.openFolder, disabled: !project.exists, onSelect: () => actions.onOpenFolder(project) },
            { id: "path", label: copy.copyPath, onSelect: () => actions.onCopyPath(project) },
            { id: "rename", label: copy.rename, onSelect: () => setRenaming(true) },
            ...(order && order.count > 1 ? [
              { id: "up", label: copy.moveUp, disabled: order.index === 0, onSelect: () => order.onMove(-1) },
              { id: "down", label: copy.moveDown, disabled: order.index === order.count - 1, onSelect: () => order.onMove(1) },
            ] : []),
            { kind: "separator", id: "s1" },
            { kind: "label", id: "mode-label", label: copy.defaultMode, hint: copy.defaultModeHint },
            ...(["ask", "workspace"] as const).map((mode) => ({
              kind: "radio" as const, id: `mode-${mode}`, label: modes[mode], hint: modeHints[mode], checked: project.defaultMode === mode,
              onSelect: () => { if (project.defaultMode !== mode) actions.onSetDefaultMode(project, mode); },
            })),
            { kind: "separator", id: "s2" },
            {
              kind: "check", id: "instructions", label: projectCopy.useInstructions, hint: projectCopy.useInstructionsMenuHint,
              checked: project.instructions, disabled: !project.exists && !project.instructions,
              onSelect: () => actions.onSetInstructions(project, !project.instructions),
            },
            { kind: "separator", id: "s3" },
            { id: "delete-chats", label: copy.deleteAllChats, danger: true, disabled: (totalThreadCount ?? threads.length) === 0, hint: (totalThreadCount ?? threads.length) === 0 ? copy.noDeletableChats : undefined, onSelect: () => actions.onDeleteAllChats(project) },
            { id: "remove", label: copy.removeProject, danger: true, onSelect: () => actions.onRemove(project) },
          ]} />
        </div>}
      </div>
      {open && <div id={listId} className="chat-side-group-body">
        {threads.length === 0
          ? <p className="chat-side-empty">{copy.noProjectChats}</p>
          : <GroupList threads={threads} expanded={expanded} onToggleExpanded={onToggleExpanded} locale={locale}
              render={(thread) => <ThreadRow key={thread.id} thread={thread} locale={locale} fallbackTitle={fallbackTitle}
                selected={thread.id === selectedId} actions={threadActions} live={live} />} />}
      </div>}
    </li>
  );
}
