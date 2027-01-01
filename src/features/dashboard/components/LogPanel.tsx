import { useEffect, useId, useRef, useState } from "react";
import type { SessionTelemetry, TelemetryEvent, TerminalLine } from "@/shared/api/telemetry";
import { CustomSelect } from "@/shared/components/controls/CustomSelect";
import Icon, { type IconName } from "@/shared/components/display/Icon";
import { useModelNames } from "@/shared/components/model/ModelName";
import { normalizeDisplayText } from "@/shared/lib/displayPaths";
import { isRedundantSessionName } from "@/shared/runtime/sessionUtils";
import type { DashboardCopy } from "../copy/dashboardCopy";
import { formatClockTime } from "../lib/dashboardFormat";
import { useFollowNewest } from "../hooks/useFollowNewest";

type LogSource = "events" | "terminal";
type LogLevel = "all" | "warn" | "error";

interface LogPanelProps {
  sessions: readonly SessionTelemetry[];
  events: readonly TelemetryEvent[];
  terminalLines: readonly TerminalLine[];
  terminalSessionId: string;
  /** The chosen session's output is on its way. */
  terminalLoading?: boolean;
  copy: DashboardCopy["console"];
  expanded: boolean;
  onToggleExpanded: () => void;
  onSelectTerminalSession: (sessionId: string) => void;
  onClearEvents: () => void;
  onClearTerminal: () => void;
}

function portOf(url: string | null | undefined): string | null {
  const port = url?.match(/:(\d+)/)?.[1];
  return port ? `:${port}` : null;
}

/** Names each session by its model, adding what tells two of the same model apart. */
function useTerminalOptions(sessions: readonly SessionTelemetry[], defaultLabel: string) {
  const modelNames = useModelNames(sessions.map((session) => (session.state === "stopped" ? "" : (session.model ?? ""))));
  if (sessions.length === 0) return [{ value: "default", label: defaultLabel }];
  const entries = sessions.map((session, index) => {
    const model = modelNames[index] ?? "";
    const ownName = normalizeDisplayText(session.name || session.id).trim();
    const name = model || (session.id === "default" ? defaultLabel : ownName);
    const tag = session.id === "default" && name !== defaultLabel ? defaultLabel
      : model && ownName && !isRedundantSessionName(session.name, session.model ?? "", model) ? ownName
        : (session.state === "stopped" ? null : portOf(session.url)) ?? session.id;
    return { value: session.id, name, tag };
  });
  const count = (values: string[], value: string) => values.filter((item) => item === value).length;
  const names = entries.map((entry) => entry.name);
  const labels = entries.map((entry) => count(names, entry.name) > 1 && entry.tag !== entry.name ? `${entry.name} (${entry.tag})` : entry.name);
  return entries.map((entry, index) => {
    const label = labels[index] ?? entry.name;
    return { value: entry.value, label: count(labels, label) > 1 ? `${entry.name} (${entry.value})` : label };
  });
}

function eventText(event: TelemetryEvent): string {
  return `${formatClockTime(event.timestampMs)}\t${event.level}\t${event.category}\t${event.message}`;
}

/**
 * Events and process output in one sunken panel under the speeds. Both lists
 * run from oldest to newest and follow the newest row until the reader scrolls up.
 */
export default function LogPanel({
  sessions, events, terminalLines, terminalSessionId, terminalLoading = false, copy, expanded, onToggleExpanded, onSelectTerminalSession, onClearEvents, onClearTerminal,
}: LogPanelProps) {
  const listId = useId();
  const [source, setSource] = useState<LogSource>("events");
  const [level, setLevel] = useState<LogLevel>("all");
  const [copied, setCopied] = useState(false);
  const copiedTimer = useRef<number | undefined>(undefined);
  const follow = useFollowNewest(`${source}:${level}:${source === "terminal" ? terminalSessionId : ""}`);
  const terminalOptions = useTerminalOptions(sessions, copy.defaultSession);
  const showingEvents = source === "events";
  const pid = showingEvents ? undefined : sessions.find((session) => session.id === terminalSessionId)?.pid;

  const warnings = events.filter((event) => event.level === "warn").length;
  const errors = events.filter((event) => event.level === "error").length;
  const shownEvents = level === "all" ? events : events.filter((event) => event.level === level);
  const empty = showingEvents ? shownEvents.length === 0 : terminalLines.length === 0;

  useEffect(() => () => window.clearTimeout(copiedTimer.current), []);
  const copyShown = () => {
    const text = showingEvents ? shownEvents.map(eventText).join("\n") : terminalLines.map((line) => line.text).join("\n");
    void navigator.clipboard.writeText(text).then(() => {
      setCopied(true);
      window.clearTimeout(copiedTimer.current);
      copiedTimer.current = window.setTimeout(() => setCopied(false), 1600);
    }, () => undefined);
  };

  const choice = <T extends string>(value: T, current: T, label: string, onSelect: (value: T) => void, icon?: IconName) => (
    <button key={value} type="button" className="app-tab" aria-pressed={value === current} onClick={() => onSelect(value)}>{icon && <Icon name={icon} size={16} />}{label}</button>
  );
  const copyLabel = copied ? copy.copied : showingEvents ? copy.copyEvents : copy.copyTerminal;
  const clearLabel = showingEvents ? copy.clearEvents : copy.clearTerminal;
  const expandLabel = expanded ? copy.collapse : copy.expand;

  return (
    <section className="log-panel app-on-muted" aria-label={copy.title} data-testid="log-panel">
      <div className="log-panel__head">
        <div className="app-tab-list" role="group" aria-label={copy.title}>
          {choice("events", source, copy.eventsLabel, setSource, "menu")}
          {choice("terminal", source, copy.terminalLabel, setSource, "terminal")}
        </div>
        <div className="log-panel__tools">
          {showingEvents ? (
            <div className="app-tab-list log-panel__filter" role="group" aria-label={copy.filterLabel}>
              {choice("all", level, copy.filterAll, setLevel)}
              {choice("warn", level, copy.filterWarnings.replace("{count}", String(warnings)), setLevel)}
              {choice("error", level, copy.filterErrors.replace("{count}", String(errors)), setLevel)}
            </div>
          ) : (
            <>
              {pid ? <span className="log-panel__pid">PID {pid}</span> : null}
              <CustomSelect
                size="sm"
                className="log-panel__session"
                ariaLabel={copy.targetSessionLabel}
                value={terminalSessionId}
                options={terminalOptions}
                onChange={onSelectTerminalSession}
              />
            </>
          )}
          <button type="button" className="app-icon-button app-icon-button--sm" aria-label={copyLabel} title={copyLabel} disabled={empty} onClick={copyShown}>
            <Icon name={copied ? "check" : "copy"} size={16} />
          </button>
          <button type="button" className="app-icon-button app-icon-button--sm" aria-label={clearLabel} title={clearLabel} disabled={showingEvents ? events.length === 0 : empty} onClick={showingEvents ? onClearEvents : onClearTerminal}>
            <Icon name="trash" size={16} />
          </button>
          <button type="button" className="app-icon-button app-icon-button--sm" aria-label={expandLabel} title={expandLabel} aria-pressed={expanded} onClick={onToggleExpanded}>
            <Icon name={expanded ? "down" : "up"} size={16} />
          </button>
        </div>
      </div>
      <span className="sr-only" role="status">{copied ? copy.copied : ""}</span>

      {/* The list scrolls on its own, so the keyboard has to be able to reach it. */}
      <div
        ref={follow.scrollRef}
        id={listId}
        className={`log-panel__list${showingEvents ? "" : " log-panel__list--terminal"}`}
        role="log"
        aria-live="off"
        aria-label={showingEvents ? copy.eventsLabel : copy.terminalLabel}
        // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex
        tabIndex={0}
        onScroll={follow.onScroll}
        onWheel={follow.onWheel}
      >
        <div ref={follow.contentRef}>
          {empty && <p className="log-panel__empty">{!showingEvents ? (terminalLoading ? copy.loadingTerminal : copy.emptyTerminal) : events.length === 0 ? copy.emptyEvents : copy.emptyFiltered}</p>}
          {showingEvents
            ? shownEvents.map((event) => (
              <div key={event.seq} className="log-row" title={event.category}>
                <time className="log-row__time">{formatClockTime(event.timestampMs)}</time>
                {(event.level === "warn" || event.level === "error") && (
                  <strong className="log-row__level" data-level={event.level}>{event.level === "warn" ? copy.levelWarning : copy.levelError}</strong>
                )}
                <span className="log-row__message">{event.message}</span>
              </div>
            ))
            : terminalLines.map((line) => (
              <div key={`${line.stream}-${line.seq}`} className="terminal-row" data-stream={line.stream} title={line.stream}>{line.text || " "}</div>
            ))}
        </div>
      </div>
    </section>
  );
}
