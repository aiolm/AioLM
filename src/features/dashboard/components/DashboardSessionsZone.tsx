import { Fragment, useEffect, useRef, useState } from "react";
import type { ApiListenerSnapshot, SessionTelemetry } from "@/shared/api/telemetry";
import type { DashboardCopy } from "../copy/dashboardCopy";
import { normalizeDisplayText } from "@/shared/lib/displayPaths";
import { isRedundantSessionName } from "@/shared/runtime/sessionUtils";
import type { ViewId } from "@/shared/types/navigation";
import StableLabel from "@/shared/components/display/StableLabel";
import StatusBadge from "@/shared/components/display/StatusBadge";
import type { BadgeTone } from "@/shared/components/display/Badge";
import { useModelNames } from "@/shared/components/model/ModelName";
import { useProviderLabels } from "@/shared/components/model/ProviderName";
import {
  formatUptime,
  readableRuntimeId,
  sessionDisplayState,
} from "../lib/dashboardFormat";

interface DashboardSessionsZoneProps {
  sessions: readonly SessionTelemetry[];
  selectedSession: SessionTelemetry | undefined;
  selectedSessionId: string | null;
  apiListener: ApiListenerSnapshot | undefined;
  busySessionId: string | null;
  unloadingAll: boolean;
  copy: DashboardCopy["sessions"];
  onSelectSession: (sessionId: string) => void;
  onStopSession: (sessionId: string) => void;
  onUnloadAll: () => void;
  onOpenModels: () => void;
  onNavigate: (view: ViewId) => void;
}

function sessionTone(state: string): BadgeTone {
  switch (state) {
    case "loaded":
      return "success";
    case "inferring":
      return "info";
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
    case "loaded":
      return copy.stateLoaded;
    case "inferring":
      return copy.stateInferring;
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
  onStopSession,
  onUnloadAll,
  onOpenModels,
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
  const engineNames = useProviderLabels(sessions.map((session) => session.provider));
  const stateLabels = [
    copy.stateLoaded,
    copy.stateInferring,
    copy.stateStarting,
    copy.stateStopping,
    copy.stateStopped,
    copy.stateFailed,
    copy.stateCrashed,
  ];
  const activeSessionsCount = sessions.filter(
    (session) => session.state === "running" || session.state === "starting",
  ).length;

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
              const isStopped = session.state === "stopped";
              const modelName = isStopped ? "" : (modelNames[index] ?? "");
              const portSuffix = isStopped ? null : extractPortSuffix(session.url);
              const sessionLabel = session.id === "default"
                ? copy.defaultBadge
                : isRedundantSessionName(session.name, isStopped ? "" : (session.model ?? ""), modelName)
                  ? null
                  : normalizeDisplayText(session.name).trim();
              const metaParts = [
                sessionLabel,
                isStopped ? null : engineNames[index],
                isStopped ? null : readableRuntimeId(session.runtimeId),
                portSuffix,
              ].filter((part): part is string => Boolean(part && part.trim().length > 0));
              const displayState = sessionDisplayState(session);

              return (
                <li key={session.id}>
                  <button
                    type="button"
                    className={`dashboard-session-row${isSelected ? " is-selected" : ""}`}
                    aria-pressed={isSelected}
                    onClick={() => onSelectSession(session.id)}
                  >
                    <div className="dashboard-session-identity">
                      <strong className="dashboard-session-model" title={!isStopped && session.model ? session.model : undefined}>
                        {modelName || copy.noModelSelected}
                      </strong>
                      {metaParts.length > 0 ? (
                        <span className="dashboard-session-meta">
                          {metaParts.map((part, partIndex) => (
                            <Fragment key={partIndex}>
                              {partIndex > 0 ? " " : null}
                              <span className="dashboard-session-meta-item">{part}</span>
                            </Fragment>
                          ))}
                        </span>
                      ) : null}
                    </div>

                    <span
                      className={`dashboard-session-active-count app-mono${
                        session.activeRequests > 0 ? " is-active" : ""
                      }`}
                      title={copy.activeRequestsHint}
                    >
                      {copy.activeRequests.replace("{count}", String(session.activeRequests))}
                    </span>

                    <StatusBadge
                      className="dashboard-session-status"
                      label={sessionStateLabel(displayState, copy)}
                      labels={stateLabels}
                      tone={sessionTone(displayState)}
                    />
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
            <div className="dashboard-ops-row">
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
            </div>
          ) : null}

          {(activeEndpointUrl || selectedSession) ? (
            <div className="dashboard-ops-row">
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

          {selectedSession && isSelectedActive ? (
            <button
              type="button"
              className="app-button app-button--danger app-button--sm"
              disabled={unloadingAll || busySessionId === selectedSession.id}
              onClick={() => onStopSession(selectedSession.id)}
            >
              {copy.unloadAction}
            </button>
          ) : null}
        </div>
      </div>
    </section>
  );
}
