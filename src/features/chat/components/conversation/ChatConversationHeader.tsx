import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { ChatThread } from "@/shared/api/types/conversations";
import type { ChatPhase } from "../../lib/send/chatSendTypes";
import type { ChatTextKey } from "@/shared/i18n/chatI18n";
import { CustomSelect } from "@/shared/components/controls/CustomSelect";
import { chatTitlePreview, displayChatTitle, isGeneratedChatTitle } from '../../lib/history/chatThreadTitle';
import { InlineRename } from '../sidebar/ThreadRow';
import { FolderIcon } from '../sidebar/ProjectGroup';

interface ChatConversationHeaderProps {
  threadPanelOpen: boolean;
  setThreadPanelOpen: (updater: (value: boolean) => boolean) => void;
  activeThread: ChatThread | undefined;
  phase: ChatPhase;
  targetBusy?: boolean;
  threadFieldsLocked?: boolean;
  openSettingsRevision?: number;
  onUpdateThread: (patch: Partial<Pick<ChatThread, "title" | "systemPrompt" | "useDefaultSystemPrompt" | "mediaBeforeText">>) => void;
  ct: (key: ChatTextKey) => string;
  embedding?: { label: string; hint: string; value: string; options: Array<{ value: string; label: string }>; onChange: (value: string) => void };
  mediaControls?: ReactNode;
  /** The project the conversation works in, shown before its title. */
  project?: { name: string; path: string };
  /** Replaces the overlay toggle: on a wide window it shows a hidden sidebar again. */
  onToggleSidebar?: () => void;
  toggleLabel?: string;
  /** Rename by clicking the title. */
  onRename?: (title: string) => void;
  renameLabel?: string;
  /** True while background title generation is running for this conversation. */
  namingTitle?: boolean;
  namingTitleLabel?: string;
  /** Identifies a conversation copied from another one. */
  branchLabel?: string;
  /** Identifies an archived conversation. */
  archivedLabel?: string;
  /** The conversation's `⋯` menu, shown before its settings. */
  menu?: ReactNode;
}

export default function ChatConversationHeader({
  threadPanelOpen, setThreadPanelOpen, activeThread, phase, onUpdateThread,
  openSettingsRevision = 0, ct, embedding, mediaControls, targetBusy = false, threadFieldsLocked,
  project, onToggleSidebar, toggleLabel, onRename, renameLabel, namingTitle = false, namingTitleLabel, branchLabel, archivedLabel, menu,
}: ChatConversationHeaderProps) {
  const [renaming, setRenaming] = useState(false);
  const threadLocked = threadFieldsLocked ?? (phase !== "idle" || targetBusy);
  const detailsRef = useRef<HTMLDetailsElement>(null);
  const summaryRef = useRef<HTMLElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const title = displayChatTitle(activeThread?.title, ct('newConversation'));

  useEffect(() => {
    if (openSettingsRevision <= 0) return;
    const details = detailsRef.current;
    if (!details) return;
    details.open = true;
    const titleInput = details.querySelector<HTMLInputElement>("#chat-thread-title");
    if (titleInput && !titleInput.disabled) titleInput.focus();
    else summaryRef.current?.focus();
  }, [openSettingsRevision]);

  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      const details = detailsRef.current;
      if (!details?.open || details.contains(event.target as Node)) return;
      const target = event.target instanceof Element ? event.target : null;
      const listbox = target?.closest('[role="listbox"]');
      // A portalled menu still belongs to its control inside these settings.
      if (listbox) {
        for (const control of details.querySelectorAll('[role="combobox"][aria-expanded="true"][aria-controls]')) {
          const controlledIds = control.getAttribute('aria-controls')?.split(/\s+/) ?? [];
          if (controlledIds.some(id => details.ownerDocument.getElementById(id) === listbox)) return;
        }
      }
      details.open = false;
    };
    document.addEventListener("mousedown", handleClickOutside);
    return () => {
      document.removeEventListener("mousedown", handleClickOutside);
    };
  }, []);

  useLayoutEffect(() => {
    const details = detailsRef.current;
    const summary = summaryRef.current;
    const popover = popoverRef.current;
    const scroller = details?.closest<HTMLElement>(".app-page-scroll");
    const fitPopover = () => {
      if (!popover) return;
      // Expanded task activity can reduce the workspace without a window resize.
      const scrollerRect = scroller?.getBoundingClientRect();
      const bottom = scrollerRect && scrollerRect.height > 0
        ? Math.min(window.innerHeight, scrollerRect.bottom)
        : window.innerHeight;
      let top: number | null = null;
      if (details?.open) {
        top = popover.getBoundingClientRect().top;
      } else {
        const summaryRect = summary?.getBoundingClientRect();
        if (summaryRect && summaryRect.height > 0) top = summaryRect.bottom + 8;
      }
      if (top === null) return;
      const available = Math.max(0, bottom - top - 8);
      popover.style.setProperty("--chat-settings-available-height", `${available}px`);
    };
    fitPopover();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(fitPopover);
    observer?.observe(scroller ?? document.documentElement);
    summary?.addEventListener("pointerdown", fitPopover);
    details?.addEventListener("toggle", fitPopover);
    scroller?.addEventListener("scroll", fitPopover, { passive: true });
    window.addEventListener("resize", fitPopover);
    return () => {
      summary?.removeEventListener("pointerdown", fitPopover);
      details?.removeEventListener("toggle", fitPopover);
      scroller?.removeEventListener("scroll", fitPopover);
      window.removeEventListener("resize", fitPopover);
      observer?.disconnect();
    };
  }, []);

  return (
    <header className="chat-conversation-heading">
      <div className="chat-heading-title">
        <button
          id="chat-thread-toggle-button"
          type="button"
          onClick={() => onToggleSidebar ? onToggleSidebar() : setThreadPanelOpen((current) => !current)}
          className={`chat-thread-toggle ${onToggleSidebar ? "app-icon-button" : "app-button app-button--secondary"}`}
          aria-expanded={threadPanelOpen}
          aria-controls="chat-thread-panel"
          aria-label={onToggleSidebar ? ct("conversations") : undefined}
          title={onToggleSidebar ? toggleLabel ?? ct("conversations") : undefined}
        >
          {onToggleSidebar
            ? <svg width="15" height="15" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true"><rect x="3" y="4" width="14" height="12" rx="2" /><path d="M8 4v12" /></svg>
            : ct("conversations")}
        </button>
        {project && <span className="chat-heading-project" title={project.path}>
          <FolderIcon /><span>{project.name}</span>
          <span className="chat-heading-separator" aria-hidden="true">›</span>
        </span>}
        {/* Keep long conversation titles to one line so the controls stay visible. */}
        <div className="chat-conversation-title">
          {renaming && onRename
            ? <InlineRename value={title} label={renameLabel ?? title} onDone={(next) => { setRenaming(false); if (next) onRename(next); }} />
            : <>
                {onRename && !threadLocked
                  ? <h1 title={title} aria-label={title} className={`chat-page-title${namingTitle ? " is-naming" : ""}`}><button type="button" className="chat-page-title-button" title={renameLabel ? `${renameLabel}: ${title}` : title} aria-label={renameLabel ? `${renameLabel}: ${title}` : title} onClick={() => setRenaming(true)}>{chatTitlePreview(title)}</button></h1>
                  : <h1 title={title} aria-label={title} className={`chat-page-title${namingTitle ? " is-naming" : ""}`}>{chatTitlePreview(title)}</h1>}
                {namingTitle && <span className="chat-title-naming" role="status">
                  <span className="chat-thread-live-dot is-pulsing" aria-hidden="true" />
                  {namingTitleLabel && <span>{namingTitleLabel}</span>}
                </span>}
                {activeThread?.branchOf && branchLabel && <span className="chat-title-branch">{branchLabel}</span>}
                {activeThread?.archived && archivedLabel && <span className="chat-title-branch">{archivedLabel}</span>}
              </>}
        </div>
      </div>
      <div className="chat-heading-controls">
      {menu}
      {/* Escape is delegated from descendant controls after their own handlers. */}
      {/* eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions */}
      <details
        ref={detailsRef}
        className="relative shrink-0"
        onKeyDown={(event) => {
          if (event.key === "Escape" && detailsRef.current?.open) {
            event.preventDefault();
            event.stopPropagation();
            detailsRef.current.open = false;
            summaryRef.current?.focus();
          }
        }}
      >
        <summary ref={summaryRef} className="chat-settings-summary app-button app-button--secondary app-button--sm cursor-pointer list-none"
          data-icon="settings" aria-label={ct("conversationSettings")} title={ct("conversationSettings")}>
          <span className="sr-only">{ct("conversationSettings")}</span>
        </summary>
        <div ref={popoverRef} className="chat-settings-popover app-card app-card--raised"
          onFocusCapture={(event) => {
            const popup = event.currentTarget;
            const field = event.target;
            if (!(field instanceof HTMLElement) || !popup.contains(field)) return;
            // Native textarea focus can reveal its caret without the whole control.
            requestAnimationFrame(() => {
              if (document.activeElement !== field || !popup.isConnected) return;
              const bounds = popup.getBoundingClientRect();
              const rect = field.getBoundingClientRect();
              const top = bounds.top + popup.clientTop + 8;
              const bottom = bounds.top + popup.clientTop + popup.clientHeight - 8;
              if (rect.bottom > bottom) popup.scrollTop += rect.bottom - bottom;
              else if (rect.top < top) popup.scrollTop += rect.top - top;
            });
          }}>
          {embedding && <div>
            <label className="block text-xs font-medium ui-color-ink" htmlFor="chat-embedding-target">{embedding.label}</label>
            <CustomSelect id="chat-embedding-target" className="mt-1.5 block w-full" value={embedding.value} options={embedding.options} disabled={phase !== 'idle' || targetBusy} onChange={embedding.onChange} ariaDescribedBy="chat-embedding-hint" />
            <p id="chat-embedding-hint" className="mt-1.5 text-xs ui-color-muted">{embedding.hint}</p>
          </div>}
          {mediaControls}
          <div className="chat-conversation-fields">
          <div>
            <label className="block text-xs font-medium ui-color-ink"  htmlFor="chat-thread-title">{ct("title")}</label>
            <input
              id="chat-thread-title"
              value={isGeneratedChatTitle(activeThread?.title) ? '' : activeThread?.title ?? ''}
              placeholder={ct('newConversation')}
              onChange={(event) => onUpdateThread({ title: event.target.value })}
              disabled={threadLocked}
              className="app-input mt-1.5"
            />
          </div>
          <div>
            <label className="block text-xs font-medium ui-color-ink"  htmlFor="chat-system-prompt">{ct("systemPrompt")}</label>
            <textarea
              id="chat-system-prompt"
              value={activeThread?.systemPrompt ?? ""}
              onChange={(event) => onUpdateThread({ systemPrompt: event.target.value })}
              disabled={threadLocked}
              rows={4}
              className="app-textarea mt-1.5"
              placeholder={ct("systemPromptPlaceholder")}
            />
          </div>
          <p className="text-xs leading-relaxed ui-color-faint" >{ct("savedLocallyDescription")}</p>
          </div>
          <div className="chat-conversation-options">
          <div>
            <label className="flex items-center gap-2 text-xs ui-color-ink" htmlFor="chat-default-system-prompt">
              <input id="chat-default-system-prompt" type="checkbox"
                checked={activeThread?.useDefaultSystemPrompt !== false}
                onChange={(event) => onUpdateThread({ useDefaultSystemPrompt: event.target.checked })}
                disabled={threadLocked}
                aria-describedby="chat-default-system-prompt-hint" />
              {ct("useDefaultSystemPrompt")}
            </label>
            <p id="chat-default-system-prompt-hint" className="mt-1.5 text-xs ui-color-muted">{ct("useDefaultSystemPromptHint")}</p>
          </div>
          <div>
            <label className="flex items-center gap-2 text-xs ui-color-ink" htmlFor="chat-media-before-text">
              <input id="chat-media-before-text" type="checkbox"
                checked={activeThread?.mediaBeforeText === true}
                onChange={(event) => onUpdateThread({ mediaBeforeText: event.target.checked })}
                disabled={threadLocked}
                aria-describedby="chat-media-before-text-hint" />
              {ct("mediaBeforeText")}
            </label>
            <p id="chat-media-before-text-hint" className="mt-1.5 text-xs ui-color-muted">{ct("mediaBeforeTextHint")}</p>
          </div>
          </div>
        </div>
      </details>
      </div>
    </header>
  );
}
