import type { TelemetryEvent, TerminalLine } from "../../shared/api/telemetry";
import type { DashboardCopy } from "../../shared/i18n/dashboardCopy";
import { formatClockTime } from "../dashboard/dashboardFormat";
import "./logs.css";

// The preview only ever shows a handful of lines, so it renders no more than
// it could display at its tallest.
const PREVIEW_EVENTS = 12;
const PREVIEW_TERMINAL_LINES = 24;

interface LogsPreviewProps {
  events: readonly TelemetryEvent[];
  terminalLines: readonly TerminalLine[];
  copy: DashboardCopy["console"];
  onOpenLogs: () => void;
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
 * The newest events and terminal output on the dashboard, read-only. The full,
 * scrollable console with its controls lives in the Logs view.
 */
export default function LogsPreview({ events, terminalLines, copy, onOpenLogs }: LogsPreviewProps) {
  const recentEvents = events.slice(-PREVIEW_EVENTS).reverse();
  const recentLines = terminalLines.slice(-PREVIEW_TERMINAL_LINES);

  return (
    <section aria-label={copy.previewTitle} className="logs-preview" data-testid="logs-preview">
      <div className="logs-preview-head">
        <h2 className="logs-preview-title">{copy.previewTitle}</h2>
        <button
          type="button"
          className="app-button app-button--secondary app-button--sm"
          onClick={onOpenLogs}
        >
          {copy.openLogs}
        </button>
      </div>

      <div className="logs-preview-panes">
        <div className="logs-preview-pane" aria-label={copy.eventsLabel} role="group">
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

        {/* Newest output sits at the bottom, like the terminal it previews. */}
        <div
          className="logs-preview-pane logs-preview-pane--terminal"
          aria-label={copy.terminalLabel}
          role="group"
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
                {line.text || " "}
              </div>
            ))
          )}
        </div>
      </div>
    </section>
  );
}
