import type { TranslateFn } from "@/shared/i18n/i18n";
import { normalizeDisplayText } from "@/shared/lib/displayPaths";
import { pauseDownloadTask } from "@/shared/state/pendingDownloadsStore";
import type { AppTask } from "@/shared/state/taskRegistry";
import ModelTile from "@/shared/components/model/ModelTile";
import ProgressBar from "@/shared/components/display/ProgressBar";
import StableLabel from "@/shared/components/display/StableLabel";
import { formatTaskPhase, transferParts } from "@/shared/components/tasks/TaskStrip";
import { downloadTaskPercent, taskName } from "../../lib/downloadFormatters";

interface DownloadActiveGroupProps {
  active: AppTask[];
  title: string;
  t: TranslateFn;
}

export default function DownloadActiveGroup({ active, title, t }: DownloadActiveGroupProps) {
  if (active.length === 0) return null;

  return (
    <div className="aiolm-center-group">
      <h3 className="sr-only">{title}</h3>
      {active.map((task) => {
        const pct = downloadTaskPercent(task);
        const parts = transferParts(task, (time) => t("ui.timeRemaining", { time }));
        const transfer = parts ? [parts.moved, parts.speed, parts.remaining].filter(Boolean).join(" · ") : null;
        const displayLabel = taskName(task);
        const meta = task.repoId || (task.detail ? normalizeDisplayText(task.detail) : "");
        const stopLabel = task.pausable ? t("ui.downloadPause") : t("common.cancel");
        // The section heading already says these rows are downloading; the phase line
        // only speaks when it adds something or before any byte counts arrive.
        const showPhase = task.state === "cancelling" || task.phase !== "downloading" || parts === null;
        return (
          <div
            key={task.id}
            className="aiolm-center-item"
            data-testid="download-center-active-row"
            data-task-id={task.id}
          >
            <div className="aiolm-center-item__top">
              {task.kind === "model-download" && <ModelTile model={displayLabel} size={34} />}
              <div className="aiolm-center-item__identity">
                <span className="aiolm-center-item__name" title={displayLabel}>
                  {displayLabel}
                </span>
                {meta && <span className="aiolm-center-item__meta">{meta}</span>}
              </div>
              {task.cancel && (
                <button
                  type="button"
                  className="app-button app-button--secondary app-button--sm shrink-0" data-icon="pause"
                  disabled={task.state === "cancelling"}
                  onClick={() => void pauseDownloadTask(task)}
                >
                  <StableLabel
                    value={task.state === "cancelling" ? t("ui.taskCancelling") : stopLabel}
                    labels={[t("ui.taskCancelling"), stopLabel]}
                  />
                </button>
              )}
            </div>
            <ProgressBar label={displayLabel} value={pct} />
            <div className="aiolm-center-item__foot">
              {showPhase && (
                <span className="aiolm-center-item__phase">
                  {task.state === "cancelling" ? t("ui.taskCancelling") : formatTaskPhase(task.phase, t)}
                </span>
              )}
              {parts ? (
                <span className="aiolm-center-item__transfer app-mono" title={transfer ?? undefined}>
                  <span className="aiolm-center-item__bytes">{parts.moved}</span>
                  {pct !== undefined && (
                    <>
                      {" "}
                      <span className="aiolm-center-item__percent">{`${Math.round(pct)}%`}</span>
                    </>
                  )}
                  {parts.speed !== null && (
                    <>
                      {" "}
                      <span className="aiolm-center-item__speed">{parts.speed}</span>
                    </>
                  )}
                  {parts.remaining !== null && (
                    <>
                      <span className="aiolm-center-item__sep aiolm-center-item__sep--second" aria-hidden="true">
                        {" · "}
                      </span>
                      <span className="aiolm-center-item__eta">{parts.remaining}</span>
                    </>
                  )}
                </span>
              ) : (
                <span
                  className="aiolm-center-item__transfer aiolm-center-item__transfer--empty"
                  aria-hidden="true"
                />
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
}
