import type { TelemetryEvent, TerminalLine } from "../../shared/api/telemetry";
import type { DashboardCopy } from "../../shared/i18n/dashboardCopy";
import { formatClockTime } from "../dashboard/dashboardFormat";
import { useFollowNewest } from "./useFollowNewest";
import "./logs.css";

// Enough rows to fill a pane at its tallest; older rows could never be seen.
const PREVIEW_EVENTS = 40;
const PREVIEW_TERMINAL_LINES = 40;

interface LogsPreviewProps {
  events: readonly TelemetryEvent[];
  terminalLines: readonly TerminalLine[];
  copy: DashboardCopy["console"];
  onOpenLogs: () => void;
  /** Clears the event log and the terminal together on the preview card. */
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
 * The newest event log and process terminal rows on the dashboard, both oldest
 * at the top and newest at the bottom, without scrolling. One action clears
 * both; the full, scrollable console with per-pane controls is the Logs view.
 *
 * The lists are not scrollable: rows flow from the top, so a short list leaves
 * no gap above it, and only a list taller than the pane is shifted to its
 * newest row, clipping its oldest. Bottom-aligning the rows with flexbox
 * instead left the top of a short list blank. The lists take no scroll or
 * wheel handlers, so they always show the newest row.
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
  const eventsFollow = useFollowNewest();
  const terminalFollow = useFollowNewest();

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
            ref={eventsFollow.scrollRef}
            className="logs-preview-list"
            role="log"
            aria-live="off"
            aria-label={copy.eventsHeader}
          >
            <div ref={eventsFollow.contentRef}>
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
        </div>

        <div
          className="logs-preview-pane logs-preview-pane--terminal"
          aria-label={copy.terminalLabel}
          role="group"
        >
          <div
            ref={terminalFollow.scrollRef}
            className="logs-preview-list"
            role="log"
            aria-live="off"
            aria-label={copy.terminalHeader}
          >
            <div ref={terminalFollow.contentRef}>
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
      </div>
    </section>
  );
}
