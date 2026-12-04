import { useEffect, useRef, useState } from "react";
import type { SessionTelemetry, TelemetryEvent, TerminalLine } from "../../shared/api/telemetry";
import type { DashboardCopy } from "../../shared/i18n/dashboardCopy";
import { CustomSelect } from "../../shared/ui/CustomSelect";
import { useModelNames } from "../../shared/ui/ModelName";
import StableLabel from "../../shared/ui/StableLabel";
import { formatClockTime } from "./dashboardFormat";

interface DashboardConsoleZoneProps {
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

export default function DashboardConsoleZone({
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
}: DashboardConsoleZoneProps) {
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
    <section
      aria-label={copy.title}
      className="dashboard-zone dashboard-console-zone"
      data-testid="dashboard-console-zone"
    >
      <div className="dashboard-zone-header dashboard-console-toolbar">
        <div className="dashboard-zone-header-left">
          <h2 className="dashboard-zone-title">{copy.title}</h2>
        </div>

        <div className="dashboard-zone-actions">
          <CustomSelect
            size="sm"
            className="dashboard-terminal-select"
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

      <div className="dashboard-console-panes dashboard-console-panes--split">
        <div className="dashboard-console-pane dashboard-console-pane--events">
          <div className="dashboard-pane-subhead">
            <span>{copy.eventsHeader}</span>
            <span className="dashboard-pane-meta app-mono">
              {consolePaused ? `${copy.pausedBadge} · ` : ""}
              {copy.eventsCount.replace("{count}", String(orderedEvents.length))}
            </span>
          </div>
          <div className="dashboard-console-list dashboard-log-list">
            {orderedEvents.length === 0 ? (
              <p className="dashboard-console-empty">{copy.emptyEvents}</p>
            ) : (
              orderedEvents.map((event) => (
                <div key={event.seq} className="dashboard-log-row app-mono">
                  <span className="dashboard-log-time">
                    {formatClockTime(event.timestampMs)}
                  </span>
                  <span className={`dashboard-log-tag ${levelToneClass(event.level)}`}>
                    {event.category}
                  </span>
                  <span className="dashboard-log-message">{event.message}</span>
                </div>
              ))
            )}
          </div>
        </div>

        <div className="dashboard-console-pane dashboard-console-pane--terminal">
          <div className="dashboard-pane-subhead dashboard-pane-subhead--terminal">
            <span>{copy.terminalHeader}</span>
            <span className="dashboard-pane-meta app-mono">
              {terminalSession?.pid ? `PID ${terminalSession.pid} · ` : ""}
              {copy.terminalStreamHint}
            </span>
          </div>
          <div
            ref={terminalScrollRef}
            className="dashboard-console-list dashboard-terminal-list"
            role="log"
            aria-live="off"
            aria-label={copy.terminalHeader}
            onScroll={(event) => {
              const el = event.currentTarget;
              pinnedToBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight <= 24;
            }}
          >
            {terminalLines.length === 0 ? (
              <p className="dashboard-console-empty dashboard-console-empty--terminal">
                {copy.emptyTerminal}
              </p>
            ) : (
              terminalLines.map((line) => (
                <div
                  key={`${line.stream}-${line.seq}`}
                  className={`dashboard-terminal-row app-mono${
                    line.stream === "stderr" ? " is-stderr" : ""
                  }`}
                >
                  {line.text || "\u00a0"}
                </div>
              ))
            )}
          </div>
        </div>
      </div>
    </section>
  );
}
