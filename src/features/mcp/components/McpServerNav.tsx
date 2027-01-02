import { useEffect, useRef, type RefObject } from "react";
import Icon from "@/shared/components/display/Icon";
import { useI18n } from "@/shared/i18n/i18n";
import { normalizeDisplayText } from "@/shared/lib/displayPaths";
import { readMcpServerList, useMcpServerList } from "../lib/mcpServerList";

/**
 * The MCP servers as part of the connection list. It reads the same beside the
 * API page, where choosing a server opens the MCP page on it.
 */
export default function McpServerNav({ active, focusTarget, onOpen, onSelect, onAdd }: {
  /** The MCP page is on screen, so its server is the current one. */
  active: boolean;
  /** Set to `mcp` while the entry chosen on the other page still has to take the focus here. */
  focusTarget: RefObject<string | null>;
  onOpen: () => void;
  onSelect: (id: string) => void;
  onAdd: () => void;
}) {
  const { t } = useI18n();
  const { servers, selectedId, adding } = useMcpServerList();
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => { void readMcpServerList(); }, []);
  useEffect(() => {
    if (!active || focusTarget.current !== "mcp" || list.current?.closest("[hidden]")) return;
    const button = list.current?.querySelector<HTMLElement>('[aria-current="page"]');
    if (!button) return;
    focusTarget.current = null;
    button.focus();
  });
  return (
    <div ref={list} className="app-side-group">
      <div className="app-side-group__head">
        <button type="button" aria-current={active && (adding || servers?.length === 0) ? "page" : undefined} onClick={onOpen}>{t("section.mcp")}<Icon name="right" size={14} /></button>
        <button type="button" className="app-icon-button app-icon-button--sm" aria-label={t("ui.addMcpServer")} title={t("ui.addMcpServer")} onClick={onAdd}><Icon name="plus" size={16} /></button>
      </div>
      {servers?.map(server => (
        <button key={server.id} type="button" className="app-nav-item" aria-current={active && server.id === selectedId ? "page" : undefined} aria-label={normalizeDisplayText(server.name)} aria-describedby={`mcp-nav-state-${active ? "mcp" : "api"}-${server.id}`} onClick={() => onSelect(server.id)}>
          <Icon name="wrench" size={16} />
          <span className="app-nav-item__label">{normalizeDisplayText(server.name)}</span>
          <span id={`mcp-nav-state-${active ? "mcp" : "api"}-${server.id}`} className="app-nav-item__detail" data-on={server.enabled || undefined}>{server.enabled ? t("ui.enabled") : t("ui.disabled")}</span>
        </button>
      ))}
    </div>
  );
}
