import type { TranslateFn } from "@/shared/i18n/i18n";
import { formatModelLabel, normalizeDisplayText } from "@/shared/lib/displayPaths";
import { dismissCompletedDownload, type CompletedDownloadRecord } from "@/shared/state/pendingDownloadsStore";
import { dismissTask, type AppTask } from "@/shared/state/taskRegistry";
import DiagnosticDetails, { isLongDiagnostic, summarizeDiagnostic } from "@/shared/components/feedback/DiagnosticDetails";
import ModelTile from "@/shared/components/model/ModelTile";
import DismissButton from "@/shared/components/controls/DismissButton";
import { taskName } from "../../lib/downloadFormatters";

interface DownloadHistoryGroupsProps {
  failed: AppTask[];
  visibleCompleted: CompletedDownloadRecord[];
  unmatchedCompletedTasks: AppTask[];
  failedSectionTitle: string;
  completedSectionTitle: string;
  configureActionLabel: string;
  t: TranslateFn;
  onConfigureModel?: (record: { path: string; projector?: boolean }) => void;
  onClosePopover: () => void;
}

export default function DownloadHistoryGroups({
  failed,
  visibleCompleted,
  unmatchedCompletedTasks,
  failedSectionTitle,
  completedSectionTitle,
  configureActionLabel,
  t,
  onConfigureModel,
  onClosePopover,
}: DownloadHistoryGroupsProps) {
  return (
    <>
      {failed.length > 0 && (
        <div className="aiolm-center-group">
          <h3 className="sr-only">{failedSectionTitle}</h3>
          {failed.map((task) => {
            const name = taskName(task);
            const detail = task.detail ? normalizeDisplayText(task.detail) : "";
            return (
              <div
                key={task.id}
                className="aiolm-center-item aiolm-center-item--error"
                data-testid="download-center-failed-row"
                role="alert"
              >
                <div className="aiolm-center-item__top">
                  <span className="aiolm-center-item__name" title={name}>
                    {name}
                  </span>
                  <DismissButton label={`${t("ui.taskDismiss")}: ${name}`} onClick={() => dismissTask(task.id)} />
                </div>
                {task.detail &&
                  (isLongDiagnostic(task.detail) ? (
                    <DiagnosticDetails
                      summary={summarizeDiagnostic(task.detail)}
                      detail={task.detail}
                      id={`dl-fail-${task.id}`}
                    />
                  ) : (
                    <p className="aiolm-center-item__error">{detail}</p>
                  ))}
              </div>
            );
          })}
        </div>
      )}

      {(visibleCompleted.length > 0 || unmatchedCompletedTasks.length > 0) && (
        <div className="aiolm-center-group">
          <h3 className="sr-only">{completedSectionTitle}</h3>
          {visibleCompleted.map((record) => (
            <div
              key={record.id}
              className="aiolm-center-item"
              data-testid="download-center-completed-row"
            >
              <div className="aiolm-center-item__top">
                <ModelTile model={record.label} size={34} />
                <div className="aiolm-center-item__identity">
                  <span className="aiolm-center-item__name">
                    {formatModelLabel(record.label)}
                  </span>
                  <span className="aiolm-center-item__meta">{record.repoId}</span>
                </div>
                <div className="aiolm-center-item__actions">
                  {onConfigureModel && record.path && (
                    <button
                      type="button"
                      className="app-button app-button--secondary app-button--sm" data-icon="settings"
                      onClick={() => {
                        onClosePopover();
                        onConfigureModel({ path: record.path, projector: record.projector });
                      }}
                    >
                      {configureActionLabel}
                    </button>
                  )}
                  <DismissButton
                    label={`${t("ui.taskDismiss")}: ${formatModelLabel(record.label)}`}
                    onClick={() => dismissCompletedDownload(record.id)}
                  />
                </div>
              </div>
            </div>
          ))}
          {unmatchedCompletedTasks.map((task) => {
            const name = taskName(task);
            return (
              <div
                key={task.id}
                className="aiolm-center-item"
                data-testid="download-center-completed-row"
              >
                <div className="aiolm-center-item__top">
                  <span className="aiolm-center-item__name">{name}</span>
                  <DismissButton label={`${t("ui.taskDismiss")}: ${name}`} onClick={() => dismissTask(task.id)} />
                </div>
              </div>
            );
          })}
        </div>
      )}
    </>
  );
}
