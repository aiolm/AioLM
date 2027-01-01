import { useEffect, useState } from "react";
import type { ChatToolActivity } from "@/shared/api/types/conversations";
import type { Locale } from "@/shared/i18n/i18nCatalog";
import Icon, { type IconName } from "@/shared/components/display/Icon";
import { normalizeDisplayText } from "@/shared/lib/displayPaths";
import ChatMarkdown from "../message/ChatMarkdown";
import FileReference from "../message/FileReference";
import ReasoningBlock from "../message/ReasoningBlock";
import { chatToolCopy, fillToolCopy } from "../../copy/chatToolCopy";

export function formatToolDuration(ms: number): string {
  if (ms < 1000) return `${Math.max(0, Math.round(ms))}ms`;
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds < 10 ? seconds.toFixed(1) : Math.round(seconds)}s`;
  const minutes = Math.floor(seconds / 60);
  return `${minutes}m ${Math.round(seconds % 60)}s`;
}

/** Counts up while a call runs; the timer exists only for a running row. */
function Elapsed({ since }: { since: number }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  return <span className="chat-tool-row-time">{formatToolDuration(now - since)}</span>;
}

function toolLabel(row: ChatToolActivity, locale: Locale): string {
  const copy = chatToolCopy[locale];
  if (row.source === "skill") return copy.readSkill;
  if (row.source === "mcp") return copy.mcpTool;
  return copy.toolNames[row.name] ?? row.name;
}

function toolIcon(row: ChatToolActivity): IconName {
  if (row.source === "skill") return "book";
  if (row.source === "mcp") return "plug";
  if (/command/.test(row.name)) return "terminal";
  if (/web|fetch|search_web/.test(row.name)) return "globe";
  if (/write|edit/.test(row.name)) return "edit";
  if (/list|folder|directory/.test(row.name)) return "folder";
  if (/find|grep|search/.test(row.name)) return "search";
  return "file";
}

function ToolRow({ row, locale, expandReasoning = false }: { row: ChatToolActivity; locale: Locale; expandReasoning?: boolean }) {
  const copy = chatToolCopy[locale];
  const running = row.status === "running";
  const detail = !!(row.output || row.error || row.files?.length || row.links?.length);
  const meta = <>
    {typeof row.exitCode === "number" && <span className={row.exitCode === 0 ? "" : "ui-color-danger"}>{fillToolCopy(copy.exitCode, { code: row.exitCode })}</span>}
    {running && row.startedAt !== undefined
      ? <Elapsed since={row.startedAt} />
      : typeof row.durationMs === "number" && <span className="chat-tool-row-time">{formatToolDuration(row.durationMs)}</span>}
  </>;
  const summary = (
    <>
      <Icon name={toolIcon(row)} size={16} className={`chat-tool-row-icon is-${row.status}`} />
      <span className="chat-tool-row-name">{toolLabel(row, locale)}</span>
      {row.summary && <code className="chat-tool-row-summary" title={normalizeDisplayText(row.summary)}>{normalizeDisplayText(row.summary)}</code>}
      <span className="chat-tool-row-meta">
        {row.status !== "done" && <span className={`chat-tool-row-state is-${row.status}`}>{copy.status[row.status]}</span>}
        {meta}
      </span>
    </>
  );
  return (
    <li className={`chat-tool-row is-${row.status}`}>
      {row.reasoning && <ReasoningBlock reasoning={row.reasoning} expandReasoning={expandReasoning} locale={locale} />}
      {row.note && <div className="chat-tool-note"><ChatMarkdown source={row.note} locale={locale} /></div>}
      {detail ? (
        <details className="chat-tool-row-details">
          <summary className="chat-tool-row-head">{summary}</summary>
          <div className="chat-tool-row-body">
            {row.files?.length ? (
              <ul className="chat-tool-row-files">
                {row.files.map((file) => <li key={file}><FileReference path={file} code locale={locale}>{normalizeDisplayText(file)}</FileReference></li>)}
              </ul>
            ) : null}
            {row.links?.length ? (
              <div className="chat-tool-row-links">
                <div className="chat-tool-row-label">{copy.sources}</div>
                <ul>
                  {row.links.map((link) => <li key={link.url}><a href={link.url} title={link.url} target="_blank" rel="noreferrer">{normalizeDisplayText(link.title)}</a></li>)}
                </ul>
              </div>
            ) : null}
            {row.error && <p className="chat-tool-row-error ui-color-danger">{normalizeDisplayText(row.error)}</p>}
            {row.output && <pre className="chat-tool-row-output font-mono" role="region" tabIndex={0} aria-label={copy.output}>{normalizeDisplayText(row.output)}</pre>}
          </div>
        </details>
      ) : <div className="chat-tool-row-head">{summary}</div>}
    </li>
  );
}

/**
 * A reply's work log: its tool calls in the order they ran, one line each.
 * While the turn runs the steps stay open; once it ends they fold into a
 * single "N steps · 1m 3s" line that opens them again.
 */
export default function ChatToolActivityList({ tools, locale, active = false, expandReasoning = false }: { tools: ChatToolActivity[]; locale: Locale; active?: boolean; expandReasoning?: boolean }) {
  const copy = chatToolCopy[locale];
  const working = active || tools.some((row) => row.status === "running" || row.status === "waiting");
  const hasReasoning = tools.some((row) => !!row.reasoning);
  const [userToggled, setUserToggled] = useState<boolean | null>(null);
  const open = userToggled ?? (expandReasoning && hasReasoning);
  const total = tools.reduce((sum, row) => sum + (row.durationMs ?? 0), 0);
  const failed = tools.filter((row) => row.status === "failed" || row.status === "rejected").length;
  const list = (
    <ul className="chat-tools" aria-label={copy.workLog}>
      {tools.map((row) => <ToolRow key={row.id} row={row} locale={locale} expandReasoning={expandReasoning} />)}
    </ul>
  );
  if (working) return <div className="chat-work-log is-working">{list}</div>;
  return (
    <div className={`chat-work-log${open ? " is-open" : ""}`}>
      <button type="button" className="chat-work-summary" aria-expanded={open} onClick={() => setUserToggled(!open)}>
        <Icon name="right" size={16} className="chat-work-caret" />
        <span>{fillToolCopy(copy.workSteps, { count: tools.length })}</span>
        {total > 0 && <span className="chat-work-time">{formatToolDuration(total)}</span>}
        {failed > 0 && <span className="chat-work-failed">{fillToolCopy(copy.workFailed, { count: failed })}</span>}
      </button>
      {open && list}
    </div>
  );
}
