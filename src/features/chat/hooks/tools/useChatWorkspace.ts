import { useCallback, useEffect, useState } from "react";
import { CHAT_PROJECTS_CHANGED_EVENT, chatWorkspaceInfo, chatWorkspaceSetMode, type ChatToolAccessMode, type ChatWorkspaceInfo } from "@/shared/api/chatTools";
import { errorMessage } from "@/shared/api/errors";
import { isIpcErrorKind } from "@/shared/api/ipcError";
import { setProjectInstructions } from "../../lib/context/projectInstructions";

export interface ChatWorkspaceState {
  /** The conversation's project folder; `null` for a plain chat. */
  info: ChatWorkspaceInfo | null;
  /** False while this conversation's native project folder is still being read. */
  ready?: boolean;
  /** Error from reading this conversation's native project folder; null for plain chats or a clean null result. */
  loadError?: string | null;
  busy: boolean;
  error: "declined" | { message: string } | null;
  setMode: (mode: ChatToolAccessMode) => Promise<void>;
  /** Follow the project folder's instructions and skills; turning it on asks natively, and declining is quiet. */
  setInstructions: (enabled: boolean) => Promise<void>;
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
  const [loadError, setLoadError] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);
  const [resolvedKey, setResolvedKey] = useState<string | null>(null);
  const loadKey = enabled && threadId && projectId ? `${threadId}\0${projectId}\0${revision}` : null;
  const ready = loadKey === null || resolvedKey === loadKey;

  // A plain chat has no folder to read, so it costs no call at all.
  useEffect(() => {
    setInfo(null);
    setError(null);
    setLoadError(null);
    if (!loadKey || !threadId) return;
    let current = true;
    void chatWorkspaceInfo(threadId).then(
      (next) => {
        if (!current) return;
        setInfo(next);
        setLoadError(null);
        setResolvedKey(loadKey);
      },
      (caught: unknown) => {
        if (!current) return;
        setLoadError(errorMessage(caught));
        setResolvedKey(loadKey);
      },
    );
    return () => { current = false; };
  }, [loadKey, threadId]);

  // The project changed elsewhere, e.g. from the sidebar: read it again in place.
  useEffect(() => {
    if (!enabled || !threadId || !projectId) return;
    let current = true;
    const onChanged = (event: Event) => {
      const changed = (event as CustomEvent<{ projectId?: string }>).detail?.projectId;
      if (changed && changed !== projectId) return;
      void chatWorkspaceInfo(threadId).then((next) => {
        if (!current) return;
        setInfo(next);
        setLoadError(null);
      }, () => undefined);
    };
    window.addEventListener(CHAT_PROJECTS_CHANGED_EVENT, onChanged);
    return () => { current = false; window.removeEventListener(CHAT_PROJECTS_CHANGED_EVENT, onChanged); };
  }, [enabled, threadId, projectId]);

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

  const setInstructions = useCallback(async (on: boolean) => {
    if (!info) return;
    setBusy(true);
    setError(null);
    try {
      const project = await setProjectInstructions(info.projectId, on);
      setInfo((current) => current && current.projectId === project.id ? { ...current, instructions: project.instructions } : current);
    } catch (caught) {
      if (!isIpcErrorKind(caught, "denied")) setError({ message: caught instanceof Error ? caught.message : String(caught) });
    } finally {
      setBusy(false);
    }
  }, [info]);

  return {
    info, ready, loadError, busy, error, setMode, setInstructions,
    refresh: () => setRevision((value) => value + 1),
    clearError: () => { setError(null); setLoadError(null); },
  };
}
