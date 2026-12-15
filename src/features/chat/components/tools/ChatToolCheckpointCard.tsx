import { normalizeDisplayText } from "@/shared/lib/displayPaths";
import type { Locale } from "@/shared/i18n/i18nCatalog";
import type { PausedToolCheckpoint } from "../../lib/send/chatSendTypes";
import { chatToolCopy, fillToolCopy } from "../../copy/chatToolCopy";

function loopSummary(checkpoint: PausedToolCheckpoint, locale: Locale): string {
  const copy = chatToolCopy[locale];
  const tool = checkpoint.toolName
    ? (copy.toolNames[checkpoint.toolName] ?? normalizeDisplayText(checkpoint.toolName))
    : copy.mcpTool;
  const count = checkpoint.loopCount ?? checkpoint.roundsCompleted;
  switch (checkpoint.loopKind) {
    case "repeated_failure":
      return fillToolCopy(copy.checkpointLoopRepeatedFailure, { tool, count });
    case "tool_error_streak":
      return fillToolCopy(copy.checkpointLoopErrorStreak, { tool, count });
    case "no_progress_repeat":
      return fillToolCopy(copy.checkpointLoopNoProgress, { tool, count });
    case "no_progress_cycle":
    default:
      return copy.checkpointLoopCycle;
  }
}

/**
 * Inline checkpoint card shown above the composer when a turn pauses after
 * hitting its round limit or a detected tool loop, preserving full context.
 */
export default function ChatToolCheckpointCard({ checkpoint, locale, onContinue, onWrapUp, onDismiss }: {
  checkpoint: PausedToolCheckpoint;
  locale: Locale;
  onContinue: () => void;
  onWrapUp: () => void;
  onDismiss: () => void;
}) {
  const copy = chatToolCopy[locale];
  const isLoop = checkpoint.reason === "loop_detected";
  const continueLabel = isLoop
    ? copy.checkpointContinueAnyway
    : checkpoint.continueRounds > 0
      ? fillToolCopy(copy.checkpointContinueRounds, { count: checkpoint.continueRounds })
      : copy.checkpointContinue;

  return (
    <div className="chat-tool-approval app-card app-card--warning app-card--tight text-xs ui-color-warning-ink" role="alert">
      <div className="chat-tool-approval-heading">
        <span className="font-semibold">
          {isLoop
            ? copy.checkpointLoopTitle
            : fillToolCopy(copy.checkpointRoundTitle, { count: checkpoint.roundsCompleted })}
        </span>
      </div>
      <p className="chat-tool-approval-note">
        {isLoop ? loopSummary(checkpoint, locale) : copy.checkpointRoundBody}
      </p>
      {isLoop && checkpoint.detail && (
        <p className="chat-tool-approval-field">
          <code className="font-mono">{normalizeDisplayText(checkpoint.detail)}</code>
        </p>
      )}
      <div className="chat-tool-approval-actions">
        {isLoop ? (
          <>
            <button type="button" onClick={onWrapUp} className="app-button app-button--primary app-button--sm">
              {copy.checkpointWrapUp}
            </button>
            <button type="button" onClick={onContinue} className="app-button app-button--secondary app-button--sm">
              {continueLabel}
            </button>
          </>
        ) : (
          <>
            <button type="button" onClick={onContinue} className="app-button app-button--primary app-button--sm">
              {continueLabel}
            </button>
            <button type="button" onClick={onWrapUp} className="app-button app-button--secondary app-button--sm">
              {copy.checkpointWrapUp}
            </button>
          </>
        )}
        <button type="button" data-icon="close" onClick={onDismiss} className="app-button app-button--secondary app-button--sm">
          {copy.checkpointStop}
        </button>
      </div>
    </div>
  );
}
