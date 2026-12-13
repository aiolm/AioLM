import { useState } from "react";
import type { ChatToolAccessMode } from "../../shared/api/chatTools";
import { isIpcErrorKind } from "../../shared/api/ipcError";
import { openPath } from "../../shared/api/openTargets";
import type { Locale } from "../../shared/i18n/i18nCatalog";
import { normalizeDisplayPath } from "../../shared/lib/displayPaths";
import { chatInteractionCopy } from "./copy/chatInteractionCopy";
import { chatToolCopy, fillToolCopy } from "./copy/chatToolCopy";
import RowMenu from "./sidebar/RowMenu";
import { FolderIcon } from "./sidebar/ProjectGroup";
import type { ChatWorkspaceState } from "./tools/useChatWorkspace";

const MODES: ChatToolAccessMode[] = ["ask", "workspace", "full"];

/**
 * One line under the composer for a conversation in a project: the folder
 * it works in and how freely its tools run there. Each item is also the
 * control that changes it. Web search lives in the composer's + menu.
 */
export default function ChatStatusBar({ locale, workspace }: { locale: Locale; workspace: ChatWorkspaceState }) {
  const copy = chatToolCopy[locale];
  const [openError, setOpenError] = useState<string | null>(null);
  const { info } = workspace;
  const error = workspace.error === "declined" ? copy.modeDeclined
    : workspace.error ? fillToolCopy(copy.folderFailed, { error: workspace.error.message }) : openError;
  if (!info) return null;

  return (
    <div className="chat-status-bar" role="group" aria-label={copy.statusLabel}>
      <button type="button" className="chat-status-item" title={fillToolCopy(copy.statusOpenFolder, { path: normalizeDisplayPath(info.path) })}
        onClick={() => {
          setOpenError(null);
          void openPath(info.path).catch((caught: unknown) => {
            if (isIpcErrorKind(caught, "denied")) return;
            setOpenError(isIpcErrorKind(caught, "not_found") ? chatInteractionCopy[locale].fileNotFound : chatInteractionCopy[locale].fileOpenFailed);
          });
        }}>
        <FolderIcon />
        <span>{info.name}</span>
      </button>
      <RowMenu label={copy.accessLabel} trigger={{
        title: copy.accessHint,
        className: `chat-status-item chat-status-mode is-${info.mode}`,
        content: <>
          <svg width="12" height="12" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round" aria-hidden="true"><path d="M10 2.8 16 5v4.6c0 3.6-2.5 6.4-6 7.6-3.5-1.2-6-4-6-7.6V5l6-2.2Z" /></svg>
          <span className="sr-only">{copy.accessLabel}: </span><span>{copy.modes[info.mode]}</span>
        </>,
      }} items={MODES.map((mode) => ({
        kind: "radio" as const, id: mode, label: copy.modes[mode], hint: copy.modeHints[mode], checked: info.mode === mode,
        disabled: workspace.busy, onSelect: () => { if (mode !== info.mode) void workspace.setMode(mode); },
      }))} />
      {error && <span className="chat-status-error" role="status">{error}</span>}
    </div>
  );
}
