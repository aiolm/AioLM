import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { commandPaletteCopy, type CommandPaletteCopy } from "../../copy/commandPaletteCopy";
import Icon, { type IconName } from "@/shared/components/display/Icon";
import { useI18n } from "@/shared/i18n/i18n";
import { useImeEnterGuard } from "@/shared/hooks/useImeEnterGuard";
import "./command-palette.css";

export type CommandPaletteGroup =
  | "views"
  | "actions"
  | "chats"
  | "models"
  | "engines"
  | "mcp"
  | "profiles"
  | "settings";

export type CommandPaletteItem = {
  id: string;
  label: string;
  group: CommandPaletteGroup;
  subtitle?: string;
  keywords?: string;
  shortcut?: string;
  /** Defaults to the group's icon. */
  icon?: IconName;
  current?: boolean;
  disabled?: boolean;
  /** Indexed only while searching so the resting open state stays compact. */
  searchOnly?: boolean;
  onSelect: () => void;
};

type CommandPaletteProps = {
  open: boolean;
  items: CommandPaletteItem[];
  onClose: () => void;
};

const GROUP_ORDER: readonly CommandPaletteGroup[] = [
  "actions",
  "chats",
  "views",
  "engines",
  "models",
  "mcp",
  "profiles",
  "settings",
];

const GROUP_PRIORITY: Record<CommandPaletteGroup, number> = {
  views: 9,
  actions: 8,
  chats: 7,
  engines: 6,
  models: 5,
  mcp: 3,
  profiles: 2,
  settings: 1,
};

const GROUP_ICONS: Record<CommandPaletteGroup, IconName> = {
  views: "panel",
  actions: "right",
  chats: "chat",
  engines: "engine",
  models: "model",
  mcp: "wrench",
  profiles: "book",
  settings: "tool",
};

const MAX_RESULTS_PER_DYNAMIC_GROUP: Partial<Record<CommandPaletteGroup, number>> = {
  chats: 12,
  models: 12,
  settings: 20,
};

function groupLabelFor(group: CommandPaletteGroup, copy: CommandPaletteCopy): string {
  switch (group) {
    case "views": return copy.groupViews;
    case "actions": return copy.groupActions;
    case "chats": return copy.groupChats;
    case "models": return copy.groupModels;
    case "engines": return copy.groupEngines;
    case "mcp": return copy.groupMcp;
    case "profiles": return copy.groupProfiles;
    case "settings": return copy.groupSettings;
  }
}

function hasWordPrefix(text: string, needle: string): boolean {
  const index = text.indexOf(needle);
  if (index < 0) return false;
  if (index === 0) return true;
  return /[\s·:/_-]/.test(text[index - 1] ?? "");
}

/**
 * Spacing is not part of what is searched, so "세션로드" finds "세션 로드" and
 * "new chat" finds "Newchat". Each field is compacted on its own, so a query
 * never matches across the end of one field and the start of the next.
 */
const compact = (text: string) => text.replace(/\s+/g, "");

function scoreCommandPaletteItem(item: CommandPaletteItem, normalizedQuery: string, tokens: string[]): number {
  const spacedLabel = item.label.toLocaleLowerCase();
  const label = compact(spacedLabel);
  const subtitle = compact((item.subtitle ?? "").toLocaleLowerCase());
  const keywordTokens = (item.keywords ?? "").toLocaleLowerCase().split(/\s+/).filter(Boolean);
  const matchesToken = (token: string) =>
    label.includes(token) || subtitle.includes(token) || keywordTokens.some((word) => word.includes(token));
  if (!tokens.every(matchesToken)) return -1;
  const query = compact(normalizedQuery);
  const queryInKeywords = keywordTokens.some((word) => word.includes(query));

  if (label === query) return 1000;
  if (label.startsWith(query)) return 850;
  if (hasWordPrefix(spacedLabel, normalizedQuery) || hasWordPrefix(spacedLabel, query)) return 750;
  if (label.includes(query)) return 650;
  if (tokens.length > 1 && tokens.every((token) => label.includes(token))) return 550;
  if (tokens.some((token) => label.includes(token))) return 400;
  if (subtitle.includes(query) || tokens.every((token) => subtitle.includes(token))) return 300;
  if (queryInKeywords || tokens.every((token) => keywordTokens.some((word) => word.includes(token)))) return 220;
  return 150;
}

export default function CommandPalette({ open, items, onClose }: CommandPaletteProps) {
  const { locale } = useI18n();
  const copy = commandPaletteCopy[locale];
  const id = useId();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const invokerRef = useRef<HTMLElement | null>(null);
  const ranCommandRef = useRef(false);
  const itemRefs = useRef<Record<string, HTMLButtonElement | null>>({});

  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);

  const sections = useMemo(() => {
    const normalized = query.trim().toLocaleLowerCase();
    if (!normalized) {
      const result: Array<{ group: CommandPaletteGroup; label: string; items: CommandPaletteItem[]; baseOffset: number }> = [];
      let offset = 0;
      for (const group of GROUP_ORDER) {
        const groupItems = items.filter((item) => item.group === group && !item.searchOnly);
        if (groupItems.length === 0) continue;
        result.push({ group, label: groupLabelFor(group, copy), items: groupItems, baseOffset: offset });
        offset += groupItems.length;
      }
      return result;
    }

    const tokens = normalized.split(/\s+/).filter(Boolean);
    const buckets = new Map<CommandPaletteGroup, Array<{ item: CommandPaletteItem; score: number; order: number }>>();
    items.forEach((item, order) => {
      const score = scoreCommandPaletteItem(item, normalized, tokens);
      if (score < 0) return;
      const list = buckets.get(item.group) ?? [];
      list.push({ item, score, order });
      buckets.set(item.group, list);
    });

    const sortedGroups = [...buckets.entries()]
      .map(([group, entries]) => {
        entries.sort((left, right) => right.score - left.score || left.order - right.order);
        const cap = MAX_RESULTS_PER_DYNAMIC_GROUP[group];
        const sliced = cap ? entries.slice(0, cap) : entries;
        return {
          group,
          topScore: entries[0]?.score ?? 0,
          items: sliced.map((entry) => entry.item),
        };
      })
      .sort((left, right) => right.topScore - left.topScore || GROUP_PRIORITY[right.group] - GROUP_PRIORITY[left.group]);

    const result: Array<{ group: CommandPaletteGroup; label: string; items: CommandPaletteItem[]; baseOffset: number }> = [];
    let offset = 0;
    for (const entry of sortedGroups) {
      result.push({
        group: entry.group,
        label: groupLabelFor(entry.group, copy),
        items: entry.items,
        baseOffset: offset,
      });
      offset += entry.items.length;
    }
    return result;
  }, [items, query, copy]);

  const orderedItems = useMemo(
    () => sections.flatMap((section) => section.items),
    [sections],
  );

  const resolvedActiveIndex = useMemo(() => {
    if (orderedItems.length === 0) return -1;
    if (activeIndex >= 0 && activeIndex < orderedItems.length && !orderedItems[activeIndex]?.disabled) {
      return activeIndex;
    }
    return orderedItems.findIndex((item) => !item.disabled);
  }, [orderedItems, activeIndex]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog || !open) return;
    ranCommandRef.current = false;
    invokerRef.current = document.activeElement as HTMLElement | null;
    setQuery("");
    setActiveIndex(0);
    if (!dialog.open) dialog.showModal();
    const frame = window.requestAnimationFrame(() => inputRef.current?.focus());
    const dismissBackdrop = (event: MouseEvent) => {
      if (event.target === dialog) onClose();
    };
    dialog.addEventListener("click", dismissBackdrop);
    return () => {
      window.cancelAnimationFrame(frame);
      dialog.removeEventListener("click", dismissBackdrop);
      if (dialog.open) dialog.close();
      if (!ranCommandRef.current) {
        const invoker = invokerRef.current;
        if (invoker?.isConnected && !invoker.closest("[inert]")) invoker.focus();
      }
    };
  }, [open, onClose]);

  useEffect(() => {
    if (!open || resolvedActiveIndex < 0) return;
    const active = orderedItems[resolvedActiveIndex];
    if (!active) return;
    itemRefs.current[active.id]?.scrollIntoView?.({ block: "nearest" });
  }, [open, resolvedActiveIndex, orderedItems]);

  const moveSelection = (delta: 1 | -1) => {
    if (orderedItems.length === 0) return;
    const total = orderedItems.length;
    const start = resolvedActiveIndex < 0 ? (delta > 0 ? -1 : 0) : resolvedActiveIndex;
    for (let step = 1; step <= total; step += 1) {
      const candidate = (start + delta * step + total) % total;
      if (!orderedItems[candidate]?.disabled) {
        setActiveIndex(candidate);
        return;
      }
    }
  };

  const selectItem = (item: CommandPaletteItem | undefined) => {
    if (!item || item.disabled) return;
    ranCommandRef.current = true;
    if (dialogRef.current?.open) dialogRef.current.close();
    onClose();
    item.onSelect();
  };

  const handleSearchKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      moveSelection(1);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      moveSelection(-1);
    } else if (event.key === "Enter") {
      event.preventDefault();
      selectItem(orderedItems[resolvedActiveIndex]);
    }
  };
  const imeHandlers = useImeEnterGuard<HTMLInputElement>(query, handleSearchKeyDown);

  return createPortal(
    <dialog
      ref={dialogRef}
      className="app-dialog aiolm-palette"
      aria-label={copy.title}
      onCancel={(event) => {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }}
    >
      {open ? (
        <div className="aiolm-palette__panel">
          <div className="aiolm-palette__search">
            <Icon name="search" />
            <input
              ref={inputRef}
              type="search"
              className="aiolm-palette__input"
              aria-label={copy.placeholder}
              placeholder={copy.placeholder}
              value={query}
              onChange={(event) => {
                setQuery(event.target.value);
                setActiveIndex(0);
              }}
              {...imeHandlers}
            />
            <button
              type="button"
              className="app-button app-button--ghost app-button--sm"
              aria-label={copy.close}
              onClick={onClose}
            >
              Esc
            </button>
          </div>
          <div className="aiolm-palette__list">
            {orderedItems.length === 0 ? (
              <p className="aiolm-palette__empty">{copy.empty}</p>
            ) : (
              sections.map((section) => {
                const groupId = `${id}-${section.group}`;
                return (
                  <section key={section.group} className="aiolm-palette__group" aria-labelledby={groupId}>
                    <h2 id={groupId} className="aiolm-palette__group-title">{section.label}</h2>
                    {section.items.map((item, idx) => {
                      const globalIndex = section.baseOffset + idx;
                      const active = globalIndex === resolvedActiveIndex;
                      return (
                        <button
                          key={item.id}
                          ref={(node) => { itemRefs.current[item.id] = node; }}
                          type="button"
                          className={`aiolm-palette__item${active ? " is-active" : ""}`}
                          aria-current={item.current ? "page" : undefined}
                          disabled={item.disabled}
                          onMouseEnter={() => { if (!item.disabled) setActiveIndex(globalIndex); }}
                          onClick={() => selectItem(item)}
                        >
                          <Icon name={item.icon ?? GROUP_ICONS[item.group]} />
                          <span className="aiolm-palette__item-main">
                            <span className="aiolm-palette__item-label">{item.label}</span>
                            {item.subtitle && (
                              <span className="aiolm-palette__item-subtitle">{item.subtitle}</span>
                            )}
                          </span>
                          <span className="aiolm-palette__item-meta">
                            {item.shortcut && <kbd className="aiolm-kbd">{item.shortcut}</kbd>}
                          </span>
                        </button>
                      );
                    })}
                  </section>
                );
              })
            )}
          </div>
          <div className="aiolm-palette__footer">
            <span>{copy.hint}</span>
          </div>
        </div>
      ) : null}
    </dialog>,
    document.body,
  );
}
