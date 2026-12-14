import ModelName from '@/shared/components/model/ModelName';
import MediaPreview from '../composer/MediaPreview';
import { memo } from "react";
import type { ChatHistoryMessage } from "@/shared/api/types/conversations";
import type { ChatPhase } from "../../lib/send/chatSendTypes";
import type { ChatTextKey } from "@/shared/i18n/chatI18n";
import { translate } from "@/shared/i18n/i18nUnified";
import { normalizeDisplayPath, normalizeDisplayText } from "@/shared/lib/displayPaths";
import ModelIcon from "@/shared/components/model/ModelIcon";
import Badge from "@/shared/components/display/Badge";
import StableLabel from "@/shared/components/display/StableLabel";
import type { Locale } from "@/shared/i18n/i18nCatalog";
import ChatMarkdown from "./ChatMarkdown";
import ChatToolActivityList from "../tools/ChatToolActivityList";
import ResponseMetrics from "./ResponseMetrics";
import { chatReplyStateCopy } from "../../copy/chatRetryCopy";
import { formatMessageTime } from "../../lib/message/messageTime";

interface MessageBubbleProps {
  message: ChatHistoryMessage;
  index: number;
  isLast: boolean;
  /** The immutable placeholder identifies an append-only markdown stream. */
  stream?: object;
  phase: ChatPhase;
  copied: boolean;
  compact: boolean;
  /** Reasoning starts open; the reader can still fold it away. */
  expandReasoning?: boolean;
  locale: Locale;
  onCopy: (index: number, text: string) => void;
  onEditMessage?: (index: number) => void;
  editDisabled?: boolean;
  onRegenerate?: () => void;
  onContinue?: () => void;
  regenerateDisabled?: boolean;
}

/**
 * Memoized so a streaming tick — which only replaces the last message's content —
 * doesn't re-render every earlier bubble in a long conversation. That guarantee only
 * holds if every prop here is either a primitive or a reference that stays stable
 * across renders (locale, onCopy), which is why this takes `locale` instead of a
 * per-render-bound text-lookup closure.
 */
// Named export (in addition to the memoized default) exists solely so tests can
// verify the memoization contract itself, by re-wrapping this in `memo()` and
// spying on calls — see MessageBubble.perf.test.tsx.
export function MessageBubble({
  message, index, isLast, stream, phase, copied, compact, expandReasoning = false, locale, onCopy,
  onEditMessage, editDisabled = false, onRegenerate, onContinue, regenerateDisabled = false,
}: MessageBubbleProps) {
  const text = (key: ChatTextKey) => translate(locale, `chat.${key}`);
  const isUser = message.role === "user";
  const replyState = chatReplyStateCopy[locale];
  const sentAt = formatMessageTime(message.createdAt, locale);
  const timeLabel = sentAt && <time className="chat-message-time" dateTime={sentAt.iso} title={sentAt.full}>{sentAt.short}</time>;
  const withoutOutput = !message.content && !message.reasoning;
  const activeReply = !isUser && isLast && phase !== 'idle'
    && !message.interrupted && !message.failed && !message.finishReason && !message.toolRound;
  const showLastActions = !isUser && isLast && !stream && phase === 'idle'
    && !message.interrupted && !message.failed && !message.toolRound && message.finishReason !== 'tool_calls';
  return (
    <div className={`chat-message-row ${!stream && !activeReply ? "chat-message-completed " : ""}flex ${isUser ? "justify-end" : "justify-start"}`}>
      <div className={`chat-message ${compact ? "chat-message-compact " : ""}${isUser ? "chat-message-user" : "chat-message-assistant"}`}>
        <div className={isUser ? "chat-bubble-user min-w-0" : "chat-bubble-assistant min-w-0"}>
        {message.role === "assistant" && message.reasoning && (
          // React applies `open` only when the setting changes, so a block the
          // reader folded or unfolded stays that way through streaming updates.
          <details open={expandReasoning} className="chat-reasoning">
            <summary className="cursor-pointer select-none font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--ui-focus)] ui-color-faint" >{text("thinking")}</summary>
            {/* The body collapses on click too, so a long trace can be put away
                from wherever the reader's eye already is. Copying text out of it
                still works: a click that ends a selection is not a toggle. */}
            <button
              type="button"
              className="chat-reasoning-body mt-1.5 block select-text whitespace-pre-wrap break-words text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--ui-focus)]"
              onClick={(event) => {
                if (!window.getSelection()?.isCollapsed) return;
                const details = event.currentTarget.closest("details");
                if (details) details.open = false;
              }}
            >{message.reasoning}</button>
          </details>
        )}
        {!isUser && message.tools?.length ? <ChatToolActivityList tools={message.tools} locale={locale} active={phase !== "idle"} /> : null}
        {message.images?.length ? <div className="mb-2.5 flex flex-wrap gap-2">{message.images.map((image) => <MediaPreview locale={locale} key={image.ref ?? image.dataUrl} attachment={image} />)}</div> : null}
        {message.documents?.length ? <div className="mb-2 flex flex-wrap gap-1.5">{message.documents.map((document) => <Badge key={document.path}>{text("document")} · {normalizeDisplayText(document.name)}</Badge>)}</div> : null}
        {/* Only the assistant's side is markdown. What the user typed is shown
            back exactly as typed, since they did not ask for it to be formatted. */}
        {message.content && !isUser
          ? <ChatMarkdown source={message.content} stream={stream} locale={locale} />
          : <div className="chat-plain-text whitespace-pre-wrap break-words">{message.content || (activeReply ? <span className="animate-pulse ui-color-faint" role="status">{text(phase)}</span> : "")}</div>}
        {!isUser && message.citations?.length ? (
          <details className="chat-citations mt-2 text-xs ui-color-muted">
            <summary className="cursor-pointer select-none font-medium ui-color-faint">{text("sources")} ({message.citations.length})</summary>
            <ul className="chat-citations-list mt-1.5 space-y-1">
              {message.citations.map((citation, at) => (
                <li key={`${citation.path}-${citation.offset}-${at}`} className="chat-citations-item" title={normalizeDisplayPath(citation.path)}>
                  <span className="font-medium ui-color-ink">{normalizeDisplayText(citation.name)}</span>
                  <span className="ui-color-faint"> · #{citation.offset + 1}{typeof citation.score === "number" ? ` · ${Math.round(citation.score * 100)}%` : ""}</span>
                </li>
              ))}
            </ul>
          </details>
        ) : null}
        {message.interrupted && <div className="mt-2 text-xs ui-color-warning"  role="status">{withoutOutput ? replyState.stoppedEmpty : text("interrupted")}</div>}
        {message.failed && <div className="mt-2 text-xs ui-color-danger"  role="alert">{withoutOutput ? replyState.failedEmpty : text("partialFailed")}</div>}
        {!isUser && message.toolRound && <div className="mt-2 text-xs ui-color-warning" role="status">{message.toolRound === 'failed' ? replyState.toolFailed : replyState.toolCancelled}</div>}
        {!isUser && message.finishReason === 'length' && !message.interrupted && !message.failed && <div className="mt-2 text-xs ui-color-warning" role="status">{text("outputLimitReached")}</div>}
        </div>
        {!isUser && <div className="chat-message-model flex min-w-0 items-center gap-1.5 text-xs ui-color-muted">
          {message.model && <ModelIcon model={message.model} />}
          <span className="min-w-0 [overflow-wrap:anywhere]">
            <span className="sr-only">{translate(locale, "ui.responseModel")}: </span>
            {message.model ? <ModelName model={message.model} /> : translate(locale, "ui.responseModelUnknown")}
          </span>
          {timeLabel}
        </div>}
        {isUser && (message.content || onEditMessage || timeLabel) && (
          <div className="chat-message-user-actions">
            {timeLabel}
            {message.content && (
              <button
                type="button"
                onClick={() => onCopy(index, message.content)}
                className="app-button app-button--ghost app-button--sm"
                data-icon="copy"
                aria-label={copied ? text("copied") : text("copyMessage")}
                title={copied ? text("copied") : text("copyMessage")}
              >
                <StableLabel value={copied ? text("copied") : text("copy")} labels={[text("copy"), text("copied")]} />
              </button>
            )}
            {onEditMessage && (
              <button
                type="button"
                onClick={() => onEditMessage(index)}
                disabled={editDisabled}
                className="app-button app-button--ghost app-button--sm"
                data-icon="edit"
                aria-label={text("editMessage")}
              >
                {text("editMessage")}
              </button>
            )}
          </div>
        )}
        {/* One closing row for the answer: measurements along the left, actions
            at the right edge. */}
        {message.role === "assistant" && (message.metrics || message.content || (showLastActions && (onRegenerate || (message.finishReason === 'length' && onContinue)))) && <div className="chat-message-footer">
          {message.metrics && <ResponseMetrics
            metrics={message.metrics}
            locale={locale}
            pending={!!stream || activeReply || !!message.interrupted || !!message.failed}
          />}
          <div className="chat-message-actions">
            {showLastActions && message.finishReason === 'length' && onContinue && (
              <button type="button" onClick={onContinue} disabled={regenerateDisabled} className="app-button app-button--ghost app-button--sm">
                {text("continueGenerating")}
              </button>
            )}
            {showLastActions && onRegenerate && (
              <button type="button" onClick={onRegenerate} disabled={regenerateDisabled} className="app-button app-button--ghost app-button--sm" data-icon="refresh">
                {text("regenerate")}
              </button>
            )}
            {message.content && <button type="button" onClick={() => onCopy(index, message.content)} className="chat-message-copy app-button app-button--ghost app-button--sm" data-icon="copy" aria-label={copied ? text("copied") : text("copy")}>{copied ? text("copied") : text("copy")}</button>}
          </div>
        </div>}
      </div>
    </div>
  );
}

export default memo(MessageBubble);
