import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { useImeEnterGuard } from "@/shared/hooks/useImeEnterGuard";
import { normalizeDisplayText } from "@/shared/lib/displayPaths";
import type { Locale } from "@/shared/i18n/i18nCatalog";
import type { ChatTextKey } from "@/shared/i18n/chatI18n";
import type { PendingBuiltinToolCall, PendingToolCall } from "../../lib/send/chatSendTypes";
import type { ChatToolKeepOffer } from "@/shared/api/chatTools";
import { chatToolCopy, fillToolCopy } from "../../copy/chatToolCopy";
import { diffLines } from "../../lib/tools/toolDiff";

/** Longer contents are cut in the preview; the call itself is unchanged. */
const PREVIEW_LIMIT = 20_000;

const text = (value: unknown) => typeof value === "string" ? value : "";
const clip = (value: string) => value.length > PREVIEW_LIMIT ? `${value.slice(0, PREVIEW_LIMIT)}\n…` : value;

function BuiltinDetails({ pending, locale }: { pending: PendingBuiltinToolCall; locale: Locale }) {
  const copy = chatToolCopy[locale];
  const args = pending.argumentsValue;
  const { request } = pending;
  const diff = useMemo(
    () => pending.toolName === "aiolm_edit_file" ? diffLines(clip(text(args.old_string)), clip(text(args.new_string))) : null,
    [args.new_string, args.old_string, pending.toolName],
  );
  const path = normalizeDisplayText(request.path);
  if (pending.toolName === "aiolm_run_command") {
    return <>
      <p className="chat-tool-approval-field"><span className="ui-color-ink">{copy.approvalFolder}</span><code className="font-mono">{path}</code></p>
      <pre role="region" aria-label={copy.approvalCommand} tabIndex={0} className="chat-tool-arguments font-mono">{normalizeDisplayText(text(args.command))}</pre>
    </>;
  }
  if (pending.toolName === "aiolm_write_file") {
    return <>
      <p className="chat-tool-approval-field"><span className="ui-color-ink">{request.exists ? copy.approvalReplace : copy.approvalCreate}</span><code className="font-mono">{path}</code></p>
      <pre role="region" aria-label={copy.approvalContent} tabIndex={0} className="chat-tool-arguments font-mono">{normalizeDisplayText(clip(text(args.content)))}</pre>
    </>;
  }
  if (diff) {
    return <>
      <p className="chat-tool-approval-field"><code className="font-mono">{path}</code></p>
      <pre role="region" aria-label={copy.approvalChange} tabIndex={0} className="chat-tool-arguments chat-tool-diff font-mono">
        {diff.map((line, index) => (
          <span key={index} className={`chat-tool-diff-line is-${line.kind}`}>
            <span aria-hidden="true">{line.kind === "added" ? "+ " : line.kind === "removed" ? "- " : "  "}</span>
            {normalizeDisplayText(line.text)}{"\n"}
          </span>
        ))}
      </pre>
    </>;
  }
  return <p className="chat-tool-approval-field"><code className="font-mono">{path}</code></p>;
}

function keepRule(offer: ChatToolKeepOffer, locale: Locale): string {
  const copy = chatToolCopy[locale];
  if (offer.kind === "read_folder") return fillToolCopy(copy.keepReadFolder, { path: normalizeDisplayText(offer.path) });
  return fillToolCopy(offer.exact ? copy.keepCommandExact : copy.keepCommandPrefix, { prefix: normalizeDisplayText(offer.prefix) });
}

/**
 * Declines the call with what the model should do instead. The model receives
 * the declined call together with the instruction as the next message.
 */
function InstructionForm({ locale, enterToSend, disabled = false, onSubmit, onCancel }: {
  locale: Locale;
  enterToSend: boolean;
  disabled?: boolean;
  onSubmit: (text: string) => void;
  onCancel: () => void;
}) {
  const copy = chatToolCopy[locale];
  const [text, setText] = useState("");
  const fieldRef = useRef<HTMLTextAreaElement>(null);
  const id = useId();
  useEffect(() => { fieldRef.current?.focus(); }, []);
  const submit = () => { if (!disabled && text.trim()) onSubmit(text); };
  const handleEscape = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation();
    onCancel();
  };
  const ime = useImeEnterGuard<HTMLTextAreaElement>(text, (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Escape") {
      handleEscape(event);
      return;
    }
    if (event.key !== "Enter" || event.shiftKey || event.altKey) return;
    if (event.ctrlKey || event.metaKey || enterToSend) {
      event.preventDefault();
      submit();
    }
  });
  return (
    <form
      className="chat-tool-instruct"
      onSubmit={(event) => { event.preventDefault(); submit(); }}
    >
      <label htmlFor={`${id}-field`} className="ui-color-ink">{copy.instructLabel}</label>
      <textarea
        ref={fieldRef}
        id={`${id}-field`}
        rows={2}
        value={text}
        onChange={(event) => setText(event.target.value)}
        placeholder={copy.instructPlaceholder}
        aria-describedby={`${id}-hint`}
        className="app-input chat-tool-instruct-field"
        {...ime}
      />
      <p id={`${id}-hint`} className="chat-tool-approval-note">{copy.instructHint}</p>
      <div className="chat-tool-approval-actions">
        <button type="submit" disabled={disabled || !text.trim()} onKeyDown={handleEscape} className="app-button app-button--primary app-button--sm">{copy.instructSend}</button>
        <button type="button" onClick={onCancel} onKeyDown={handleEscape} className="app-button app-button--secondary app-button--sm">{copy.instructCancel}</button>
      </div>
    </form>
  );
}

/** The card a tool call waits on; approving it here still asks the system once more. */
export default function ChatToolApprovalCard({ pending, locale, ct, onApprove, onReject, onRejectWithInstruction, enterToSend = true }: {
  pending: PendingToolCall;
  locale: Locale;
  ct: (key: ChatTextKey) => string;
  onApprove: (keep?: boolean) => void;
  onReject: () => void;
  /** Absent while no message can be sent, such as when no model is loaded. */
  onRejectWithInstruction?: (text: string) => void;
  enterToSend?: boolean;
}) {
  const copy = chatToolCopy[locale];
  const builtin = pending.kind === "builtin" ? pending : null;
  const keep = builtin?.request.keep;
  const mcp = pending.kind === "builtin" ? null : pending;
  const [instructing, setInstructing] = useState(false);
  const openRef = useRef<HTMLButtonElement>(null);
  const closeInstruction = () => {
    setInstructing(false);
    requestAnimationFrame(() => openRef.current?.focus());
  };
  return (
    <div className="chat-tool-approval app-card app-card--warning app-card--tight text-xs ui-color-warning-ink" role="alert">
      {builtin ? <>
        <div className="chat-tool-approval-heading">
          <span className="font-semibold">{copy.approvalTitle}</span>
          <span className="ui-color-ink">{copy.toolNames[builtin.toolName] ?? builtin.toolName}</span>
          {builtin.request.outside && <span className="chat-tool-outside">{copy.approvalOutside}</span>}
        </div>
        <BuiltinDetails pending={builtin} locale={locale} />
        {keep && <p className="chat-tool-approval-note" id={`chat-tool-keep-${pending.call.id}`}>{fillToolCopy(copy.keepScope, { rule: keepRule(keep, locale) })}</p>}
        <p className="chat-tool-approval-note">{copy.approvalNative}</p>
      </> : mcp && <>
        <div className="font-semibold">{ct("mcpApprovalRequired")}</div>
        <div className="chat-tool-approval-mcp mt-1">
          <span className="ui-color-ink">{normalizeDisplayText(mcp.serverName)}</span>
          <code className="font-mono">{normalizeDisplayText(mcp.toolName)}</code>
        </div>
        <pre role="region" aria-label={ct("mcpApprovalRequired")} tabIndex={0} className="chat-tool-arguments font-mono">{normalizeDisplayText(JSON.stringify(mcp.argumentsValue, null, 2))}</pre>
      </>}
      <div className="chat-tool-approval-actions">
        <button type="button" onClick={() => onApprove()} className={`app-button app-button--sm ${instructing && onRejectWithInstruction ? "app-button--secondary" : "app-button--primary"}`}>{ct("approveTool")}</button>
        {keep && <button type="button" onClick={() => onApprove(true)} aria-describedby={`chat-tool-keep-${pending.call.id}`} className="app-button app-button--secondary app-button--sm">{copy.keepAllow}</button>}
        <button type="button" data-icon="close" onClick={onReject} className="app-button app-button--secondary app-button--sm">{ct("rejectTool")}</button>
        {onRejectWithInstruction && !instructing && <button ref={openRef} type="button" onClick={() => setInstructing(true)} className="app-button app-button--ghost app-button--sm">{copy.instructOpen}</button>}
      </div>
      {instructing && <InstructionForm locale={locale} enterToSend={enterToSend} disabled={!onRejectWithInstruction} onSubmit={(text) => onRejectWithInstruction?.(text)} onCancel={closeInstruction} />}
    </div>
  );
}
