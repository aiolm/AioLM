import { useCallback, useState } from "react";
import { readSidebarState, saveSidebarState, type SidebarState } from "../../lib/sidebar/sidebarState";

const toggle = (list: string[], id: string) => list.includes(id) ? list.filter((item) => item !== id) : [...list, id];

export function useSidebarState() {
  const [state, setState] = useState<SidebarState>(() => readSidebarState());
  const update = useCallback((change: (current: SidebarState) => SidebarState) => {
    setState((current) => {
      const next = change(current);
      saveSidebarState(next);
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
