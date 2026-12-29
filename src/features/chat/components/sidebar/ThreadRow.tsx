import { useEffect, useId, useRef, useState } from "react";
import type { ChatThread } from "@/shared/api/types/conversations";
import type { Locale } from "@/shared/i18n/i18nCatalog";
import { chatSidebarCopy, fillSidebarCopy } from "../../copy/chatSidebarCopy";
import { chatTitlePreview, displayChatTitle } from "../../lib/history/chatThreadTitle";
import { relativeTime } from "../../lib/sidebar/groupThreads";
import RowMenu, { type RowMenuHandle } from "./RowMenu";

export interface ThreadRowActions {
  onSelect: (thread: ChatThread) => void;
  onRename: (thread: ChatThread, title: string) => void;
  onRegenerateTitle?: (thread: ChatThread) => void;
  onTogglePin: (thread: ChatThread) => void;
  onToggleArchive: (thread: ChatThread) => void;
  onToggleUnread: (thread: ChatThread) => void;
  onCopyMarkdown: (thread: ChatThread) => void;
  onExportMarkdown?: (thread: ChatThread) => void;
  onExportJson?: (thread: ChatThread) => void;
  onDelete: (thread: ChatThread) => void;
}

export interface ThreadRowLive {
  /** "generating", "approval", or "paused" for each conversation taking a turn, by thread id. */
  states: ReadonlyMap<string, "generating" | "approval" | "paused">;
  /** Conversations whose messages are ahead of their saved copy while a turn runs. */
  buffered: ReadonlySet<string>;
  /** Conversations currently waiting for an automatic or manual title generation result. */
  naming?: ReadonlySet<string>;
  /** Whether a running chat-capable session can currently regenerate a title. */
  canRegenerateTitle?: boolean;
  liveLabels: { generating: string; approval: string; paused?: string; naming?: string };
}

/** Rename in place: Enter keeps the name, Escape or an empty name keeps the old one. */
export function InlineRename({ value, label, onDone }: { value: string; label: string; onDone: (next: string | null) => void }) {
  const [draft, setDraft] = useState(value);
  const inputRef = useRef<HTMLInputElement>(null);
  const finished = useRef(false);
  useEffect(() => { inputRef.current?.select(); }, []);
  const finish = (next: string | null) => {
    if (finished.current) return;
    finished.current = true;
    onDone(next?.trim() ? next.trim() : null);
  };
  return (
    <input ref={inputRef} className="app-input chat-row-rename" aria-label={label} value={draft} maxLength={120}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={() => finish(draft === value ? null : draft)}
      onKeyDown={(event) => {
        if (event.key === "Enter") { event.preventDefault(); finish(draft === value ? null : draft); }
        else if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); finish(null); }
      }} />
  );
}

export default function ThreadRow({ thread, locale, fallbackTitle, selected, actions, live, projectName }: {
  thread: ChatThread;
  locale: Locale;
  fallbackTitle: string;
  selected: boolean;
  actions: ThreadRowActions;
  live: ThreadRowLive;
  /** Shown under a pinned conversation, which sits outside its project. */
  projectName?: string;
}) {
  const copy = chatSidebarCopy[locale];
  const [renaming, setRenaming] = useState(false);
  const menuRef = useRef<RowMenuHandle>(null);
  const title = displayChatTitle(thread.title, fallbackTitle);
  const liveState = live.states.get(thread.id) ?? null;
  const isNaming = live.naming?.has(thread.id) === true;
  const empty = thread.messages.length === 0 && !live.buffered.has(thread.id);
  const unread = thread.unread === true;
  // The row keeps its title as its name, so it is found the same way read or
  // unread; the unread state is its description.
  const unreadId = useId();

  return (
    <li className={`chat-side-row chat-side-thread${selected ? " is-selected" : ""}${unread ? " is-unread" : ""}`}
      onContextMenu={(event) => {
        if (renaming) return;
        event.preventDefault();
        const keyboard = event.clientX === 0 && event.clientY === 0;
        menuRef.current?.openAt(keyboard ? undefined : { x: event.clientX, y: event.clientY });
      }}>
      {renaming ? (
        <InlineRename value={title} label={copy.renameLabel} onDone={(next) => {
          setRenaming(false);
          if (next) actions.onRename(thread, next);
        }} />
      ) : (
        <button type="button" className={`chat-side-main${projectName ? " has-meta" : ""}`} aria-current={selected ? "true" : undefined}
          title={title} aria-label={title} aria-describedby={unread ? unreadId : undefined} onClick={() => actions.onSelect(thread)}>
          <span className="chat-side-main-top">
            {unread && <span className="chat-side-unread" aria-hidden="true" />}
            {unread && <span id={unreadId} className="sr-only">{copy.unread}</span>}
            {thread.pinned && !thread.archived && <svg className="chat-side-pin" width="11" height="11" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true"><path d="M12.5 2.5 17.5 7.5l-2.6.9-3.3 3.3.5 3.8-1.6 1.6-3.2-3.2-3.9 3.9-.9-.9 3.9-3.9-3.2-3.2L4.8 8.2l3.8.5 3.3-3.3z" /></svg>}
            {isNaming && <span className="chat-thread-live-dot is-naming-dot is-pulsing" aria-hidden="true" />}
            <span className={`chat-side-title${isNaming ? " is-naming" : ""}`}>{chatTitlePreview(title)}</span>
            {thread.branchOf && <span className="chat-side-branch">{copy.branched}</span>}
            {!projectName && (liveState
              ? <span className={`chat-side-live${liveState === "approval" || liveState === "paused" ? " is-approval" : ""}`}>
                  <span className="chat-thread-live-dot" aria-hidden="true" />
                  <span>{liveState === "approval" ? live.liveLabels.approval : liveState === "paused" ? (live.liveLabels.paused ?? live.liveLabels.approval) : live.liveLabels.generating}</span>
                </span>
              : isNaming
                ? <span className="chat-side-live is-naming">{live.liveLabels.naming ?? copy.namingTitle}</span>
                : <time className="chat-side-time" dateTime={new Date(thread.updatedAt).toISOString()}>{relativeTime(thread.updatedAt, locale)}</time>)}
          </span>
          {projectName && (
            <span className={`chat-side-meta${thread.pinned && !thread.archived ? " is-indented" : ""}`}>
              <span className="chat-side-project">{projectName}</span>
              {liveState
                ? <span className={`chat-side-live${liveState === "approval" || liveState === "paused" ? " is-approval" : ""}`}>
                    <span className="chat-thread-live-dot" aria-hidden="true" />
                    <span>{liveState === "approval" ? live.liveLabels.approval : liveState === "paused" ? (live.liveLabels.paused ?? live.liveLabels.approval) : live.liveLabels.generating}</span>
                  </span>
                : isNaming
                  ? <span className="chat-side-live is-naming">{live.liveLabels.naming ?? copy.namingTitle}</span>
                  : <time className="chat-side-time" dateTime={new Date(thread.updatedAt).toISOString()}>{relativeTime(thread.updatedAt, locale)}</time>}
            </span>
          )}
        </button>
      )}
      {!renaming && <div className="chat-side-actions">
        <RowMenu ref={menuRef} label={fillSidebarCopy(copy.threadMenu, { title: chatTitlePreview(title) })} items={[
          { id: "rename", label: copy.rename, onSelect: () => setRenaming(true) },
          ...(actions.onRegenerateTitle ? [{
            id: "regenerate-title",
            label: copy.regenerateTitle,
            onSelect: () => actions.onRegenerateTitle?.(thread),
            disabled: empty || liveState !== null || isNaming || live.canRegenerateTitle === false,
          }] : []),
          { id: "pin", label: thread.pinned ? copy.unpin : copy.pin, onSelect: () => actions.onTogglePin(thread), disabled: thread.archived === true },
          { id: "unread", label: unread ? copy.markRead : copy.markUnread, onSelect: () => actions.onToggleUnread(thread), disabled: empty && !unread },
          { id: "archive", label: thread.archived ? copy.unarchive : copy.archive, onSelect: () => actions.onToggleArchive(thread), disabled: empty && !thread.archived },
          { kind: "separator", id: "s1" },
          { id: "copy", label: copy.copyMarkdown, onSelect: () => actions.onCopyMarkdown(thread), disabled: empty },
          ...(actions.onExportMarkdown ? [{ id: "export", label: copy.exportMarkdown, onSelect: () => actions.onExportMarkdown?.(thread), disabled: empty }] : []),
          ...(actions.onExportJson ? [{ id: "export-json", label: copy.exportJson, onSelect: () => actions.onExportJson?.(thread), disabled: empty }] : []),
          { kind: "separator", id: "s2" },
          { id: "delete", label: copy.delete, danger: true, onSelect: () => actions.onDelete(thread) },
        ]} />
      </div>}
    </li>
  );
}
