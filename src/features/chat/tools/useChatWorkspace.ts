import { useCallback, useEffect, useState } from "react";
import { chatWorkspaceInfo, chatWorkspaceSetMode, type ChatToolAccessMode, type ChatWorkspaceInfo } from "../../../shared/api/chatTools";
import { isIpcErrorKind } from "../../../shared/api/ipcError";

export interface ChatWorkspaceState {
  /** The conversation's project folder; `null` for a plain chat. */
  info: ChatWorkspaceInfo | null;
  busy: boolean;
  error: "declined" | { message: string } | null;
  setMode: (mode: ChatToolAccessMode) => Promise<void>;
  /** Read the folder again, after the conversation was linked to a project. */
  refresh: () => void;
  clearError: () => void;
}

/**
 * The project folder a conversation works in and how freely its tools run
 * there, as the native side keeps them. Nothing is read while `enabled` is false.
 */
export function useChatWorkspace(threadId: string | undefined, enabled: boolean, projectId?: string): ChatWorkspaceState {
  const [info, setInfo] = useState<ChatWorkspaceInfo | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ChatWorkspaceState["error"]>(null);
  const [revision, setRevision] = useState(0);

  // A plain chat has no folder to read, so it costs no call at all.
  useEffect(() => {
    setInfo(null);
    setError(null);
    if (!enabled || !threadId || !projectId) return;
    let current = true;
    void chatWorkspaceInfo(threadId).then((next) => { if (current) setInfo(next); }, () => undefined);
    return () => { current = false; };
  }, [enabled, threadId, projectId, revision]);

  const setMode = useCallback(async (mode: ChatToolAccessMode) => {
    if (!threadId) return;
    setBusy(true);
    setError(null);
    try {
      setInfo(await chatWorkspaceSetMode(threadId, mode));
    } catch (caught) {
      setError(isIpcErrorKind(caught, "denied") ? "declined" : { message: caught instanceof Error ? caught.message : String(caught) });
    } finally {
      setBusy(false);
    }
  }, [threadId]);

  return {
    info, busy, error, setMode,
    refresh: () => setRevision((value) => value + 1),
    clearError: () => setError(null),
  };
}
