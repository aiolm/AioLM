import { useState } from "react";
import ResourceGraphs from "@/features/dashboard/components/ResourceGraphs";
import { dashboardCopy } from "@/features/dashboard/copy/dashboardCopy";
import { formatClockTime } from "@/features/dashboard/lib/dashboardFormat";
import { useTelemetry } from "@/features/dashboard/telemetryContext";
import { errorMessage } from "@/shared/api/errors";
import FeedbackBanner from "@/shared/components/feedback/FeedbackBanner";
import RowMenu, { type RowMenuItem } from "@/shared/components/controls/RowMenu";
import Icon from "@/shared/components/display/Icon";
import { useModelName } from "@/shared/components/model/ModelName";
import ModelTile from "@/shared/components/model/ModelTile";
import { useI18n } from "@/shared/i18n/i18n";
import { normalizeDisplayText } from "@/shared/lib/displayPaths";
import { getTask, updateTask, useTasks, type AppTask } from "@/shared/state/taskRegistry";
import { useLocalTaskCancellationIds } from "@/shared/components/tasks/TaskCancellation";
import { formatHeaderSessionText, headerSessionsCopy, type HeaderSessionsCopy } from "../../copy/headerSessionsCopy";
import { type HeaderSession, type HeaderSessionsController } from "../../hooks/useHeaderSessions";
import { navigationText } from "../../lib/navigation";
import { buildStatusSessions, requestTotals } from "../../lib/statusSessions";
import StatusPanelHead from "./StatusPanelHead";
import StatusSessionItem from "./StatusSessionItem";

interface StatusPanelProps {
  controller: HeaderSessionsController;
  /** What a one-click load would bring up while nothing is loaded. */
  lastModel: string;
  canStart: boolean;
  onStartLast: () => void;
  onOpenModels: () => void;
  onOpenSettings: (session: HeaderSession) => void;
  onOpenSavedSessions: () => void;
  /** Runs the default slot's failed load of `model` again. */
  onRetryDefault: (model: string) => void;
  /** In a narrow window the panel is a sheet to close; beside the page it folds into a strip. */
  sheet: boolean;
  onClose: () => void;
}

/** Loads the last model again as it ran, without opening its options. */
function LastModel({ model, copy, disabled, onStart }: { model: string; copy: HeaderSessionsCopy; disabled: boolean; onStart: () => void }) {
  const name = useModelName(model);
  return (
    <div className="status-session status-session__row">
      <div className="status-session__identity">
        <ModelTile model={model} size={32} />
        <span className="status-session__text">
          <span className="status-session__name">{name}</span>
          <span className="status-session__status"><span>{copy.lastUsed}</span></span>
        </span>
      </div>
      <button type="button" className="app-button app-button--ghost app-button--sm status-session__action" data-icon="play" aria-label={formatHeaderSessionText(copy.loadNamed, { name })} disabled={disabled} onClick={onStart}>{copy.load}</button>
    </div>
  );
}

/**
 * Hardware use and the models that are loaded, beside every page. It belongs to
 * the window rather than to a page, so moving between pages never changes it.
 */
export default function StatusPanel({ controller, lastModel, canStart, onStartLast, onOpenModels, onOpenSettings, onOpenSavedSessions, onRetryDefault, sheet, onClose }: StatusPanelProps) {
  const { locale } = useI18n();
  const copy = headerSessionsCopy[locale];
  const { snapshot, sessions: readings, stale, refreshNow } = useTelemetry();
  const tasks = useTasks();
  const localTaskIds = useLocalTaskCancellationIds();
  const [cancelErrors, setCancelErrors] = useState<Record<string, string>>({});
  const { attentionSessions, sessions, liveSessions, busyIds } = controller;
  const rows = buildStatusSessions(attentionSessions, sessions, readings, tasks);
  const activeRequests = snapshot?.activeRequests ?? [];
  const benchmarking = rows.length === 0 && tasks.some((task) => task.kind === "benchmark" && task.state === "running");

  const chatSessions = liveSessions.filter((session) => session.state === "running" && session.chatCapable);

  const { running, queued } = requestTotals(readings);

  const cancelLaunch = async (task: AppTask) => {
    if (!task.cancel || task.state !== "running") return;
    setCancelErrors(({ [task.id]: _previous, ...rest }) => rest);
    updateTask(task.id, { state: "cancelling" });
    try {
      await task.cancel();
    } catch (cause) {
      if (getTask(task.id)?.state === "cancelling") updateTask(task.id, { state: "running" });
      setCancelErrors((current) => ({ ...current, [task.id]: errorMessage(cause) }));
    }
  };

  const menu: RowMenuItem[] = [
    { id: "saved", icon: <Icon name="bookmark" size={16} />, label: copy.savedSessions, onSelect: onOpenSavedSessions },
    {
      id: "stop-all",
      icon: <Icon name="stop" size={16} />,
      label: copy.stopAll,
      disabled: liveSessions.length === 0 || liveSessions.some((session) => busyIds.has(session.id)),
      onSelect: () => { void controller.stopAllSessions(); },
    },
  ];

  return (
    <div className="status-panel" data-testid="status-panel">
      <StatusPanelHead title={copy.panelLabel} action={sheet ? "close" : "collapse"} label={navigationText[locale].closeStatus} onAction={onClose} />
      {stale && (
        <div className="status-panel__stale" role="status">
          <p>{snapshot ? formatHeaderSessionText(copy.readingsStale, { time: formatClockTime(snapshot.timestampMs) }) : copy.readingsMissing}</p>
          <button type="button" className="app-button app-button--ghost app-button--sm" data-icon="refresh" onClick={refreshNow}>{copy.retry}</button>
        </div>
      )}
      {controller.error && <FeedbackBanner tone="error" className="status-panel__error" onDismiss={controller.clearError}>{normalizeDisplayText(controller.error)}</FeedbackBanner>}
      <ResourceGraphs snapshot={snapshot} copy={dashboardCopy[locale].hardware} />
      <section className="status-sessions" aria-labelledby="status-sessions-title">
        <div className="status-sessions__head">
          <h2 id="status-sessions-title">{copy.title}</h2>
          <dl>
            <div><dt>{copy.inProgress}</dt><dd>{stale ? "—" : running}</dd></div>
            <div><dt>{copy.waiting}</dt><dd>{stale ? "—" : queued}</dd></div>
          </dl>
          <RowMenu label={copy.more} items={menu} />
        </div>
        {rows.length > 0 ? (
          <ul className="status-sessions__list">
            {rows.map((row) => (
              <StatusSessionItem
                key={row.id}
                row={row}
                activeRequests={activeRequests}
                copy={copy}
                busy={busyIds.has(row.id)}
                canCancelLaunch={Boolean(row.launch?.cancel) && !localTaskIds.has(row.launch?.id ?? "")}
                cancelError={row.launch ? cancelErrors[row.launch.id] : undefined}
                chatChoice={chatSessions.length > 1 && chatSessions.some((session) => session.id === row.id)
                  ? { chosen: controller.focused.id === row.id, onChoose: () => controller.selectSession(row.id) } : undefined}
                onCancelLaunch={cancelLaunch}
                onStop={() => { void controller.stopSession(row.id); }}
                onRetry={(model) => { if (row.session?.isDefault) onRetryDefault(model); else void controller.startSession(row.id); }}
                onUnload={() => { void controller.stopSession(row.id); }}
                onOpenSettings={row.session ? () => onOpenSettings(row.session!) : undefined}
              />
            ))}
          </ul>
        ) : (
          <>
            <p className="status-sessions__empty">{benchmarking ? copy.benchmarking : copy.empty}</p>
            {lastModel && !benchmarking && <LastModel model={lastModel} copy={copy} disabled={!canStart} onStart={onStartLast} />}
          </>
        )}
        <button type="button" className="app-button app-button--secondary app-button--sm status-sessions__load" onClick={onOpenModels}>
          <Icon name="plus" size={15} />{copy.manage}
        </button>
      </section>
    </div>
  );
}
