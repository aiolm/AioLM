import { useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { OverlayContainerContext } from './CustomSelect';
import { createPortal } from "react-dom";
import { useI18n } from "../../i18n/i18n";
import { normalizeDisplayText } from "../../lib/displayPaths";

export interface TooltipContent {
  title: string;
  description: string;
}

interface TooltipProps {
  content: TooltipContent | string;
  /** Accessible name for the help affordance. */
  label?: string;
  id?: string;
}

/** A viewport-positioned help popover, also associated with its control for AT. */
export default function Tooltip({ content, label, id }: TooltipProps) {
  const overlayContainer = useContext(OverlayContainerContext);
  const { t } = useI18n();
  const title = typeof content === "string" ? undefined : content.title;
  const description = typeof content === "string" ? content : content.description;
  const tooltipId = id ? `${id}-tooltip` : undefined;
  const resolvedLabel = label ?? t("common.help");
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLSpanElement>(null);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [pinned, setPinned] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const open = ((hovered || focused) && !dismissed) || pinned;
  const [position, setPosition] = useState<CSSProperties | null>(null);

  const updatePosition = useCallback(() => {
    const trigger = triggerRef.current;
    if (!trigger) return;
    const rect = trigger.getBoundingClientRect();
    const width = Math.min(260, window.innerWidth - 32);
    const measuredHeight = popoverRef.current?.getBoundingClientRect().height ?? 80;
    const chromeInset = typeof window !== "undefined"
      ? (parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--app-window-chrome-height")) || 0)
      : 0;
    const minTop = 16 + chromeInset;
    const left = Math.max(16, Math.min(rect.left, window.innerWidth - width - 16));
    const below = rect.bottom + 7;
    const top = below + measuredHeight <= window.innerHeight - 16
      ? Math.max(minTop, below)
      : Math.max(minTop, rect.top - measuredHeight - 7);
    setPosition((previous) =>
      previous?.left === left && previous?.top === top && previous?.width === width
        ? previous
        : { left, top, width },
    );
  }, []);

  useLayoutEffect(() => {
    if (!open) {
      setPosition(null);
      return;
    }
    updatePosition();
    window.addEventListener("resize", updatePosition);
    window.addEventListener("scroll", updatePosition, { capture: true, passive: true });
    return () => {
      window.removeEventListener("resize", updatePosition);
      window.removeEventListener("scroll", updatePosition, true);
    };
  }, [open, updatePosition]);

  useEffect(() => {
    if (!open) return;
    const dismiss = () => { setPinned(false); setFocused(false); setDismissed(true); };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        dismiss();
      }
    };
    window.addEventListener("aiolm:navigate", dismiss);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("aiolm:navigate", dismiss);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [open]);

  const popover = typeof document !== "undefined" ? createPortal(
    <span ref={popoverRef} id={tooltipId} role="tooltip" className={`app-tooltip-popover ${open && position ? "is-open" : ""}`} style={position ?? undefined}>
      {title && <strong className="app-tooltip-title">{normalizeDisplayText(title)}</strong>}
      <span>{normalizeDisplayText(description)}</span>
    </span>,
    overlayContainer ?? document.body,
  ) : null;

  return (
    <span
      className="app-tooltip"
      data-tooltip
      onMouseEnter={() => { setHovered(true); setDismissed(false); }}
      onMouseLeave={() => { setHovered(false); setDismissed(false); }}
    >
      <button
        ref={triggerRef}
        type="button"
        className="app-icon-button app-icon-button--sm"
        aria-label={normalizeDisplayText(resolvedLabel)}
        aria-describedby={tooltipId}
        aria-expanded={open}
        onFocus={() => { setFocused(true); setDismissed(false); }}
        onBlur={() => { setFocused(false); setPinned(false); setDismissed(false); }}
        onClick={() => {
          if (pinned) { setPinned(false); setDismissed(true); }
          else if (open) { setPinned(true); }
          else { setPinned(true); setDismissed(false); }
        }}
        onKeyDown={event => {
          if (event.key === "Escape" && open) {
            event.preventDefault();
            event.stopPropagation();
            setPinned(false);
            setFocused(false);
            setDismissed(true);
          }
        }}
      >
        <svg aria-hidden="true" focusable="false" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
          <circle cx="12" cy="12" r="9" />
          <path d="M9.5 9a2.5 2.5 0 0 1 5 0c0 1.7-2.5 2-2.5 4" />
          <circle cx="12" cy="16.5" r=".9" fill="currentColor" stroke="none" />
        </svg>
      </button>
      {popover}
    </span>
  );
}
