import { useEffect, useRef, type ReactNode } from "react";

export interface TabNavItem<T extends string> {
  id: T;
  label: string;
  /** Optional glyph for icon-rail navigation (rendered aria-hidden). */
  icon?: ReactNode;
}

interface TabNavProps<T extends string> {
  items: readonly TabNavItem<T>[];
  active: T;
  onSelect: (id: T) => void;
  /** Accessible name for the tablist. */
  label: string;
  /** DOM id for a tab button; must match the `aria-labelledby` of its panel. */
  tabId: (id: T) => string;
  /** DOM id of the panel a tab controls. Several tabs may share one panel. */
  panelId: (id: T) => string;
  orientation?: "horizontal" | "vertical";
  className?: string;
  tabClassName?: (isActive: boolean) => string;
  /** Native tooltip for icon-only rails where the label is not visible. */
  tabTitle?: (id: T) => string | undefined;
}

/** The selected tab can be partly clipped in a list that scrolls on its own
 * (a narrow row of tabs); scroll only that list until the tab is inside it. */
function reveal(tab: HTMLElement) {
  const list = tab.parentElement;
  if (!list) return;
  const t = tab.getBoundingClientRect();
  const l = list.getBoundingClientRect();
  // Past the faded edge, so part of the next tab shows there is more.
  const edge = Number.parseFloat(getComputedStyle(list).scrollPaddingInlineStart) || 0;
  if (t.left < l.left + edge) list.scrollLeft -= l.left + edge - t.left;
  else if (t.right > l.right - edge) list.scrollLeft += t.right - l.right + edge;
  if (t.top < l.top) list.scrollTop -= l.top - t.top;
  else if (t.bottom > l.bottom) list.scrollTop += t.bottom - l.bottom;
}

/**
 * The WAI-ARIA tabs pattern with automatic activation: one tab stop for the
 * whole list, arrow keys move the selection and the focus with it.
 *
 * All three navigation levels (top bar, section sidebar, settings sidebar) use
 * this so they behave identically from the keyboard.
 */
export default function TabNav<T extends string>({
  items,
  active,
  onSelect,
  label,
  tabId,
  panelId,
  orientation = "horizontal",
  className,
  tabClassName,
  tabTitle,
}: TabNavProps<T>) {
  const tabRefs = useRef<Partial<Record<T, HTMLButtonElement>>>({});

  // A tab chosen by a press or from elsewhere can be past the edge of its row.
  useEffect(() => {
    const tab = tabRefs.current[active];
    if (tab) reveal(tab);
  }, [active, orientation]);

  const activate = (id: T) => {
    onSelect(id);
    window.requestAnimationFrame(() => tabRefs.current[id]?.focus());
  };

  const move = (delta: number) => {
    const index = items.findIndex((item) => item.id === active);
    const next = items[(index + delta + items.length) % items.length];
    if (next) activate(next.id);
  };

  const onKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>) => {
    if (event.key === "ArrowDown" || event.key === "ArrowRight") {
      event.preventDefault();
      move(1);
    } else if (event.key === "ArrowUp" || event.key === "ArrowLeft") {
      event.preventDefault();
      move(-1);
    } else if (event.key === "Home") {
      event.preventDefault();
      const first = items[0];
      if (first) activate(first.id);
    } else if (event.key === "End") {
      event.preventDefault();
      const last = items.at(-1);
      if (last) activate(last.id);
    }
  };

  return (
    <div role="tablist" aria-label={label} aria-orientation={orientation} className={`app-tab-list${className ? ` ${className}` : ""}`}>
      {items.map((item) => (
        <button
          key={item.id}
          id={tabId(item.id)}
          ref={(element) => { tabRefs.current[item.id] = element ?? undefined; }}
          type="button"
          role="tab"
          aria-selected={item.id === active}
          aria-controls={panelId(item.id)}
          tabIndex={item.id === active ? 0 : -1}
          onClick={() => onSelect(item.id)}
          onKeyDown={onKeyDown}
          className={`app-tab ${tabClassName?.(item.id === active) ?? ""}`}
          title={tabTitle?.(item.id)}
        >
          {item.icon && <span className="tab-icon" aria-hidden="true">{item.icon}</span>}
          <span className="tab-label">{item.label}</span>
        </button>
      ))}
    </div>
  );
}
