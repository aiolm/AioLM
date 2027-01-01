import { useCallback, useLayoutEffect, useRef, useState, type RefObject } from "react";
import type { CustomSelectProps } from "../components/controls/CustomSelect";

interface DropdownPosition {
  top: number;
  left: number;
  minWidth: number;
  maxWidth: string;
  maxHeight: number;
  opensAbove: boolean;
}

const MENU_EDGE = 8;
const MENU_MAX_HEIGHT = 380;
/** Longest line a menu grows to for options wider than their trigger. */
const MENU_READABLE_WIDTH = "30rem";

interface CustomSelectPositionOptions extends Pick<CustomSelectProps,
  "className" | "menuClassName" | "portalContainer" | "size" | "triggerClassName"> {
  open: boolean;
  editable: boolean;
  value: string | number;
  overlayContainer: HTMLElement | null;
  triggerRef: RefObject<HTMLButtonElement | HTMLInputElement | null>;
  menuRef: RefObject<HTMLUListElement | null>;
}

export function useCustomSelectPosition({
  open, editable, value, overlayContainer, portalContainer, className, menuClassName,
  size, triggerClassName, triggerRef, menuRef,
}: CustomSelectPositionOptions) {
  const [menuPosition, setMenuPosition] = useState<DropdownPosition | null>(null);
  const menuMounted = menuPosition !== null;
  /** Scroll offset that put the current choice on the trigger; set once per opening,
   * so scrolling the list never moves the list itself. */
  const alignedScrollRef = useRef<number | null>(null);
  const canObserveResize = typeof ResizeObserver !== 'undefined';

  const clampMenuLeft = useCallback((left: number) => {
    const menu = menuRef.current;
    if (!menu) return Math.max(MENU_EDGE, left);
    return Math.max(MENU_EDGE, Math.min(Math.max(MENU_EDGE, left), window.innerWidth - MENU_EDGE - menu.getBoundingClientRect().width));
  }, [menuRef]);

  const updateMenuPosition = useCallback(() => {
    const trigger = triggerRef.current;
    if (!trigger) return;

    const rect = trigger.getBoundingClientRect();
    const edge = MENU_EDGE;
    const chromeInset = typeof window !== "undefined"
      ? (parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--app-window-chrome-height")) || 0)
      : 0;
    const viewportWidth = Math.max(0, window.innerWidth - edge * 2);
    const minWidth = Math.min(rect.width, viewportWidth);
    const width = {
      // Aligned with the trigger until the rendered width is known (see below).
      left: clampMenuLeft(rect.left),
      // A narrow trigger must not squeeze long options into a column a few
      // characters wide: the menu grows to its longest option, up to a readable
      // line length and never beyond the viewport.
      minWidth,
      maxWidth: `max(${minWidth}px, min(${viewportWidth}px, ${MENU_READABLE_WIDTH}))`,
    };
    let nextPosition: DropdownPosition;
    if (editable) {
      // Typing stays visible, so suggestions continue from the field's own edge.
      const spaceBelow = Math.max(0, window.innerHeight - rect.bottom - edge);
      const spaceAbove = Math.max(0, rect.top - (edge + chromeInset));
      const opensAbove = spaceBelow < 160 && spaceAbove > spaceBelow;
      const availableSpace = opensAbove ? spaceAbove : spaceBelow;
      nextPosition = {
        ...width, opensAbove,
        top: opensAbove ? rect.top : rect.bottom,
        maxHeight: availableSpace > 0 ? Math.min(240, availableSpace) : 64,
      };
    } else {
      // The list opens in place: the current choice covers the text it was
      // opened from, and the rest of the list runs up and down from there.
      const topLimit = edge + chromeInset;
      const maxHeight = Math.max(64, Math.min(MENU_MAX_HEIGHT, window.innerHeight - edge - topLimit));
      const menu = menuRef.current;
      const current = menu?.querySelector<HTMLElement>('[aria-selected="true"]') ?? menu?.firstElementChild as HTMLElement | null | undefined;
      const center = rect.top + rect.height / 2;
      const offset = current ? current.offsetTop + Math.min(current.offsetHeight, rect.height || current.offsetHeight) / 2 : rect.height / 2;
      const height = Math.min(menu?.offsetHeight ?? 0, maxHeight);
      const bottomLimit = Math.max(topLimit, window.innerHeight - edge - height);
      if (menu && alignedScrollRef.current === null) {
        // A list longer than its box scrolls until the current choice can sit on the trigger.
        const overflow = menu.scrollHeight - menu.clientHeight;
        if (overflow > 0) menu.scrollTop = Math.max(0, Math.min(overflow, offset - height / 2));
        alignedScrollRef.current = menu.scrollTop;
      }
      nextPosition = {
        ...width, maxHeight, opensAbove: false,
        top: Math.round(Math.max(topLimit, Math.min(center - offset + (alignedScrollRef.current ?? 0), bottomLimit))),
      };
    }
    setMenuPosition(previous => previous
      && previous.top === nextPosition.top
      && previous.left === nextPosition.left
      && previous.minWidth === nextPosition.minWidth
      && previous.maxWidth === nextPosition.maxWidth
      && previous.maxHeight === nextPosition.maxHeight
      && previous.opensAbove === nextPosition.opensAbove
      ? previous
      : nextPosition);
  }, [clampMenuLeft, editable, menuRef, triggerRef]);

  const alignMenuLeft = useCallback(() => {
    const menu = menuRef.current;
    if (!menu) return;
    const leftLimit = window.innerWidth - MENU_EDGE - menu.getBoundingClientRect().width;
    setMenuPosition(previous => {
      if (!previous) return previous;
      const left = Math.max(MENU_EDGE, Math.min(Math.max(MENU_EDGE, previous.left), leftLimit));
      return left === previous.left ? previous : { ...previous, left };
    });
  }, [menuRef]);

  useLayoutEffect(() => {
    if (!open) {
      alignedScrollRef.current = null;
      return;
    }
    updateMenuPosition();
    // `menuMounted` runs it again with the rendered list, before the first paint.
  }, [className, editable, menuClassName, menuMounted, open, overlayContainer, portalContainer, size, triggerClassName, updateMenuPosition, value]);

  // The menu's width follows its options, so its far edge is only known once it
  // is rendered: shift it toward the start just enough to stay inside the viewport.
  useLayoutEffect(() => {
    if (!open || !menuPosition || !canObserveResize) return;
    alignMenuLeft();
  }, [alignMenuLeft, canObserveResize, menuPosition, open]);

  // Legacy WebViews without ResizeObserver need the original render-driven
  // measurement path because mutable option arrays and CSS-only changes have no observer signal.
  // This intentionally has no dependency list so same-reference option mutations are measured.
  useLayoutEffect(() => {
    if (!open || !menuPosition || canObserveResize) return;
    updateMenuPosition();
  });

  useLayoutEffect(() => {
    if (!open || !menuMounted || !canObserveResize) return;
    const trigger = triggerRef.current;
    const menu = menuRef.current;
    if (!trigger || !menu) return;
    const observer = new ResizeObserver(() => {
      updateMenuPosition();
    });
    observer.observe(trigger);
    observer.observe(menu);
    return () => observer.disconnect();
  }, [canObserveResize, menuMounted, menuRef, open, triggerRef, updateMenuPosition]);

  return { menuPosition, setMenuPosition, updateMenuPosition };
}
