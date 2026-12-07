import { useEffect, useRef, useState } from "react";
import type { SessionTelemetry, TelemetryEvent, TerminalLine } from "../../shared/api/telemetry";
import type { DashboardCopy } from "../../shared/i18n/dashboardCopy";
import { CustomSelect } from "../../shared/ui/CustomSelect";
import { useModelNames } from "../../shared/ui/ModelName";
import StableLabel from "../../shared/ui/StableLabel";
import { formatClockTime } from "../dashboard/dashboardFormat";

interface LogsConsoleProps {
  sessions: readonly SessionTelemetry[];
  events: readonly TelemetryEvent[];
  terminalLines: readonly TerminalLine[];
  terminalSessionId: string;
  consolePaused: boolean;
  copy: DashboardCopy["console"];
  onSelectTerminalSession: (sessionId: string) => void;
  onTogglePaused: () => void;
  onClearEvents: () => void;
  onClearTerminal: () => void;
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

/** Event log and process terminal side by side, filling the Logs view. */
export default function LogsConsole({
  sessions,
  events,
  terminalLines,
  terminalSessionId,
  consolePaused,
  copy,
  onSelectTerminalSession,
  onTogglePaused,
  onClearEvents,
  onClearTerminal,
}: LogsConsoleProps) {
  const [copied, setCopied] = useState(false);
  const terminalScrollRef = useRef<HTMLDivElement | null>(null);
  const pinnedToBottomRef = useRef(true);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    const el = terminalScrollRef.current;
    if (!el || consolePaused || !pinnedToBottomRef.current) return;
    el.scrollTop = el.scrollHeight;
  }, [terminalLines, consolePaused]);

  useEffect(
    () => () => {
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    },
    [],
  );

  const terminalSession = sessions.find((session) => session.id === terminalSessionId);
  const modelNames = useModelNames(sessions.map((session) => session.model ?? ""));
  const terminalOptions =
    sessions.length > 0
      ? sessions.map((session, index) => ({
          value: session.id,
          label: `${modelNames[index] || session.name} (${session.id})`,
        }))
      : [{ value: "default", label: "default" }];
  const orderedEvents = events.slice().reverse();

  const handleClear = () => {
    onClearEvents();
    onClearTerminal();
  };

  const handleCopy = async () => {
    const payload =
      terminalLines.length > 0
        ? terminalLines.map((line) => line.text).join("\n")
        : orderedEvents
            .map(
              (event) =>
                `${formatClockTime(event.timestampMs)} [${event.level}] [${event.category}]${event.sessionId ? ` (${event.sessionId})` : ""} ${event.message}`,
            )
            .join("\n");
    if (!payload) return;
    try {
      await navigator.clipboard.writeText(payload);
      setCopied(true);
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => setCopied(false), 1600);
    } catch {
      // Clipboard unavailable in restricted browser preview.
    }
  };

  const hasCopyableContent = terminalLines.length > 0 || orderedEvents.length > 0;

  return (
    <section aria-label={copy.title} className="logs-console" data-testid="logs-console">
      {/* One header row: each pane carries its own label, and the shared
          controls sit on the terminal pane's side of the row. */}
      <div className="logs-panes">
        <div className="logs-pane">
          <div className="logs-pane-head">
            <span className="logs-pane-title" title={copy.eventsHeader}>
              {copy.eventsLabel}
            </span>
            <span className="logs-pane-meta app-mono">
              {consolePaused ? `${copy.pausedBadge} · ` : ""}
              {copy.eventsCount.replace("{count}", String(orderedEvents.length))}
            </span>
          </div>
          <div className="logs-list">
            {orderedEvents.length === 0 ? (
              <p className="logs-empty">{copy.emptyEvents}</p>
            ) : (
              orderedEvents.map((event) => (
                <div key={event.seq} className="logs-event-row app-mono">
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

        <div className="logs-pane">
          <div className="logs-pane-head">
            <div className="logs-pane-heading">
              <span className="logs-pane-title" title={copy.terminalHeader}>
                {copy.terminalLabel}
              </span>
              {terminalSession?.pid ? (
                <span className="logs-pane-meta app-mono" title={copy.terminalStreamHint}>
                  PID {terminalSession.pid}
                </span>
              ) : null}
            </div>
            <div className="logs-actions">
              <CustomSelect
                size="sm"
                className="logs-terminal-select"
                ariaLabel={copy.targetSessionLabel}
                value={terminalSessionId}
                options={terminalOptions}
                onChange={onSelectTerminalSession}
              />

              <button
                type="button"
                className={`app-button app-button--secondary app-button--sm${
                  consolePaused ? " is-paused" : ""
                }`}
                aria-pressed={consolePaused}
                onClick={onTogglePaused}
              >
                <StableLabel
                  value={consolePaused ? copy.resume : copy.pause}
                  labels={[copy.pause, copy.resume]}
                />
              </button>

              <button
                type="button"
                className="app-button app-button--secondary app-button--sm"
                disabled={!hasCopyableContent}
                onClick={handleClear}
              >
                {copy.clear}
              </button>

              <button
                type="button"
                className="app-button app-button--secondary app-button--sm"
                disabled={!hasCopyableContent}
                onClick={() => void handleCopy()}
              >
                <StableLabel
                  value={copied ? copy.copied : copy.copy}
                  labels={[copy.copy, copy.copied]}
                />
              </button>
            </div>
          </div>
          <div
            ref={terminalScrollRef}
            className="logs-list logs-terminal-list"
            role="log"
            aria-live="off"
            aria-label={copy.terminalHeader}
            onScroll={(event) => {
              const el = event.currentTarget;
              pinnedToBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight <= 24;
            }}
          >
            {terminalLines.length === 0 ? (
              <p className="logs-empty logs-empty--terminal">{copy.emptyTerminal}</p>
            ) : (
              terminalLines.map((line) => (
                <div
                  key={`${line.stream}-${line.seq}`}
                  className={`logs-terminal-row app-mono${
                    line.stream === "stderr" ? " is-stderr" : ""
                  }`}
                >
                  {line.text || " "}
                </div>
              ))
            )}
          </div>
        </div>
      </div>
    </section>
  );
}
