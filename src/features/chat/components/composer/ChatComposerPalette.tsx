import { useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { normalizeDisplayText } from "@/shared/lib/displayPaths";

export interface ComposerPaletteItem {
  id: string;
  token: string;
  description?: string;
  stateMarker?: "[x]" | "[ ]" | "[●]";
  checked?: boolean;
  disabled?: boolean;
  onComplete?: () => void;
  onSelect: () => void;
}

export type ComposerPaletteMode = "slash" | "mention" | "mcp" | "skills-view" | "model";

export interface ComposerPaletteNotice {
  tone: "info" | "warning" | "error";
  text: string;
}

interface ChatComposerPaletteProps {
  mode: ComposerPaletteMode;
  listboxId: string;
  label: string;
  heading?: string | null;
  headingMeta?: string | string[] | null;
  notice?: ComposerPaletteNotice | null;
  items: ComposerPaletteItem[];
  highlightedIndex: number;
  onHighlight: (index: number) => void;
  emptyMessage: string | null;
  footerHint: string;
}

export default function ChatComposerPalette({
  mode,
  listboxId,
  label,
  heading = null,
  headingMeta = null,
  notice = null,
  items,
  highlightedIndex,
  onHighlight,
  emptyMessage,
  footerHint,
}: ChatComposerPaletteProps) {
  const listRef = useRef<HTMLUListElement | null>(null);
  const lastPointerPosRef = useRef<{ x: number; y: number } | null>(null);

  useLayoutEffect(() => {
    if (highlightedIndex >= 0) {
      listRef.current?.children[highlightedIndex]?.scrollIntoView?.({ block: "nearest" });
    }
  }, [highlightedIndex, items.length]);

  // The list grows up from the composer, as far as the page reaches under the window header.
  const rootRef = useRef<HTMLDivElement | null>(null);
  const [room, setRoom] = useState<number | null>(null);
  useLayoutEffect(() => {
    const composer = rootRef.current?.parentElement;
    const page = composer?.closest<HTMLElement>(".chat-page");
    if (!composer || !page) return undefined;
    const fit = () => {
      const available = composer.getBoundingClientRect().top - page.getBoundingClientRect().top - 14;
      setRoom(page.clientHeight > 0 ? Math.max(0, Math.floor(available)) : null);
    };
    fit();
    if (typeof ResizeObserver === "undefined") return undefined;
    const observer = new ResizeObserver(fit);
    observer.observe(composer);
    observer.observe(page);
    return () => observer.disconnect();
  }, []);

  const maxTokenLen = items.reduce((max, item) => {
    const markerWidth = item.stateMarker ? 4 : 0;
    return Math.max(max, markerWidth + normalizeDisplayText(item.token).length);
  }, 12);
  const paletteStyle = {
    "--cli-token-col": `${Math.min(34, Math.max(12, maxTokenLen + 2))}ch`,
    ...(room === null ? {} : { maxHeight: room }),
  } as CSSProperties;

  const isMultiSelect = mode === "mcp" || mode === "skills-view";

  return (
    <div ref={rootRef} className={`chat-cli-palette chat-cli-palette--${mode}`} style={paletteStyle}>
      {(heading || headingMeta) && (
        <div className="chat-cli-heading">
          {heading && <span className="chat-cli-heading-title">{heading}</span>}
          {headingMeta && (
            <div className="chat-cli-heading-meta">
              {(Array.isArray(headingMeta) ? headingMeta : [headingMeta]).map((meta, index) => (
                <span key={index} className="chat-cli-heading-meta-item">{meta}</span>
              ))}
            </div>
          )}
        </div>
      )}
      {notice && (
        <div className={`chat-cli-note chat-cli-note--${notice.tone}`} role={notice.tone === "error" ? "alert" : "status"}>
          {normalizeDisplayText(notice.text).split("\n").map((line, index) => (
            <p key={index} className="chat-cli-note-line">{line}</p>
          ))}
        </div>
      )}
      <ul
        ref={listRef}
        id={listboxId}
        role="listbox"
        aria-label={label}
        aria-multiselectable={isMultiSelect ? true : undefined}
        className="chat-cli-list"
      >
        {items.map((item, index) => {
          const optionId = `${listboxId}-opt-${index}`;
          const isHighlighted = index === highlightedIndex;
          const isToggle = item.checked !== undefined;
          const ariaSelected = isToggle ? item.checked : isHighlighted;
          return (
            <li
              key={item.id}
              id={optionId}
              role="option"
              aria-selected={ariaSelected}
              aria-disabled={item.disabled || undefined}
              aria-labelledby={`${optionId}-token`}
              aria-describedby={item.description ? `${optionId}-desc` : undefined}
              onMouseDown={(event) => event.preventDefault()}
              onMouseMove={(event) => {
                const prev = lastPointerPosRef.current;
                if (prev && prev.x === event.clientX && prev.y === event.clientY) return;
                lastPointerPosRef.current = { x: event.clientX, y: event.clientY };
                if (!item.disabled && index !== highlightedIndex) onHighlight(index);
              }}
              onClick={() => {
                if (item.disabled) return;
                if (mode === "slash" && item.onComplete) item.onComplete();
                else item.onSelect();
              }}
              onKeyDown={(event) => {
                if (!item.disabled && (event.key === "Enter" || event.key === " ")) {
                  event.preventDefault();
                  item.onSelect();
                }
              }}
              className={`chat-cli-option${isHighlighted ? " is-highlighted" : ""}${item.checked ? " is-selected" : ""}${item.disabled ? " is-disabled" : ""}`}
            >
              <span className="chat-cli-cursor" aria-hidden="true">{isHighlighted ? "›" : ""}</span>
              <span className="chat-cli-token-cell">
                {item.stateMarker && (
                  <span className={`chat-cli-state${item.checked ? " is-checked" : ""}`} aria-hidden="true">
                    {item.stateMarker}
                  </span>
                )}
                <span id={`${optionId}-token`} className="chat-cli-token" title={normalizeDisplayText(item.token)}>{normalizeDisplayText(item.token)}</span>
              </span>
              {item.description && (
                <span id={`${optionId}-desc`} className="chat-cli-desc" title={normalizeDisplayText(item.description)}>{normalizeDisplayText(item.description)}</span>
              )}
            </li>
          );
        })}
      </ul>
      {items.length === 0 && emptyMessage && (
        <p className="chat-cli-note chat-cli-note--empty" role="status">{emptyMessage}</p>
      )}
      <div className="chat-cli-footer" aria-hidden="true">{footerHint}</div>
    </div>
  );
}
