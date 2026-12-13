import { useCallback, useState } from "react";

const KEY = "aiolm.chat-sidebar.v1";

/** How the reader left the sidebar: kept on this device, never with the conversations. */
export interface SidebarState {
  collapsed: boolean;
  /** Projects folded down to their header row. */
  closedProjects: string[];
  /** Groups showing every conversation, not just the latest few. */
  expandedGroups: string[];
}

const DEFAULT: SidebarState = { collapsed: false, closedProjects: [], expandedGroups: [] };

const ids = (value: unknown): string[] => Array.isArray(value)
  ? value.filter((item): item is string => typeof item === "string" && item.length <= 64).slice(0, 500)
  : [];

export function readSidebarState(storage: Pick<Storage, "getItem"> | null = safeStorage()): SidebarState {
  try {
    const parsed: unknown = JSON.parse(storage?.getItem(KEY) ?? "null");
    if (!parsed || typeof parsed !== "object") return DEFAULT;
    const value = parsed as Record<string, unknown>;
    return { collapsed: value.collapsed === true, closedProjects: ids(value.closedProjects), expandedGroups: ids(value.expandedGroups) };
  } catch {
    return DEFAULT;
  }
}

function safeStorage(): Storage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}

const toggle = (list: string[], id: string) => list.includes(id) ? list.filter((item) => item !== id) : [...list, id];

export function useSidebarState() {
  const [state, setState] = useState<SidebarState>(() => readSidebarState());
  const update = useCallback((change: (current: SidebarState) => SidebarState) => {
    setState((current) => {
      const next = change(current);
      try { safeStorage()?.setItem(KEY, JSON.stringify(next)); } catch { /* A full or blocked storage only forgets the layout. */ }
      return next;
    });
  }, []);
  return {
    state,
    toggleCollapsed: useCallback(() => update((current) => ({ ...current, collapsed: !current.collapsed })), [update]),
    toggleProject: useCallback((id: string) => update((current) => ({ ...current, closedProjects: toggle(current.closedProjects, id) })), [update]),
    openProject: useCallback((id: string) => update((current) => current.closedProjects.includes(id)
      ? { ...current, closedProjects: current.closedProjects.filter((item) => item !== id) } : current), [update]),
    toggleExpanded: useCallback((id: string) => update((current) => ({ ...current, expandedGroups: toggle(current.expandedGroups, id) })), [update]),
  };
}
