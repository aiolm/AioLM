import { useCallback, useEffect, useState } from "react";
import {
  CHAT_PROJECTS_CHANGED_EVENT, chatProjectAdd, chatProjectRemove, chatProjectReorder, chatProjectRename, chatProjectSetDefaultMode, chatProjects,
  type ChatProject, type ChatToolAccessMode,
} from "@/shared/api/chatTools";
import { isIpcErrorKind } from "@/shared/api/ipcError";
import { setProjectInstructions } from "../../lib/context/projectInstructions";

export interface ChatProjectsState {
  /** `null` until read, and always in the browser build. */
  projects: ChatProject[] | null;
  error: string | null;
  /** Opens the native folder picker; resolves to the project, or null when cancelled. */
  add: () => Promise<ChatProject | null>;
  rename: (id: string, name: string) => Promise<boolean>;
  setDefaultMode: (id: string, mode: ChatToolAccessMode) => Promise<void>;
  /** Turning it on asks natively; declining changes nothing and reports nothing. */
  setInstructions: (id: string, enabled: boolean) => Promise<void>;
  remove: (id: string) => Promise<boolean>;
  /** Show the new order at once and keep it natively; a refused order is read back. */
  reorder: (ids: string[]) => Promise<void>;
  refresh: () => void;
  clearError: () => void;
}

const message = (caught: unknown) => caught instanceof Error ? caught.message : String(caught);

/** The project folders the sidebar groups conversations by, kept natively. */
export function useChatProjects(enabled: boolean): ChatProjectsState {
  const [projects, setProjects] = useState<ChatProject[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    if (!enabled) return;
    let current = true;
    void chatProjects().then((next) => { if (current) setProjects(next); }, (caught: unknown) => {
      if (current) { setProjects([]); setError(message(caught)); }
    });
    return () => { current = false; };
  }, [enabled, revision]);

  // A project changed from a conversation's status bar is read again here.
  useEffect(() => {
    if (!enabled) return;
    const onChanged = () => setRevision((value) => value + 1);
    window.addEventListener(CHAT_PROJECTS_CHANGED_EVENT, onChanged);
    return () => window.removeEventListener(CHAT_PROJECTS_CHANGED_EVENT, onChanged);
  }, [enabled]);

  const replace = useCallback((project: ChatProject) => {
    setProjects((list) => {
      const known = list ?? [];
      return known.some((item) => item.id === project.id)
        ? known.map((item) => item.id === project.id ? project : item)
        : [...known, project];
    });
  }, []);

  // A change the user declined in the native dialog needs no error.
  const attempt = useCallback(async <T,>(action: () => Promise<T>, fallback: T, quietWhenDeclined = false): Promise<T> => {
    setError(null);
    try {
      return await action();
    } catch (caught) {
      if (!(quietWhenDeclined && isIpcErrorKind(caught, "denied"))) setError(message(caught));
      return fallback;
    }
  }, []);

  return {
    projects, error,
    add: () => attempt(async () => {
      const project = await chatProjectAdd();
      if (project) replace(project);
      return project;
    }, null),
    rename: (id, name) => attempt(async () => { replace(await chatProjectRename(id, name)); return true; }, false),
    setDefaultMode: (id, mode) => attempt(async () => { replace(await chatProjectSetDefaultMode(id, mode)); }, undefined, true),
    setInstructions: (id, on) => attempt(async () => { replace(await setProjectInstructions(id, on)); }, undefined, true),
    remove: (id) => attempt(async () => {
      await chatProjectRemove(id);
      setProjects((list) => list?.filter((item) => item.id !== id) ?? list);
      return true;
    }, false),
    reorder: async (ids) => {
      setProjects((list) => list && ids.map((id) => list.find((item) => item.id === id)).filter((item): item is ChatProject => !!item));
      const saved = await attempt(() => chatProjectReorder(ids), null);
      if (saved) setProjects(saved);
      else setRevision((value) => value + 1);
    },
    refresh: () => setRevision((value) => value + 1),
    clearError: () => setError(null),
  };
}
