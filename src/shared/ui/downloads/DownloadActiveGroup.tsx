import type { TranslateFn } from "../../i18n/i18n";
import { normalizeDisplayText } from "../../lib/displayPaths";
import { pauseDownloadTask } from "../../state/pendingDownloadsStore";
import type { AppTask } from "../../state/taskRegistry";
import ProgressBar from "../ProgressBar";
import StableLabel from "../StableLabel";
import { formatTaskPhase, transferLabel } from "../TaskStrip";
import { downloadTaskPercent, taskName } from "./downloadFormatters";

interface DownloadActiveGroupProps {
  active: AppTask[];
  title: string;
  t: TranslateFn;
}

export default function DownloadActiveGroup({ active, title, t }: DownloadActiveGroupProps) {
  if (active.length === 0) return null;

  return (
    <div className="aiolm-center-group">
      <h3 className="aiolm-center-group__title">{title}</h3>
      {active.map((task) => {
        const pct = downloadTaskPercent(task);
        const transfer = transferLabel(task, (time) => t("ui.timeRemaining", { time }));
        const displayLabel = taskName(task);
        const meta = task.repoId || (task.detail ? normalizeDisplayText(task.detail) : "");
        const stopLabel = task.pausable ? t("ui.downloadPause") : t("common.cancel");
        return (
          <div
            key={task.id}
            className="aiolm-center-item"
            data-testid="download-center-active-row"
            data-task-id={task.id}
          >
            <div className="aiolm-center-item__top">
              <div className="aiolm-center-item__identity">
                <span className="aiolm-center-item__name" title={displayLabel}>
                  {displayLabel}
                </span>
                {meta && <span className="aiolm-center-item__meta">{meta}</span>}
              </div>
              {task.cancel && (
                <button
                  type="button"
                  className="app-button app-button--secondary app-button--sm"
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
              <span>
                {task.state === "cancelling" ? t("ui.taskCancelling") : formatTaskPhase(task.phase, t)}
              </span>
              {transfer && <span className="app-mono">{transfer}</span>}
            </div>
          </div>
        );
      })}
    </div>
  );
}
