import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { chatFileChanges, type ChatFileChange } from "@/shared/api/chatTools";
import type { Locale } from "@/shared/i18n/i18nCatalog";
import { normalizeDisplayPath } from "@/shared/lib/displayPaths";
import { chatFileChangesCopy, type ChatFileChangesCopy } from "../../copy/chatFileChangesCopy";
import { chatUndoCopy, fillUndoCopy } from "../../copy/chatUndoCopy";
import { diffFile, type FileDiff } from "../../lib/tools/fileDiff";
import type { DiffLine } from "../../lib/tools/toolDiff";

type DiffMode = "unified" | "split";

interface SplitRow {
  before?: DiffLine;
  after?: DiffLine;
}

function splitRows(lines: DiffLine[]): SplitRow[] {
  const rows: SplitRow[] = [];
  let removed: DiffLine[] = [];
  let added: DiffLine[] = [];
  const flush = () => {
    const count = Math.max(removed.length, added.length);
    for (let index = 0; index < count; index += 1) {
      rows.push({ before: removed[index], after: added[index] });
    }
    removed = [];
    added = [];
  };
  for (const line of lines) {
    if (line.kind === "same") {
      flush();
      rows.push({ before: line, after: line });
    } else if (line.kind === "removed") {
      removed.push(line);
    } else {
      added.push(line);
    }
  }
  flush();
  return rows;
}

function sign(line: DiffLine): string {
  return line.kind === "added" ? "+" : line.kind === "removed" ? "−" : " ";
}

function stateLabel(line: DiffLine, copy: ChatFileChangesCopy): string {
  return line.kind === "added" ? copy.added : line.kind === "removed" ? copy.removed : "";
}

function DiffCell({ line, copy }: { line?: DiffLine; copy: ChatFileChangesCopy }) {
  if (!line) return <td className="chat-file-diff-cell is-empty" />;
  return (
    <td className={`chat-file-diff-cell is-${line.kind}`}>
      <span className="chat-file-diff-sign" aria-hidden="true">{sign(line)}</span>
      <span className="sr-only">{stateLabel(line, copy)}</span>
      <code>{line.text || "\u200b"}</code>
    </td>
  );
}

function DiffView({ diff, mode, copy }: { diff: FileDiff; mode: DiffMode; copy: ChatFileChangesCopy }) {
  if (mode === "unified") {
    return (
      <pre role="region" aria-label={copy.unified} tabIndex={0} className="chat-file-diff chat-tool-diff font-mono">
        <code>
          {diff.lines.map((line, index) => (
            <span key={index} className={`chat-tool-diff-line is-${line.kind}`}>
              <span aria-hidden="true">{sign(line)} </span>
              <span className="sr-only">{stateLabel(line, copy)} </span>
              {line.text || "\u200b"}{"\n"}
            </span>
          ))}
        </code>
      </pre>
    );
  }
  const rows = splitRows(diff.lines);
  return (
    <div className="chat-file-diff-split" role="region" aria-label={copy.split} tabIndex={0}>
      <table className="chat-file-diff-table">
        <thead><tr><th scope="col">{copy.before}</th><th scope="col">{copy.current}</th></tr></thead>
        <tbody>
          {rows.map((row, index) => (
            <tr key={index}><DiffCell line={row.before} copy={copy} /><DiffCell line={row.after} copy={copy} /></tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function FileChangeDetails({ file, diff, mode, copy }: {
  file: ChatFileChange;
  diff: FileDiff | null;
  mode: DiffMode;
  copy: ChatFileChangesCopy;
}) {
  const statusLabel = file.created && file.state === "ready"
    ? copy.created
    : file.created
      ? `${copy.created} · ${copy.states[file.state]}`
      : copy.states[file.state];
  return (
    <details className="chat-file-change">
      <summary>
        <code className="chat-file-change-path">{normalizeDisplayPath(file.path)}</code>
        {/* Every file of this card was changed by this response, so only the exceptions are named. */}
        <span className={file.state === "ready" && !file.created ? "sr-only" : "chat-file-change-state"}>{statusLabel}</span>
        {diff && <span className="chat-file-change-stats">{diff.wholeReplacement ? "+? −?" : <>{diff.additions > 0 && <span className="is-added">{`+${diff.additions}`}</span>}{" "}{diff.deletions > 0 && <span className="is-removed">{`−${diff.deletions}`}</span>}</>}</span>}
      </summary>
      <div className="chat-file-change-body">
        {diff ? <>
          {diff.truncated && <p className="chat-file-change-note">{copy.truncated}</p>}
          {diff.wholeReplacement && <p className="chat-file-change-note">{copy.wholeReplacement}</p>}
          <DiffView diff={diff} mode={mode} copy={copy} />
        </> : <p className="chat-file-change-note">{file.state === "ready" ? copy.binaryUnavailable : copy.unavailable}</p>}
      </div>
    </details>
  );
}

const errorMessage = (caught: unknown) => caught instanceof Error ? caught.message : String(caught);

/** A reply's file changes, with undo kept beside the comparison card. */
export default function ChatFileChangesCard({ threadId, turnId, locale, autoLoad = false, isLast = true, onUndo, undoDisabled = false }: {
  threadId: string;
  turnId: string;
  locale: Locale;
  autoLoad?: boolean;
  isLast?: boolean;
  onUndo: () => void;
  undoDisabled?: boolean;
}) {
  const copy = chatFileChangesCopy[locale];
  const [files, setFiles] = useState<ChatFileChange[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [mode, setMode] = useState<DiffMode>("unified");
  const request = useRef(0);
  const loadingRef = useRef(false);
  const hasLoadedRef = useRef(false);
  const openRef = useRef(false);

  const load = useCallback((silent = false) => {
    if (loadingRef.current) return;
    loadingRef.current = true;
    const id = ++request.current;
    if (!silent) setLoading(true);
    setError(null);
    void chatFileChanges(threadId, turnId).then(
      (data) => {
        if (request.current !== id) return;
        hasLoadedRef.current = true;
        setFiles(data);
      },
      (caught: unknown) => {
        if (request.current !== id) return;
        setError(errorMessage(caught));
      },
    ).finally(() => {
      if (request.current !== id) return;
      loadingRef.current = false;
      setLoading(false);
    });
  }, [threadId, turnId]);

  useEffect(() => {
    request.current += 1;
    loadingRef.current = false;
    hasLoadedRef.current = false;
    setFiles(null);
    setError(null);
    setLoading(false);
    setMode("unified");
  }, [threadId, turnId]);

  useEffect(() => {
    if (autoLoad) load();
  }, [autoLoad, load]);

  useEffect(() => () => { request.current += 1; }, []);

  const compared = useMemo(() => {
    const diffs = new Map<string, FileDiff>();
    let additions = 0;
    let deletions = 0;
    let hasApproximate = false;
    for (const file of files ?? []) {
      if (!file.comparison) continue;
      const diff = diffFile(file.comparison.before ?? "", file.comparison.current);
      diffs.set(file.path, diff);
      if (diff.wholeReplacement) hasApproximate = true;
      else {
        additions += diff.additions;
        deletions += diff.deletions;
      }
    }
    return { diffs, additions, deletions, hasApproximate };
  }, [files]);

  let summary = copy.pending;
  if (error) summary = fillUndoCopy(copy.error, { error });
  else if (loading && files === null) summary = copy.loading;
  else if (files) {
    if (files.length === 0) summary = copy.noChanges;
    else if (compared.diffs.size !== files.length || compared.hasApproximate) summary = fillUndoCopy(copy.summaryUnavailable, { count: files.length });
    else summary = fillUndoCopy(copy.summary, { count: files.length, added: compared.additions, removed: compared.deletions });
  }

  return (
    <section className="chat-file-changes" aria-label={copy.title}>
      <details className="chat-file-changes-details" open={isLast} onToggle={(event) => {
        openRef.current = event.currentTarget.open;
        if (event.currentTarget.open) {
          load(hasLoadedRef.current);
        } else {
          request.current += 1;
          loadingRef.current = false;
          setLoading(false);
        }
      }}>
        <summary className="chat-file-changes-summary">
          <span>{copy.title}</span>
          <span className="chat-file-changes-summary-meta">{summary}</span>
        </summary>
        <div className="chat-file-changes-body">
          {error ? <div className="chat-file-changes-error">
            <p role="alert">{fillUndoCopy(copy.error, { error })}</p>
            <button type="button" className="app-button app-button--secondary app-button--sm" data-icon="refresh" onClick={() => load(false)}>{copy.retry}</button>
          </div> : files === null ? <p role="status">{copy.loading}</p> : files.length === 0 ? <p>{copy.noChanges}</p> : <>
            <p className="chat-file-changes-baseline">{copy.baseline}</p>
            {compared.diffs.size > 0 && <div className="app-tab-list" role="group" aria-label={copy.viewMode}>
              <button type="button" className="app-tab" aria-pressed={mode === "unified"} onClick={() => setMode("unified")}>{copy.unified}</button>
              <button type="button" className="app-tab" aria-pressed={mode === "split"} onClick={() => setMode("split")}>{copy.split}</button>
            </div>}
            <ul className="chat-file-change-list">
              {files.map((file) => <li key={file.path}><FileChangeDetails file={file} diff={compared.diffs.get(file.path) ?? null} mode={mode} copy={copy} /></li>)}
            </ul>
          </>}
        </div>
      </details>
      <div className="chat-file-changes-actions">
        <button type="button" className="app-button app-button--secondary app-button--sm" data-icon="reset" title={!isLast ? copy.undoScopeHint : undefined} disabled={undoDisabled} onClick={onUndo}>{chatUndoCopy[locale].action}</button>
      </div>
    </section>
  );
}
