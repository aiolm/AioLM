import { useCallback, useEffect, useLayoutEffect, useRef } from "react";
import type { TelemetryEvent, TerminalLine } from "../../shared/api/telemetry";
import type { DashboardCopy } from "../../shared/i18n/dashboardCopy";
import { formatClockTime } from "../dashboard/dashboardFormat";
import "./logs.css";

// Enough rows to fill a pane at its tallest; older rows could never be seen.
const PREVIEW_EVENTS = 40;
const PREVIEW_TERMINAL_LINES = 40;

interface LogsPreviewProps {
  events: readonly TelemetryEvent[];
  terminalLines: readonly TerminalLine[];
  copy: DashboardCopy["console"];
  onOpenLogs: () => void;
  /** Clears the event log and the terminal together, as the Logs view does. */
  onClear: () => void;
}

function levelToneClass(level: string): string {
  switch (level) {
    case "error":
      return "is-error";
    case "warn":
      return "is-warn";
    default:
      return "is-info";
  }
}

/**
 * Keeps a non-scrollable list showing its newest (bottom) row. Rows flow from
 * the top, so a short list leaves no gap above it; only a list taller than the
 * pane is shifted, clipping its oldest rows. Bottom-aligning the rows with
 * flexbox instead left the top of a short list blank.
 */
function useNewestInView() {
  const elementRef = useRef<HTMLDivElement | null>(null);
  const observerRef = useRef<ResizeObserver | null>(null);
  const showNewest = useCallback(() => {
    const element = elementRef.current;
    if (element) element.scrollTop = element.scrollHeight;
  }, []);

  // After every commit, before paint, so a new row never shows below the fold.
  useLayoutEffect(showNewest);

  // The pane changes height with the window and when the dashboard is shown again.
  const ref = useCallback(
    (element: HTMLDivElement | null) => {
      observerRef.current?.disconnect();
      observerRef.current = null;
      elementRef.current = element;
      if (!element || typeof ResizeObserver === "undefined") return;
      observerRef.current = new ResizeObserver(showNewest);
      observerRef.current.observe(element);
    },
    [showNewest],
  );
  useEffect(() => () => observerRef.current?.disconnect(), []);
  return ref;
}

/**
 * The newest event log and process terminal rows on the dashboard, both oldest
 * at the top and newest at the bottom, without scrolling. One action clears
 * both; the full, scrollable console with its other controls is the Logs view.
 */
export default function LogsPreview({
  events,
  terminalLines,
  copy,
  onOpenLogs,
  onClear,
}: LogsPreviewProps) {
  const recentEvents = events.slice(-PREVIEW_EVENTS);
  const recentLines = terminalLines.slice(-PREVIEW_TERMINAL_LINES);
  const eventsRef = useNewestInView();
  const terminalRef = useNewestInView();

  return (
    <section aria-label={copy.previewTitle} className="logs-preview" data-testid="logs-preview">
      <div className="logs-preview-head">
        <h2 className="logs-preview-title">{copy.previewTitle}</h2>
        <div className="logs-preview-actions">
          <button
            type="button"
            className="app-button app-button--secondary app-button--sm"
            disabled={events.length === 0 && terminalLines.length === 0}
            onClick={onClear}
          >
            {copy.clear}
          </button>
          <button
            type="button"
            className="app-button app-button--secondary app-button--sm"
            onClick={onOpenLogs}
          >
            {copy.openLogs}
          </button>
        </div>
      </div>

      <div className="logs-preview-panes">
        <div className="logs-preview-pane" aria-label={copy.eventsLabel} role="group">
          <div
            ref={eventsRef}
            className="logs-preview-list"
            role="log"
            aria-live="off"
            aria-label={copy.eventsHeader}
          >
            {recentEvents.length === 0 ? (
              <p className="logs-empty">{copy.emptyEvents}</p>
            ) : (
              recentEvents.map((event) => (
                <div key={event.seq} className="logs-event-row logs-preview-row app-mono">
                  <span className="logs-event-time">{formatClockTime(event.timestampMs)}</span>
                  <span className={`logs-event-tag ${levelToneClass(event.level)}`}>
                    {event.category}
                  </span>
                  <span className="logs-event-message">{event.message}</span>
                </div>
              ))
            )}
          </div>
        </div>

        <div
          className="logs-preview-pane logs-preview-pane--terminal"
          aria-label={copy.terminalLabel}
          role="group"
        >
          <div
            ref={terminalRef}
            className="logs-preview-list"
            role="log"
            aria-live="off"
            aria-label={copy.terminalHeader}
          >
            {recentLines.length === 0 ? (
              <p className="logs-empty logs-empty--terminal">{copy.emptyTerminal}</p>
            ) : (
              recentLines.map((line) => (
                <div
                  key={`${line.stream}-${line.seq}`}
                  className={`logs-terminal-row logs-preview-row app-mono${
                    line.stream === "stderr" ? " is-stderr" : ""
                  }`}
                >
                  {line.text || " "}
                </div>
              ))
            )}
          </div>
        </div>
      </div>
    </section>
  );
}
