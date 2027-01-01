import { useSyncExternalStore } from "react";
import { mcpListServers, type McpServer } from "@/shared/api/index";

/** The saved servers and the one being edited, for the list that stays beside the connection pages. */
interface McpServerList {
  /** Null until the list was read once. */
  servers: McpServer[] | null;
  selectedId: string | null;
  adding: boolean;
}

let current: McpServerList = { servers: null, selectedId: null, adding: false };
let reading = false;
const listeners = new Set<() => void>();

export function publishMcpServerList(next: McpServerList): void {
  if (next.servers === current.servers && next.selectedId === current.selectedId && next.adding === current.adding) return;
  current = next;
  for (const listener of [...listeners]) listener();
}

/** Reads the list for a page that opens before the MCP page, which owns it once it is there. */
export async function readMcpServerList(): Promise<void> {
  if (reading || current.servers) return;
  reading = true;
  try {
    const servers = await mcpListServers();
    if (!current.servers) publishMcpServerList({ ...current, servers });
  } catch {
    // The MCP page reports a list that cannot be read.
  } finally { reading = false; }
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function useMcpServerList(): McpServerList {
  return useSyncExternalStore(subscribe, () => current, () => current);
}
