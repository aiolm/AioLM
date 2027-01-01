import { useState } from "react";
import type { ChatToolAccessMode } from "@/shared/api/chatTools";
import { isIpcErrorKind } from "@/shared/api/ipcError";
import { openPath } from "@/shared/api/openTargets";
import type { Locale } from "@/shared/i18n/i18nCatalog";
import { normalizeDisplayPath } from "@/shared/lib/displayPaths";
import { chatInteractionCopy } from "../../copy/chatInteractionCopy";
import { chatToolCopy, fillToolCopy } from "../../copy/chatToolCopy";
import { chatProjectCopy, describeProjectFiles, fillProjectCopy } from "../../copy/chatProjectCopy";
import RowMenu from "@/shared/components/controls/RowMenu";
import Icon from "@/shared/components/display/Icon";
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
        <Icon name="folder" size={15} />
        <span>{info.name}</span>
      </button>
      <RowMenu label={copy.accessLabel} trigger={{
        title: copy.accessHint,
        className: `chat-status-item chat-status-mode is-${info.mode}`,
        content: <>
          <Icon name="key" size={15} />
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
      <Icon name="file" size={15} />
      <span>{copy.instructionsLabel}: {info.instructions ? copy.instructionsOn : copy.instructionsOff}</span>
    </>,
  }} items={[{
    kind: "check" as const, id: "instructions", label: copy.useInstructions, hint,
    checked: info.instructions, disabled: workspace.busy,
    onSelect: () => { void workspace.setInstructions(!info.instructions); },
  }]} />;
}
