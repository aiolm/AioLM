import StableLabel from "@/shared/components/display/StableLabel";
import { Fragment, memo, useLayoutEffect, useMemo, useSyncExternalStore, type ComponentProps, type ReactNode, type RefObject } from "react";
import type * as api from "@/shared/api/types";
import type { ChatHistoryMessage } from "@/shared/api/types/conversations";
import type { ChatPhase } from "../../lib/send/chatSendTypes";
import type { ChatTextKey } from "@/shared/i18n/chatI18n";
import type { Locale } from "@/shared/i18n/i18nCatalog";
import { normalizeDisplayText } from "@/shared/lib/displayPaths";
import MessageBubble from "../message/MessageBubble";
import ContextSummaryDivider from "../message/ContextSummaryDivider";
import EmptyState from "@/shared/components/display/EmptyState";
import FeedbackBanner from "@/shared/components/feedback/FeedbackBanner";
import RuntimeFailureDetails from "@/shared/components/feedback/RuntimeFailureDetails";
import type { StreamingDraftStore } from "../../lib/send/streamingDraftStore";
import { modelActions } from "@/shared/i18n/copy/modelActionsCopy";
import { lifecycleErrorHint } from "@/shared/runtime/serverLifecycle";

export interface ChatMessageLogRuntime {
  disabled: boolean;
  status: api.ServerStatus;
  model: string;
  serverOn: boolean;
  /** The selected session can answer chat; Retry stays unavailable otherwise. */
  canGenerate: boolean;
  starting: boolean;
  onStart: () => void;
  onRetryStart?: () => void;
  onOpenModels?: () => void;
  onOpenRuntimes?: () => void;
  onOpenApi?: () => void;
  onDiscoverModels?: () => void;
  modelSettingsLabel?: string;
}

export interface ChatMessageLogMessages {
  items: ChatHistoryMessage[];
  streamingDraftStore: StreamingDraftStore | null;
  onDraftRendered: () => void;
  phase: ChatPhase;
  replyInProgress?: boolean;
  copiedIndex: number | null;
  /** Reasoning blocks start open instead of collapsed. */
  expandReasoning?: boolean;
}

export interface ChatMessageLogActions {
  onCopy: (index: number, text: string) => void;
  onEditMessage?: (index: number) => void;
  editDisabled?: boolean;
  onBranchMessage?: (index: number) => void;
  branchDisabled?: boolean;
  onRegenerate?: () => void;
  onContinue?: () => void;
  regenerateDisabled?: boolean;
  onUndoFileChanges?: (index: number) => void;
  undoDisabled?: boolean;
}

export interface ChatMessageLogRecovery {
  error: string | null;
  /** `error` reports a call the user rejected, which is not a failure. */
  errorIsRejection: boolean;
  onDismissError?: () => void;
  canRetry: boolean;
  /** The last reply is unfinished and nothing is in flight or awaiting approval. */
  recoverable: boolean;
  /** Shown instead of Retry when the unfinished reply cannot be resent exactly. */
  retryNotice: string | null;
  /** Shown instead of Retry while the MCP tools the reply depends on are not offered. */
  retryToolsAction?: {
    notice: string;
    tools?: Array<{ serverName: string; toolName: string }>;
    label: string;
    onClick: () => void;
    disabled: boolean;
  } | null;
  onRetry: () => void;
}

export interface ChatMessageLogProps {
  scrollRef: RefObject<HTMLDivElement | null>;
  onScrollAtBottomChange: (atBottom: boolean) => void;
  showScrollToBottom?: boolean;
  onScrollToBottom?: () => void;
  locale: Locale;
  /** Native conversation id used to read this reply's file records. */
  threadId?: string;
  ct: (key: ChatTextKey) => string;
  runtime: ChatMessageLogRuntime;
  messages: ChatMessageLogMessages;
  actions: ChatMessageLogActions;
  recovery: ChatMessageLogRecovery;
  /** What an empty, ready conversation offers, such as "What should we do in site?". */
  emptyHeading?: { title: string; description?: string };
  /** Shown under an empty conversation, before its first message. */
  start?: ReactNode;
}

/** Subscribing here keeps token updates out of the log and panel render paths. */
const StreamingMessageBubble = memo(function StreamingMessageBubble({
  store, onDraftRendered, message, ...props
}: ComponentProps<typeof MessageBubble> & { store: StreamingDraftStore; onDraftRendered: () => void }) {
  const draft = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  const displayed = useMemo(() => draft ? { ...message, ...draft } : message, [message, draft]);
  useLayoutEffect(() => { onDraftRendered(); }, [draft, onDraftRendered]);
  return <MessageBubble {...props} message={displayed} stream={draft ? message : undefined} />;
});

function ChatMessageLog({
  scrollRef,
  onScrollAtBottomChange,
  showScrollToBottom = false,
  onScrollToBottom,
  locale,
  threadId,
  ct,
  runtime,
  messages,
  actions: messageActions,
  recovery,
  emptyHeading,
  start,
}: ChatMessageLogProps) {
  const {
    disabled,
    status,
    model,
    serverOn,
    canGenerate,
    starting,
    onStart,
    onRetryStart,
    onOpenModels,
    onOpenRuntimes,
    onOpenApi,
    onDiscoverModels,
    modelSettingsLabel,
  } = runtime;
  const {
    items: msgs,
    streamingDraftStore,
    onDraftRendered,
    phase,
    replyInProgress = false,
    copiedIndex,
    expandReasoning = false,
  } = messages;
  const {
    onCopy,
    onEditMessage,
    editDisabled = false,
    onBranchMessage,
    branchDisabled = false,
    onRegenerate,
    onContinue,
    regenerateDisabled = false,
    onUndoFileChanges,
    undoDisabled = false,
  } = messageActions;
  const {
    error,
    errorIsRejection,
    onDismissError,
    canRetry,
    recoverable,
    retryNotice,
    retryToolsAction,
    onRetry,
  } = recovery;

  const isFailed = status.state === "failed" || status.state === "crashed";
  const isStarting = !serverOn && (starting || status.state === "starting");
  // The selected model's failure is shown once: inside the blocked view of an
  // empty conversation, otherwise after the retained messages.
  const showsEmptyState = disabled && msgs.length === 0;
  const hasFailureDetails = isFailed && Boolean(status.error?.trim() || status.log_tail?.trim());
  const failureHint = status.error ? lifecycleErrorHint(status.error, locale, status.error_code) : undefined;
  const failureRecovery = {
    onOpenModels: undefined,
    onOpenRuntimes,
    onOpenApi,
    onRetry: isFailed && !serverOn && !starting && onRetryStart ? onRetryStart : undefined,
  };
  const initialGuidance = showsEmptyState && !model && status.state === "stopped" && !starting && !!onDiscoverModels;
  const actions = modelActions(locale);

  return (
    <div className="chat-log-container">
      <div
        ref={scrollRef}
        role="log"
        aria-live="off"
        aria-label={ct("conversation")}
        onScroll={(event) => {
          const element = event.currentTarget;
          onScrollAtBottomChange(element.scrollTop + element.clientHeight >= element.scrollHeight - 80);
        }}
        className="chat-message-log"
      >
        <div className="chat-message-content">
          {showsEmptyState && (
            <div className="chat-blocked-state">
              <EmptyState
                icon={isFailed ? (
                  <svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true"><circle cx="10" cy="10" r="7" /><path d="M10 7v5M10 13.5h.01" strokeLinecap="round" /></svg>
                ) : (
                  <svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M4.5 5.5a1.6 1.6 0 0 1 1.6-1.6h7.8a1.6 1.6 0 0 1 1.6 1.6v5.4a1.6 1.6 0 0 1-1.6 1.6H8.3L5.8 14V12.5A1.6 1.6 0 0 1 4.5 11V5.5Z" /><path d="M7 7.2h6M7 9.7h3.5" /></svg>
                )}
                title={initialGuidance ? actions.choose : isFailed ? ct("requestFailed") : isStarting ? ct("startingServer") : !model ? modelSettingsLabel ?? ct("openModels") : serverOn ? ct("startingServer") : ct("modelReady")}
                description={initialGuidance ? actions.noModelHint : isFailed ? ct("blockedFailedDescription") : isStarting ? ct("blockedStartingDescription") : !model ? ct("blockedNoModelDescription") : serverOn ? ct("blockedStartingDescription") : ct("blockedStoppedDescription")}
              >
                <div className="app-empty-actions">
                  {initialGuidance && <button type="button" className="app-button app-button--primary min-w-0 max-w-full" onClick={onDiscoverModels}>{actions.find}</button>}
                  {onOpenModels && <button type="button" className="app-button app-button--secondary min-w-0 max-w-full" data-icon="settings" onClick={onOpenModels} disabled={starting || isStarting}>{initialGuidance ? actions.choose : modelSettingsLabel ?? ct("openModels")}</button>}
                  {model && !serverOn && !isFailed && !isStarting && <button type="button" className="app-button app-button--primary" onClick={onStart} disabled={starting}><StableLabel value={ct("startServer")} labels={[ct("startingServer"), ct("startServer")]} /></button>}
                </div>
                {/* The failed launch's own error and log, read where the failure is shown. */}
                {hasFailureDetails && <div className="chat-failure-details"><RuntimeFailureDetails error={status.error} log={status.log_tail} code={status.error_code} hint={failureHint} recovery={failureRecovery} /></div>}
              </EmptyState>
              {start}
            </div>
          )}

          {!disabled && msgs.length === 0 && (
            <div className="chat-empty-conversation">
              <EmptyState
                icon={<svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round"><path d="M4.5 5.5a1.6 1.6 0 0 1 1.6-1.6h7.8a1.6 1.6 0 0 1 1.6 1.6v5.4a1.6 1.6 0 0 1-1.6 1.6H8.3L5.8 14V12.5A1.6 1.6 0 0 1 4.5 11V5.5Z" /><path d="M7 7.2h6M7 9.7h3.5" strokeWidth="1.2" /></svg>}
                title={emptyHeading?.title ?? ct("newConversationTitle")}
                description={emptyHeading?.description ?? ct("newConversationDescription")}
              />
              {start}
            </div>
          )}

          {/* Local preparation retains the previous reply; only show bubble progress
              once the request has installed its new assistant placeholder. */}
          {msgs.map((message, index) => {
            const isLast = index === msgs.length - 1;
            const bubbleProps = {
              message, index, isLast,
              phase: isLast && phase !== 'preparing' ? phase : 'idle' as const,
              inProgress: isLast && replyInProgress,
              copied: copiedIndex === index, expandReasoning, locale, onCopy,
              onEditMessage, editDisabled, onBranchMessage, branchDisabled,
              onRegenerate: isLast ? onRegenerate : undefined,
              onContinue: isLast ? onContinue : undefined,
              regenerateDisabled, onUndoFileChanges, undoDisabled, threadId,
            };
            const bubble = isLast && message.role === "assistant" && streamingDraftStore
              ? <StreamingMessageBubble {...bubbleProps} store={streamingDraftStore} onDraftRendered={onDraftRendered} />
              : <MessageBubble {...bubbleProps} />;
            return <Fragment key={`${message.role}-${index}`}>
              {bubble}
              {message.contextSummary && <ContextSummaryDivider summary={message.contextSummary} locale={locale} />}
            </Fragment>;
          })}

          {hasFailureDetails && !showsEmptyState && (
            <FeedbackBanner tone="error" title={ct("requestFailed")}>
              <RuntimeFailureDetails error={status.error} log={status.log_tail} code={status.error_code} hint={failureHint} recovery={failureRecovery} />
            </FeedbackBanner>
          )}

          {error && (
            <FeedbackBanner tone={errorIsRejection ? "info" : "error"} title={errorIsRejection ? undefined : ct("requestFailed")} onDismiss={onDismissError}>
              <div className="whitespace-pre-wrap break-words">{normalizeDisplayText(error)}</div>
              {canRetry && <button type="button" data-icon="refresh" onClick={onRetry} disabled={!serverOn || !canGenerate || phase !== "idle"} className="app-button app-button--danger app-button--sm mt-2.5">{ct("retry")}</button>}
            </FeedbackBanner>
          )}
          {!error && recoverable && canRetry && (
            <button type="button" data-icon="refresh" onClick={onRetry} disabled={!serverOn || !canGenerate || phase !== "idle"} className="app-button app-button--secondary app-button--sm mt-2.5">{ct("retry")}</button>
          )}
          {!error && recoverable && !canRetry && retryNotice && <p role="status" className="mt-2.5 text-xs ui-color-muted">{retryNotice}</p>}
          {recoverable && retryToolsAction && (
            <div role="status" className="app-card app-card--muted app-card--tight mt-3 text-xs ui-color-muted">
              <p>{retryToolsAction.notice}</p>
              {retryToolsAction.tools && retryToolsAction.tools.length > 0 && (
                <ul className="chat-retry-tools">
                  {retryToolsAction.tools.map((tool, index) => (
                    <li key={`${tool.serverName}:${tool.toolName}:${index}`} className="chat-retry-tools-item">
                      <span>{normalizeDisplayText(tool.serverName)}</span>
                      <code>{normalizeDisplayText(tool.toolName)}</code>
                    </li>
                  ))}
                </ul>
              )}
              <button type="button" data-icon="refresh" onClick={retryToolsAction.onClick} disabled={retryToolsAction.disabled} className="app-button app-button--secondary app-button--sm mt-1.5">{retryToolsAction.label}</button>
            </div>
          )}
        </div>
      </div>
      {showScrollToBottom && msgs.length > 0 && onScrollToBottom && (
        <button
          type="button"
          onClick={onScrollToBottom}
          className="chat-scroll-bottom app-button app-button--secondary app-button--sm"
          aria-label={ct("scrollToBottom")}
          title={ct("scrollToBottom")}
        >
          <svg width="14" height="14" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M10 4v11M5.5 11.5 10 16l4.5-4.5" />
          </svg>
          <span>{ct("scrollToBottom")}</span>
        </button>
      )}
    </div>
  );
}

export default memo(ChatMessageLog);
