import { useState } from "react";
import type { ChatToolAccessMode } from "@/shared/api/chatTools";
import { isIpcErrorKind } from "@/shared/api/ipcError";
import { openPath } from "@/shared/api/openTargets";
import type { Locale } from "@/shared/i18n/i18nCatalog";
import { normalizeDisplayPath } from "@/shared/lib/displayPaths";
import { chatInteractionCopy } from "../../copy/chatInteractionCopy";
import { chatToolCopy, fillToolCopy } from "../../copy/chatToolCopy";
import { chatProjectCopy, describeProjectFiles, fillProjectCopy } from "../../copy/chatProjectCopy";
import RowMenu from "../sidebar/RowMenu";
import { FolderIcon } from "../sidebar/ProjectGroup";
import type { ChatWorkspaceState } from "../../hooks/tools/useChatWorkspace";

const MODES: ChatToolAccessMode[] = ["ask", "workspace", "full"];

/**
 * One line under the composer for a conversation in a project: the folder
 * it works in, how freely its tools run there, and whether the folder's own
 * instructions and skills guide it (shown once the folder has any). Each
 * item is also the control that changes it. Web search lives in the
 * composer's + menu.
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
      <FolderInstructions locale={locale} workspace={workspace} />
      {error && <span className="chat-status-error" role="status">{error}</span>}
    </div>
  );
}

/**
 * Whether the project folder's AGENTS.md (or CLAUDE.md) and `.agents/skills`
 * guide the conversation. Hidden while the folder has none and it is off.
 */
function FolderInstructions({ locale, workspace }: { locale: Locale; workspace: ChatWorkspaceState }) {
  const copy = chatProjectCopy[locale];
  const { info } = workspace;
  if (!info) return null;
  const offered = describeProjectFiles(locale, info.projectFiles);
  if (!offered && !info.instructions) return null;
  const hint = offered ? fillProjectCopy(copy.useInstructionsHint, { files: offered }) : copy.offersNothing;
  return <RowMenu label={copy.instructionsLabel} trigger={{
    title: hint,
    className: `chat-status-item chat-status-instructions${info.instructions ? " is-on" : ""}`,
    content: <>
      <svg width="12" height="12" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M5.5 2.8h6.2l3.8 3.8v10.6H5.5V2.8Z" /><path d="M11.5 2.8v4h4M8 10.5h5M8 13.5h3.5" /></svg>
      <span>{copy.instructionsLabel}: {info.instructions ? copy.instructionsOn : copy.instructionsOff}</span>
    </>,
  }} items={[{
    kind: "check" as const, id: "instructions", label: copy.useInstructions, hint,
    checked: info.instructions, disabled: workspace.busy,
    onSelect: () => { void workspace.setInstructions(!info.instructions); },
  }]} />;
}
