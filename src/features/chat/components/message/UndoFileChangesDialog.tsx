import ConfirmDialog from "@/shared/components/feedback/ConfirmDialog";
import type { Locale } from "@/shared/i18n/i18nCatalog";
import { normalizeDisplayPath } from "@/shared/lib/displayPaths";
import { chatUndoCopy } from "../../copy/chatUndoCopy";
import type { ChatUndoState } from "../../hooks/conversation/useChatUndo";

/**
 * The files undoing a reply would touch and what happens to each. Files
 * changed since the reply are kept unless the user chooses to overwrite them.
 */
export default function UndoFileChangesDialog({ locale, undo }: { locale: Locale; undo: ChatUndoState }) {
  const copy = chatUndoCopy[locale];
  const { files } = undo;
  const changed = files?.some((file) => file.state === "changed") ?? false;
  // Undoing drops the saved copies, so a file left alone now cannot be put back later.
  const keeps = files?.some((file) => file.state === "unsaved" || file.state === "unavailable" || (file.state === "changed" && !undo.overwrite)) ?? false;
  const actionable = files?.some((file) => file.state === "ready" || (file.state === "changed" && undo.overwrite)) ?? false;
  return (
    <ConfirmDialog
      open={undo.index !== null}
      title={copy.title}
      scrollableDescription
      tone="primary"
      confirmIcon="reset"
      confirmLabel={copy.confirm}
      cancelLabel={copy.cancel}
      busy={undo.busy}
      confirmDisabled={!actionable}
      onConfirm={() => { void undo.confirm(); }}
      onCancel={undo.cancel}
      description={
        <div className="chat-undo">
          <p>{copy.intro}</p>
          {files === null
            ? <p role="status">{copy.loading}</p>
            : files.length === 0 || files.every((file) => file.state === "current")
              ? <p role="status">{copy.nothing}</p>
              : <ul className="chat-undo-files">
                  {files.map((file) => (
                    <li key={file.path} className={`chat-undo-file is-${file.state}`}>
                      <code>{normalizeDisplayPath(file.path)}</code>
                      <span>{file.created && file.state === "ready" ? copy.created : copy.states[file.state]}</span>
                    </li>
                  ))}
                </ul>}
          {changed && (
            <label className="chat-undo-overwrite">
              <input type="checkbox" checked={undo.overwrite} disabled={undo.busy} onChange={(event) => undo.setOverwrite(event.target.checked)} />
              <span>{copy.overwrite}<small>{copy.overwriteHint}</small></span>
            </label>
          )}
          {actionable && keeps && <p className="chat-undo-note">{copy.keptNote}</p>}
          <p className="chat-undo-note">{copy.commandsNote}</p>
          {undo.error && <p className="chat-undo-error" role="alert">{undo.error}</p>}
        </div>
      }
    />
  );
}
