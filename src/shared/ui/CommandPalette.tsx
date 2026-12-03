import { useEffect, useId, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { commandPaletteCopy } from "../i18n/commandPaletteCopy";
import { useI18n } from "../i18n/i18n";
import "./CommandPalette.css";

export type CommandPaletteItem = {
  id: string;
  label: string;
  group: "views" | "actions";
  keywords?: string;
  shortcut?: string;
  current?: boolean;
  disabled?: boolean;
  onSelect: () => void;
};

type CommandPaletteProps = {
  open: boolean;
  items: CommandPaletteItem[];
  onClose: () => void;
};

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

  const filtered = useMemo(() => {
    const term = query.trim().toLowerCase();
    if (!term) return items;
    return items.filter((item) => {
      const haystack = `${item.label} ${item.keywords ?? ""}`.toLowerCase();
      return haystack.includes(term);
    });
  }, [items, query]);

  const viewItems = useMemo(
    () => filtered.filter((item) => item.group === "views"),
    [filtered],
  );
  const actionItems = useMemo(
    () => filtered.filter((item) => item.group === "actions"),
    [filtered],
  );
  const orderedItems = useMemo(
    () => [...viewItems, ...actionItems],
    [viewItems, actionItems],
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

  const renderGroup = (groupItems: CommandPaletteItem[], label: string, groupId: string, baseOffset: number) => {
    if (groupItems.length === 0) return null;
    return (
      <section className="aiolm-palette__group" aria-labelledby={groupId}>
        <h2 id={groupId} className="aiolm-palette__group-title">{label}</h2>
        {groupItems.map((item, idx) => {
          const globalIndex = baseOffset + idx;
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
              <span className="aiolm-palette__item-label">{item.label}</span>
              <span className="aiolm-palette__item-meta">
                {item.shortcut && <kbd className="aiolm-kbd">{item.shortcut}</kbd>}
              </span>
            </button>
          );
        })}
      </section>
    );
  };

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
            <svg
              aria-hidden="true"
              className="aiolm-palette__search-icon"
              viewBox="0 0 24 24"
              width="16"
              height="16"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.8"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <path d="M21 21l-4.35-4.35" />
              <circle cx="11" cy="11" r="7" />
            </svg>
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
              onKeyDown={(event) => {
                if (event.key === "ArrowDown") {
                  event.preventDefault();
                  moveSelection(1);
                } else if (event.key === "ArrowUp") {
                  event.preventDefault();
                  moveSelection(-1);
                } else if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  selectItem(orderedItems[resolvedActiveIndex]);
                }
              }}
            />
            <button
              type="button"
              className="app-button app-button--ghost app-button--sm"
              onClick={onClose}
            >
              {copy.close}
            </button>
          </div>
          <div className="aiolm-palette__list">
            {orderedItems.length === 0 ? (
              <p className="aiolm-palette__empty">{copy.empty}</p>
            ) : (
              <>
                {renderGroup(viewItems, copy.groupViews, `${id}-views`, 0)}
                {renderGroup(actionItems, copy.groupActions, `${id}-actions`, viewItems.length)}
              </>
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
