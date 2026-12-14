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

export function saveSidebarState(state: SidebarState, storage: Pick<Storage, "setItem"> | null = safeStorage()): void {
  try { storage?.setItem(KEY, JSON.stringify(state)); } catch { /* A full or blocked storage only forgets the layout. */ }
}
