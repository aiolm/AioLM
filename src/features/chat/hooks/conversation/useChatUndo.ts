import { useCallback, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { chatUndo, chatUndoPreview, type ChatUndoFile } from "@/shared/api/chatTools";
import { isIpcErrorKind } from "@/shared/api/ipcError";
import type { ChatHistoryMessage } from "@/shared/api/types/conversations";
import type { Locale } from "@/shared/i18n/i18nCatalog";
import { chatUndoCopy, fillUndoCopy } from "../../copy/chatUndoCopy";

export interface ChatUndoState {
  /** The reply being undone; `null` while no undo is open. */
  index: number | null;
  /** What undo would do to each file; `null` while it is being read. */
  files: ChatUndoFile[] | null;
  overwrite: boolean;
  busy: boolean;
  error: string | null;
  /** Stable, so message bubbles keep their memoization. */
  open: (index: number) => void;
  setOverwrite: (overwrite: boolean) => void;
  confirm: () => Promise<void>;
  cancel: () => void;
}

const message = (caught: unknown) => caught instanceof Error ? caught.message : String(caught);

/**
 * Undoing the file changes a reply made, and every later reply's. The files
 * it would touch are shown first; the native side asks once more before
 * anything is written. Afterwards the replies say so to the model, so it
 * does not assume their changes remain.
 */
export function useChatUndo({ threadId, msgs, setMsgs, canUndo, locale, notify }: {
  threadId: string;
  msgs: ChatHistoryMessage[];
  setMsgs: Dispatch<SetStateAction<ChatHistoryMessage[]>>;
  /** Nothing may run while files are put back. */
  canUndo: boolean;
  locale: Locale;
  notify: (message: string) => void;
}): ChatUndoState {
  const [index, setIndex] = useState<number | null>(null);
  const [files, setFiles] = useState<ChatUndoFile[] | null>(null);
  const [overwrite, setOverwrite] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const request = useRef(0);
  const latest = useRef({ threadId, msgs, canUndo });
  latest.current = { threadId, msgs, canUndo };

  const open = useCallback((target: number) => {
    const { threadId: thread, msgs: messages, canUndo: allowed } = latest.current;
    const changes = messages[target]?.fileChanges;
    if (!allowed || !changes || changes.undone) return;
    const id = ++request.current;
    setIndex(target);
    setFiles(null);
    setOverwrite(false);
    setError(null);
    void chatUndoPreview(thread, changes.turnId).then(
      (preview) => { if (request.current === id) setFiles(preview); },
      // A record already gone (undone elsewhere, or past the kept history)
      // simply leaves nothing to undo.
      (caught: unknown) => { if (request.current === id) { setFiles([]); setError(isIpcErrorKind(caught, "not_found") ? null : message(caught)); } },
    );
  }, []);

  const cancel = useCallback(() => {
    request.current += 1;
    setIndex(null);
    setFiles(null);
    setError(null);
  }, []);

  const confirm = async () => {
    const target = index;
    const changes = target === null ? undefined : latest.current.msgs[target]?.fileChanges;
    if (target === null || !changes || busy || !latest.current.canUndo) return;
    const copy = chatUndoCopy[locale];
    setBusy(true);
    setError(null);
    try {
      const report = await chatUndo(latest.current.threadId, changes.turnId, overwrite);
      // The native records of this reply and every later one are gone now.
      setMsgs((current) => current.map((item, position) => position >= target && item.fileChanges && !item.fileChanges.undone
        ? { ...item, fileChanges: { ...item.fileChanges, undone: true, ...(report.kept.length > 0 ? { partial: true } : {}) } }
        : item));
      cancel();
      notify(fillUndoCopy(copy.done, { restored: report.restored.length, removed: report.removed.length, kept: report.kept.length }));
    } catch (caught) {
      if (isIpcErrorKind(caught, "denied")) {
        cancel();
        notify(copy.declined);
      } else {
        setError(fillUndoCopy(copy.failed, { error: message(caught) }));
      }
    } finally {
      setBusy(false);
    }
  };

  return { index, files, overwrite, busy, error, open, setOverwrite, confirm, cancel };
}
