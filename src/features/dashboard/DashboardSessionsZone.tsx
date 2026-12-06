import { useEffect, useRef, useState } from "react";
import type { ApiListenerSnapshot, SessionTelemetry } from "../../shared/api/telemetry";
import type { DashboardCopy } from "../../shared/i18n/dashboardCopy";
import type { ViewId } from "../../shared/types/navigation";
import StableLabel from "../../shared/ui/StableLabel";
import StatusBadge from "../../shared/ui/StatusBadge";
import type { BadgeTone } from "../../shared/ui/Badge";
import { useModelNames } from "../../shared/ui/ModelName";
import { formatGibWithUnit, formatTps, formatUptime } from "./dashboardFormat";

interface DashboardSessionsZoneProps {
  sessions: readonly SessionTelemetry[];
  selectedSession: SessionTelemetry | undefined;
  selectedSessionId: string | null;
  apiListener: ApiListenerSnapshot | undefined;
  busySessionId: string | null;
  unloadingAll: boolean;
  copy: DashboardCopy["sessions"];
  onSelectSession: (sessionId: string) => void;
  onStartSession: (sessionId: string) => void;
  onStopSession: (sessionId: string) => void;
  onUnloadAll: () => void;
  onOpenModels: () => void;
  onOpenSessionSettings: (sessionId: string) => void;
  onNavigate: (view: ViewId) => void;
}

function sessionTone(state: string): BadgeTone {
  switch (state) {
    case "running":
      return "success";
    case "starting":
    case "stopping":
      return "warning";
    case "failed":
    case "crashed":
      return "danger";
    default:
      return "neutral";
  }
}

function sessionStateLabel(state: string, copy: DashboardCopy["sessions"]): string {
  switch (state) {
    case "running":
      return copy.stateRunning;
    case "starting":
      return copy.stateStarting;
    case "stopping":
      return copy.stateStopping;
    case "failed":
      return copy.stateFailed;
    case "crashed":
      return copy.stateCrashed;
    default:
      return copy.stateStopped;
  }
}

function extractPortSuffix(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    return parsed.port ? `:${parsed.port}` : null;
  } catch {
    const match = url.match(/:(\d+)/);
    return match ? `:${match[1]}` : null;
  }
}

export default function DashboardSessionsZone({
  sessions,
  selectedSession,
  selectedSessionId,
  apiListener,
  busySessionId,
  unloadingAll,
  copy,
  onSelectSession,
  onStartSession,
  onStopSession,
  onUnloadAll,
  onOpenModels,
  onOpenSessionSettings,
  onNavigate,
}: DashboardSessionsZoneProps) {
  const [urlCopied, setUrlCopied] = useState(false);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    setUrlCopied(false);
  }, [selectedSession?.url, apiListener?.url]);

  useEffect(
    () => () => {
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    },
    [],
  );

  // Rows name the model as the rest of the app does; the full path stays in the tooltip.
  const modelNames = useModelNames(sessions.map((session) => session.model ?? ""));
  const activeSessionsCount = sessions.filter(
    (session) => session.state === "running" || session.state === "starting",
  ).length;

  const isSelectedBusy =
    unloadingAll ||
    (selectedSession !== undefined &&
      (busySessionId === selectedSession.id || selectedSession.state === "stopping"));
  const isSelectedActive =
    selectedSession?.state === "running" || selectedSession?.state === "starting";

  const activeEndpointUrl = selectedSession?.url || apiListener?.url || null;

  const copyEndpoint = async () => {
    if (!activeEndpointUrl) return;
    try {
      await navigator.clipboard.writeText(activeEndpointUrl);
      setUrlCopied(true);
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => setUrlCopied(false), 1600);
    } catch {
      // Clipboard unavailable in restricted browser context.
    }
  };

  return (
    <section
      aria-label={copy.title}
      className="dashboard-zone dashboard-sessions-zone"
      data-testid="dashboard-sessions-zone"
    >
      <div className="dashboard-zone-header">
        <div className="dashboard-zone-header-left">
          <h2 className="dashboard-zone-title">{copy.title}</h2>
          <span className="dashboard-count-pill app-mono">
            {activeSessionsCount}/{sessions.length}
          </span>
        </div>

        <div className="dashboard-zone-actions">
          <button
            type="button"
            className="app-button app-button--secondary app-button--sm"
            disabled={activeSessionsCount === 0 || unloadingAll}
            onClick={onUnloadAll}
          >
            {copy.unloadAll}
          </button>
          <button
            type="button"
            className="app-button app-button--primary app-button--sm"
            onClick={onOpenModels}
          >
            {copy.loadModel}
          </button>
        </div>
      </div>

      <div className="dashboard-sessions-list">
        {sessions.length === 0 ? (
          <div className="dashboard-sessions-empty">
            <p className="dashboard-sessions-empty-title">{copy.emptyTitle}</p>
            <p className="dashboard-sessions-empty-desc">{copy.emptyDescription}</p>
            <button
              type="button"
              className="app-button app-button--primary app-button--sm"
              onClick={onOpenModels}
            >
              {copy.loadModel}
            </button>
          </div>
        ) : (
          <ul className="dashboard-session-items">
            {sessions.map((session, index) => {
              const isSelected = session.id === selectedSessionId;
              const modelName = modelNames[index];
              const pp = session.throughput.livePpTps ?? session.throughput.lastPpTps;
              const tg = session.throughput.liveTgTps ?? session.throughput.lastTgTps;
              const portSuffix = extractPortSuffix(session.url);
              const metaParts = [
                session.id === "default" ? copy.defaultBadge : session.name,
                session.provider,
                session.runtimeId,
                portSuffix,
              ].filter((part): part is string => Boolean(part && part.trim().length > 0));

              return (
                <li key={session.id}>
                  <button
                    type="button"
                    className={`dashboard-session-row${isSelected ? " is-selected" : ""}`}
                    aria-pressed={isSelected}
                    onClick={() => onSelectSession(session.id)}
                  >
                    <div className="dashboard-session-top">
                      <div className="dashboard-session-identity">
                        <strong className="dashboard-session-model" title={session.model || undefined}>
                          {modelName || copy.noModelSelected}
                        </strong>
                        <span className="dashboard-session-meta">{metaParts.join(" · ")}</span>
                      </div>
                      <StatusBadge
                        label={sessionStateLabel(session.state, copy)}
                        tone={sessionTone(session.state)}
                      />
                    </div>

                    <div className="dashboard-session-metrics app-mono">
                      <span>
                        {copy.prefillTag} {formatTps(pp)} / {formatTps(session.throughput.avgPpTps)}
                      </span>
                      <span>
                        {copy.decodeTag} {formatTps(tg)} / {formatTps(session.throughput.avgTgTps)}
                      </span>
                      <span className="dashboard-session-rss">
                        {formatGibWithUnit(session.rssBytes)} · {copy.requestsShort}{" "}
                        {session.activeRequests}
                      </span>
                    </div>

                    {session.error ? (
                      <p className="dashboard-session-error">{session.error}</p>
                    ) : null}
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </div>

      <div className="dashboard-ops-bar">
        <div className="dashboard-ops-meta">
          {apiListener ? (
            <button
              type="button"
              className="dashboard-api-link"
              onClick={() => onNavigate("api")}
            >
              <span
                className={`dashboard-api-dot${apiListener.running ? " is-running" : ""}`}
                aria-hidden="true"
              />
              <span className="app-mono">
                {copy.apiListenerLabel.replace("{port}", String(apiListener.port))}
              </span>
              <span>{apiListener.running ? copy.apiRunning : copy.apiStopped}</span>
            </button>
          ) : null}

          {activeEndpointUrl ? (
            <span className="dashboard-ops-url app-mono">{activeEndpointUrl}</span>
          ) : null}

          {selectedSession?.pid ? (
            <span className="dashboard-ops-kv app-mono">
              {copy.pidLabel} {selectedSession.pid}
            </span>
          ) : null}

          {selectedSession ? (
            <span className="dashboard-ops-kv app-mono">
              {selectedSession.uptimeSeconds !== null && selectedSession.uptimeSeconds !== undefined
                ? `${copy.uptimeLabel} ${formatUptime(selectedSession.uptimeSeconds)}`
                : `${copy.idleLabel} ${formatUptime(selectedSession.idleSeconds)}`}
            </span>
          ) : null}
        </div>

        <div className="dashboard-ops-actions">
          <button
            type="button"
            className="app-button app-button--secondary app-button--sm"
            disabled={!activeEndpointUrl}
            onClick={() => void copyEndpoint()}
          >
            <StableLabel
              value={urlCopied ? copy.copiedUrl : copy.copyUrl}
              labels={[copy.copyUrl, copy.copiedUrl]}
            />
          </button>

          {selectedSession ? (
            <>
              <button
                type="button"
                className="app-button app-button--secondary app-button--sm"
                onClick={() => onOpenSessionSettings(selectedSession.id)}
              >
                {copy.settingsAction}
              </button>
              <button
                type="button"
                className={`app-button app-button--sm ${
                  isSelectedActive ? "app-button--danger" : "app-button--primary"
                }`}
                disabled={isSelectedBusy}
                onClick={() =>
                  isSelectedActive
                    ? onStopSession(selectedSession.id)
                    : onStartSession(selectedSession.id)
                }
              >
                {isSelectedActive ? copy.unloadAction : copy.startAction}
              </button>
            </>
          ) : null}
        </div>
      </div>
    </section>
  );
}
