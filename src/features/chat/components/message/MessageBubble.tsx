import ModelName from '@/shared/components/model/ModelName';
import MediaPreview from '../composer/MediaPreview';
import { memo } from "react";
import type { ChatHistoryMessage } from "@/shared/api/types/conversations";
import { canContinueChatResponse, type ChatPhase } from "../../lib/send/chatSendTypes";
import type { ChatTextKey } from "@/shared/i18n/chatI18n";
import { translate } from "@/shared/i18n/i18nUnified";
import { normalizeDisplayPath, normalizeDisplayText } from "@/shared/lib/displayPaths";
import ModelIcon from "@/shared/components/model/ModelIcon";
import Icon, { type IconName } from "@/shared/components/display/Icon";
import type { Locale } from "@/shared/i18n/i18nCatalog";
import ChatMarkdown from "./ChatMarkdown";
import ChatToolActivityList from "../tools/ChatToolActivityList";
import ReasoningBlock from "./ReasoningBlock";
import ResponseMetrics from "./ResponseMetrics";
import ChatFileChangesCard from "./ChatFileChangesCard";
import { chatReplyStateCopy } from "../../copy/chatRetryCopy";
import { formatMessageTime } from "../../lib/message/messageTime";
import { chatUndoCopy } from "../../copy/chatUndoCopy";
import { chatSidebarCopy } from "../../copy/chatSidebarCopy";

interface MessageBubbleProps {
  message: ChatHistoryMessage;
  index: number;
  isLast: boolean;
  /** The immutable placeholder identifies an append-only markdown stream. */
  stream?: object;
  phase: ChatPhase;
  /** True while the reply is still running (including tool calls and follow-up preparation). */
  inProgress?: boolean;
  copied: boolean;
  /** Reasoning starts open; the reader can still fold it away. */
  expandReasoning?: boolean;
  locale: Locale;
  onCopy: (index: number, text: string) => void;
  onEditMessage?: (index: number) => void;
  editDisabled?: boolean;
  onBranchMessage?: (index: number) => void;
  branchDisabled?: boolean;
  onRegenerate?: () => void;
  onContinue?: () => void;
  regenerateDisabled?: boolean;
  /** The native conversation that owns this reply's file records. */
  threadId?: string;
  /** Undo the file changes of this reply and every later one; stable across renders. */
  onUndoFileChanges?: (index: number) => void;
  undoDisabled?: boolean;
}

function MessageAction({ icon, label, disabled, onClick }: { icon: IconName; label: string; disabled?: boolean; onClick: () => void }) {
  return (
    <button type="button" className="app-icon-button app-icon-button--sm" aria-label={label} title={label} disabled={disabled} onClick={onClick}>
      <Icon name={icon} size={16} />
    </button>
  );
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
  message, index, isLast, stream, phase, inProgress = false, copied, expandReasoning = false, locale, onCopy,
  onEditMessage, editDisabled = false, onBranchMessage, branchDisabled = false, onRegenerate, onContinue, regenerateDisabled = false,
  threadId, onUndoFileChanges, undoDisabled = false,
}: MessageBubbleProps) {
  const text = (key: ChatTextKey) => translate(locale, `chat.${key}`);
  const isUser = message.role === "user";
  const replyState = chatReplyStateCopy[locale];
  const sentAt = formatMessageTime(message.createdAt, locale);
  const timeLabel = sentAt && <time className="chat-message-time" dateTime={sentAt.iso} title={sentAt.full}>{sentAt.short}</time>;
  const withoutOutput = !message.content && !message.reasoning
    && !message.tools?.some((row) => !!row.reasoning || !!row.note || row.status === "done" || row.status === "failed");
  const activeReply = !isUser && isLast && phase !== 'idle'
    && !message.interrupted && !message.failed && !message.finishReason && !message.toolRound;
  const ongoing = inProgress || activeReply;
  const showLastActions = !isUser && isLast && !stream && phase === 'idle' && !ongoing
    && !message.interrupted && !message.failed && !message.toolRound && message.finishReason !== 'tool_calls';
  const fallbackUndo = !threadId && !!message.fileChanges && !message.fileChanges.undone && !!onUndoFileChanges && !stream && !ongoing;
  const branchCopy = chatSidebarCopy[locale];
  const showContinue = !isUser && isLast && !stream && phase === 'idle' && !ongoing
    && canContinueChatResponse(message) && !!onContinue;
  const showBranch = !stream && phase === 'idle' && !ongoing && !!onBranchMessage;
  return (
    <div className={`chat-message-row ${!stream && !ongoing ? "chat-message-completed " : ""}flex ${isUser ? "justify-end" : "justify-start"}`}>
      <div className={`chat-message ${isUser ? "chat-message-user" : "chat-message-assistant"}`}>
        {message.documents?.length ? <ul className="chat-message-files" aria-label={text("document")}>{message.documents.map((document) => <li key={document.path} title={normalizeDisplayPath(document.path)}><Icon name="clip" size={15} />{normalizeDisplayText(document.name)}</li>)}</ul> : null}
        <div className={isUser ? "chat-bubble-user min-w-0" : "chat-bubble-assistant min-w-0"}>
        {!isUser && message.tools?.length ? <ChatToolActivityList tools={message.tools} locale={locale} active={ongoing} expandReasoning={expandReasoning} /> : null}
        {message.role === "assistant" && message.reasoning && (
          <ReasoningBlock reasoning={message.reasoning} expandReasoning={expandReasoning} locale={locale} />
        )}
        {message.images?.length ? <div className="mb-2.5 flex flex-wrap gap-2">{message.images.map((image) => <MediaPreview locale={locale} key={image.ref ?? image.dataUrl} attachment={image} />)}</div> : null}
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
                  <span className="font-medium ui-color-ink">{normalizeDisplayText(citation.name)}</span>{" "}
                  <span className="chat-citations-meta ui-color-faint">#{citation.offset + 1}{typeof citation.score === "number" ? ` · ${Math.round(citation.score * 100)}%` : ""}</span>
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
        {!isUser && <div className="chat-message-model">
          {message.model && <ModelIcon model={message.model} />}
          <span>
            <span className="sr-only">{translate(locale, "ui.responseModel")}: </span>
            {message.model ? <ModelName model={message.model} /> : translate(locale, "ui.responseModelUnknown")}
          </span>
          {timeLabel}
        </div>}
        {message.role === "assistant" && message.fileChanges && !message.fileChanges.undone && threadId && onUndoFileChanges && !stream && !ongoing && (
          <ChatFileChangesCard
            threadId={threadId}
            turnId={message.fileChanges.turnId}
            locale={locale}
            autoLoad={isLast}
            isLast={isLast}
            onUndo={() => onUndoFileChanges?.(index)}
            undoDisabled={undoDisabled}
          />
        )}
        {isUser && (message.content || onEditMessage || onBranchMessage || timeLabel) && (
          <div className="chat-message-user-actions">
            {timeLabel}
            {message.content && <MessageAction icon={copied ? "check" : "copy"} label={copied ? text("copied") : text("copyMessage")} onClick={() => onCopy(index, message.content)} />}
            {onEditMessage && <MessageAction icon="edit" label={text("editMessage")} disabled={editDisabled} onClick={() => onEditMessage(index)} />}
            {onBranchMessage && <MessageAction icon="branch" label={branchCopy.branchFromHere} disabled={branchDisabled} onClick={() => onBranchMessage(index)} />}
          </div>
        )}
        {/* One closing row for the answer: measurements along the left, actions
            at the right edge. */}
        {message.role === "assistant" && (message.metrics || message.content || message.fileChanges?.undone || fallbackUndo || (showLastActions && onRegenerate) || showContinue || showBranch) && <div className="chat-message-footer">
          {message.metrics && <ResponseMetrics
            metrics={message.metrics}
            locale={locale}
            pending={!!stream || ongoing || !!message.interrupted || !!message.failed || message.finishReason === "tool_calls"}
          />}
          <div className="chat-message-actions">
            {message.content && <MessageAction icon={copied ? "check" : "copy"} label={copied ? text("copied") : text("copy")} onClick={() => onCopy(index, message.content)} />}
            {showLastActions && onRegenerate && <MessageAction icon="refresh" label={text("regenerate")} disabled={regenerateDisabled} onClick={onRegenerate} />}
            {showBranch && <MessageAction icon="branch" label={branchCopy.branchFromHere} disabled={branchDisabled} onClick={() => onBranchMessage?.(index)} />}
            {showContinue && (
              <button type="button" onClick={onContinue} disabled={regenerateDisabled} className="app-button app-button--ghost app-button--sm" data-icon="play">
                {text("continueGenerating")}
              </button>
            )}
            {message.fileChanges?.undone && <span className="chat-message-undone">{message.fileChanges.partial ? chatUndoCopy[locale].partlyUndone : chatUndoCopy[locale].undone}</span>}
            {fallbackUndo && (
              <button type="button" onClick={() => onUndoFileChanges?.(index)} disabled={undoDisabled} className="app-button app-button--ghost app-button--sm">
                <Icon name="undo" size={16} />{chatUndoCopy[locale].action}
              </button>
            )}
          </div>
        </div>}
      </div>
    </div>
  );
}

export default memo(MessageBubble);
