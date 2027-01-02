import "./row-menu.css";
import { forwardRef, useCallback, useContext, useEffect, useId, useImperativeHandle, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { windowChromeBottom } from "../../lib/windowChrome";
import { OverlayContainerContext } from "./CustomSelect";

export type RowMenuItem =
  | { kind?: "action"; id: string; label: string; onSelect: () => void; danger?: boolean; disabled?: boolean; hint?: string; icon?: ReactNode;
      /** A short value after the label, such as the current choice. */
      detail?: string;
      /** Drawn under the item before it, as one of its settings. */
      nested?: boolean }
  /** An on/off item, drawn with a switch; choosing it leaves the menu open. */
  | { kind: "check"; id: string; label: string; checked: boolean; onSelect: () => void; disabled?: boolean; hint?: string; icon?: ReactNode }
  | { kind: "radio"; id: string; label: string; checked: boolean; onSelect: () => void; disabled?: boolean; hint?: string }
  /** A heading inside the menu; `hint` explains it in a tooltip. */
  | { kind: "label"; id: string; label: string; hint?: string }
  | { kind: "separator"; id: string };

export interface RowMenuHandle {
  /** Open at the pointer for a right click, or under the button when no point is given. */
  openAt: (point?: { x: number; y: number }) => void;
}

const MoreIcon = () => (
  <svg width="18" height="18" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true">
    <circle cx="4.5" cy="10" r="1.5" /><circle cx="10" cy="10" r="1.5" /><circle cx="15.5" cy="10" r="1.5" />
  </svg>
);

const MENU_WIDTH = 224;

/**
 * The `⋯` button of a row and the menu it opens. The menu is drawn
 * over the page, so a scrolling list never clips it, and follows the menu
 * pattern: arrows move, Home and End jump, Escape and Tab close it.
 */
const RowMenu = forwardRef<RowMenuHandle, {
  label: string;
  items: RowMenuItem[];
  className?: string;
  /** A labelled trigger in place of the `⋯` icon button. */
  trigger?: { content: ReactNode; className: string; title?: string; ariaLabel?: string };
  /** Line the menu up with the trigger's start edge instead of its end. */
  align?: "start" | "end";
}>(function RowMenu({ label, items, className = "", trigger, align = "end" }, ref) {
  // `above` is where the menu goes when it does not fit below: over the trigger, or over the pointer.
  const [position, setPosition] = useState<{ left: number; top: number; above: number } | null>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const menuId = useId();
  const overlayContainer = useContext(OverlayContainerContext);

  const close = useCallback((refocus: boolean) => {
    setPosition(null);
    if (refocus) buttonRef.current?.focus();
  }, []);

  const openAt = useCallback((point?: { x: number; y: number }) => {
    const rect = buttonRef.current?.getBoundingClientRect();
    const x = point ? point.x : align === "start" ? (rect?.left ?? 0) : (rect?.right ?? 0) - MENU_WIDTH;
    const y = point ? point.y : (rect?.bottom ?? 0) + 4;
    const above = point ? point.y : (rect?.top ?? 0) - 4;
    setPosition({ left: Math.max(8, Math.min(x, window.innerWidth - MENU_WIDTH - 8)), top: y, above });
  }, [align]);
  useImperativeHandle(ref, () => ({ openAt }), [openAt]);

  // Flip above the pointer when the menu would run past the window's bottom.
  useLayoutEffect(() => {
    const menu = menuRef.current;
    if (!menu || !position) return;
    const height = menu.offsetHeight;
    if (position.top + height > window.innerHeight - 8) {
      const top = Math.max(8 + windowChromeBottom(), position.above - height);
      if (top !== position.top) setPosition({ ...position, top });
    }
    const first = menu.querySelector<HTMLElement>('[role^="menuitem"]:not([aria-disabled="true"])');
    (first ?? menu).focus();
  }, [position]);

  useEffect(() => {
    if (!position) return;
    const onPointer = (event: MouseEvent) => {
      const target = event.target as Node;
      if (!menuRef.current?.contains(target) && !buttonRef.current?.contains(target)) close(false);
    };
    const onScroll = (event: Event) => { if (!menuRef.current?.contains(event.target as Node)) close(false); };
    const onResize = () => close(false);
    document.addEventListener("mousedown", onPointer);
    document.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", onResize);
    return () => {
      document.removeEventListener("mousedown", onPointer);
      document.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", onResize);
    };
  }, [position, close]);

  const onMenuKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const entries = [...(menuRef.current?.querySelectorAll<HTMLElement>('[role^="menuitem"]:not([aria-disabled="true"])') ?? [])];
    const index = entries.indexOf(document.activeElement as HTMLElement);
    const move = (next: number) => {
      event.preventDefault();
      if (entries.length > 0) entries[(next + entries.length) % entries.length]?.focus();
    };
    if (event.key === "ArrowDown") move(index + 1);
    else if (event.key === "ArrowUp") move(index - 1);
    else if (event.key === "Home") move(0);
    else if (event.key === "End") move(entries.length - 1);
    else if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); close(true); }
    else if (event.key === "Tab") close(false);
  };

  return <>
    <button
      ref={buttonRef}
      type="button"
      className={trigger ? trigger.className : `app-icon-button app-icon-button--sm ${className}`}
      aria-label={trigger ? trigger.ariaLabel : label}
      title={trigger?.title ?? label}
      aria-haspopup="menu"
      aria-expanded={position !== null}
      aria-controls={position ? menuId : undefined}
      onClick={() => (position ? close(false) : openAt())}
    >
      {trigger ? trigger.content : <MoreIcon />}
    </button>
    {position && createPortal(
      <div ref={menuRef} id={menuId} role="menu" tabIndex={-1} aria-label={label} className="app-menu"
        style={{ left: position.left, top: position.top, width: MENU_WIDTH, maxHeight: `calc(100dvh - ${position.top + 8}px)` }} onKeyDown={onMenuKeyDown}>
        {items.map((item) => {
          if (item.kind === "separator") return <div key={item.id} role="separator" className="app-menu-separator" />;
          if (item.kind === "label") return (
            <div key={item.id} className="app-menu-label" aria-hidden="true" title={item.hint}>
              <span>{item.label}</span>
              {item.hint && <svg className="app-menu-hint" width="12" height="12" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round"><circle cx="10" cy="10" r="7.2" /><path d="M10 9v4.6M10 6.4v.1" /></svg>}
            </div>
          );
          const radio = item.kind === "radio";
          const check = item.kind === "check";
          const hint = item.hint;
          const icon = item.kind === "radio" ? undefined : item.icon;
          return (
            <button key={item.id} type="button" tabIndex={-1}
              role={radio ? "menuitemradio" : check ? "menuitemcheckbox" : "menuitem"}
              aria-checked={radio || check ? item.checked : undefined}
              aria-disabled={item.disabled || undefined}
              title={hint}
              aria-description={hint}
              className={`app-menu-item${"danger" in item && item.danger ? " is-danger" : ""}${radio && item.checked ? " is-checked" : ""}${"nested" in item && item.nested ? " is-nested" : ""}`}
              onClick={() => {
                if (item.disabled) return;
                // A switch stays in the open menu, so several can be flipped in a row.
                if (!check) close(true);
                item.onSelect();
              }}>
              {radio && <span className="app-menu-check" aria-hidden="true">{item.checked ? "✓" : ""}</span>}
              {icon && <span className="app-menu-icon" aria-hidden="true">{icon}</span>}
              <span className="app-menu-text">{item.label}</span>
              {"detail" in item && item.detail && <span className="app-menu-detail">{item.detail}</span>}
              {check && <span className={`app-menu-switch${item.checked ? " is-on" : ""}`} aria-hidden="true" />}
            </button>
          );
        })}
      </div>,
      overlayContainer ?? document.body,
    )}
  </>;
});

export default RowMenu;
