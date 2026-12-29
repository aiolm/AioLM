import { Fragment, useEffect, useRef, useState } from "react";
import type {
  ActiveRequestProgress,
  ApiListenerSnapshot,
  SessionTelemetry,
} from "@/shared/api/telemetry";
import type { DashboardCopy } from "../copy/dashboardCopy";
import { normalizeDisplayText } from "@/shared/lib/displayPaths";
import { isRedundantSessionName } from "@/shared/runtime/sessionUtils";
import type { ViewId } from "@/shared/types/navigation";
import ProgressBar from "@/shared/components/display/ProgressBar";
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
import { buildSessionActivity } from "../lib/sessionProgress";

interface DashboardSessionsZoneProps {
  sessions: readonly SessionTelemetry[];
  activeRequests?: readonly ActiveRequestProgress[];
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
  activeRequests = [],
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
              const running = session.queue?.running ?? session.activeRequests;
              const queued = session.queue?.queued ?? null;
              const capacity = session.queue?.slotCapacity ?? null;
              const activeTitle =
                capacity !== null && capacity > 0 && queued !== null && queued > 0
                  ? copy.slotsHint
                      .replace("{running}", String(running))
                      .replace("{capacity}", String(capacity))
                      .replace("{queued}", String(queued))
                  : capacity !== null && capacity > 0
                    ? copy.slotsActiveHint
                        .replace("{running}", String(running))
                        .replace("{capacity}", String(capacity))
                    : copy.activeRequestsHint;
              const activeText =
                (running > 0 || (queued ?? 0) > 0) && capacity !== null && capacity > 0
                  ? copy.activeRequestsWithCapacity
                      .replace("{running}", String(running))
                      .replace("{capacity}", String(capacity))
                  : copy.activeRequests.replace("{count}", String(running));
              const activity = buildSessionActivity(session, activeRequests, copy);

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

                    <div className="dashboard-session-counts">
                      <span
                        className={`dashboard-session-active-count app-mono${
                          running > 0 ? " is-active" : ""
                        }`}
                        title={activeTitle}
                      >
                        {activeText}
                      </span>
                      {session.state === "running" && queued !== null && queued > 0 ? (
                        <span className="dashboard-session-queued-count is-queued app-mono">
                          {copy.queuedRequests.replace("{count}", String(queued))}
                        </span>
                      ) : null}
                    </div>

                    <StatusBadge
                      className="dashboard-session-status"
                      label={sessionStateLabel(displayState, copy)}
                      labels={stateLabels}
                      tone={sessionTone(displayState)}
                    />

                    {activity ? (
                      <div className="dashboard-session-activity" data-testid="dashboard-session-activity">
                        {activity.items.map((item) => (
                          <div key={item.key} className="dashboard-session-activity-row">
                            {item.indexLabel ? (
                              <span className="dashboard-session-activity-index app-mono">{item.indexLabel}</span>
                            ) : null}
                            {item.percent !== null ? (
                              <ProgressBar
                                label={copy.progressLabel}
                                value={item.percent}
                                className={`dashboard-session-activity-bar is-${item.tone}`}
                              />
                            ) : null}
                            <span className="dashboard-session-activity-text app-mono">{item.text}</span>
                          </div>
                        ))}
                        {activity.overflow > 0 ? (
                          <div className="dashboard-session-activity-more app-mono">
                            {copy.moreRequests.replace("{count}", String(activity.overflow))}
                          </div>
                        ) : null}
                      </div>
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
