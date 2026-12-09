import { useEffect, useRef } from "react";
import type { SessionTelemetry, TelemetryEvent, TerminalLine } from "../../shared/api/telemetry";
import type { DashboardCopy } from "../../shared/i18n/dashboardCopy";
import { normalizeDisplayText } from "../../shared/lib/displayPaths";
import { isRedundantSessionName } from "../../shared/runtime/sessionUtils";
import { CustomSelect } from "../../shared/ui/CustomSelect";
import { useModelNames } from "../../shared/ui/ModelName";
import { formatClockTime } from "../dashboard/dashboardFormat";

interface LogsConsoleProps {
  sessions: readonly SessionTelemetry[];
  events: readonly TelemetryEvent[];
  terminalLines: readonly TerminalLine[];
  terminalSessionId: string;
  defaultSessionLabel: string;
  copy: DashboardCopy["console"];
  onSelectTerminalSession: (sessionId: string) => void;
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

function extractPort(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    return parsed.port ? `:${parsed.port}` : null;
  } catch {
    const match = url.match(/:(\d+)/);
    return match ? `:${match[1]}` : null;
  }
}

/** Event log and process terminal side by side, filling the Logs view. */
export default function LogsConsole({
  sessions,
  events,
  terminalLines,
  terminalSessionId,
  defaultSessionLabel,
  copy,
  onSelectTerminalSession,
  onClearEvents,
  onClearTerminal,
}: LogsConsoleProps) {
  const terminalScrollRef = useRef<HTMLDivElement | null>(null);
  const pinnedToBottomRef = useRef(true);

  useEffect(() => {
    const el = terminalScrollRef.current;
    if (!el || !pinnedToBottomRef.current) return;
    el.scrollTop = el.scrollHeight;
  }, [terminalLines]);

  const terminalSession = sessions.find((session) => session.id === terminalSessionId);
  const modelNames = useModelNames(sessions.map((session) => (session.state === "stopped" ? "" : (session.model ?? ""))));
  const rawOptions = sessions.map((session, index) => {
    const isStopped = session.state === "stopped";
    const modelName = isStopped ? "" : (modelNames[index] || "");
    const rawName = normalizeDisplayText(session.name || session.id).trim();
    const fallbackName = session.id === "default" ? defaultSessionLabel : rawName;
    const baseLabel = modelName || fallbackName;
    const port = isStopped ? null : extractPort(session.url);
    const tag = session.id === "default"
      ? (defaultSessionLabel !== baseLabel ? defaultSessionLabel : (port ?? session.id))
      : (modelName && !isRedundantSessionName(session.name, session.model ?? "", modelName) && rawName
        ? rawName
        : (port ?? session.id));
    return { value: session.id, baseLabel, tag };
  });
  const baseCounts = new Map<string, number>();
  for (const entry of rawOptions) baseCounts.set(entry.baseLabel, (baseCounts.get(entry.baseLabel) ?? 0) + 1);
  const disambiguated = rawOptions.map((entry) => ({
    value: entry.value,
    baseLabel: entry.baseLabel,
    label: (baseCounts.get(entry.baseLabel) ?? 0) > 1 && entry.tag && entry.tag !== entry.baseLabel
      ? `${entry.baseLabel} (${entry.tag})`
      : entry.baseLabel,
  }));
  const labelCounts = new Map<string, number>();
  for (const entry of disambiguated) labelCounts.set(entry.label, (labelCounts.get(entry.label) ?? 0) + 1);
  const terminalOptions = sessions.length > 0
    ? disambiguated.map((entry) => ({
        value: entry.value,
        label: (labelCounts.get(entry.label) ?? 0) > 1 ? `${entry.baseLabel} (${entry.value})` : entry.label,
      }))
    : [{ value: "default", label: defaultSessionLabel }];
  const orderedEvents = events.slice().reverse();

  return (
    <section aria-label={copy.title} className="logs-console" data-testid="logs-console">
      <div className="logs-panes">
        <div className="logs-pane">
          <div className="logs-pane-head">
            <div className="logs-pane-heading">
              <span className="logs-pane-title" title={copy.eventsHeader}>
                {copy.eventsLabel}
              </span>
              <span className="logs-pane-meta app-mono">
                {copy.eventsCount.replace("{count}", String(orderedEvents.length))}
              </span>
            </div>
            <div className="logs-actions">
              <button
                type="button"
                className="app-button app-button--secondary app-button--sm"
                aria-label={copy.clearEvents}
                title={copy.clearEvents}
                disabled={orderedEvents.length === 0}
                onClick={onClearEvents}
              >
                {copy.clear}
              </button>
            </div>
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
                className="app-button app-button--secondary app-button--sm"
                aria-label={copy.clearTerminal}
                title={copy.clearTerminal}
                disabled={terminalLines.length === 0}
                onClick={onClearTerminal}
              >
                {copy.clear}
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
