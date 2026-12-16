import { useMemo } from "react";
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

/** The card a tool call waits on; approving it here still asks the system once more. */
export default function ChatToolApprovalCard({ pending, locale, ct, onApprove, onReject }: {
  pending: PendingToolCall;
  locale: Locale;
  ct: (key: ChatTextKey) => string;
  onApprove: (keep?: boolean) => void;
  onReject: () => void;
}) {
  const copy = chatToolCopy[locale];
  const builtin = pending.kind === "builtin" ? pending : null;
  const keep = builtin?.request.keep;
  const mcp = pending.kind === "builtin" ? null : pending;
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
        <button type="button" onClick={() => onApprove()} className="app-button app-button--primary app-button--sm">{ct("approveTool")}</button>
        {keep && <button type="button" onClick={() => onApprove(true)} aria-describedby={`chat-tool-keep-${pending.call.id}`} className="app-button app-button--secondary app-button--sm">{copy.keepAllow}</button>}
        <button type="button" data-icon="close" onClick={onReject} className="app-button app-button--secondary app-button--sm">{ct("rejectTool")}</button>
      </div>
    </div>
  );
}
