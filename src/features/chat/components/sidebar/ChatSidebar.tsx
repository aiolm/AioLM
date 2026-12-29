import "./chat-sidebar.css";
import { useCallback, useEffect, useMemo, useRef } from "react";
import type { ChatProject } from "@/shared/api/chatTools";
import type { ChatThread } from "@/shared/api/types/conversations";
import type { Locale } from "@/shared/i18n/i18nCatalog";
import { chatSidebarCopy, fillSidebarCopy } from "../../copy/chatSidebarCopy";
import { groupThreads, hasDeletableThreads, isPlainChatThread } from "../../lib/sidebar/groupThreads";
import ProjectGroup, { FolderIcon, GroupList, PlusIcon, type ProjectActions } from "./ProjectGroup";
import RowMenu from "./RowMenu";
import type { useSidebarState } from "../../hooks/sidebar/useSidebarState";
import ThreadRow, { type ThreadRowActions, type ThreadRowLive } from "./ThreadRow";
import { moveId, useProjectDrag } from "../../hooks/sidebar/useProjectDrag";

const PLAIN_GROUP = "plain";
const PINNED_GROUP = "pinned";
/** The Archived section is closed until opened; its list then previews like the others. */
const ARCHIVED_SECTION = "archived";
const ARCHIVED_GROUP = "archived-list";

export interface ChatSidebarProps {
  locale: Locale;
  /** The landmark's name, "Conversations". */
  label: string;
  clearLabel: string;
  /** Open as an overlay on a narrow window; a wide window always shows the docked sidebar. */
  open: boolean;
  active?: boolean;
  onClose?: () => void;
  /** Conversations matching the search, newest first. */
  threads: ChatThread[];
  /** Every conversation in the workspace, used for bulk-delete counts while searching. */
  allThreads?: ChatThread[];
  projectsLoaded?: boolean;
  query: string;
  setQuery: (value: string) => void;
  /** `null` in the browser build, which has no projects. */
  projects: ChatProject[] | null;
  selectedId: string;
  fallbackTitle: string;
  live: ThreadRowLive;
  layout: ReturnType<typeof useSidebarState>;
  onNewPlainChat: () => void;
  onDeleteAllPlainChats?: () => void;
  canDeletePlainChats?: boolean;
  onAddProject?: () => void;
  /** Keep the projects in this order; reordering is off without it. */
  onReorderProjects?: (ids: string[]) => void;
  projectActions: ProjectActions;
  threadActions: ThreadRowActions;
  onCollapse?: () => void;
}

const SearchIcon = () => (
  <svg width="14" height="14" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden="true"><circle cx="9" cy="9" r="5.5" /><path d="m13.2 13.2 3.3 3.3" /></svg>
);

/**
 * The chat's navigation, grouped the way the work is: pinned conversations,
 * then each project folder with its conversations and its own `+` and `⋯`,
 * then chats without a folder.
 */
export default function ChatSidebar({
  locale, label, clearLabel, open, active = true, onClose, threads, allThreads, projectsLoaded, query, setQuery, projects, selectedId, fallbackTitle, live, layout,
  onNewPlainChat, onDeleteAllPlainChats, canDeletePlainChats, onAddProject, onReorderProjects, projectActions, threadActions, onCollapse,
}: ChatSidebarProps) {
  const copy = chatSidebarCopy[locale];
  const searchRef = useRef<HTMLInputElement>(null);
  const groups = useMemo(() => groupThreads(threads, projects ?? [], query), [threads, projects, query]);
  const projectName = useMemo(() => new Map((projects ?? []).map((project) => [project.id, project.name])), [projects]);
  const sourceThreads = allThreads ?? threads;
  const projectThreadCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const thread of sourceThreads) {
      if (!thread.projectId) continue;
      counts.set(thread.projectId, (counts.get(thread.projectId) ?? 0) + 1);
    }
    return counts;
  }, [sourceThreads]);
  const knownProjectIds = useMemo<ReadonlySet<string> | null>(() => (
    projects === null
      ? new Set<string>()
      : projectsLoaded === false
        ? null
        : new Set(projects.map((project) => project.id))
  ), [projects, projectsLoaded]);
  const canDeletePlain = canDeletePlainChats ?? hasDeletableThreads(
    sourceThreads,
    sourceThreads.filter((thread) => isPlainChatThread(thread, knownProjectIds)),
    (id) => live.states.has(id) || live.buffered.has(id),
  );
  const searching = query.trim().length > 0;
  const { state, toggleProject, toggleExpanded } = layout;
  const scrollRef = useRef<HTMLElement>(null);
  const projectIds = useMemo(() => (projects ?? []).map((project) => project.id), [projects]);
  const reorder = useCallback((ids: string[]) => onReorderProjects?.(ids), [onReorderProjects]);
  // A filtered list has gaps, so projects are arranged only when every one shows.
  const canReorder = !!onReorderProjects && !searching && projectIds.length > 1;
  const drag = useProjectDrag(projectIds, useCallback(() => scrollRef.current, []), reorder, canReorder);

  // The overlay closes on Escape and returns focus to the button that opened it.
  useEffect(() => {
    if (!open || !active) return;
    if (document.getElementById("chat-thread-toggle-button")?.getClientRects().length) searchRef.current?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || document.querySelector("dialog[open], [role='menu']")) return;
      event.stopPropagation();
      onClose?.();
      document.getElementById("chat-thread-toggle-button")?.focus();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, active, onClose]);

  const select: ThreadRowActions = useMemo(() => ({
    ...threadActions,
    onSelect: (thread) => { threadActions.onSelect(thread); onClose?.(); },
  }), [threadActions, onClose]);
  const row = (thread: ChatThread, withProject = false) => (
    <ThreadRow key={thread.id} thread={thread} locale={locale} fallbackTitle={fallbackTitle} selected={thread.id === selectedId}
      actions={select} live={live} projectName={withProject && thread.projectId ? projectName.get(thread.projectId) : undefined} />
  );
  const nothing = searching && groups.pinned.length === 0 && groups.plain.length === 0 && groups.projects.length === 0 && groups.archived.length === 0;
  const archivedOpen = searching || state.expandedGroups.includes(ARCHIVED_SECTION);
  const archivedUnread = !archivedOpen && groups.archived.some((thread) => thread.unread === true);
  const archivedLiveState = !archivedOpen
    ? groups.archived.map((thread) => live.states.get(thread.id) ?? null).find((item) => item === "approval" || item === "paused")
      ?? groups.archived.map((thread) => live.states.get(thread.id) ?? null).find((item) => item !== null)
      ?? null
    : null;

  return (
    <aside id="chat-thread-panel" aria-label={label} role={open ? "region" : undefined}
      className={`chat-thread-sidebar chat-side${open ? " is-open" : ""}`}>
      <div className="chat-side-top">
        <label className="chat-side-search">
          <SearchIcon />
          <span className="sr-only">{copy.search}</span>
          <input ref={searchRef} type="text" value={query} placeholder={copy.search} className="chat-side-search-input"
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape" && query) { event.preventDefault(); event.stopPropagation(); setQuery(""); }
            }} />
          {query && <button type="button" className="app-icon-button app-icon-button--sm chat-side-search-clear" aria-label={clearLabel} title={clearLabel}
            onClick={() => { setQuery(""); searchRef.current?.focus(); }}>
            <svg width="10" height="10" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true"><path d="M3 3 9 9M9 3 3 9" /></svg>
          </button>}
        </label>
        {onCollapse && <button type="button" className="chat-side-collapse app-icon-button app-icon-button--sm" onClick={onCollapse}
          aria-label={copy.collapse} title={copy.collapse}>
          <svg width="14" height="14" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true"><rect x="3" y="4" width="14" height="12" rx="2" /><path d="M8 4v12" /></svg>
        </button>}
        {onClose && <button type="button" className="app-icon-button app-icon-button--sm chat-thread-close" aria-label={copy.collapse} title={copy.collapse}
          onClick={() => { onClose(); document.getElementById("chat-thread-toggle-button")?.focus(); }}>
          <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true"><path d="M2 2l8 8M10 2l-8 8" /></svg>
        </button>}
      </div>

      <nav ref={scrollRef} className={`chat-side-scroll${drag.draggingId ? " is-reordering" : ""}`} aria-label={copy.projects}>
        {nothing && <p className="chat-side-empty">{copy.noMatches}</p>}

        {groups.pinned.length > 0 && <section className="chat-side-section" aria-labelledby="chat-side-pinned">
          <h2 id="chat-side-pinned" className="chat-side-heading">{copy.pinned}</h2>
          <GroupList threads={groups.pinned} expanded={searching || state.expandedGroups.includes(PINNED_GROUP)}
            onToggleExpanded={() => toggleExpanded(PINNED_GROUP)} locale={locale} render={(thread) => row(thread, true)} />
        </section>}

        {projects && <section className="chat-side-section" aria-labelledby="chat-side-projects">
          <div className="chat-side-heading-row">
            <h2 id="chat-side-projects" className="chat-side-heading">{copy.projects}</h2>
            {onAddProject && <button type="button" className="chat-row-action app-icon-button app-icon-button--sm is-visible"
              onClick={onAddProject} aria-label={copy.addProject} title={copy.addProject}>
              <span className="chat-side-add-folder"><FolderIcon /><PlusIcon /></span>
            </button>}
          </div>
          {projects.length === 0
            ? <button type="button" className="chat-side-empty chat-side-empty--action" onClick={onAddProject}>{copy.noProjects}</button>
            : <ul className="chat-side-list">
                {groups.projects.map(({ project, threads: list }, index) => (
                  <ProjectGroup key={project.id} project={project} threads={list} totalThreadCount={projectThreadCounts.get(project.id) ?? 0} locale={locale}
                    open={searching || !state.closedProjects.includes(project.id)}
                    expanded={searching || state.expandedGroups.includes(project.id)}
                    selectedId={selectedId} onToggleOpen={() => toggleProject(project.id)} onToggleExpanded={() => toggleExpanded(project.id)}
                    actions={{ ...projectActions, onNewChat: (item) => { projectActions.onNewChat(item); onClose?.(); } }}
                    threadActions={select} live={live} fallbackTitle={fallbackTitle}
                    order={canReorder ? {
                      index, count: projectIds.length,
                      dragging: drag.draggingId === project.id,
                      dropBefore: drag.draggingId !== null && drag.dropIndex === index,
                      dropAfter: drag.draggingId !== null && drag.dropIndex === projectIds.length && index === projectIds.length - 1,
                      onPointerDown: (event) => drag.onPointerDown(project.id, event),
                      onMove: (delta) => reorder(moveId(projectIds, project.id, index + (delta > 0 ? 2 : -1))),
                    } : undefined} />
                ))}
              </ul>}
        </section>}

        {(groups.plain.length > 0 || !searching) && <section className="chat-side-section" aria-labelledby="chat-side-chats">
          <div className="chat-side-heading-row">
            <h2 id="chat-side-chats" className="chat-side-heading">{copy.chats}</h2>
            <div className="chat-side-actions">
              <button type="button" className="chat-row-action app-icon-button app-icon-button--sm is-visible"
                onClick={() => { onNewPlainChat(); onClose?.(); }} aria-label={copy.newPlainChat} title={copy.newPlainChat}>
                <PlusIcon />
              </button>
              {onDeleteAllPlainChats && <RowMenu label={copy.chatsMenu} className="is-visible" items={[
                { id: "delete-all", label: copy.deleteAllChats, danger: true, disabled: !canDeletePlain, hint: !canDeletePlain ? copy.noDeletableChats : undefined, onSelect: onDeleteAllPlainChats },
              ]} />}
            </div>
          </div>
          {groups.plain.length === 0
            ? <p className="chat-side-empty">{copy.noChats}</p>
            : <GroupList threads={groups.plain} expanded={searching || state.expandedGroups.includes(PLAIN_GROUP)}
                onToggleExpanded={() => toggleExpanded(PLAIN_GROUP)} locale={locale} render={(thread) => row(thread)} />}
        </section>}

        {groups.archived.length > 0 && <section className="chat-side-section" aria-labelledby="chat-side-archived">
          <h2 className="chat-side-heading chat-side-heading--toggle">
            <button type="button" id="chat-side-archived" className="chat-side-heading-toggle" aria-expanded={archivedOpen}
              disabled={searching} onClick={() => toggleExpanded(ARCHIVED_SECTION)}>
              <svg className="chat-side-heading-caret" width="8" height="8" viewBox="0 0 10 10" fill="currentColor" aria-hidden="true"><path d="M3 1.5 7 5 3 8.5z" /></svg>
              <span>{fillSidebarCopy(copy.archivedCount, { count: groups.archived.length })}</span>
              {archivedLiveState && <span className={`chat-thread-live-dot${archivedLiveState === "approval" || archivedLiveState === "paused" ? " is-approval" : ""}`} aria-hidden="true" />}
              {!archivedLiveState && archivedUnread && <span className="chat-side-unread" aria-hidden="true" />}
            </button>
          </h2>
          {archivedOpen && <GroupList threads={groups.archived} expanded={searching || state.expandedGroups.includes(ARCHIVED_GROUP)}
            onToggleExpanded={() => toggleExpanded(ARCHIVED_GROUP)} locale={locale} render={(thread) => row(thread, true)} />}
        </section>}
      </nav>
    </aside>
  );
}
