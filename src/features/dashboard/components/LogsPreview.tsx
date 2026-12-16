import type { SessionTelemetry, TelemetryEvent, TerminalLine } from "@/shared/api/telemetry";
import type { DashboardCopy } from "../copy/dashboardCopy";
import { formatClockTime } from "../lib/dashboardFormat";
import { useFollowNewest } from "../hooks/useFollowNewest";
import "../logs.css";

// Keep a bounded recent window in each live pane.
const PREVIEW_EVENTS = 40;
const PREVIEW_TERMINAL_LINES = 40;

interface LogsPreviewProps {
  events: readonly TelemetryEvent[];
  terminalLines: readonly TerminalLine[];
  terminalSessionId: string;
  sessions: readonly Pick<SessionTelemetry, "id" | "name">[];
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

/** Keeps recent logs available alongside the dashboard's live readings. */
export default function LogsPreview({
  events,
  terminalLines,
  terminalSessionId,
  sessions,
  copy,
  onOpenLogs,
  onClear,
}: LogsPreviewProps) {
  const recentEvents = events.slice(-PREVIEW_EVENTS);
  const recentLines = terminalLines.slice(-PREVIEW_TERMINAL_LINES);
  const sessionNames = new Map(sessions.map((session) => [session.id, session.name]));
  const eventsFollow = useFollowNewest();
  const terminalFollow = useFollowNewest(terminalSessionId);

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
            onScroll={eventsFollow.onScroll}
            onWheel={eventsFollow.onWheel}
          >
            <div ref={eventsFollow.contentRef}>
              {recentEvents.length === 0 && <p className="logs-empty">{copy.emptyEvents}</p>}
              {recentEvents.map((event) => {
                const session = event.sessionId && event.sessionId !== "default"
                  ? sessionNames.get(event.sessionId) ?? event.sessionId
                  : null;
                return (
                  <div key={event.seq} className="logs-event-row logs-preview-row app-mono">
                    <span className="logs-event-time">{formatClockTime(event.timestampMs)}</span>
                    <span className={`logs-event-tag ${levelToneClass(event.level)}`}>{event.category}</span>
                    <span className="logs-event-message logs-preview-text">
                      {event.inferenceRates ? (
                        <>
                          <span className="logs-preview-summary">
                            <span>{copy.inferenceCompleted}</span>
                            {session && <>{' '}<span className="logs-preview-session">{session}</span></>}
                          </span>
                          {' '}
                          <span className="logs-preview-rates">{event.inferenceRates}</span>
                        </>
                      ) : event.message}
                    </span>
                  </div>
                );
              })}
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
            onScroll={terminalFollow.onScroll}
            onWheel={terminalFollow.onWheel}
          >
            <div ref={terminalFollow.contentRef}>
              {recentLines.length === 0 ? (
                <p className="logs-empty logs-empty--terminal">{copy.emptyTerminal}</p>
              ) : (
                recentLines.map((line) => (
                  <div
                    key={`${line.stream}-${line.seq}`}
                    className={`logs-terminal-row logs-preview-row app-mono${line.stream === "stderr" ? " is-stderr" : ""}`}
                  >
                    <span className="logs-preview-text">{line.text || "\u00a0"}</span>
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
